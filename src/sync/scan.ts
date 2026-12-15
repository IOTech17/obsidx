/**
 * Local snapshot of a cycle (§2 step 4): recursive `list` + `stat` of the
 * vault through the single exclusion predicate (§8), hashing only what may
 * have changed (§1 "Changement local").
 *
 * - `*.obsidx-tmp*` files go to the temporaries manager (§4), never ignored;
 *   so do the leftovers of `.obsidx/displaced/` (§2 2b, §4).
 * - A file is hashed when it has no base row, its `(mtime, size)` differs from
 *   the cached stat, or `verifyOnce` is set; a quiet file (§2 step 4) is not.
 * - A rehash that finds the base hash refreshes the cached stat and lowers
 *   `verifyOnce`; an `engineWrites` record is cleared once the disk and every
 *   open view hold `written` (§2 "Écritures locales sûres" step 3). Both are
 *   committed in one transaction.
 * - Paths of `started` journal ops are skipped: the planner treats them as in
 *   transition, and their files may be half moved (2b).
 *
 * PLAN DECISION (executor-plan §1): a full metadata scan every cycle in v1;
 * the dirty-path optimisation of §7 comes later.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import { reliableStat } from "./kv-rows";
import { joinPath, nfc } from "./paths";
import { hashLocal, readCap } from "./stream";
import type {
	BaseRow,
	DeviceProfile,
	EditorHost,
	EngineWrite,
	KvStore,
	LocalEntry,
	LocalFolder,
	LocalStat,
	VaultFs,
} from "./types";

/** Quiet delay: a file written or typed in less than this is deferred (§2 step 4). */
export const QUIET_MS = 5000;
/** Marker of local temporaries `p.obsidx-tmp-<opId>` and `.obsidx-tmp-<opId>-…` (§1, §2 2b, "Casse"). */
const TEMP_MARK = ".obsidx-tmp";
/** Folder of the files set aside by the safe binary write (§2 2b). */
export const DISPLACED_DIR = ".obsidx/displaced";
/**
 * Chunked downloads in progress, `.obsidx/partial/<opId>` (chunked-plan §5):
 * never user content, so a torn one can neither be read as a local file nor
 * promoted by the temporaries manager; recovery removes those of dead ops.
 */
export const PARTIAL_DIR = ".obsidx/partial";
/** Engine folder: never scanned as user content (§8). */
const OBSIDX_DIR = ".obsidx";

/** Cached stat refreshed by a rehash that found the base hash (§1 "Changement local"). */
interface HashRefresh {
	path: string;
	lMtime: number;
	lSize: number;
}

/** Result of {@link scanLocal}. */
export interface ScanResult {
	/** In-scope files by NFC path. */
	local: Map<string, LocalEntry>;
	/** In-scope folders by NFC path, empty ones included (§2 "Dossiers vides"). */
	folders: Map<string, LocalFolder>;
	/** On-disk paths of local temporaries, for the temporaries manager (§4). */
	localTemps: string[];
	/** On-disk paths under `.obsidx/displaced/` (§4). */
	displaced: string[];
	/** On-disk paths under `.obsidx/partial/` (chunked downloads, removed by recovery when their op is dead). */
	partials: string[];
	/** Base rows whose cached stat was refreshed (already committed). */
	hashRefresh: HashRefresh[];
	/** Paths whose `engineWrites` record was cleared (already committed). */
	engineWritesCleared: string[];
}

/** A file found by the walk: NFC key and exact on-disk path. */
interface Found {
	path: string;
	disk: string;
	diskName: string;
}

/** SHA-256 of bytes, lowercase hex (the hash of every base row). */
export function sha256Hex(bytes: Uint8Array): string {
	return bytesToHex(sha256(bytes));
}

/** Whether a name is a local temporary (§1 "Temporaires", §2 2b). */
function isTemp(name: string): boolean {
	return name.includes(TEMP_MARK);
}

/**
 * Whether a file is inside the quiet delay (§2 step 4). An mtime more than
 * QUIET_MS in the future (a download stamped with another device's clock)
 * does not count, or the delay would last as long as the clock skew.
 */
function isQuiet(now: number, mtime: number, keystroke: number | undefined): boolean {
	const recent = (t: number) => Math.abs(now - t) < QUIET_MS;
	return recent(mtime) || (keystroke !== undefined && recent(keystroke));
}

/** Whether the cached stat of a base row still describes the file (§1 "Changement local"). */
function cacheHit(row: BaseRow | undefined, st: LocalStat): boolean {
	return row !== undefined && !row.verifyOnce && row.lMtime === st.mtime && row.lSize === st.size;
}

/** A local "no such file or folder" error (Node-style `ENOENT` code). */
function isNotFound(e: unknown): boolean {
	return e instanceof Error && "code" in e && e.code === "ENOENT";
}

/**
 * Recursive walk of the vault: candidate files, temporaries, folders;
 * out-of-scope folders are pruned. A folder holding anything that is not a
 * candidate (out-of-scope entry, temporary, file of an op in progress) is
 * `foreign`: never removed as empty.
 */
class Walker {
	readonly files: Found[] = [];
	readonly temps: string[] = [];
	readonly folders = new Map<string, LocalFolder>();

	constructor(
		private readonly fs: VaultFs,
		private readonly inScope: (path: string) => boolean,
		private readonly active: ReadonlySet<string>,
	) {}

	async walk(dir: string): Promise<void> {
		let listed: { files: string[]; folders: string[] };
		try {
			listed = await this.fs.list(dir);
		} catch (e) {
			// A subfolder deleted since its parent was listed: gone, the next scan sees the deletion.
			if (dir !== "" && isNotFound(e)) return;
			throw e;
		}
		const { files, folders } = listed;
		let foreign = false;
		for (const name of files) if (!this.file(dir, name)) foreign = true;
		for (const name of folders) {
			const sub = joinPath(dir, name);
			// `.obsidx/` holds engine state only; its `displaced/` is read on its own (§8).
			if (dir === "" && name.toLowerCase() === OBSIDX_DIR) continue;
			if (this.inScope(nfc(sub))) await this.walk(sub);
			else foreign = true;
		}
		if (dir !== "") this.folders.set(nfc(dir), { path: dir, foreign });
	}

	/** Records one file; false when it is not a candidate (temporary, op in progress, out of scope). */
	private file(dir: string, name: string): boolean {
		const disk = joinPath(dir, name);
		if (isTemp(name)) {
			this.temps.push(disk);
			return false;
		}
		const path = nfc(disk);
		if (this.active.has(path) || !this.inScope(path)) return false;
		this.files.push({ path, disk, diskName: name });
		return true;
	}
}

/** Files left in an engine folder: `.obsidx/displaced/` (§4) or `.obsidx/partial/`. */
async function listEngineDir(fs: VaultFs, dir: string): Promise<string[]> {
	if (!(await fs.exists(dir))) return [];
	const { files } = await fs.list(dir);
	return files.map((name) => joinPath(dir, name));
}

/** Engine-state rows the scan reads. */
interface ScanState {
	base: Map<string, BaseRow>;
	engineWrites: Map<string, EngineWrite>;
}

async function loadState(kv: KvStore): Promise<ScanState> {
	return kv.read(async (tx) => ({
		base: new Map(await tx.getAll("base")),
		engineWrites: new Map(await tx.getAll("engineWrites")),
	}));
}

/** Hash of one file; "busy" when it changed or could not be read, "gone" when it vanished. */
type HashOutcome = { sha: string } | "busy" | "gone";

/**
 * Reads and hashes a file, then stats it again: the hash only counts when both
 * stats agree, so the stat may be cached with it (§2 "mtime"). A read error
 * on a file that still exists defers it instead of hiding it: an absent entry
 * would read as a local deletion.
 */
async function hashFile(
	fs: VaultFs,
	device: DeviceProfile | undefined,
	f: Found,
	before: LocalStat,
): Promise<HashOutcome> {
	let sha: string;
	try {
		sha = device ? await hashLocal(fs, device, f.disk, before.size) : sha256Hex(await fs.read(f.disk));
	} catch {
		return (await fs.stat(f.disk)) === null ? "gone" : "busy";
	}
	const after = await fs.stat(f.disk);
	if (after === null) return "gone";
	if (after.mtime !== before.mtime || after.size !== before.size) return "busy";
	return { sha };
}

/**
 * Hashes of the previous scans of this engine instance, by NFC path, with
 * the stat they were taken under. Used when the base row's cached stat
 * misses (no base row: a new or suspended file; or a local change waiting
 * for its op, or a `verifyOnce` that a differing hash cannot lower), so such
 * a file is not rehashed on every cycle (I3). Held in memory only: a restart
 * rehashes once. Its owner drops the entries of every path it writes or
 * flags `verifyOnce`, so an entry always comes from a hash taken since.
 */
export type HashMemo = Map<string, { mtime: number; size: number; sha256: string }>;

/** Builds the entry of one file, hashing it when needed; null when it vanished. */
async function scanFile(
	fs: VaultFs,
	host: EditorHost,
	f: Found,
	row: BaseRow | undefined,
	now: number,
	refresh: HashRefresh[],
	memo: HashMemo | undefined,
	device: DeviceProfile | undefined,
): Promise<LocalEntry | null> {
	const st = await fs.stat(f.disk);
	if (st?.kind !== "file") return null;
	const entry: LocalEntry = {
		path: f.path,
		diskName: f.diskName,
		mtime: st.mtime,
		size: st.size,
		quiet: isQuiet(now, st.mtime, host.lastKeystroke(f.disk)),
	};
	if (entry.quiet || cacheHit(row, st)) return entry;
	// Too large to read here, skipped by the planner: never read (a whole read could exhaust a mobile bridge).
	if (device !== undefined && st.size > readCap(device, f.path)) return entry;
	// A stat within the mtime granularity of now, or in the future, may also be a later write's: never cached.
	const reliable = reliableStat(st, now) !== undefined;
	const known = memo?.get(f.path);
	if (known?.mtime === st.mtime && known.size === st.size) {
		entry.sha256 = known.sha256;
		if (row?.sha256 === known.sha256) refresh.push({ path: f.path, lMtime: st.mtime, lSize: st.size });
		return entry;
	}
	const hashed = await hashFile(fs, device, f, st);
	if (hashed === "gone") return null;
	if (hashed === "busy") return { ...entry, quiet: true };
	entry.sha256 = hashed.sha;
	if (!reliable) return entry;
	memo?.set(f.path, { mtime: st.mtime, size: st.size, sha256: hashed.sha });
	if (row?.sha256 === hashed.sha) refresh.push({ path: f.path, lMtime: st.mtime, lSize: st.size });
	return entry;
}

/**
 * Current disk hash of a scanned entry: the fresh hash, else the base hash
 * (a non-quiet entry left unhashed was a cached-stat hit); undefined when quiet.
 */
function diskSha(entry: LocalEntry, row: BaseRow | undefined): string | undefined {
	if (entry.quiet) return undefined;
	return entry.sha256 ?? row?.sha256;
}

/**
 * `engineWrites` records whose `written` content is on disk and in every open
 * view of the path (§2 "Écritures locales sûres" step 3).
 */
function settledEngineWrites(
	host: EditorHost,
	state: ScanState,
	local: ReadonlyMap<string, { entry: LocalEntry; disk: string }>,
): string[] {
	const out: string[] = [];
	for (const [path, ew] of state.engineWrites) {
		const found = local.get(path);
		const written = ew.written.sha256;
		if (!found || diskSha(found.entry, state.base.get(path)) !== written) continue;
		const views = host.openViewData(found.disk);
		if (views.every((data) => sha256Hex(utf8ToBytes(data)) === written)) out.push(path);
	}
	return out;
}

/** Commits the stat refreshes and the cleared `engineWrites` in one transaction. */
async function commitScan(kv: KvStore, refresh: readonly HashRefresh[], cleared: readonly string[]): Promise<void> {
	if (refresh.length === 0 && cleared.length === 0) return;
	await kv.transact(async (tx) => {
		for (const r of refresh) {
			const row = await tx.get("base", r.path);
			if (row) await tx.put("base", r.path, { ...row, lMtime: r.lMtime, lSize: r.lSize, verifyOnce: false });
		}
		for (const path of cleared) await tx.delete("engineWrites", path);
	});
}

/**
 * Scans the vault (§2 step 4). `inScope` is the single exclusion predicate
 * (§8); `activePaths` are the NFC paths of `started` journal ops, skipped;
 * `now` is the device time used for the quiet delay; `memo` (optional, kept
 * by the engine across cycles) avoids rehashing unchanged files the base
 * cache does not cover; `device` (optional) lets large files be hashed in
 * chunks (`hashLocal`) instead of read whole.
 */
export async function scanLocal(
	fs: VaultFs,
	host: EditorHost,
	kv: KvStore,
	inScope: (path: string) => boolean,
	now: number,
	activePaths: ReadonlySet<string>,
	memo?: HashMemo,
	device?: DeviceProfile,
): Promise<ScanResult> {
	const state = await loadState(kv);
	const walker = new Walker(fs, inScope, activePaths);
	await walker.walk("");
	const scanned = new Map<string, { entry: LocalEntry; disk: string }>();
	const hashRefresh: HashRefresh[] = [];
	for (const f of walker.files) {
		const entry = await scanFile(fs, host, f, state.base.get(f.path), now, hashRefresh, memo, device);
		if (entry) scanned.set(f.path, { entry, disk: f.disk });
	}
	if (memo) for (const path of [...memo.keys()]) if (!scanned.has(path)) memo.delete(path);
	const engineWritesCleared = settledEngineWrites(host, state, scanned);
	await commitScan(kv, hashRefresh, engineWritesCleared);
	const local = new Map([...scanned].map(([path, { entry }]) => [path, entry]));
	return {
		local,
		folders: walker.folders,
		localTemps: walker.temps,
		displaced: await listEngineDir(fs, DISPLACED_DIR),
		partials: await listEngineDir(fs, PARTIAL_DIR),
		hashRefresh,
		engineWritesCleared,
	};
}
