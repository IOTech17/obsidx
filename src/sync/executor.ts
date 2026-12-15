/**
 * Executor: runs one journaled op of the plan (§2 step 6) with the protocols
 * of §2 "Écritures locales sûres", §3 "Prise de chemin" and §5.
 *
 * Shape of every protocol (executor-plan §2):
 *  - **S**: one transaction moves the journal row to `started` before any I/O;
 *  - the I/O steps, each followed by a `patch` of the journal when its result
 *    cannot be read back from the world;
 *  - **C**: one transaction marks the op `done` and writes its `base`,
 *    `remote` (and `engineWrites`, `meta`) rows;
 *  - **A**: an abort drops the journal row; the path is replanned next cycle.
 *
 * Golden rule (§0): no `replace`, no permanent remote delete; an occupant is
 * never moved; `trash` only for our own temporaries, the archive purge and a
 * folder just listed empty; a local file is only replaced or trashed while it
 * still has the expected hash; a local folder is only removed empty (`rmdir`).
 *
 * Errors (executor-plan §3): a 409 on a user path aborts (or takes the
 * lost-race branch), a 404 aborts and marks the rows unconfirmed, a local IO
 * error aborts while nothing local changed, and an {@link OpAborted} aborts
 * while nothing remote changed. After a remote write they keep the op
 * `started` instead, so recovery resolves what the write left (a live
 * temporary must not outlive its journal row). Anything else (transient
 * write, 401) propagates: the op stays `started` and recovery (§4) finishes it.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { joinNameExt, splitNameExt } from "../internxt/names";
import type { ByteSource, FileMeta, FolderMeta } from "../internxt/types";
import { classify, OpAborted, withRetry } from "./errors";
import { DELETE_WINDOW_MS } from "./guards";
import { finish, type JournalPatch, markStarted, patch, type RandomBytes } from "./journal";
import { baseFromMeta, movedMeta, reliableStat, sameFile } from "./kv-rows";
import { caseGuard, freeConflictName, placeTemp, trashLocal, writeDisplaced, writeIndexed } from "./local-write";
import { mergeText } from "./merge";
import {
	ancestorsOf,
	baseNameOf,
	conflictPath,
	decodeTempName,
	isMarkdown,
	joinPath,
	nfc,
	parentOf,
	parseArchiveName,
	pathKey,
	tempName,
} from "./paths";
import { ensureArchiveMonth, ensureFolder, FreshFolders, relocateFolder, retryInPlace } from "./remote-folders";
import { FolderTree } from "./remote-index";
import { PARTIAL_DIR, sha256Hex } from "./scan";
import { hashLocal, localSource, noteCap, readCap, remoteSha, streams, uploadable } from "./stream";
import type {
	BaseRow,
	Clock,
	ConsumedProof,
	DeviceProfile,
	EditorHost,
	ExecSnapshot,
	FolderRetirement,
	JournalOp,
	KvStore,
	KvTx,
	LocalStat,
	Meta,
	PlanOp,
	RetireReason,
	SyncRemote,
	VaultFs,
} from "./types";

// ---------------------------------------------------------------- context

/** What the executor needs (executor-plan §1 `executor.ts`). */
export interface ExecCtx {
	remote: SyncRemote;
	fs: VaultFs;
	host: EditorHost;
	kv: KvStore;
	clock: Clock;
	device: DeviceProfile;
	/** The plan's input: base, remote snapshot, local scan, meta. */
	snapshot: ExecSnapshot;
	randomBytes: RandomBytes;
	/** Queues a follow-up op, journaled and run after the current plan (conflict → download). */
	enqueue(op: PlanOp): void;
	/** The matured deletion proof the op consumed (§2 "D*"): put back if it aborts before any change. */
	proof?: ConsumedProof;
	/**
	 * Folders the cycle created or adopted (§11): a 404 on a creation in one an earlier op wrote moments ago
	 * is retried too. Absent in recovery (§4): a recovered op never retries a creation (moves and renames
	 * retry under a re-read, see retryInPlace).
	 */
	fresh?: FreshFolders;
	/**
	 * A folder move committed onto a folded key that a row of another uuid holds, found only at its commit
	 * (§2 "Casse", "Dossiers"): `folder` is the move's target, `key` the contested key. Reported for the log.
	 */
	strangers?: (folder: string, key: string) => void;
	/**
	 * The server refused a remote folder move (409, §2 "Dossiers"): `uuid` onto `toPath`. The engine remembers
	 * it, and the next plan moves the folder's files one by one instead.
	 */
	refused?: (uuid: string, toPath: string) => void;
	/**
	 * The op aborts on the editor's unsaved text (v3.25, §2 étape 6): the plan's input does not show it and
	 * the user is typing, so the engine does not count this abort toward postponing the op.
	 */
	uncounted?: () => void;
	/**
	 * The op aborts on a blocker the plan's input does not show but that may last (v3.33): a 404 before any
	 * remote write (the next cycle checks the rows again), a local IO error before any local change (a locked
	 * or read-only file). The engine counts it toward the longer threshold `POSTPONE_AFTER_HIDDEN`.
	 */
	hidden?: () => void;
}

/**
 * - `done`: committed;
 * - `aborted`: journal row dropped, nothing committed, the path is replanned;
 * - `deferred`: retry later (the op stays `started`, or a transient read
 *   aborted it); the engine schedules a confirmation cycle.
 */
export type OpOutcome = "done" | "aborted" | "deferred";

/** One op being run: its latest journal row and what it already changed. */
export interface Run {
	readonly x: ExecCtx;
	op: JournalOp;
	/** A local file was renamed, written or trashed: a local IO error then keeps the op `started`. */
	localMutated: boolean;
	/** A remote write was attempted: errors then keep the op `started` for recovery. */
	remoteMutated: boolean;
	/**
	 * Folders this op, or an earlier one of the cycle, created or adopted: a 404 on a creation in one, moments
	 * later, is retried (§11).
	 */
	readonly fresh: FreshFolders;
}

type OpOf<K extends PlanOp["kind"]> = Extract<PlanOp, { kind: K }>;

/** Delay before a missing temporary may be concluded absent (§4). */
export const ABSENCE_DELAY_MS = 60_000;
/** Conflict names tried on 409 before giving up for this cycle (executor-plan §2 "Lost race"). */
const CONFLICT_NAME_TRIES = 5;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Starts a run on a journal row. */
export function newRun(x: ExecCtx, op: JournalOp): Run {
	return { x, op, localMutated: false, remoteMutated: false, fresh: x.fresh?.forOp() ?? new FreshFolders(x.clock) };
}

// ---------------------------------------------------------------- entry point

/**
 * Runs one `planned` op from S to C (or A). Errors that leave the op
 * `started` (transient write, 401, unknown) propagate to the engine.
 */
export async function execute(op: JournalOp, x: ExecCtx): Promise<OpOutcome> {
	const r = newRun(x, op);
	return guarded(r, async () => {
		await start(r);
		return runBody(r);
	});
}

/** Runs `body`, turning aborts and classified errors into outcomes (executor-plan §3). */
export async function guarded(r: Run, body: () => Promise<OpOutcome>): Promise<OpOutcome> {
	try {
		return await body();
	} catch (e) {
		return onError(r, e);
	}
}

async function onError(r: Run, e: unknown): Promise<OpOutcome> {
	// After a remote write, only recovery can tell what happened: keep the op started.
	if (e instanceof OpAborted) {
		if (r.remoteMutated) return "deferred";
		if (e.reason === "editor") r.x.uncounted?.();
		return abort(r);
	}
	const kind = classify(e);
	if (r.remoteMutated && (kind === "not-found" || kind === "name-conflict" || kind === "local-io")) return "deferred";
	if (kind === "not-found" || (kind === "local-io" && !r.localMutated)) r.x.hidden?.();
	if (kind === "not-found")
		return abort(r, async (tx) => {
			await markUnconfirmed(tx, opUuids(r.op.op));
			await markChainUnconfirmed(r, tx);
		});
	if (kind === "name-conflict") return abort(r);
	if (kind === "local-io") return r.localMutated ? "deferred" : abort(r);
	throw e;
}

/** The protocol of the op's kind, after S (also the recovery of the idempotent folder ops). */
export async function runBody(r: Run): Promise<OpOutcome> {
	const op = r.op.op;
	switch (op.kind) {
		case "upload":
			return runUpload(r, op);
		case "new-version":
			return runNewVersion(r, op);
		case "merge":
			return runMerge(r, op);
		case "conflict":
			return runConflict(r, op);
		case "download":
			return runDownload(r, op);
		case "retire":
			return runRetire(r, op);
		case "restore-retired":
			return runRestoreRetired(r, op);
		case "local-trash":
			return runLocalTrash(r, op);
		case "remote-move":
			return runRemoteMove(r, op);
		case "local-move":
			return runLocalMove(r, op);
		case "case-rename":
			return runCaseRename(r, op);
		case "purge-archive":
			return runPurge(r, op);
		case "remove-folder":
			return runRemoveFolder(r, op);
		case "create-folder":
			return runCreateFolder(r, op);
		case "adopt-folder":
			return commit(r, (tx) => putFolderRow(tx, r, op.path, op.uuid));
		case "forget-folder":
			return commit(r, (tx) => tx.delete("folderBase", folderKey(r, op.path)));
		case "move-folder":
			return runMoveFolder(r, op);
		case "adopt":
		case "forget":
			throw new Error(`${op.kind} is not journaled (single transaction, no I/O)`);
	}
}

// ---------------------------------------------------------------- journal transactions

/** S: `started`, with the base row and predecessor the op relies on. */
async function start(r: Run): Promise<void> {
	const op = r.op.op;
	const { snapshot } = r.x;
	const prevBase = "path" in op ? snapshot.base.get(op.path) : undefined;
	const predUuid = op.kind === "new-version" ? op.predecessorUuid : op.kind === "merge" ? op.theirsUuid : null;
	const pred = predUuid === null ? undefined : predOf(r, predUuid);
	const now = r.x.clock.now();
	r.op = await r.x.kv.transact((tx) => markStarted(tx, r.op, now, prevBase, pred));
}

/** Predecessor snapshot (§3): the planned remote row, else the base row of the path. */
function predOf(r: Run, uuid: string): { uuid: string; fileId: string | null } {
	const known = r.x.snapshot.remote.get(uuid)?.meta ?? [...r.x.snapshot.base.values()].find((b) => b.uuid === uuid);
	return { uuid, fileId: known ? known.fileId : null };
}

/** Patches the journal row (own transaction) and keeps the run in step. */
export async function save(r: Run, fields: JournalPatch): Promise<void> {
	r.op = await r.x.kv.transact((tx) => patchRow(tx, r.op.opId, fields));
}

/** {@link patch} of a row that must exist: a run's row only leaves the journal at its C or A. */
async function patchRow(tx: KvTx, opId: string, fields: JournalPatch): Promise<JournalOp> {
	const next = await patch(tx, opId, fields);
	if (!next) throw new Error(`journal row ${opId} vanished while its op was running`);
	return next;
}

/** C: `done` plus the op's rows, in one transaction. */
export async function commit(r: Run, rows: (tx: KvTx) => Promise<void>): Promise<"done"> {
	await r.x.kv.transact(async (tx) => {
		await rows(tx);
		await finish(tx, r.op.opId);
	});
	return "done";
}

/** A: drops the journal row (plus `extra` row changes) in one transaction. */
export async function abort(r: Run, extra?: (tx: KvTx) => Promise<void>): Promise<"aborted"> {
	await r.x.kv.transact(async (tx) => {
		if (extra) await extra(tx);
		await keepProof(tx, r);
		await tx.delete("journal", r.op.opId);
	});
	return "aborted";
}

/**
 * At an abort that changed nothing (no local change, no remote write attempted under `remoteMutated`, no
 * folder created or adopted), the matured proof the op consumed goes back to `pendingDeletes` (§2 "D*"):
 * the next cycle acts on it at once instead of waiting a new proof. It is the entry the plan would have
 * kept had it withheld the op, so it proves nothing more: the next plan still requires the same uuid
 * (and folder flag) under the same key, a direct read of it that cycle, and `proofDelayMs` since our last
 * write on the path. A key the plan recorded again is left as it is.
 */
async function keepProof(tx: KvTx, r: Run): Promise<void> {
	const proof = r.x.proof;
	if (!proof || r.localMutated || r.remoteMutated || r.fresh.added > 0) return;
	await putBackProofs(tx, [proof]);
}

/**
 * Puts consumed proofs back into `pendingDeletes` (§2 "D*"), for ops that changed nothing: an abort before
 * any change, or a planned op the cycle never ran. A key the plan recorded again, or put back already, is
 * left as it is (the first proof of a key wins).
 */
export async function putBackProofs(tx: KvTx, proofs: readonly ConsumedProof[]): Promise<void> {
	const meta = await tx.get("meta", "meta");
	if (!meta) return;
	const pending = new Map(Object.entries(meta.pendingDeletes));
	for (const p of proofs) if (!pending.has(p.key)) pending.set(p.key, p.entry);
	if (pending.size === Object.keys(meta.pendingDeletes).length) return;
	// fromEntries defines own properties, so even "__proto__" survives as a key.
	const pendingDeletes = Object.fromEntries(pending);
	await tx.put("meta", "meta", { ...meta, pendingDeletes });
}

/** Marks remote rows unconfirmed: the next cycle resolves them with getFile (§2 step 1). */
async function markUnconfirmed(tx: KvTx, uuids: readonly string[]): Promise<void> {
	for (const uuid of uuids) {
		const row = await tx.get("remote", uuid);
		if (row) await tx.put("remote", uuid, { ...row, unconfirmed: true });
	}
}

/**
 * Marks the stored folders of the op's remote target folder unconfirmed (a 404 there may be a folder
 * deleted for good, which no delta reports, V4): the next cycle resolves them with getFolder instead of
 * failing on one stale level per cycle.
 */
async function markChainUnconfirmed(r: Run, tx: KvTx): Promise<void> {
	// Ops that write into a remote vault folder resolved through the stored rows (`ensureFolder`).
	const op = r.op.op;
	let target: string;
	if (op.kind === "remote-move") target = op.toPath;
	else if (op.kind === "conflict") target = op.conflictPath;
	else if (op.kind === "upload" || op.kind === "new-version" || op.kind === "merge") target = op.path;
	else return;
	const rows = await tx.getAll("folders");
	const cs = caseSensitive(r);
	let parent = r.x.snapshot.meta.rootUuid;
	for (const seg of parentOf(target).split("/").filter(Boolean)) {
		const found = rows.find(
			([, f]) => f.parentUuid === parent && f.status === "EXISTS" && pathKey(f.name, cs) === pathKey(seg, cs),
		);
		if (!found) return;
		const [uuid, row] = found;
		if (!row.unconfirmed) await tx.put("folders", uuid, { ...row, unconfirmed: true });
		parent = uuid;
	}
}

/** Remote uuids an op relies on (`uuid`, `predecessorUuid`, `theirsUuid`). */
function opUuids(op: PlanOp): string[] {
	const fields: Partial<Record<string, unknown>> = op;
	return [fields.uuid, fields.predecessorUuid, fields.theirsUuid].filter((v): v is string => typeof v === "string");
}

/** Our own remote row after a write or move (the next delta overwrites it, executor-plan §1 `kv-rows`). */
export async function putRemote(tx: KvTx, meta: FileMeta, now: number): Promise<void> {
	await tx.put("remote", meta.uuid, { meta, firstSeenAt: now, observations: 1, unconfirmed: false });
}

/** Moves a base row (and its engineWrites row) to another key. */
async function moveBaseKey(tx: KvTx, from: string, to: string, change: Partial<BaseRow> = {}): Promise<void> {
	const row = await tx.get("base", from);
	if (row) {
		await tx.delete("base", from);
		await tx.put("base", to, { ...row, ...change });
	}
	const written = await tx.get("engineWrites", from);
	if (written) {
		await tx.delete("engineWrites", from);
		await tx.put("engineWrites", to, written);
	}
}

/** Records an executed deletion for the mass-delete guard (§6); entries out of the 24 h window are dropped. */
async function countDeletion(tx: KvTx, side: "local" | "remote", now: number): Promise<void> {
	const meta = await tx.get("meta", "meta");
	if (!meta) return;
	const recent = meta.deleteWindow.filter((e) => now - e.at < DELETE_WINDOW_MS);
	await tx.put("meta", "meta", { ...meta, deleteWindow: [...recent, { at: now, count: 1, side }] });
}

/** Indexes a version this device put into the archive under `path` (§2 "Versions précédentes"). */
async function indexRetirement(tx: KvTx, r: Run, uuid: string, path: string, reason: RetireReason): Promise<void> {
	await tx.put("retirements", uuid, { path, at: r.x.clock.now(), reason, device: r.x.device.name });
}

// ---------------------------------------------------------------- shared helpers

/** Exact remote file name (extension included). */
export function nameOf(meta: Pick<FileMeta, "plainName" | "type">): string {
	return joinNameExt(meta.plainName, meta.type);
}

/** Archive name `nom~<reason>~<opId>~<uuid8>~<sha8>.ext` (§1). */
export function archiveName(original: string, reason: RetireReason, opId: string, uuid8: string, sha: string): string {
	const [stem, ext] = splitNameExt(original);
	return joinNameExt(`${stem}~${reason}~${opId}~${uuid8}~${sha.slice(0, 8)}`, ext);
}

/** Whether `meta` was retired by op `opId` (its archive name carries the opId, §1). */
function archivedBy(meta: FileMeta, opId: string): boolean {
	return meta.status === "EXISTS" && parseArchiveName(nameOf(meta))?.opId === opId;
}

/** `meta` moved to `folderUuid` under `name`, as stored until the next delta. */
function movedTo(meta: FileMeta, folderUuid: string, name: string): FileMeta {
	const [plainName, type] = splitNameExt(name);
	return movedMeta(meta, folderUuid, plainName, type);
}

/** Idempotent remote read with retries (executor-plan §1 `errors.ts`). */
export function readRemote<T>(r: Run, fn: () => Promise<T>): Promise<T> {
	return withRetry(r.x.clock, fn, { tries: 3, idempotent: true });
}

/** Device case sensitivity (§2 "Casse"). */
export function caseSensitive(r: Run): boolean {
	return r.x.snapshot.meta.caseSensitive;
}

/** Folder uuid of a vault folder path, created on demand (§2 "Dossiers implicites"). */
function folderFor(r: Run, path: string): Promise<string> {
	const { snapshot } = r.x;
	const { rootUuid } = snapshot.meta;
	return ensureFolder(r.x.remote, r.x.kv, snapshot.folders, rootUuid, parentOf(path), caseSensitive(r), r.fresh);
}

/** Archive folder of the current month (§1). */
function archiveFolder(r: Run): Promise<string> {
	const { snapshot } = r.x;
	return ensureArchiveMonth(r.x.remote, r.x.kv, snapshot.folders, snapshot.meta.obsidxUuid, r.x.clock, r.fresh);
}

/**
 * `uploadNew` into `folder`. On a 404 while `folder` is fresh (§11), only the file-entry creation is sent
 * again: same fileId, the bytes are neither uploaded nor read again (a stream included).
 */
function uploadInto(
	r: Run,
	folder: string,
	name: string,
	data: Uint8Array | ByteSource,
	mtime: number,
): Promise<FileMeta> {
	return r.x.remote.uploadNew(folder, name, data, new Date(mtime), (create) => r.fresh.retry(folder, create));
}

/** A direct read finds file `was` still EXISTS in its folder, under its name, with its content (§11). */
async function fileInPlace(r: Run, was: FileMeta): Promise<boolean> {
	const cur = await r.x.remote.getFile(was.uuid);
	return (
		cur.status === "EXISTS" &&
		cur.folderUuid === was.folderUuid &&
		nameOf(cur) === nameOf(was) &&
		cur.fileId === was.fileId
	);
}

/** A direct read finds folder `uuid` EXISTS (the destination of a move, §11). */
async function folderExists(r: Run, uuid: string): Promise<boolean> {
	return (await r.x.remote.getFolder(uuid)).status === "EXISTS";
}

/**
 * `moveFile` of `was` into `folder`. A 404 (§11: the file or the folder may be new to a lagging replica,
 * whoever wrote it) is retried only while a direct read finds the file still as `was` (EXISTS, same folder,
 * same name, same content) and `folder` EXISTS. Otherwise it is the file that is gone, or another device
 * renamed or edited it meanwhile, and a rename wins over a deletion (§2).
 */
function moveFileInto(r: Run, was: FileMeta, folder: string, name?: string): Promise<void> {
	return retryInPlace(
		r.x.clock,
		() => r.x.remote.moveFile(was.uuid, folder, name),
		async () => (await fileInPlace(r, was)) && (await folderExists(r, folder)),
	);
}

/** `renameFile` of `was` in its folder; a 404 is retried only while `was` is still in place (§11). */
function renameFileInPlace(r: Run, was: FileMeta, name: string): Promise<void> {
	return retryInPlace(
		r.x.clock,
		() => r.x.remote.renameFile(was.uuid, name),
		() => fileInPlace(r, was),
	);
}

/** Number of scanned local paths per case-folded key, built once per plan input. */
const foldedCounts = new WeakMap<ExecSnapshot, Map<string, number>>();

/** Whether a scanned local path other than `path` has its case-folded key (§2 "Casse"). */
function hasCaseVariant(snapshot: ExecSnapshot, path: string): boolean {
	let counts = foldedCounts.get(snapshot);
	if (!counts) {
		counts = new Map();
		for (const p of snapshot.local.keys()) {
			const key = pathKey(p, false);
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		foldedCounts.set(snapshot, counts);
	}
	return (counts.get(pathKey(path, false)) ?? 0) > (snapshot.local.has(path) ? 1 : 0);
}

/** Case guard before a destructive local operation (§2 "Casse"). */
async function requireCaseGuard(r: Run, path: string): Promise<void> {
	const { snapshot } = r.x;
	const ok = await caseGuard(r.x.fs, path, caseSensitive(r), () => hasCaseVariant(snapshot, path));
	if (!ok) throw new OpAborted("case-guard");
}

/**
 * Local content of a file as read for an op. A file on the streaming paths
 * (`streams()`, chunked-plan §3) is not read whole to be hashed: `bytes` is
 * null and `source` reads it in chunks for an upload (one body below 100 MiB,
 * parts from 100 MiB on; only `uploadable` files are ever uploaded), its `seal`
 * checking `sha` and the stat again before the upload is finished; otherwise
 * `source` is null.
 */
export type LocalContent = LocalData & ({ bytes: Uint8Array; source: null } | { bytes: null; source: ByteSource });

interface LocalData {
	/** Exact text read by the editor host (indexed `.md` only), the `s0` of §2 2a. */
	text: string | null;
	sha: string;
	/** mtime of the stat taken before the read. */
	mtime: number;
	/** The stat, when it did not change across the read (§2 "mtime"), else null. */
	stat: LocalStat | null;
}

function sameStat(a: LocalStat | null, b: LocalStat | null): boolean {
	return a !== null && b !== null && a.kind === b.kind && a.mtime === b.mtime && a.size === b.size;
}

/** Whether `path` is written through `vault.process` (2a) rather than set aside (2b). */
function viaEditor(r: Run, path: string): boolean {
	return isMarkdown(path) && r.x.host.isIndexed(path);
}

/**
 * Reads a local file; null when absent. For an indexed note the editor's text
 * is read too and must decode the same bytes, else the read raced a write.
 */
export async function readLocal(r: Run, path: string): Promise<LocalContent | null> {
	const { fs, host, device } = r.x;
	const before = await fs.stat(path);
	if (before?.kind !== "file") return null;
	if (streams(device, path, before.size)) {
		const sha = await hashLocal(fs, device, path, before.size);
		const after = await fs.stat(path);
		const stat = sameStat(before, after) ? after : null;
		const source = localSource(fs, path, before, sha);
		return { bytes: null, source, text: null, sha, mtime: before.mtime, stat };
	}
	// Above this device's read cap with no streaming path (it grew since the plan, or a whole-file profile):
	// never read whole, the Android bridge would run out of memory (§7). The op aborts; the next scan skips
	// the file and the plan reports it (`too-large`).
	if (before.size > readCap(device, path)) throw new OpAborted("hash-mismatch");
	const bytes = await fs.read(path);
	let text: string | null = null;
	if (viaEditor(r, path)) {
		text = await host.readNote(path);
		if (text !== dec.decode(bytes)) throw new OpAborted("editor");
	}
	const after = await fs.stat(path);
	const stat = sameStat(before, after) ? after : null;
	return { bytes, source: null, text, sha: sha256Hex(bytes), mtime: before.mtime, stat };
}

/** What an upload sends: the bytes in memory, else the chunked source. */
function content(local: LocalContent): Uint8Array | ByteSource {
	return local.source ?? local.bytes;
}

/** The bytes of a note (notes are never streamed, chunked-plan §5). */
export function bytesOf(local: LocalContent): Uint8Array {
	if (!local.bytes) throw new Error("a note was read as a stream");
	return local.bytes;
}

/** Size of the content read for an op. */
function sizeOf(local: LocalContent): number {
	return local.source ? local.source.size : local.bytes.byteLength;
}

/**
 * Upload cap (§7) enforced where the upload runs, before anything is read
 * whole: the planner checked an earlier size, and a file that grew since
 * would be read and sent as one body (the Android OOM the cap prevents). The
 * op aborts; the next cycle re-plans it (`too-large-upload`).
 */
function requireUploadable(r: Run, path: string, size: number): void {
	if (!uploadable(r.x.device, path, size)) throw new OpAborted("hash-mismatch");
}

/** Shared preamble: case guard, read, hash must equal `expected` (executor-plan §2). */
async function readExpected(r: Run, path: string, expected: string): Promise<LocalContent> {
	await requireCaseGuard(r, path);
	const local = await readLocal(r, path);
	if (local?.sha !== expected) throw new OpAborted("hash-mismatch");
	return local;
}

/**
 * Preamble of an upload of `path` expected at `expected`. A streaming file is
 * not hashed up front: the upload reads it once and its source's `seal`
 * rejects with `OpAborted("hash-mismatch")` before anything is registered
 * when the bytes or the stat differ (chunked-plan §5), so `stat` may be the
 * one taken now. Other files: {@link readExpected}.
 */
async function openExpected(r: Run, path: string, expected: string): Promise<LocalContent> {
	const { fs, device } = r.x;
	await requireCaseGuard(r, path);
	const before = await fs.stat(path);
	if (before?.kind === "file") requireUploadable(r, path, before.size);
	if (before?.kind !== "file" || !streams(device, path, before.size)) return readExpected(r, path, expected);
	const source = localSource(fs, path, before, expected);
	return { bytes: null, source, text: null, sha: expected, mtime: before.mtime, stat: before };
}

/** Renames a local file (`app.vault.rename` for an indexed one, so open views follow). */
export async function renameLocal(r: Run, from: string, to: string): Promise<void> {
	const { fs, host } = r.x;
	if (await fs.exists(to)) throw new OpAborted("stale");
	await localParent(r, to);
	r.localMutated = true;
	if (host.isIndexed(from)) await host.renameIndexed(from, to);
	else await fs.rename(from, to);
}

/**
 * Creates the local parent folder of `to` when absent. A file in its place (one still on its way out, or
 * becoming that folder) ends the op before any change: the next plan sees it again (§2 "Fichier ↔ dossier").
 */
async function localParent(r: Run, to: string): Promise<void> {
	const { fs } = r.x;
	const dir = parentOf(to);
	if (dir === "") return;
	const st = await fs.stat(dir);
	if (st === null) await fs.mkdir(dir);
	else if (st.kind !== "folder") throw new OpAborted("stale");
}

/** A free conflict name for `path` (§2 "Conflit"), stamped with the op's creation time. */
export function conflictNameFor(r: Run, path: string): Promise<string> {
	return freeConflictName(r.x.fs, r.x.snapshot, path, r.x.device, r.op.createdAt);
}

/** Next conflict name after `tried` ones, skipping names taken locally. */
async function nextConflictName(r: Run, path: string, tried: Set<string>): Promise<string> {
	for (;;) {
		const c = conflictPath(path, r.x.device.name, r.op.createdAt, (p) => tried.has(pathKey(p, caseSensitive(r))));
		if (!(await r.x.fs.exists(c))) return c;
		tried.add(pathKey(c, caseSensitive(r)));
	}
}

/**
 * Renames a remote file of `path`'s folder to a free conflict name (a path
 * claim); on 409 the next suffix is tried. Returns the name taken, recorded
 * in `chosenPath`.
 */
async function claimConflictName(r: Run, temp: FileMeta, path: string): Promise<string> {
	const tried = new Set<string>();
	let c = r.op.chosenPath ?? (await conflictNameFor(r, path));
	for (let i = 0; ; i++) {
		await save(r, { chosenPath: c });
		try {
			await renameFileInPlace(r, temp, baseNameOf(c));
			return c;
		} catch (e) {
			if (classify(e) !== "name-conflict" || i + 1 >= CONFLICT_NAME_TRIES) throw e;
		}
		tried.add(pathKey(c, caseSensitive(r)));
		c = await nextConflictName(r, path, tried);
	}
}

/** Remote metadata of a planned uuid: the snapshot row, else a direct read. */
async function plannedMeta(r: Run, uuid: string): Promise<FileMeta> {
	return r.x.snapshot.remote.get(uuid)?.meta ?? (await readRemote(r, () => r.x.remote.getFile(uuid)));
}

/** Size of the content `fileId`, from any known row (executor-plan §2 merge step 3). */
function knownSize(r: Run, fileId: string): number | undefined {
	for (const row of r.x.snapshot.remote.values()) if (row.meta.fileId === fileId) return row.meta.size;
	for (const row of r.x.snapshot.base.values()) if (row.fileId === fileId) return row.size;
	return undefined;
}

/** Remote path of a file from the kv folder tree, or null when it is not under the root. */
export async function remotePathOf(r: Run, meta: FileMeta): Promise<string | null> {
	const folders = new Map(await r.x.kv.read((tx) => tx.getAll("folders")));
	const { rootUuid, obsidxUuid } = r.x.snapshot.meta;
	const loc = new FolderTree(folders, rootUuid, obsidxUuid).locate(meta.folderUuid);
	return loc.kind === "root" && meta.status === "EXISTS" ? joinPath(loc.path, nameOf(meta).normalize("NFC")) : null;
}

/** Whether two vault paths name the same file on this device. */
export function samePath(r: Run, a: string, b: string): boolean {
	return pathKey(a, caseSensitive(r)) === pathKey(b, caseSensitive(r));
}

// ---------------------------------------------------------------- upload

/** N,∅ and M,D*: direct upload to `path`, a path claim (§3); 409 → A, N,N next cycle. */
async function runUpload(r: Run, op: OpOf<"upload">): Promise<OpOutcome> {
	const local = await openExpected(r, op.path, op.expectedSha);
	const folder = await folderFor(r, op.path);
	let meta: FileMeta;
	try {
		meta = await uploadInto(r, folder, baseNameOf(op.path), content(local), local.mtime);
	} catch (e) {
		if (classify(e) === "name-conflict") return abort(r);
		throw e;
	}
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.put("base", op.path, baseFromMeta(meta, local.sha, reliableStat(local.stat, now)));
		await putRemote(tx, meta, now);
	});
}

// ---------------------------------------------------------------- new version (§3)

/** What a new version claims: the temporary holding the bytes, and its predecessor. */
export interface VersionClaim {
	path: string;
	/** Folder of `path`. */
	folder: string;
	/** The uploaded temporary. */
	temp: FileMeta;
	pred: { uuid: string; fileId: string | null };
	/** Hash of the temporary's bytes. */
	sha: string;
}

/**
 * Outcome of the claim steps 4–6. Not claimed: a lost race, or `stale` when
 * `pred` is gone (404 on its read or its retirement), so nothing holds the path.
 */
export type ClaimResult =
	{ claimed: true; meta: FileMeta; predMeta: FileMeta | null } | { claimed: false; stale: boolean };

/** M,=: temporary, re-verify, retire u0 `~e~`, claim `path` (§3). */
async function runNewVersion(r: Run, op: OpOf<"new-version">): Promise<OpOutcome> {
	const local = await openExpected(r, op.path, op.expectedSha);
	const folder = await folderFor(r, op.path);
	const pred = predOf(r, op.predecessorUuid);
	const temp = await uploadTemp(r, folder, pred.uuid, op.path, content(local), local.mtime, local.sha);
	return finishNewVersion(r, { path: op.path, folder, temp, pred, sha: local.sha }, local.stat);
}

/** Steps 4–7 of a new version once its temporary exists (also the recovery entry point). */
export async function finishNewVersion(r: Run, c: VersionClaim, stat: LocalStat | null): Promise<OpOutcome> {
	const res = await claimVersion(r, c);
	if (res.claimed) return commitNewVersion(r, c, res.meta, res.predMeta, stat);
	if (res.stale) {
		await dropTemp(r, c);
		return abort(r, (tx) => markUnconfirmed(tx, [c.pred.uuid]));
	}
	return lostRace(r, c);
}

/** Step 7, C: `base[path]` = the claimed temporary; our remote rows until the next delta. */
export async function commitNewVersion(
	r: Run,
	c: VersionClaim,
	meta: FileMeta,
	predMeta: FileMeta | null,
	stat: LocalStat | null,
): Promise<OpOutcome> {
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.put("base", c.path, baseFromMeta(meta, c.sha, reliableStat(stat, now)));
		await putRemote(tx, meta, now);
		if (predMeta) await putRemote(tx, predMeta, now);
		// Claimed: `pred` is in the archive, retired by this op or found there (§3 step 3).
		await indexRetirement(tx, r, c.pred.uuid, c.path, "e");
	});
}

/**
 * Uploads the temporary `.obsidx-tmp-<opId>-<pred8>-<name>` next to `path`;
 * a 409 on that name means our earlier upload landed: adopt it (§3 step 1).
 * An {@link OpAborted} from a streamed source's `seal` (the file changed while
 * it was read) left nothing registered, so the op may simply abort.
 */
async function uploadTemp(
	r: Run,
	folder: string,
	predUuid: string | null,
	path: string,
	data: Uint8Array | ByteSource,
	mtime: number,
	sha: string,
): Promise<FileMeta> {
	const name = tempName(r.op.opId, predUuid, baseNameOf(path));
	// Recovery lists this folder by uuid: its path may change before the result is noted (§4).
	await save(r, { tempFolder: folder });
	const mutatedBefore = r.remoteMutated;
	r.remoteMutated = true;
	let temp: FileMeta;
	try {
		temp = await uploadInto(r, folder, name, data, mtime);
	} catch (e) {
		if (e instanceof OpAborted) r.remoteMutated = mutatedBefore;
		if (classify(e) !== "name-conflict") throw e;
		const listing = await readRemote(r, () => r.x.remote.list(folder));
		const found = listing.files.find((f) => nameOf(f) === name);
		if (!found) throw e;
		temp = found;
	}
	await save(r, { result: { uuid: temp.uuid, fileId: temp.fileId, sha256: sha } });
	return temp;
}

/**
 * Steps 2–4 of §3: re-verify `pred` (EXISTS, at `path`, planned content),
 * retire it `~e~`, rename the temporary onto `path`. A failed check or a 409
 * on the claim is a lost race; a 404 on `pred` is stale. `pred` already
 * archived `~e~` from `path` skips to the claim (recovery): the link is the
 * uuid, not the opId, which a late second retirement may have changed (§3 step 3).
 */
export async function claimVersion(r: Run, c: VersionClaim): Promise<ClaimResult> {
	const { remote } = r.x;
	const name = baseNameOf(c.path);
	let cur: FileMeta;
	try {
		cur = await readRemote(r, () => remote.getFile(c.pred.uuid));
	} catch (e) {
		if (classify(e) === "not-found") return { claimed: false, stale: true };
		throw e;
	}
	let predMeta: FileMeta | null = null;
	// On a case-insensitive device `pred` may hold the path under another case: the claim
	// keeps the server's name, which wins (§2 "Casse"); the local case follows next cycle.
	let claimName = name;
	const retired = retiredFrom(r, cur, c, name);
	if (retired !== null) {
		// The archive name keeps the name `pred` had.
		claimName = retired;
	} else {
		const atPath = cur.status === "EXISTS" && cur.folderUuid === c.folder && samePath(r, nameOf(cur), name);
		if (!atPath || cur.fileId !== c.pred.fileId) return { claimed: false, stale: false };
		claimName = nameOf(cur);
		const archive = await archiveFolder(r);
		const sha = r.op.prevBase?.sha256 ?? "";
		const archived = archiveName(claimName, "e", r.op.opId, c.pred.uuid.slice(0, 8), sha);
		try {
			await moveFileInto(r, cur, archive, archived);
		} catch (e) {
			const kind = classify(e);
			// The archive name holds our opId: a 409 means it is already retired.
			if (kind === "not-found") return { claimed: false, stale: true };
			if (kind !== "name-conflict") throw e;
		}
		predMeta = movedTo(cur, archive, archived);
	}
	try {
		await renameFileInPlace(r, c.temp, claimName);
	} catch (e) {
		if (classify(e) === "name-conflict") return { claimed: false, stale: false };
		throw e;
	}
	return { claimed: true, meta: movedTo(c.temp, c.folder, claimName), predMeta };
}

/**
 * The name `pred` had at `path` when it is archived `~e~` from it (by this
 * op or, after a late read, another one), else null. Its content must still
 * be the planned one when the snapshot knew it.
 */
function retiredFrom(r: Run, cur: FileMeta, c: VersionClaim, name: string): string | null {
	if (cur.status !== "EXISTS" || (c.pred.fileId !== null && cur.fileId !== c.pred.fileId)) return null;
	const parsed = parseArchiveName(nameOf(cur));
	if (parsed?.reason !== "e" || !samePath(r, parsed.original, name)) return null;
	return parsed.original;
}

/**
 * Lost race of a new version (§3 "Échec de l'étape 2 ou 409 à l'étape 4").
 * Mergeable note: the temporary is trashed while the local file still has
 * its bytes, else it gets a conflict name; then A (next cycle merges).
 * Other files: the temporary claims a conflict name `c`, the local file is
 * renamed to `c` and its base row follows (no second copy, I4).
 */
async function lostRace(r: Run, c: VersionClaim): Promise<OpOutcome> {
	if (isMarkdown(c.path) && c.temp.size <= noteCap(r.x.device)) {
		await dropTemp(r, c);
		return abort(r);
	}
	const target = await claimConflictName(r, c.temp, c.path);
	return finishLostRaceCopy(r, c, target);
}

/**
 * Disposes of an unclaimed temporary before A: trashed while the local file
 * still has its bytes, else kept under a conflict name (§3 "Échec de l'étape 2").
 */
async function dropTemp(r: Run, c: VersionClaim): Promise<void> {
	// A size other than the temporary's is other bytes: not read (it may be above the read cap).
	const st = await r.x.fs.stat(c.path);
	const now = st?.kind === "file" && st.size === c.temp.size ? await readLocal(r, c.path) : null;
	if (now?.sha === c.sha) await r.x.remote.trash([{ uuid: c.temp.uuid, type: "file" }]);
	else await claimConflictName(r, c.temp, c.path);
}

/** Lost race, other files: local rename `path → c`, then C with `base[c]` (also a recovery entry point). */
export async function finishLostRaceCopy(r: Run, c: VersionClaim, target: string): Promise<OpOutcome> {
	const { fs } = r.x;
	let renamed = false;
	if (!(await fs.exists(target)) && (await fs.exists(c.path))) {
		await renameLocal(r, c.path, target);
		renamed = true;
	} else {
		renamed = await fs.exists(target);
	}
	const meta = movedTo(c.temp, c.folder, baseNameOf(target));
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.delete("base", c.path);
		await tx.delete("engineWrites", c.path);
		// No stat: the next scan hashes `c` (the user may have typed since the upload).
		if (renamed) await tx.put("base", target, baseFromMeta(meta, c.sha));
		await putRemote(tx, meta, now);
	});
}

// ---------------------------------------------------------------- merge (§5)

/** M,M on an eligible note: diff3 against the base, new version with pred = theirs. */
async function runMerge(r: Run, op: OpOf<"merge">): Promise<OpOutcome> {
	const { host, remote } = r.x;
	await host.flushOpenViews(op.path);
	const local = await readExpected(r, op.path, op.oursSha);
	const s0 = local.text ?? dec.decode(bytesOf(local));
	const base = await fetchMergeBase(r, op);
	if (base === "transient") {
		await abort(r);
		return "deferred";
	}
	if (base === "definitive") return convertToConflict(r, op.path, op.theirsUuid, op.oursSha);
	const theirsMeta = await plannedMeta(r, op.theirsUuid);
	const theirs = dec.decode(await readRemote(r, () => remote.download(theirsMeta)));
	const merged = mergeText(base.text, s0, theirs);
	if (!merged.clean) return convertToConflict(r, op.path, op.theirsUuid, op.oursSha);
	if (merged.text === theirs) {
		return convert(r, { kind: "download", path: op.path, uuid: op.theirsUuid, expectedSha: op.oursSha });
	}
	await uploadOursToArchive(r, op.path, local);
	const bytes = enc.encode(merged.text);
	const sha = sha256Hex(bytes);
	const folder = await folderFor(r, op.path);
	const pred = { uuid: op.theirsUuid, fileId: theirsMeta.fileId };
	const temp = await uploadTemp(r, folder, pred.uuid, op.path, bytes, local.mtime, sha);
	return finishMerge(r, { path: op.path, folder, temp, pred, sha }, s0, merged.text);
}

/** Claim then local write of a merge (also the recovery entry point). */
async function finishMerge(r: Run, c: VersionClaim, s0: string, merged: string): Promise<OpOutcome> {
	const res = await claimVersion(r, c);
	if (!res.claimed) return dropMergeTemp(r, c, res.stale);
	return writeMerged(r, c.path, s0, merged, res.meta, res.predMeta);
}

/**
 * Unclaimed merge (§5 "Course pendant l'envoi"): no copy, the temporary is
 * trashed (the local version is in the archive) and the next cycle re-merges
 * against the new R; a stale `theirs` row is resolved first.
 */
export async function dropMergeTemp(r: Run, c: VersionClaim, stale: boolean): Promise<OpOutcome> {
	await r.x.remote.trash([{ uuid: c.temp.uuid, type: "file" }]);
	return abort(r, stale ? (tx) => markUnconfirmed(tx, [c.pred.uuid]) : undefined);
}

/**
 * Step 8–9: 2a write of the merged text (expected = `s0`), then C. An aborted
 * write commits too: engineWrites makes the next cycle merge the keystrokes.
 */
export async function writeMerged(
	r: Run,
	path: string,
	s0: string,
	merged: string,
	meta: FileMeta,
	predMeta: FileMeta | null,
): Promise<OpOutcome> {
	const { fs, host } = r.x;
	const bytes = enc.encode(merged);
	const mtime = Date.parse(meta.modificationTime);
	r.localMutated = true;
	if (host.isIndexed(path)) await writeIndexed(host, path, s0, merged, mtime);
	else
		await writeDisplaced(fs, r.x.device, path, bytes, sha256Hex(enc.encode(s0)), r.op.opId, mtime, () =>
			conflictNameFor(r, path),
		);
	return commitMerge(r, path, meta, predMeta);
}

/** C of a merge: `base[path]` = merged version, engineWrites from the pre-merge local version. */
export async function commitMerge(r: Run, path: string, meta: FileMeta, predMeta: FileMeta | null): Promise<OpOutcome> {
	const sha = r.op.result?.sha256 ?? "";
	const ours = r.op.ours;
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.put("base", path, baseFromMeta(meta, sha, undefined, true));
		await putRemote(tx, meta, now);
		if (predMeta) await putRemote(tx, predMeta, now);
		const pred = r.op.pred;
		if (pred) await indexRetirement(tx, r, pred.uuid, path, "e");
		if (ours) {
			await indexRetirement(tx, r, ours.uuid, path, "e");
			await tx.put("engineWrites", path, {
				prevBase: { fileId: ours.fileId, sha256: ours.sha256 },
				written: { fileId: meta.fileId, sha256: sha },
				at: now,
			});
		}
	});
}

/** Base text by fileId (§5 "Récupération de la base"). */
async function fetchMergeBase(r: Run, op: OpOf<"merge">): Promise<{ text: string } | "definitive" | "transient"> {
	// A null fileId is an empty file: nothing to fetch.
	if (op.baseFileId === null) return { text: "" };
	const fileId = op.baseFileId;
	const size = knownSize(r, fileId);
	if (size === undefined) return "definitive";
	try {
		return { text: dec.decode(await readRemote(r, () => r.x.remote.download({ fileId, size }))) };
	} catch (e) {
		const kind = classify(e);
		if (kind === "not-found") return "definitive";
		if (kind === "transient") return "transient";
		throw e;
	}
}

/**
 * Uploads the pre-merge local version into the archive as
 * `name~e~<opId>~new~<sha8>` (executor-plan PLAN DECISION, I1); a 409 means
 * it is already there.
 */
async function uploadOursToArchive(r: Run, path: string, local: LocalContent): Promise<void> {
	const { remote } = r.x;
	requireUploadable(r, path, sizeOf(local));
	const archive = await archiveFolder(r);
	const name = archiveName(baseNameOf(path), "e", r.op.opId, "new", local.sha);
	r.remoteMutated = true;
	let meta: FileMeta | undefined;
	try {
		meta = await uploadInto(r, archive, name, content(local), local.mtime);
	} catch (e) {
		if (classify(e) !== "name-conflict") throw e;
		meta = (await readRemote(r, () => remote.list(archive))).files.find((f) => nameOf(f) === name);
		if (!meta) throw e;
	}
	await save(r, { step: "uploaded-ours", ours: { uuid: meta.uuid, fileId: meta.fileId, sha256: local.sha } });
	r.remoteMutated = false;
}

/** Replaces the op under the same opId (merge → conflict or download) and runs it. */
async function convert(r: Run, next: PlanOp): Promise<OpOutcome> {
	await save(r, { op: next });
	return runBody(r);
}

/** Converts to a classic conflict under the same opId (§5 "Échec définitif", overlap, N,N differ). */
async function convertToConflict(r: Run, path: string, theirsUuid: string, oursSha: string): Promise<OpOutcome> {
	const conflictPathHint = await conflictNameFor(r, path);
	return convert(r, { kind: "conflict", path, conflictPath: conflictPathHint, theirsUuid, oursSha });
}

// ---------------------------------------------------------------- conflict (§2 "Conflit")

/** Keep both: rename local to `c`, upload it under `c`, then download theirs to `path`. */
async function runConflict(r: Run, op: OpOf<"conflict">): Promise<OpOutcome> {
	const local = await readExpected(r, op.path, op.oursSha);
	requireUploadable(r, op.path, sizeOf(local));
	const c = await pickConflictPath(r, op);
	await save(r, { chosenPath: c });
	await renameLocal(r, op.path, c);
	await markRenamedLocal(r, op.path);
	return uploadConflictCopy(r, op, c);
}

/** The planned conflict name if still free on both sides, else a fresh one. */
async function pickConflictPath(r: Run, op: OpOf<"conflict">): Promise<string> {
	const hint = op.conflictPath;
	const remoteTaken = [...r.x.snapshot.remote.values()].some(
		(row) => row.meta.status === "EXISTS" && samePath(r, nameOf(row.meta), baseNameOf(hint)),
	);
	if (!remoteTaken && !(await r.x.fs.exists(hint))) return hint;
	return conflictNameFor(r, op.path);
}

/** Step 5: `base[path]` goes with the rename, so no later D,= can retire theirs. */
export async function markRenamedLocal(r: Run, path: string): Promise<void> {
	r.op = await r.x.kv.transact(async (tx) => {
		await tx.delete("base", path);
		return patchRow(tx, r.op.opId, { step: "renamed-local" });
	});
}

/** Steps 6–7: upload the copy at `c` (a path claim; 409 → A), C, then queue the download of theirs. */
export async function uploadConflictCopy(r: Run, op: OpOf<"conflict">, c: string): Promise<OpOutcome> {
	// Above the upload cap (it grew since the plan or the rename): A, checked before it is read; `c` stays
	// local and the next cycle re-plans it (`too-large-upload`).
	const st = await r.x.fs.stat(c);
	if (st?.kind === "file" && !uploadable(r.x.device, c, st.size)) return abort(r);
	const local = await readLocal(r, c);
	if (!local) return abort(r);
	const folder = await folderFor(r, c);
	let meta: FileMeta;
	try {
		meta = await uploadInto(r, folder, baseNameOf(c), content(local), local.mtime);
	} catch (e) {
		if (classify(e) === "name-conflict") return abort(r);
		throw e;
	}
	const now = r.x.clock.now();
	await commit(r, async (tx) => {
		await tx.put("base", c, baseFromMeta(meta, local.sha, reliableStat(local.stat, now)));
		await putRemote(tx, meta, now);
	});
	if (op.theirsUuid !== null)
		r.x.enqueue({ kind: "download", path: op.path, uuid: op.theirsUuid, expectedSha: null });
	return "done";
}

// ---------------------------------------------------------------- download (§2 2a/2b)

/**
 * ∅,N / =,M / D,M / N,N compare: download, then a safe local write. A local
 * version to replace is checked first and only its editor text kept, so a
 * single file is in memory at a time (§7); the safe write re-checks it. A
 * file on the streaming paths is never held whole ({@link downloadChunked}).
 */
async function runDownload(r: Run, op: OpOf<"download">): Promise<OpOutcome> {
	const { fs, host, remote, device } = r.x;
	const meta = await plannedMeta(r, op.uuid);
	let s0: string | null = null;
	if (op.expectedSha !== null && op.compareOnly !== true) {
		await host.flushOpenViews(op.path);
		s0 = (await readExpected(r, op.path, op.expectedSha)).text;
	}
	if (op.compareOnly === true) {
		const sha = await readRemote(r, () => remoteSha(remote, device, meta));
		await save(r, { result: { uuid: meta.uuid, fileId: meta.fileId, sha256: sha } });
		return compareAndAdopt(r, op, meta, sha);
	}
	if (streams(device, op.path, meta.size)) return downloadChunked(r, op, meta);
	const bytes = await readRemote(r, () => remote.download(meta));
	const sha = sha256Hex(bytes);
	await save(r, { result: { uuid: meta.uuid, fileId: meta.fileId, sha256: sha } });
	const mtime = writeMtime(r, op, meta);
	if (op.expectedSha === null) {
		await requireAbsent(r, op.path);
		r.localMutated = true;
		const w = await writeDisplaced(fs, device, op.path, bytes, null, r.op.opId, mtime, () =>
			conflictNameFor(r, op.path),
		);
		if (w.status === "aborted") return abort(r);
		return commitDownload(r, op, meta, sha, w.stat ?? null, false);
	}
	r.localMutated = true;
	if (s0 !== null) {
		const text = dec.decode(bytes);
		if (sha256Hex(enc.encode(text)) === sha) {
			if ((await writeIndexed(host, op.path, s0, text, mtime)) === "aborted") {
				// The editor's text changed since it was read: not an input of the plan.
				r.x.uncounted?.();
				return abort(r);
			}
			return commitDownload(r, op, meta, sha, null, true);
		}
	}
	const w = await writeDisplaced(fs, device, op.path, bytes, op.expectedSha, r.op.opId, mtime, () =>
		conflictNameFor(r, op.path),
	);
	if (w.status === "aborted") return abort(r);
	return commitDownload(r, op, meta, sha, w.stat ?? null, false);
}

/**
 * mtime requested for a downloaded file: the remote one, or now for a restored version, a change made here
 * (§2 "Versions précédentes").
 */
function writeMtime(r: Run, op: OpOf<"download">, meta: FileMeta): number {
	return op.restore === true ? r.x.clock.now() : Date.parse(meta.modificationTime);
}

/** A download to an absent path: still absent (else stale), its folder created. */
async function requireAbsent(r: Run, path: string): Promise<void> {
	const { fs } = r.x;
	if (await fs.exists(path)) throw new OpAborted("stale");
	const dir = parentOf(path);
	if (dir !== "" && !(await fs.exists(dir))) await fs.mkdir(dir);
}

/** Partial file of a chunked download (chunked-plan §5): `.obsidx/partial/<opId>`. */
export function partialPath(opId: string): string {
	return joinPath(PARTIAL_DIR, opId);
}

/** Removes a partial file, if present; a failure is left to recovery (it removes those of dead ops). */
export async function dropPartial(fs: VaultFs, part: string): Promise<void> {
	try {
		if (await fs.exists(part, true)) await fs.remove(part);
	} catch {
		// Recovery removes it (recoverLocalOrphans, chunked-plan §5).
	}
}

/**
 * Chunked download (chunked-plan §5): the content is appended to
 * `.obsidx/partial/<opId>`, outside the vault's user files, while it is
 * hashed; only once the server hash and the size check passed does it become
 * the 2b temporary `p.obsidx-tmp-<opId>`, which {@link placeTemp} re-hashes
 * before the usual set-aside and rename. A failure removes the partial file
 * and has touched nothing outside `.obsidx/`.
 */
async function downloadChunked(r: Run, op: OpOf<"download">, meta: FileMeta): Promise<OpOutcome> {
	const { fs, device } = r.x;
	const part = partialPath(r.op.opId);
	const mtime = writeMtime(r, op, meta);
	const sha = await readRemote(r, () => fetchToPartial(r, meta, part, mtime));
	await save(r, { result: { uuid: meta.uuid, fileId: meta.fileId, sha256: sha } });
	if (op.expectedSha === null) {
		try {
			await requireAbsent(r, op.path);
		} catch (e) {
			await dropPartial(fs, part);
			throw e;
		}
	}
	r.localMutated = true;
	const tmp = `${op.path}.obsidx-tmp-${r.op.opId}`;
	if (await fs.exists(tmp, true)) await fs.remove(tmp);
	await fs.rename(part, tmp);
	const w = await placeTemp(fs, device, op.path, tmp, sha, op.expectedSha, r.op.opId, () =>
		conflictNameFor(r, op.path),
	);
	if (w.status === "aborted") return abort(r);
	return commitDownload(r, op, meta, sha, w.stat ?? null, false);
}

/**
 * One attempt at the content of `meta` into `part` (a fresh, empty file):
 * SHA-256 of the plaintext. A rejection removes `part`; a size that differs
 * from `meta.size` once the stream is verified is a torn append, `OpAborted`.
 */
async function fetchToPartial(r: Run, meta: FileMeta, part: string, mtime: number): Promise<string> {
	const { fs, remote } = r.x;
	if (!(await fs.exists(PARTIAL_DIR))) await fs.mkdir(PARTIAL_DIR);
	if (await fs.exists(part, true)) await fs.remove(part);
	await fs.writeNew(part, new Uint8Array(0));
	const h = sha256.create();
	let n = 0;
	try {
		await remote.downloadTo(meta, async (chunk) => {
			h.update(chunk);
			n += chunk.byteLength;
			await fs.append(part, chunk, n === meta.size ? mtime : undefined);
		});
		const st = await fs.stat(part);
		if (n !== meta.size || st?.size !== meta.size) throw new OpAborted("hash-mismatch");
	} catch (e) {
		await dropPartial(fs, part);
		throw e;
	}
	return bytesToHex(h.digest());
}

/**
 * C of a download: `base[path]`, and engineWrites when it replaced a local version (§2 step 3). A restored
 * version is a local change (§2 "Versions précédentes"): no engineWrites, and the base row is kept, to be
 * rehashed, or not written for a copy, so the next cycle sends it.
 */
export async function commitDownload(
	r: Run,
	op: OpOf<"download">,
	meta: FileMeta,
	sha: string,
	stat: LocalStat | null,
	verifyOnce: boolean,
): Promise<OpOutcome> {
	if (op.restore === true)
		return commit(r, async (tx) => {
			const row = await tx.get("base", op.path);
			if (row) await tx.put("base", op.path, { ...row, verifyOnce: true });
		});
	const now = r.x.clock.now();
	const prevFileId = r.op.prevBase?.fileId ?? null;
	return commit(r, async (tx) => {
		const st = reliableStat(stat, now);
		await tx.put("base", op.path, baseFromMeta(meta, sha, st, verifyOnce || st === undefined));
		if (op.expectedSha !== null) {
			await tx.put("engineWrites", op.path, {
				prevBase: { fileId: prevFileId, sha256: op.expectedSha },
				written: { fileId: meta.fileId, sha256: sha },
				at: now,
			});
		}
	});
}

/** N,N of equal size: adopt when identical, else conflict; never overwrite. */
async function compareAndAdopt(r: Run, op: OpOf<"download">, meta: FileMeta, sha: string): Promise<OpOutcome> {
	const local = await readLocal(r, op.path);
	if (!local) return abort(r);
	if (local.sha !== sha) return convertToConflict(r, op.path, op.uuid, local.sha);
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.put("base", op.path, baseFromMeta(meta, sha, reliableStat(local.stat, now)));
	});
}

// ---------------------------------------------------------------- retire (§2 table D,=)

/** D,=: fresh getFile, then move u0 into the archive (`~d~`, or `~e~`). */
export async function runRetire(r: Run, op: OpOf<"retire">): Promise<OpOutcome> {
	const base = r.x.snapshot.base.get(op.path);
	const cur = await readRemote(r, () => r.x.remote.getFile(op.uuid));
	if (archivedBy(cur, r.op.opId)) return commitRetire(r, op, cur);
	if (!base || !(await atBase(r, cur, op.path, base))) return abort(r);
	const archive = await archiveFolder(r);
	const retired = archiveName(nameOf(cur), op.reason, r.op.opId, op.uuid.slice(0, 8), base.sha256);
	try {
		await moveFileInto(r, cur, archive, retired);
	} catch (e) {
		if (classify(e) !== "name-conflict") throw e;
	}
	return commitRetire(r, op, movedTo(cur, archive, retired));
}

/**
 * u0 still at `path` with the base content (§2 table: "on ne retire que si…"). Its folder may be another
 * one at the same path on this device (folders differing by case only are one folder here, §2 "Casse"),
 * as the planner sees it. The folder chain is read fresh: the same folder renamed or moved by another
 * device since the plan carries u0 elsewhere, and a rename wins over a deletion (§2 "Dossiers").
 */
async function atBase(r: Run, cur: FileMeta, path: string, base: BaseRow): Promise<boolean> {
	const content =
		cur.status === "EXISTS" &&
		samePath(r, nameOf(cur), baseNameOf(path)) &&
		cur.fileId === base.fileId &&
		cur.size === base.size &&
		cur.modificationTime === base.rMtime;
	if (!content) return false;
	if (cur.folderUuid === r.x.snapshot.meta.rootUuid) return !path.includes("/");
	const at = await remoteFolderPath(r, cur.folderUuid);
	return at !== null && samePath(r, at.path, parentOf(path));
}

async function commitRetire(r: Run, op: OpOf<"retire">, meta: FileMeta): Promise<OpOutcome> {
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.delete("base", op.path);
		await tx.delete("engineWrites", op.path);
		await putRemote(tx, meta, now);
		await indexRetirement(tx, r, op.uuid, op.path, op.reason);
		if (op.reason === "d" && op.confirmed !== true) await countDeletion(tx, "remote", now);
		const folderUuid = op.folderUuid;
		if (op.reason === "d" && folderUuid !== undefined)
			await recordRetirements(tx, (list) => [
				...list.filter((x) => x.uuid !== op.uuid),
				{ uuid: op.uuid, path: op.path, folderUuid },
			]);
	});
}

/** Rewrites `meta.folderRetirements` (§2 "Dossiers"); an empty list drops the field. */
async function recordRetirements(
	tx: KvTx,
	next: (list: readonly FolderRetirement[]) => FolderRetirement[],
): Promise<void> {
	const meta = await tx.get("meta", "meta");
	if (!meta) return;
	const list = next(meta.folderRetirements ?? []);
	const updated: Meta = { ...meta, folderRetirements: list };
	if (list.length === 0) delete updated.folderRetirements;
	await tx.put("meta", "meta", updated);
}

// ---------------------------------------------------------------- restore (§2 "Dossiers", rename wins)

/**
 * A file retired here with its deleted folder, whose folder another device renamed or moved meanwhile,
 * goes back into that folder: rename wins over deletion. Both are read fresh. Only a file still in the
 * archive under a `~d~` name of its own uuid moves, only into the folder still under the root, under its
 * original name, never over an occupant (a 409 leaves it archived, recoverable). The record is dropped
 * whatever the outcome, except on an error that leaves the op to recovery, which runs it again.
 */
async function runRestoreRetired(r: Run, op: OpOf<"restore-retired">): Promise<OpOutcome> {
	const settle = (moved?: FileMeta): Promise<OpOutcome> =>
		commit(r, async (tx) => {
			await recordRetirements(tx, (list) => list.filter((x) => x.uuid !== op.uuid));
			if (moved) await putRemote(tx, moved, r.x.clock.now());
		});
	const cur = await readRemote(r, () => r.x.remote.getFile(op.uuid));
	const archived = cur.status === "EXISTS" ? parseArchiveName(nameOf(cur)) : null;
	const { folders, meta } = r.x.snapshot;
	const inArchive = new FolderTree(folders, meta.rootUuid, meta.obsidxUuid).locate(cur.folderUuid).kind === "obsidx";
	if (archived?.reason !== "d" || archived.uuid8 !== op.uuid.slice(0, 8) || !inArchive) return settle();
	if ((await remoteFolderPath(r, op.folderUuid)) === null) return settle();
	r.remoteMutated = true;
	try {
		await moveFileInto(r, cur, op.folderUuid, archived.original);
	} catch (e) {
		if (classify(e) !== "name-conflict") throw e;
		return settle();
	}
	return settle(movedTo(cur, op.folderUuid, archived.original));
}

// ---------------------------------------------------------------- local trash (§2 2c)

/** =,D* (or old path of a remote rename): safe local trash, expected = base. */
async function runLocalTrash(r: Run, op: OpOf<"local-trash">): Promise<OpOutcome> {
	await requireCaseGuard(r, op.path);
	r.localMutated = true;
	if ((await trashLocal(r.x.host, r.x.fs, r.x.device, op.path, op.expectedSha)) === "aborted") {
		// Refused by its existence and hash checks, before any change.
		r.localMutated = false;
		return abort(r);
	}
	return commitLocalTrash(r, op);
}

/** C of a local trash: rows of `path` dropped, deletion counted when `cause` is a delete (§6). */
export async function commitLocalTrash(r: Run, op: OpOf<"local-trash">): Promise<OpOutcome> {
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.delete("base", op.path);
		await tx.delete("engineWrites", op.path);
		const meta = await tx.get("meta", "meta");
		if (meta && Object.prototype.hasOwnProperty.call(meta.pendingDeletes, op.path)) {
			const pendingDeletes = Object.fromEntries(
				Object.entries(meta.pendingDeletes).filter(([p]) => p !== op.path),
			);
			await tx.put("meta", "meta", { ...meta, pendingDeletes });
		}
		if (op.cause === "delete" && op.confirmed !== true) await countDeletion(tx, "local", now);
	});
}

// ---------------------------------------------------------------- renames

/** Local rename with R `=`: move u0 onto `toPath` (a path claim; 409 → A, split next cycle). */
async function runRemoteMove(r: Run, op: OpOf<"remote-move">): Promise<OpOutcome> {
	const meta = await plannedMeta(r, op.uuid);
	const folder = await folderFor(r, op.toPath);
	const name = baseNameOf(op.toPath);
	r.remoteMutated = true;
	try {
		if (folder === meta.folderUuid) await renameFileInPlace(r, meta, name);
		else await moveFileInto(r, meta, folder, name === nameOf(meta) ? undefined : name);
	} catch (e) {
		if (classify(e) === "name-conflict") return abort(r);
		throw e;
	}
	return commitRemoteMove(r, op, movedTo(meta, folder, name));
}

/** C of a remote move: the base row follows to `toPath`. */
export async function commitRemoteMove(r: Run, op: OpOf<"remote-move">, meta: FileMeta): Promise<OpOutcome> {
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await moveBaseKey(tx, op.path, op.toPath, { folderUuid: meta.folderUuid });
		await putRemote(tx, meta, now);
	});
}

/**
 * Remote rename (ρ): rename the local file; its base row follows, content unchanged. Into a folder that
 * takes the file's own name (`x.md` → `x.md/…`, a type change seen from here): through a temporary.
 */
async function runLocalMove(r: Run, op: OpOf<"local-move">): Promise<OpOutcome> {
	await requireCaseGuard(r, op.path);
	const cs = caseSensitive(r);
	if (!pathKey(op.toPath, cs).startsWith(`${pathKey(op.path, cs)}/`)) {
		await renameLocal(r, op.path, op.toPath);
		return commitLocalMove(r, op);
	}
	if (await r.x.fs.exists(op.toPath)) throw new OpAborted("stale");
	const tmp = moveTempPath(r.op.opId, op);
	r.localMutated = true;
	await r.x.fs.rename(op.path, tmp);
	return finishLocalMove(r, op, tmp);
}

/** Local temporary of a move into the file's own name: `.obsidx-tmp-<opId>-<uuid8>-<name>` beside it. */
export function moveTempPath(opId: string, op: OpOf<"local-move">): string {
	return joinPath(parentOf(op.path), tempName(opId, op.uuid, baseNameOf(op.path)));
}

/**
 * Second half of a move into the file's own name (also recovery): the folder is created, the temporary takes
 * the target. Something created at the old path or the target meanwhile is never overwritten: the temporary
 * (the only copy) then takes a conflict name beside its old path and `base[path]` is dropped, as for a case
 * rename.
 */
export async function finishLocalMove(r: Run, op: OpOf<"local-move">, tmp: string): Promise<OpOutcome> {
	const { fs } = r.x;
	const dir = parentOf(op.toPath);
	if (!(await fs.exists(dir))) await fs.mkdir(dir);
	if ((await fs.stat(dir))?.kind === "folder" && !(await fs.exists(op.toPath))) {
		await fs.rename(tmp, op.toPath);
		return commitLocalMove(r, op);
	}
	await fs.rename(tmp, await conflictNameFor(r, op.path));
	return commit(r, async (tx) => {
		await tx.delete("base", op.path);
	});
}

/** C of a local move: base and engineWrites keys move; the folder is the remote one. */
export async function commitLocalMove(r: Run, op: OpOf<"local-move">): Promise<OpOutcome> {
	const folderUuid = r.x.snapshot.remote.get(op.uuid)?.meta.folderUuid;
	return commit(r, (tx) => moveBaseKey(tx, op.path, op.toPath, folderUuid === undefined ? {} : { folderUuid }));
}

/** Local temporary of a case-only rename: `.obsidx-tmp-<opId>-<uuid8>-<name>` next to the file (§2 "Casse"). */
export function caseTempPath(opId: string, op: OpOf<"case-rename">): string {
	return joinPath(parentOf(op.path), tempName(opId, op.uuid, baseNameOf(op.path)));
}

/** Case-only rename of the last segment (§2 "Casse"). */
async function runCaseRename(r: Run, op: OpOf<"case-rename">): Promise<OpOutcome> {
	if (op.side === "remote") {
		const meta = await plannedMeta(r, op.uuid);
		try {
			await renameFileInPlace(r, meta, baseNameOf(op.toPath));
		} catch (e) {
			if (classify(e) === "name-conflict") return abort(r);
			throw e;
		}
		return commitCaseRename(r, op);
	}
	await requireCaseGuard(r, op.path);
	if (caseSensitive(r)) {
		await renameLocal(r, op.path, op.toPath);
		return commitCaseRename(r, op);
	}
	r.localMutated = true;
	const tmp = caseTempPath(r.op.opId, op);
	await r.x.fs.rename(op.path, tmp);
	return finishLocalCaseRename(r, op, tmp);
}

/**
 * Second half on a case-insensitive disk: `tmp → toPath` when free, else the
 * temporary (the only copy) takes a conflict name and `base[path]` is dropped.
 */
export async function finishLocalCaseRename(r: Run, op: OpOf<"case-rename">, tmp: string): Promise<OpOutcome> {
	const { fs } = r.x;
	if (!(await fs.exists(op.toPath))) {
		await fs.rename(tmp, op.toPath);
		return commitCaseRename(r, op);
	}
	const c = await conflictNameFor(r, op.path);
	await fs.rename(tmp, c);
	return commit(r, async (tx) => {
		await tx.delete("base", op.path);
	});
}

/** C of a case rename: the base row moves to `toPath` unchanged (§2 "Casse"). */
async function commitCaseRename(r: Run, op: OpOf<"case-rename">): Promise<OpOutcome> {
	return commit(r, (tx) => moveBaseKey(tx, op.path, op.toPath));
}

// ---------------------------------------------------------------- archive purge (§6)

/** Trashes an archived uuid after the retention delay, if it is still the archived item the plan saw. */
export async function runPurge(r: Run, op: OpOf<"purge-archive">): Promise<OpOutcome> {
	const cur = await readRemote(r, () => r.x.remote.getFile(op.uuid));
	if (cur.status === "TRASHED") return commitPurge(r, cur);
	const known = r.x.snapshot.remote.get(op.uuid)?.meta;
	// Same state, not same stamp (v3.34): API instances stamp with skewed clocks, so a re-read of the
	// unchanged archive can carry another `updatedAt` than the stored row, and the purge would abort forever.
	const unchanged = known !== undefined && sameFile(known, cur);
	if (cur.status !== "EXISTS" || parseArchiveName(nameOf(cur)) === null || !unchanged) return abort(r);
	await r.x.remote.trash([{ uuid: op.uuid, type: "file" }]);
	return commitPurge(r, { ...cur, status: "TRASHED" });
}

async function commitPurge(r: Run, meta: FileMeta): Promise<OpOutcome> {
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await putRemote(tx, meta, now);
		await tx.delete("retirements", meta.uuid);
	});
}

// ---------------------------------------------------------------- empty folders (§2 "Dossiers vides")

/**
 * Removes a known folder the plan found empty on both sides, after a fresh
 * listing: anything in it (a file created or uploaded since the plan) keeps
 * it, and the op ends without change. Locally `rmdir` is never recursive, so
 * a file created between the listing and the call makes it fail, not vanish.
 * Remotely the empty folder goes to the Internxt trash (recoverable).
 * Re-running it is harmless: a folder already gone ends it.
 */
async function runRemoveFolder(r: Run, op: OpOf<"remove-folder">): Promise<OpOutcome> {
	const kept = (): Promise<"done"> => commit(r, () => Promise.resolve());
	// Gone from both sides: its `folderBase` row goes too (§2 "Dossiers").
	const gone = (more?: (tx: KvTx) => Promise<void>): Promise<"done"> =>
		commit(r, async (tx) => {
			await more?.(tx);
			await tx.delete("folderBase", folderKey(r, op.path));
		});
	if (op.side === "local") {
		if ((await r.x.fs.stat(op.path))?.kind !== "folder") return gone();
		const { files, folders } = await r.x.fs.list(op.path);
		if (files.length > 0 || folders.length > 0) return kept();
		r.localMutated = true;
		try {
			await r.x.fs.rmdir(op.path);
		} catch (e) {
			if (classify(e) !== "local-io") throw e;
			return kept();
		}
		return gone();
	}
	const uuid = op.uuid;
	if (uuid === undefined) return abort(r);
	// Renamed or moved by another device since the plan: a rename wins over a deletion (§2 "Dossiers").
	const at = await remoteFolderPath(r, uuid);
	if (at === null) return gone();
	if (!samePath(r, at.path, op.path)) return abort(r);
	let listed: Awaited<ReturnType<SyncRemote["list"]>>;
	try {
		listed = await readRemote(r, () => r.x.remote.list(uuid));
	} catch (e) {
		if (classify(e) === "not-found") return gone();
		throw e;
	}
	// An item refused by the shape checks is still content: never trash it with its folder (§0).
	if (listed.files.length > 0 || listed.folders.length > 0 || (listed.dropped ?? 0) > 0) return kept();
	r.remoteMutated = true;
	await r.x.remote.trash([{ uuid, type: "folder" }]);
	return gone(async (tx) => {
		const row = await tx.get("folders", uuid);
		if (row) await tx.put("folders", uuid, { ...row, status: "TRASHED" });
	});
}

// ---------------------------------------------------------------- folders (§2 "Dossiers")

/** Store key of a folder row: the path key of this device. */
function folderKey(r: Run, path: string): string {
	return pathKey(path, caseSensitive(r));
}

/** Records the folder row of `path` (both sides agree it exists). */
async function putFolderRow(tx: KvTx, r: Run, path: string, uuid: string): Promise<void> {
	await tx.put("folderBase", folderKey(r, path), { path, uuid });
}

/**
 * A folder of one side created on the other (§2 "Dossiers"). Remote: `ensureFolder`, where a 409 adopts
 * the folder of that exact name, while the local folder is still there. Local: `mkdir` of an absent path
 * (a case variant on disk is left for the next plan, a file there aborts). Both are idempotent; the row
 * is committed with the remote uuid.
 */
async function runCreateFolder(r: Run, op: OpOf<"create-folder">): Promise<OpOutcome> {
	const { fs, remote, kv, snapshot } = r.x;
	if (op.side === "remote") {
		if ((await fs.stat(op.path))?.kind !== "folder") return abort(r);
		const uuid = await ensureFolder(
			remote,
			kv,
			snapshot.folders,
			snapshot.meta.rootUuid,
			op.path,
			caseSensitive(r),
			r.fresh,
		);
		return commit(r, (tx) => putFolderRow(tx, r, op.path, uuid));
	}
	if (await fs.exists(op.path)) {
		const exact = await fs.exists(op.path, true);
		if (!exact || (await fs.stat(op.path))?.kind !== "folder") return abort(r);
	} else {
		// A file above it (still on its way out): nothing created, the next plan sees it again.
		for (const dir of ancestorsOf(op.path)) if ((await fs.stat(dir))?.kind === "file") return abort(r);
		r.localMutated = true;
		await fs.mkdir(op.path);
	}
	return commit(r, (tx) => putFolderRow(tx, r, op.path, op.uuid));
}

/** Local temporary of a case-only folder rename: `.obsidx-tmp-<opId>-<uuid8>-<name>` beside it (§2 "Casse"). */
export function folderTempPath(opId: string, op: OpOf<"move-folder">): string {
	return joinPath(parentOf(op.path), tempName(opId, op.uuid, baseNameOf(op.path)));
}

/** Whether a local move only changes the case of the last segment, on a case-insensitive disk. */
function caseOnlyMove(r: Run, op: OpOf<"move-folder">): boolean {
	return !caseSensitive(r) && pathKey(op.path, false) === pathKey(op.toPath, false);
}

/**
 * Folder rename or move (§2 "Dossiers"). Local, after a remote one: `rename(path, toPath)` while the
 * target is free (on a case-insensitive disk a case-only rename goes through a temporary). Remote, after
 * a local one: `renameFolder` in the same parent, else `moveFolder` into the parent `ensureFolder`
 * returns, always within the root (§0); a 409 aborts and is reported (`refused`): the next plan moves the files
 * one by one, by uuid. Either way, a
 * folder already at its target only commits.
 */
async function runMoveFolder(r: Run, op: OpOf<"move-folder">): Promise<OpOutcome> {
	if (op.side === "remote") return moveRemoteFolder(r, op);
	const { fs } = r.x;
	if (caseOnlyMove(r, op)) {
		const tmp = folderTempPath(r.op.opId, op);
		if ((await fs.stat(op.path))?.kind !== "folder" || (await movesOntoStrangers(r, op))) return abort(r);
		r.localMutated = true;
		await fs.rename(op.path, tmp);
		return finishFolderCaseMove(r, op, tmp);
	}
	if (!(await fs.exists(op.path, true)) && (await fs.stat(op.toPath))?.kind === "folder")
		return commitMoveFolder(r, op);
	if ((await fs.stat(op.path))?.kind !== "folder" || (await movesOntoStrangers(r, op))) return abort(r);
	if (await fs.exists(op.toPath)) throw new OpAborted("stale");
	await localParent(r, op.toPath);
	r.localMutated = true;
	await fs.rename(op.path, op.toPath);
	return commitMoveFolder(r, op);
}

/**
 * Second half of a case-only local folder rename: the temporary takes the target name (also recovery). A
 * folder or file created at that name meanwhile (written while the app was closed) is never merged with it:
 * the temporary then takes a free conflict name beside it (§2 "Conflit"), its content synced from there, and
 * the op ends so the next plan sees both.
 */
export async function finishFolderCaseMove(r: Run, op: OpOf<"move-folder">, tmp: string): Promise<OpOutcome> {
	const { fs } = r.x;
	if (await fs.exists(op.toPath)) {
		r.localMutated = true;
		await fs.rename(tmp, await nextConflictName(r, op.toPath, new Set()));
		return abort(r);
	}
	await fs.rename(tmp, op.toPath);
	return commitMoveFolder(r, op);
}

async function moveRemoteFolder(r: Run, op: OpOf<"move-folder">): Promise<OpOutcome> {
	const { remote, kv, snapshot } = r.x;
	const at = await remoteFolderPath(r, op.uuid);
	if (at !== null && samePath(r, at.path, op.toPath) && baseNameOf(at.path) === baseNameOf(op.toPath))
		return commitMoveFolder(r, op, at.meta);
	// Without the folder calls (V11), or moved elsewhere since the plan: the next plan sees it.
	if (at === null || !samePath(r, at.path, op.basePath ?? op.path) || !remote.renameFolder || !remote.moveFolder)
		return abort(r);
	if (await movesOntoStrangers(r, op)) return abort(r);
	const parent = await ensureFolder(
		remote,
		kv,
		snapshot.folders,
		snapshot.meta.rootUuid,
		parentOf(op.toPath),
		caseSensitive(r),
		r.fresh,
	);
	const name = baseNameOf(op.toPath);
	const was = at.meta;
	// A 404 (§11: the folder or `parent` may be new to a lagging replica) is retried only while the folder is
	// still where and as it was, under the same name, and `parent` EXISTS: another device's rename wins (§2).
	const placed = (cur: FolderMeta) =>
		cur.status === "EXISTS" && cur.parentUuid === was.parentUuid && cur.plainName === was.plainName;
	const inPlace = async () => placed(await remote.getFolder(op.uuid));
	// A move of a TRASHED folder restores it (V15): read it again right before the first move, the chain reads
	// and `ensureFolder` above leave another device time to trash it. A lagging replica still hides a trash
	// that recent; the move then restores the folder with its content (the rename wins, §2 "Courses"). A 404
	// here is a lagging replica's (the chain read just found the folder): the move itself is guarded.
	if (parent !== was.parentUuid) {
		const cur = await readRemote(r, () => remote.getFolder(op.uuid)).catch((e: unknown) => {
			if (classify(e) === "not-found") return null;
			throw e;
		});
		if (cur !== null && !placed(cur)) return abort(r);
	}
	r.remoteMutated = true;
	const renameFolder = remote.renameFolder.bind(remote);
	const moveFolder = remote.moveFolder.bind(remote);
	try {
		if (parent === was.parentUuid) await retryInPlace(r.x.clock, () => renameFolder(op.uuid, name), inPlace);
		else
			await retryInPlace(
				r.x.clock,
				() => moveFolder(op.uuid, parent, name === was.plainName ? undefined : name),
				async () => (await inPlace()) && (await folderExists(r, parent)),
			);
	} catch (e) {
		if (classify(e) !== "name-conflict") throw e;
		r.x.refused?.(op.uuid, op.toPath);
		return abort(r);
	}
	return commitMoveFolder(r, op, { ...at.meta, parentUuid: parent, plainName: name });
}

/**
 * Current vault path of a remote folder, read fresh up to the root (getFolder of each folder of its
 * chain: another device may have renamed or moved any of them since the plan), with the folder's own
 * meta; null when it is not under the root (trashed, deleted, moved out, or in `.obsidx`).
 */
export async function remoteFolderPath(r: Run, uuid: string): Promise<{ path: string; meta: FolderMeta } | null> {
	const { rootUuid, obsidxUuid } = r.x.snapshot.meta;
	const names: string[] = [];
	const seen = new Set<string>();
	let own: FolderMeta | undefined;
	for (let id = uuid; id !== rootUuid;) {
		if (id === obsidxUuid || seen.has(id)) return null;
		seen.add(id);
		let meta: FolderMeta;
		try {
			meta = await readRemote(r, () => r.x.remote.getFolder(id));
		} catch (e) {
			if (classify(e) === "not-found") return null;
			throw e;
		}
		if (meta.status !== "EXISTS" || meta.parentUuid === null) return null;
		own ??= meta;
		names.unshift(nfc(meta.plainName));
		id = meta.parentUuid;
	}
	return own ? { path: names.join("/"), meta: own } : null;
}

/**
 * C of a folder move: the base rows (with their engineWrites) and folder rows of the subtree move from
 * `basePath` (default `path`) to `toPath`, the folder's own row included; a remote move also records
 * the folder's new parent and name, so the next plan sees it there before the delta does.
 */
export async function commitMoveFolder(r: Run, op: OpOf<"move-folder">, moved?: FolderMeta): Promise<OpOutcome> {
	const { below, target } = folderMoveMap(r, op);
	if (moved) relocateFolder(r.x.snapshot.folders, op.uuid, moved.parentUuid, moved.plainName);
	let onto = new Set<string>();
	const outcome = await commit(r, async (tx) => {
		onto = new Set();
		// Strangers found only now (the folder already moved: recovery, or a row written since the check):
		// the move is kept, it happened on disk or on the server and its rows describe where its files are.
		// A stranger base row stays beside them on its folded key, decided by the next plan (`staleVariants`
		// forgets it once deleted remotely, else both stay suspended as a case collision, reported). A stranger
		// folder row (one key per folder) is kept and the moved row withheld: both sides show the moved folder
		// there, so the next plan's folder table gives it back (another uuid holding the path remotely), while the
		// stranger's own state (a remote collision, a deletion to propagate) is never decided here.
		const base = await tx.getAll("base");
		const takes = new Map<string, string>();
		for (const [path, row] of base) if (below(path)) takes.set(folderKey(r, target(path)), row.uuid);
		for (const [path, row] of base) {
			const uuid = takes.get(folderKey(r, path));
			if (!below(path) && uuid !== undefined && uuid !== row.uuid) onto.add(folderKey(r, path));
		}
		for (const [path, row] of base) {
			if (!below(path)) continue;
			await tx.delete("base", path);
			await tx.put("base", target(path), row);
			const written = await tx.get("engineWrites", path);
			if (written) {
				await tx.delete("engineWrites", path);
				await tx.put("engineWrites", target(path), written);
			}
		}
		const rows = await tx.getAll("folderBase");
		const strangers = new Map(rows.filter(([, row]) => !below(row.path)).map(([k, row]) => [k, row.uuid]));
		const put = async (path: string, uuid: string): Promise<void> => {
			const other = strangers.get(folderKey(r, path));
			if (other === undefined || other === uuid) await putFolderRow(tx, r, path, uuid);
			else onto.add(folderKey(r, path));
		};
		const subtree = rows.filter(([, row]) => below(row.path));
		for (const [k] of subtree) await tx.delete("folderBase", k);
		for (const [, row] of subtree) await put(target(row.path), row.uuid);
		await put(op.toPath, op.uuid);
		const stored = moved && (await tx.get("folders", op.uuid));
		if (moved && stored)
			await tx.put("folders", op.uuid, { ...stored, parentUuid: moved.parentUuid, name: moved.plainName });
	});
	for (const key of [...onto].sort()) r.x.strangers?.(op.toPath, key);
	return outcome;
}

/** Paths of a folder move: whether a stored path lies in the moved subtree, and where it goes. */
function folderMoveMap(
	r: Run,
	op: OpOf<"move-folder">,
): { below: (path: string) => boolean; target: (path: string) => string } {
	const from = op.basePath ?? op.path;
	const fromKey = folderKey(r, from);
	const depth = from.split("/").length;
	return {
		below: (path) => {
			const k = folderKey(r, path);
			return k === fromKey || k.startsWith(`${fromKey}/`);
		},
		target: (path) => {
			const rest = path.split("/").slice(depth).join("/");
			return rest === "" ? op.toPath : joinPath(op.toPath, rest);
		},
	};
}

/**
 * Whether a folder move would write its rows onto a folded key held by a row of another entity (§2 "Casse",
 * "Dossiers"): a base row outside the moved subtree, of another uuid, on the key a moved base row takes, or a
 * folder row of another uuid on the key a moved folder row takes. The planner waits for such rows (seed
 * 320173965); one written since the plan aborts the move before any change, and the next plan waits for it.
 */
async function movesOntoStrangers(r: Run, op: OpOf<"move-folder">): Promise<boolean> {
	// Planned past its bound on suspended strangers: it goes through beside them (as found at the commit).
	if (op.ontoStrangers === true) return false;
	const { below, target } = folderMoveMap(r, op);
	return r.x.kv.transact(async (tx) => {
		const takes = new Map<string, string>();
		const base = await tx.getAll("base");
		for (const [path, row] of base) if (below(path)) takes.set(folderKey(r, target(path)), row.uuid);
		for (const [path, row] of base) {
			const uuid = takes.get(folderKey(r, path));
			if (!below(path) && uuid !== undefined && uuid !== row.uuid) return true;
		}
		const folders = new Map<string, string>([[folderKey(r, op.toPath), op.uuid]]);
		const rows = await tx.getAll("folderBase");
		for (const [, row] of rows) if (below(row.path)) folders.set(folderKey(r, target(row.path)), row.uuid);
		return rows.some(([k, row]) => !below(row.path) && folders.has(k) && folders.get(k) !== row.uuid);
	});
}

/** Whether a remote name is a temporary of op `opId` (§1 "Temporaires"). */
export function isTempOf(name: string, opId: string): boolean {
	return decodeTempName(name)?.opId === opId;
}
