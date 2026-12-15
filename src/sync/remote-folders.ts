/**
 * Remote folders the executor writes into (§2 "Dossiers implicites", §1
 * archive): the folder of a vault path and `.obsidx/archive/<yyyy-mm>`,
 * created on demand. Segments resolve against the plan's `folders` rows,
 * indexed by parent once per plan input; only a miss reads the store (a
 * folder created earlier in the cycle) and then creates the folder.
 *
 * A folder created or adopted moments ago, by this op or an earlier one of the same cycle, may still be
 * missing from the replica that serves the next write (§11: read-after-write lag up to ~2 s): a 404 on a
 * creation in it is retried a few times (§2 "Dossiers implicites"). A move or rename is retried only under a
 * direct re-read of its item and destination ({@link retryInPlace}).
 */
import type { FolderMeta } from "../internxt/types";
import { classify, OpAborted } from "./errors";
import { pathKey } from "./paths";
import type { Clock, FolderRow, KvStore, SyncRemote } from "./types";

type Rows = readonly (readonly [string, FolderRow])[];

/** Rows by parent uuid, per `folders` map of a plan input; created folders are added. */
const indexes = new WeakMap<ReadonlyMap<string, FolderRow>, Map<string, [string, FolderRow][]>>();

/** Waits before the retries of a lag 404: 3.5 s at most (§11: lag 0.1–0.8 s, sometimes ~1.8 s). */
const LAG_BACKOFF_MS = [500, 1000, 2000];
/** A folder written longer ago than this is not fresh: a 404 on it keeps its meaning at once. */
const FRESH_MS = 4000;

/**
 * Folders created or adopted (after a 409) during one engine cycle, with the device time of that write,
 * shared by the cycle's ops through {@link forOp}. Only a 404 on a creation in one of them, while fresh, is
 * retried: any other 404 on a creation keeps its meaning (stale or gone). In memory only: a recovered op
 * starts with none, so it never retries a creation.
 */
export class FreshFolders {
	private own = 0;

	constructor(
		private readonly clock: Clock,
		private readonly at = new Map<string, number>(),
	) {}

	/** A view for one op: the cycle's folders, with its own {@link added} count. */
	forOp(): FreshFolders {
		return new FreshFolders(this.clock, this.at);
	}

	/** Number of folders this op (this view) created or adopted. */
	get added(): number {
		return this.own;
	}

	add(uuid: string): void {
		this.at.set(uuid, this.clock.now());
		this.own++;
	}

	/**
	 * Runs `fn`, a creation in `folder` (a subfolder, a file entry, or the listing after a 409), again after
	 * a short wait while it answers 404 and `folder` is fresh. Safe: a 404 means the write applied nothing,
	 * and a creation acts on no existing item. A move or rename uses {@link retryInPlace} instead.
	 */
	async retry<T>(folder: string, fn: () => Promise<T>): Promise<T> {
		for (let i = 0; ; i++) {
			try {
				return await fn();
			} catch (e) {
				const at = this.at.get(folder);
				const wait = LAG_BACKOFF_MS[i];
				if (wait === undefined || at === undefined || classify(e) !== "not-found") throw e;
				if (this.clock.now() - at > FRESH_MS) throw e;
				await this.clock.sleep(wait);
			}
		}
	}
}

/**
 * Runs `fn`, a move or rename of an existing item, again on a 404 only once `still` holds: a direct read that
 * the item is still EXISTS where and as the write expects it (same parent, same name, same content for a
 * file) and, for a move, that the destination folder EXISTS. The 404 can then only be a lagging replica's
 * (§11), whoever wrote the item or the folder, this device or another, and whenever. `still` false keeps the
 * 404's meaning at once (gone, trashed, renamed, moved or edited: another device's change wins). A failed
 * read may lag too: it is read again after each wait (LAG_BACKOFF_MS, 3.5 s in all for the call) until it
 * answers; the 404 is thrown when the waits run out first. It is read after a wait right before each retry,
 * so the retry acts on a read as recent as the first attempt's own check.
 */
export async function retryInPlace<T>(clock: Clock, fn: () => Promise<T>, still: () => Promise<boolean>): Promise<T> {
	const read = () => still().catch(() => undefined);
	let i = 0;
	for (;;) {
		try {
			return await fn();
		} catch (e) {
			if (classify(e) !== "not-found") throw e;
			let holds = await read();
			if (holds === false) throw e;
			do {
				const wait = LAG_BACKOFF_MS[i++];
				if (wait === undefined) throw e;
				await clock.sleep(wait);
				holds = await read();
			} while (holds === undefined);
			if (!holds) throw e;
		}
	}
}

function indexOf(known: ReadonlyMap<string, FolderRow>): Map<string, [string, FolderRow][]> {
	let index = indexes.get(known);
	if (!index) {
		index = new Map();
		for (const [uuid, row] of known) {
			if (row.parentUuid === null) continue;
			const siblings = index.get(row.parentUuid) ?? [];
			siblings.push([uuid, row]);
			index.set(row.parentUuid, siblings);
		}
		indexes.set(known, index);
	}
	return index;
}

/** Existing children of `parent` named `name` (folded key on a case-insensitive device). */
function matches(rows: Rows, parent: string, name: string, caseSensitive: boolean): Rows {
	const key = pathKey(name, caseSensitive);
	return rows.filter(
		([, r]) => r.parentUuid === parent && r.status === "EXISTS" && pathKey(r.name, caseSensitive) === key,
	);
}

/**
 * Uuid of the child folder `name` of `parent`, created when absent; a 409
 * adopts the folder of that exact name. More than one case variant aborts
 * the op (case guard). A created or adopted folder is fresh.
 */
async function child(
	remote: SyncRemote,
	kv: KvStore,
	known: ReadonlyMap<string, FolderRow>,
	parent: string,
	name: string,
	caseSensitive: boolean,
	fresh: FreshFolders,
): Promise<string> {
	const index = indexOf(known);
	let found = matches(index.get(parent) ?? [], parent, name, caseSensitive);
	if (found.length === 0) found = matches(await kv.read((tx) => tx.getAll("folders")), parent, name, caseSensitive);
	if (found.length > 1) throw new OpAborted("case-guard");
	if (found[0]) return found[0][0];
	let meta: FolderMeta | undefined;
	try {
		meta = await fresh.retry(parent, () => remote.createFolder(parent, name));
	} catch (e) {
		if (classify(e) !== "name-conflict") throw e;
		meta = (await fresh.retry(parent, () => remote.list(parent))).folders.find((f) => f.plainName === name);
		if (!meta) throw e;
	}
	const m = meta;
	const row: FolderRow = {
		parentUuid: parent,
		name: m.plainName,
		status: "EXISTS",
		updatedAt: m.updatedAt,
		unconfirmed: false,
	};
	await kv.transact((tx) => tx.put("folders", m.uuid, row));
	fresh.add(m.uuid);
	index.set(parent, [...(index.get(parent) ?? []), [m.uuid, row]]);
	return m.uuid;
}

/**
 * Records that folder `uuid` now sits in `parentUuid` under `name` (a folder move of this cycle, §2
 * "Dossiers"), so later lookups of the same plan input do not find it at its old place.
 */
export function relocateFolder(
	known: ReadonlyMap<string, FolderRow>,
	uuid: string,
	parentUuid: string | null,
	name: string,
): void {
	const index = indexOf(known);
	let row: FolderRow | undefined;
	for (const [parent, siblings] of index) {
		const at = siblings.findIndex(([u]) => u === uuid);
		if (at < 0) continue;
		row = siblings[at]?.[1];
		index.set(
			parent,
			siblings.filter(([u]) => u !== uuid),
		);
	}
	if (parentUuid === null) return;
	const moved: FolderRow = { ...(row ?? { status: "EXISTS", updatedAt: "", unconfirmed: false }), parentUuid, name };
	index.set(parentUuid, [...(index.get(parentUuid) ?? []), [uuid, moved]]);
}

/**
 * Uuid of the remote folder of vault folder `path` ("" = the root), creating missing segments (a whole
 * chain in one call: each level waits out the lag of the one created before, see {@link FreshFolders}).
 */
export async function ensureFolder(
	remote: SyncRemote,
	kv: KvStore,
	known: ReadonlyMap<string, FolderRow>,
	rootUuid: string,
	path: string,
	caseSensitive: boolean,
	fresh: FreshFolders,
): Promise<string> {
	let cur = rootUuid;
	for (const seg of path.split("/").filter(Boolean))
		cur = await child(remote, kv, known, cur, seg, caseSensitive, fresh);
	return cur;
}

/** Uuid of `.obsidx/archive/<yyyy-mm>` for the current UTC month, created on demand. */
export async function ensureArchiveMonth(
	remote: SyncRemote,
	kv: KvStore,
	known: ReadonlyMap<string, FolderRow>,
	obsidxUuid: string,
	clock: Clock,
	fresh: FreshFolders,
): Promise<string> {
	const d = new Date(clock.now());
	const month = `${String(d.getUTCFullYear())}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
	const archive = await child(remote, kv, known, obsidxUuid, "archive", true, fresh);
	return child(remote, kv, known, archive, month, true, fresh);
}
