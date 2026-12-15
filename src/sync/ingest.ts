/**
 * Remote snapshot of a cycle (§2 step 1): remote reads only, written to the
 * `remote` and `folders` stores through kv-rows (monotone filter,
 * observations).
 *
 * - **Delta.** Folders then files, `since = high-water − 2 min`, cursor to the
 *   end, one transaction per page (rows + high-water). Folders join by fixed
 *   point (a parent must be known); a newly attached folder is listed
 *   recursively, before its page commits, because its content can predate
 *   the window. Files are kept when their folder chain is not outside, or
 *   when their uuid is already known (to see them leave).
 * - **Full listing** (first sync, every 24 h, non-transient delta error, or
 *   requested after an automatic pause, §9 "Suspension"): resumable through
 *   `meta.listing`, one transaction per folder; rows not seen again become
 *   `unconfirmed`, never deleted (§1).
 * - **Direct reads**: `unconfirmed` rows, the previous plan's `reread`, and
 *   matured pending deletes with their folder chain (§2 "D*"). A 404 is a
 *   positive proof and is recorded as DELETED.
 *
 * Only idempotent reads go through `withRetry`; a transient or auth error
 * that survives it propagates, and the engine stops the cycle.
 */

import { InvalidResponseError } from "../internxt/dto";
import type { FileMeta, FolderMeta, Page, SyncQuery } from "../internxt/types";
import { classify, withRetry } from "./errors";
import { type CycleCtx, observeFile, observeFolder } from "./kv-rows";
import { FolderTree } from "./remote-index";
import type { Clock, FolderRow, KvStore, KvTx, Meta, PendingDelete, RemoteRow, SyncRemote } from "./types";

/** Overlap re-read between two delta walks (§2 "Pourquoi 2 min de recouvrement"). */
export const DELTA_OVERLAP_MS = 2 * 60_000;
/** Page size of the delta (§2 step 1). */
const DELTA_LIMIT = 1000;
/** Period of the full recursive listing (§2 step 1). */
export const FULL_LISTING_PERIOD_MS = 24 * 60 * 60_000;
/** Without a `Date` header, the listing start is the device clock minus this (§2 step 1). */
export const NO_DATE_HEADER_MARGIN_MS = 60 * 60_000;

/** Retry policy of every read here: idempotent, so retried (executor-plan §3). */
const READ_RETRY = { tries: 3, idempotent: true } as const;

/** What the engine passes to every ingest step. */
interface IngestDeps {
	remote: SyncRemote;
	kv: KvStore;
	clock: Clock;
	ctx: CycleCtx;
}

// ---------------------------------------------------------------- helpers

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

/** Later of two server timestamps (high-waters never move back). */
function laterOf(a: string | null, b: string): string {
	return a === null || Date.parse(b) > Date.parse(a) ? b : a;
}

/** A 404: the item is gone, a positive proof (§2 "D*"). */
function isNotFound(e: unknown): boolean {
	return classify(e) === "not-found";
}

async function readMeta(tx: KvTx): Promise<Meta> {
	const meta = await tx.get("meta", "meta");
	if (!meta) throw new Error("obsidx: ingest needs a linked vault (no meta row)");
	return meta;
}

/** Folder rows by uuid, as committed. */
async function loadFolders(kv: KvStore): Promise<Map<string, FolderRow>> {
	return new Map(await kv.read((tx) => tx.getAll("folders")));
}

/** Observes a folder and returns its stored row (the monotone filter may keep the previous one). */
async function storeFolder(tx: KvTx, meta: FolderMeta, ctx: CycleCtx, folders: Map<string, FolderRow>): Promise<void> {
	await observeFolder(tx, meta, ctx);
	const row = await tx.get("folders", meta.uuid);
	if (row) folders.set(meta.uuid, row);
}

/** The folder row as a FolderMeta with another status (404 → DELETED). */
function folderMetaOf(uuid: string, row: FolderRow, status: FolderMeta["status"]): FolderMeta {
	const at = row.updatedAt;
	return {
		uuid,
		plainName: row.name,
		parentUuid: row.parentUuid,
		creationTime: at,
		modificationTime: at,
		updatedAt: at,
		status,
	};
}

/** Marks a stored row `unconfirmed` (absent from a listing, §1 "Listing complet"). */
async function markUnconfirmed(tx: KvTx, store: "remote" | "folders", uuid: string): Promise<void> {
	if (store === "remote") {
		const row = await tx.get("remote", uuid);
		if (row && !row.unconfirmed) await tx.put("remote", uuid, { ...row, unconfirmed: true });
	} else {
		const row = await tx.get("folders", uuid);
		if (row && !row.unconfirmed) await tx.put("folders", uuid, { ...row, unconfirmed: true });
	}
}

/** Lists a folder with retries; null when it is gone (404). */
async function listOrGone(d: IngestDeps, uuid: string): Promise<{ files: FileMeta[]; folders: FolderMeta[] } | null> {
	try {
		return await withRetry(d.clock, () => d.remote.list(uuid), READ_RETRY);
	} catch (e) {
		if (isNotFound(e)) return null;
		throw e;
	}
}

// ---------------------------------------------------------------- entry point

/** Delta high-waters of both streams. */
interface HighWaters {
	files: string;
	folders: string;
}

/**
 * The high-waters to walk the delta from, or null when this cycle runs a full
 * listing instead (§2 step 1): one is in progress, none ever completed, the
 * last is 24 h old (or in the future: the device clock moved back), or a
 * stream has no high-water.
 */
function deltaStart(meta: Meta, now: number): HighWaters | null {
	const last = meta.lastFullReconcile;
	const { files, folders } = meta.deltaHighWater;
	if (meta.listing !== undefined || last === null || now < last || now - last >= FULL_LISTING_PERIOD_MS) return null;
	return files === null || folders === null ? null : { files, folders };
}

/**
 * Remote snapshot (§2 step 1): the delta, or a full listing when one is due,
 * requested (`request`, §9 "Suspension") or the delta failed for a
 * non-transient reason.
 */
export async function ingest(
	remote: SyncRemote,
	kv: KvStore,
	clock: Clock,
	ctx: CycleCtx,
	request?: number,
): Promise<{ fullListingDone: boolean }> {
	const d: IngestDeps = { remote, kv, clock, ctx };
	const meta = await kv.read(readMeta);
	const start = request === undefined ? deltaStart(meta, clock.now()) : null;
	if (start) {
		try {
			await deltaWalk(d, meta, start);
			return { fullListingDone: false };
		} catch (e) {
			const kind = classify(e);
			if (kind === "transient" || kind === "auth") throw e;
		}
	}
	await fullListing(d, request);
	return { fullListingDone: true };
}

// ---------------------------------------------------------------- delta

/** Reads every page of one delta stream from `since`, following the cursor (V3). */
async function eachPage<T>(
	d: IngestDeps,
	fetch: (q: SyncQuery) => Promise<Page<T>>,
	since: string,
	onPage: (items: T[]) => Promise<void>,
): Promise<void> {
	let cursor: string | null = null;
	for (;;) {
		const query: SyncQuery =
			cursor === null ? { updatedAt: since, limit: DELTA_LIMIT } : { cursor, limit: DELTA_LIMIT };
		const page = await withRetry(d.clock, () => fetch(query), READ_RETRY);
		// A page whose items were all refused by the shape checks is not the end of the stream.
		if (page.items.length + (page.dropped ?? 0) === 0) return;
		if (page.items.length > 0) await onPage(page.items);
		if (page.nextCursor === null) return;
		cursor = page.nextCursor;
	}
}

/** `since` of a stream: high-water minus the overlap. */
function sinceOf(highWater: string): string {
	return iso(Date.parse(highWater) - DELTA_OVERLAP_MS);
}

/** Both delta streams, folders first (§2 step 1). */
async function deltaWalk(d: IngestDeps, meta: Meta, hw: HighWaters): Promise<void> {
	const folders = await loadFolders(d.kv);
	const walk = new FolderWalk(d, meta, folders);
	await eachPage(
		d,
		(q) => d.remote.foldersDelta(q),
		sinceOf(hw.folders),
		(items) => walk.page(items),
	);
	const tree = new FolderTree(folders, meta.rootUuid, meta.obsidxUuid);
	await eachPage(
		d,
		(q) => d.remote.filesDelta(q),
		sinceOf(hw.files),
		(items) => filesPage(d, tree, items),
	);
}

/** Commits one files page: kept rows and the files high-water. */
async function filesPage(d: IngestDeps, tree: FolderTree, items: FileMeta[]): Promise<void> {
	const now = d.clock.now();
	const last = items[items.length - 1] as FileMeta;
	await d.kv.transact(async (tx) => {
		for (const item of items) {
			const inside = tree.locate(item.folderUuid).kind !== "outside";
			if (inside || (await tx.get("remote", item.uuid))) await observeFile(tx, item, now, d.ctx);
		}
		const meta = await readMeta(tx);
		const files = laterOf(meta.deltaHighWater.files, last.updatedAt);
		await tx.put("meta", "meta", { ...meta, deltaHighWater: { ...meta.deltaHighWater, files } });
	});
}

/** Folder row an observation would leave, for planning a page before it commits. */
function previewRow(meta: FolderMeta, stored: FolderRow | undefined): FolderRow {
	if (stored && Date.parse(meta.updatedAt) < Date.parse(stored.updatedAt)) return stored;
	return {
		parentUuid: meta.parentUuid,
		name: meta.plainName,
		status: meta.status,
		updatedAt: meta.updatedAt,
		unconfirmed: false,
	};
}

/**
 * Folders delta, page by page: fixed point over known parents, recursive
 * listing of newly attached folders, then the page transaction. Folders
 * whose parent is still unknown wait for later pages; at the end of the
 * walk they are foreign and ignored (§2 step 1).
 */
class FolderWalk {
	private waiting: FolderMeta[] = [];

	constructor(
		private readonly d: IngestDeps,
		private readonly meta: Meta,
		/** Committed folder rows; kept in step with every transaction. */
		private readonly folders: Map<string, FolderRow>,
	) {}

	async page(items: FolderMeta[]): Promise<void> {
		const accepted = this.fixedPoint([...this.waiting, ...items]);
		const preview = new Map(this.folders);
		for (const f of accepted) preview.set(f.uuid, previewRow(f, preview.get(f.uuid)));
		for (const uuid of this.attached(accepted, preview)) await listSubtree(this.d, uuid, this.folders);
		const last = items[items.length - 1] as FolderMeta;
		await this.d.kv.transact(async (tx) => {
			for (const f of accepted) await storeFolder(tx, f, this.d.ctx, this.folders);
			const meta = await readMeta(tx);
			const folders = laterOf(meta.deltaHighWater.folders, last.updatedAt);
			await tx.put("meta", "meta", { ...meta, deltaHighWater: { ...meta.deltaHighWater, folders } });
		});
	}

	private known(uuid: string | null, accepted: ReadonlySet<string>): boolean {
		if (uuid === null) return false;
		return (
			uuid === this.meta.rootUuid || uuid === this.meta.obsidxUuid || this.folders.has(uuid) || accepted.has(uuid)
		);
	}

	/** Accepts every folder that is known or whose parent is, until stable; the rest waits. */
	private fixedPoint(pending: FolderMeta[]): FolderMeta[] {
		const accepted: FolderMeta[] = [];
		const ids = new Set<string>();
		let rest = pending;
		for (let progress = true; progress;) {
			progress = false;
			const next: FolderMeta[] = [];
			for (const f of rest) {
				if (this.known(f.uuid, ids) || this.known(f.parentUuid, ids)) {
					accepted.push(f);
					ids.add(f.uuid);
					progress = true;
				} else {
					next.push(f);
				}
			}
			rest = next;
		}
		this.waiting = rest;
		return accepted;
	}

	/** Accepted folders that enter the vault with this page, outermost only (a listing covers its subtree). */
	private attached(accepted: FolderMeta[], preview: ReadonlyMap<string, FolderRow>): string[] {
		const { rootUuid, obsidxUuid } = this.meta;
		const before = new FolderTree(this.folders, rootUuid, obsidxUuid);
		const after = new FolderTree(preview, rootUuid, obsidxUuid);
		const entering = new Set(
			accepted
				.map((f) => f.uuid)
				.filter((u) => before.locate(u).kind === "outside" && after.locate(u).kind !== "outside"),
		);
		const hasEnteringAncestor = (uuid: string): boolean => {
			const seen = new Set<string>();
			for (
				let p = preview.get(uuid)?.parentUuid ?? null;
				p !== null && !seen.has(p);
				p = preview.get(p)?.parentUuid ?? null
			) {
				if (entering.has(p)) return true;
				seen.add(p);
			}
			return false;
		};
		return [...entering].filter((u) => !hasEnteringAncestor(u));
	}
}

/**
 * Lists a newly attached folder and its subtree (§2 step 1), one transaction
 * per folder: children rows only (the folder's own row commits with its
 * delta page, so a crash before that lists it again).
 */
async function listSubtree(d: IngestDeps, uuid: string, folders: Map<string, FolderRow>): Promise<void> {
	const queue = [uuid];
	for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
		const listing = await listOrGone(d, f);
		if (!listing) continue;
		const now = d.clock.now();
		await d.kv.transact(async (tx) => {
			for (const file of listing.files) await observeFile(tx, file, now, d.ctx);
			for (const sub of listing.folders) await storeFolder(tx, sub, d.ctx, folders);
		});
		queue.push(...listing.folders.map((s) => s.uuid));
	}
}

// ---------------------------------------------------------------- full listing

/** Known EXISTS children of each folder at the start of a listing pass (verified again in each transaction). */
interface ChildIndex {
	files: Map<string, string[]>;
	folders: Map<string, string[]>;
}

function push(index: Map<string, string[]>, key: string, value: string): void {
	const list = index.get(key);
	if (list) list.push(value);
	else index.set(key, [value]);
}

async function loadChildIndex(kv: KvStore, folders: ReadonlyMap<string, FolderRow>): Promise<ChildIndex> {
	const index: ChildIndex = { files: new Map(), folders: new Map() };
	for (const [uuid, row] of await kv.read((tx) => tx.getAll("remote"))) {
		if (row.meta.status === "EXISTS") push(index.files, row.meta.folderUuid, uuid);
	}
	for (const [uuid, row] of folders) {
		if (row.status === "EXISTS" && row.parentUuid !== null) push(index.folders, row.parentUuid, uuid);
	}
	return index;
}

/**
 * Full recursive listing (§2 step 1), resumable: `meta.listing` records the
 * server start and the folders already committed. The BFS restarts from the
 * root and descends through committed rows of done folders, so a resumed
 * pass lists exactly the folders left. A requested listing does not resume a
 * pass of another request (or of none): it may have passed the folder whose
 * item raised the request, so it starts over.
 */
async function fullListing(d: IngestDeps, request: number | undefined): Promise<void> {
	if (request !== undefined) await dropOtherListing(d.kv, request);
	const folders = await loadFolders(d.kv);
	const index = await loadChildIndex(d.kv, folders);
	let meta = await d.kv.read(readMeta);
	const done = new Set(meta.listing?.doneFolders ?? []);
	const queue = [meta.rootUuid];
	const visited = new Set<string>();
	for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
		if (visited.has(f)) continue;
		visited.add(f);
		if (done.has(f)) {
			queue.push(...childrenOf(folders, f));
			continue;
		}
		const listing = await listOrGone(d, f);
		const serverStart =
			meta.listing?.serverStart ?? d.remote.lastServerDate() ?? iso(d.clock.now() - NO_DATE_HEADER_MARGIN_MS);
		meta = await commitListedFolder(d, f, listing, { serverStart, request }, index, folders);
		done.add(f);
		if (listing) queue.push(...listing.folders.map((s) => s.uuid));
	}
	await finishListing(d, meta, done, folders);
}

/** Forgets a listing in progress that does not run for `request`: the next pass starts from the root. */
async function dropOtherListing(kv: KvStore, request: number): Promise<void> {
	await kv.transact(async (tx) => {
		const meta = await readMeta(tx);
		if (meta.listing === undefined || meta.listing.request === request) return;
		const next: Meta = { ...meta };
		delete next.listing;
		await tx.put("meta", "meta", next);
	});
}

/** Confirmed EXISTS child folders of a done folder, from the committed rows. */
function childrenOf(folders: ReadonlyMap<string, FolderRow>, parent: string): string[] {
	const out: string[] = [];
	for (const [uuid, row] of folders) {
		if (row.parentUuid === parent && row.status === "EXISTS" && !row.unconfirmed) out.push(uuid);
	}
	return out;
}

/**
 * One folder of the listing, in one transaction: children rows, known rows
 * of this folder absent from the listing marked `unconfirmed`, and the
 * folder appended to `doneFolders`. A folder gone (404) is itself marked
 * `unconfirmed`, resolved by getFolder before planning.
 */
async function commitListedFolder(
	d: IngestDeps,
	folder: string,
	listing: { files: FileMeta[]; folders: FolderMeta[] } | null,
	pass: { serverStart: string; request: number | undefined },
	index: ChildIndex,
	folders: Map<string, FolderRow>,
): Promise<Meta> {
	const now = d.clock.now();
	return d.kv.transact(async (tx) => {
		if (listing) {
			for (const file of listing.files) await observeFile(tx, file, now, d.ctx);
			for (const sub of listing.folders) await storeFolder(tx, sub, d.ctx, folders);
			await markAbsent(tx, folder, listing, index, folders);
		} else {
			await markUnconfirmed(tx, "folders", folder);
			const row = await tx.get("folders", folder);
			if (row) folders.set(folder, row);
		}
		const meta = await readMeta(tx);
		const { serverStart, request } = pass;
		const listed = meta.listing ?? { serverStart, doneFolders: [], ...(request !== undefined ? { request } : {}) };
		const next: Meta = { ...meta, listing: { ...listed, doneFolders: [...listed.doneFolders, folder] } };
		await tx.put("meta", "meta", next);
		return next;
	});
}

/** Marks `unconfirmed` the known EXISTS rows still stored in `folder` that the listing did not return. */
async function markAbsent(
	tx: KvTx,
	folder: string,
	listing: { files: FileMeta[]; folders: FolderMeta[] },
	index: ChildIndex,
	folders: Map<string, FolderRow>,
): Promise<void> {
	const seenFiles = new Set(listing.files.map((f) => f.uuid));
	const seenFolders = new Set(listing.folders.map((f) => f.uuid));
	for (const uuid of index.files.get(folder) ?? []) {
		if (seenFiles.has(uuid)) continue;
		const row = await tx.get("remote", uuid);
		if (row?.meta.folderUuid === folder && row.meta.status === "EXISTS") await markUnconfirmed(tx, "remote", uuid);
	}
	for (const uuid of index.folders.get(folder) ?? []) {
		if (seenFolders.has(uuid)) continue;
		const row = await tx.get("folders", uuid);
		if (row?.parentUuid !== folder || row.status !== "EXISTS") continue;
		await markUnconfirmed(tx, "folders", uuid);
		folders.set(uuid, { ...row, unconfirmed: true });
	}
}

/**
 * End of the listing, one transaction: EXISTS rows whose folder was not
 * listed become `unconfirmed` (except those already outside through a
 * confirmed chain: their fate is decided by it); high-water =
 * serverStart − 2 min; `lastFullReconcile` = now; `listing` removed.
 */
async function finishListing(
	d: IngestDeps,
	meta: Meta,
	done: ReadonlySet<string>,
	folders: ReadonlyMap<string, FolderRow>,
): Promise<void> {
	const tree = new FolderTree(folders, meta.rootUuid, meta.obsidxUuid);
	const undecided = (folder: string) => {
		if (done.has(folder)) return false;
		const loc = tree.locate(folder);
		return loc.kind !== "outside" || loc.unconfirmed;
	};
	const serverStart = meta.listing?.serverStart ?? iso(d.clock.now() - NO_DATE_HEADER_MARGIN_MS);
	const highWater = iso(Date.parse(serverStart) - DELTA_OVERLAP_MS);
	await d.kv.transact(async (tx) => {
		for (const [uuid, row] of await tx.getAll("remote")) {
			if (row.meta.status === "EXISTS" && !row.unconfirmed && undecided(row.meta.folderUuid))
				await tx.put("remote", uuid, { ...row, unconfirmed: true });
		}
		for (const [uuid, row] of await tx.getAll("folders")) {
			const special = uuid === meta.rootUuid || uuid === meta.obsidxUuid;
			if (special || row.status !== "EXISTS" || row.unconfirmed || row.parentUuid === null) continue;
			if (undecided(row.parentUuid)) await tx.put("folders", uuid, { ...row, unconfirmed: true });
		}
		const next: Meta = {
			...(await readMeta(tx)),
			deltaHighWater: { files: highWater, folders: highWater },
			lastFullReconcile: d.clock.now(),
		};
		delete next.listing;
		await tx.put("meta", "meta", next);
	});
}

// ---------------------------------------------------------------- direct reads

/** One direct read and the rows it confirms, committed together. */
interface Read {
	file?: FileMeta;
	folders: FolderMeta[];
}

/**
 * Direct reads of a file (§2 step 1, "D*", "Renommage distant"): getFile,
 * a 404 recorded as DELETED; with `chain`, getFolder on every ancestor whose
 * row is missing, not EXISTS or unconfirmed, up to the root. Folders unknown
 * so far are kept only if the chain reaches a known folder (else foreign).
 */
async function readFile(
	d: IngestDeps,
	meta: Meta,
	folders: Map<string, FolderRow>,
	uuid: string,
	row: RemoteRow | undefined,
	chain: boolean,
): Promise<boolean> {
	const read: Read = { folders: [] };
	try {
		read.file = await withRetry(d.clock, () => d.remote.getFile(uuid), READ_RETRY);
	} catch (e) {
		// A response refused by the shape checks proves nothing: the row stays as it was (an
		// unconfirmed one keeps its slot skipped), never a deletion, never a failed cycle.
		if (e instanceof InvalidResponseError) return false;
		if (!isNotFound(e)) throw e;
		// A 404 on an uuid never seen proves nothing to record.
		if (!row) return true;
		read.file = { ...row.meta, status: "DELETED" };
	}
	if (chain && read.file.status === "EXISTS") read.folders = await readChain(d, meta, folders, read.file.folderUuid);
	const file = read.file;
	const now = d.clock.now();
	await d.kv.transact(async (tx) => {
		await observeFile(tx, file, now, d.ctx);
		for (const f of read.folders) await storeFolder(tx, f, d.ctx, folders);
	});
	return true;
}

/** getFolder up the chain of `start` where the stored rows prove nothing (§2 "D*"). */
async function readChain(
	d: IngestDeps,
	meta: Meta,
	folders: ReadonlyMap<string, FolderRow>,
	start: string,
): Promise<FolderMeta[]> {
	const out: FolderMeta[] = [];
	const seen = new Set<string>();
	let reachesKnown = false;
	for (let id: string | null = start; id !== null && !seen.has(id);) {
		seen.add(id);
		if (id === meta.rootUuid || id === meta.obsidxUuid) {
			reachesKnown = true;
			break;
		}
		const row = folders.get(id);
		if (row?.status === "EXISTS" && !row.unconfirmed) {
			id = row.parentUuid;
			continue;
		}
		const got = await getFolderOrGone(d, id, row);
		if (got === null || got === "refused") break;
		out.push(got);
		if (got.status !== "EXISTS") break;
		id = got.parentUuid;
	}
	return reachesKnown ? out : out.filter((f) => folders.has(f.uuid));
}

/**
 * getFolder with retries; a 404 on a known folder reads as DELETED, on an unknown one as nothing.
 * A response refused by the shape checks is "refused": it proves nothing, the row stays as it was.
 */
async function getFolderOrGone(
	d: IngestDeps,
	uuid: string,
	row: FolderRow | undefined,
): Promise<FolderMeta | null | "refused"> {
	try {
		return await withRetry(d.clock, () => d.remote.getFolder(uuid), READ_RETRY);
	} catch (e) {
		if (e instanceof InvalidResponseError) return "refused";
		if (!isNotFound(e)) throw e;
		return row ? folderMetaOf(uuid, row, "DELETED") : null;
	}
}

/** Resolves one unconfirmed folder row: getFolder, a 404 recorded as DELETED. */
async function readFolder(d: IngestDeps, folders: Map<string, FolderRow>, uuid: string, row: FolderRow): Promise<void> {
	const got = await getFolderOrGone(d, uuid, row);
	if (got !== null && got !== "refused") await d.kv.transact((tx) => storeFolder(tx, got, d.ctx, folders));
}

/**
 * Resolves every `unconfirmed` row by a direct read (§2 step 1): folders
 * first, then files with the getFolder of their uncertain ancestors.
 */
export async function resolveUnconfirmed(remote: SyncRemote, kv: KvStore, clock: Clock, ctx: CycleCtx): Promise<void> {
	const d: IngestDeps = { remote, kv, clock, ctx };
	const { meta, folders, files } = await kv.read(async (tx) => ({
		meta: await readMeta(tx),
		folders: new Map(await tx.getAll("folders")),
		files: (await tx.getAll("remote")).filter(([, row]) => row.unconfirmed),
	}));
	for (const [uuid, row] of [...folders]) {
		if (row.unconfirmed) await readFolder(d, folders, uuid, row);
	}
	for (const [uuid, row] of files) await readFile(d, meta, folders, uuid, row, true);
}

/**
 * Direct reads before planning (§2 "Renommage distant", "D*"): getFile of
 * the previous plan's `reread`, and of every pending delete whose first
 * proof is at least `proofDelayMs` old, with the getFolder of the ancestors of its
 * chain that are not EXISTS (a folder-level proof: getFolder of the folder
 * and its chain). Each read is an observation. Returns the uuids of the
 * pending deletes read this way (the planner's `directReads`).
 */
export async function rereadForPlan(
	remote: SyncRemote,
	kv: KvStore,
	clock: Clock,
	ctx: CycleCtx,
	uuids: readonly string[],
	pendingDeletes: Readonly<Record<string, PendingDelete>>,
	proofDelayMs: number,
): Promise<ReadonlySet<string>> {
	const d: IngestDeps = { remote, kv, clock, ctx };
	const now = clock.now();
	const ripe = Object.values(pendingDeletes).filter((p) => p.firstAt + proofDelayMs <= now);
	const matured = new Set(ripe.filter((p) => p.folder !== true).map((p) => p.uuid));
	const maturedFolders = new Set(ripe.filter((p) => p.folder === true).map((p) => p.uuid));
	const all = [...new Set([...uuids, ...matured])];
	if (all.length === 0 && maturedFolders.size === 0) return matured;
	const { meta, folders, rows } = await kv.read(async (tx) => ({
		meta: await readMeta(tx),
		folders: new Map(await tx.getAll("folders")),
		rows: new Map(await Promise.all(all.map(async (u) => [u, await tx.get("remote", u)] as const))),
	}));
	const read = new Set<string>();
	for (const uuid of maturedFolders) if (await readFolderProof(d, meta, folders, uuid)) read.add(uuid);
	for (const uuid of all) {
		if ((await readFile(d, meta, folders, uuid, rows.get(uuid), matured.has(uuid))) && matured.has(uuid))
			read.add(uuid);
	}
	// A refused response is no second read: its deletion keeps waiting.
	return read;
}

/**
 * Second read of a folder-level deletion proof (§2 "D*"): getFolder of the
 * folder itself, then of its chain where the stored rows prove nothing.
 */
async function readFolderProof(
	d: IngestDeps,
	meta: Meta,
	folders: Map<string, FolderRow>,
	uuid: string,
): Promise<boolean> {
	const got = await getFolderOrGone(d, uuid, folders.get(uuid));
	if (got === "refused") return false;
	if (!got) return true;
	const chain =
		got.status === "EXISTS" && got.parentUuid !== null ? await readChain(d, meta, folders, got.parentUuid) : [];
	await d.kv.transact(async (tx) => {
		for (const f of [got, ...chain]) await storeFolder(tx, f, d.ctx, folders);
	});
	return true;
}
