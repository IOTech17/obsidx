/**
 * Contracts shared by the sync engine and the simulation harness
 * (FakeInternxt, FakeVault). Pure types: no implementation lives here.
 * Section numbers (§n) refer to docs/SYNC_DESIGN.md v3.
 *
 * Conventions:
 *  - local paths are vault-relative, "/"-separated and NFC-normalized;
 *  - device times are epoch milliseconds (Clock.now), server times are the
 *    ISO-8601 strings the API sends (FileMeta.updatedAt, Date header);
 *  - remote items are identified by uuid, never by path (§1 "Identités").
 */

import type {
	ByteSink,
	ByteSource,
	FileMeta,
	FolderMeta,
	ItemStatus,
	Page,
	SyncQuery,
	TrashItem,
} from "../internxt/types";

// ---------------------------------------------------------------- ports

/** Runs the file-entry creation of an upload, possibly more than once ({@link SyncRemote.uploadNew}). */
type EntryRetry = (create: () => Promise<FileMeta>) => Promise<FileMeta>;

/**
 * The subset of InternxtClient the engine uses (§0 "Règle d'or"). It has no
 * `replace` and no permanent delete on purpose: the harness asserts they are
 * never reached.
 *
 * Name errors: creating, renaming or moving onto a name already taken in the
 * destination folder rejects with `NameConflictError` (HTTP 409, from
 * src/internxt/api.ts, §4). The server checks this atomically (probe V1), so
 * these calls are the "path claim" primitive of §3.
 */
export interface SyncRemote {
	/**
	 * Direct children of a folder (all pages). `dropped`: server items refused by the shape checks
	 * (src/internxt/dto.ts), absent from `files`/`folders`; above 0, the folder is not empty (§0).
	 */
	list(folderUuid: string): Promise<{ files: FileMeta[]; folders: FolderMeta[]; dropped?: number }>;
	/**
	 * Current metadata of one file. Status alone does not tell membership: the
	 * children of a trashed folder stay EXISTS (probe V2, §2 step 1).
	 */
	getFile(uuid: string): Promise<FileMeta>;
	/** Current metadata of one folder; used by the root guard and unconfirmed rows (§2 steps 1-2). */
	getFolder(uuid: string): Promise<FolderMeta>;
	/** Rejects with NameConflictError when the name is taken (§2 "Autres cas"). */
	createFolder(parentUuid: string, name: string): Promise<FolderMeta>;
	/**
	 * Uploads a new file under its final or temporary name: a path claim (§3).
	 * A {@link ByteSource} is streamed (read once, in order); its `seal` runs
	 * before the network object is finished, and its rejection is rethrown
	 * unchanged with nothing registered. `retryEntry`, when given, runs the
	 * file-entry creation, the last step once the bytes are in the bucket:
	 * it may call `create` again (same fileId, nothing uploaded or read again).
	 */
	uploadNew(
		folderUuid: string,
		name: string,
		content: Uint8Array | ByteSource,
		mtime: Date,
		retryEntry?: EntryRetry,
	): Promise<FileMeta>;
	/** Plaintext content by fileId; moved/archived files keep theirs (probe V5). */
	download(file: Pick<FileMeta, "fileId" | "size">): Promise<Uint8Array>;
	/**
	 * Same content as {@link download}, handed to `sink` in order, one chunk
	 * at a time. Every chunk is unverified until the promise resolves (the
	 * server hash is checked at the end). fileId null / size 0: no call to `sink`.
	 */
	downloadTo(file: Pick<FileMeta, "fileId" | "size">, sink: ByteSink): Promise<void>;
	/** Same-folder rename (`name` includes the extension): a path claim (§3). */
	renameFile(uuid: string, name: string): Promise<void>;
	/** Move, optionally renaming; used for retirement to the archive and remote renames (§0, §3). */
	moveFile(uuid: string, destinationFolderUuid: string, newName?: string): Promise<void>;
	/** Recoverable trash; only for archive purge, our own temporaries and folders listed empty (§0). */
	trash(items: TrashItem[]): Promise<void>;
	/**
	 * Same-parent folder rename: a path claim (409 when the name is taken, probe V11). Only for a folder
	 * moved within the root (§0, §2 "Dossiers"). Optional: without it, a local folder rename is synced
	 * file by file.
	 */
	renameFolder?(uuid: string, name: string): Promise<void>;
	/** Folder move within the root, optionally renaming (§0: never out of the root, never to the archive). */
	moveFolder?(uuid: string, destinationFolderUuid: string, newName?: string): Promise<void>;
	/** One page of the files delta, sorted by (updatedAt, uuid) with a stable cursor (probe V3). */
	filesDelta(query: SyncQuery): Promise<Page<FileMeta>>;
	/** One page of the folders delta (same ordering as filesDelta). */
	foldersDelta(query: SyncQuery): Promise<Page<FolderMeta>>;
	/**
	 * HTTP `Date` header of the most recent response, as ISO-8601, or null when
	 * unavailable (open question V8). Server clock for the full-listing
	 * high-water and the 24 h transition delay (§2).
	 */
	lastServerDate(): string | null;
}

/** Result of a local stat. */
export interface LocalStat {
	kind: "file" | "folder";
	/** Modification time, epoch ms, as reported by the platform. */
	mtime: number;
	size: number;
}

/**
 * Raw local file system of the vault (Obsidian DataAdapter on the device,
 * in-memory in FakeVault). Used for binaries, non-indexed files, local
 * temporaries and `.obsidx/` (§2 "Écritures locales sûres" 2b).
 */
export interface VaultFs {
	/** Exact on-disk names of the direct children of `dir` ("" = vault root); used by the case guard (§2 "Casse"). */
	list(dir: string): Promise<{ files: string[]; folders: string[] }>;
	/** null when the path does not exist. */
	stat(path: string): Promise<LocalStat | null>;
	read(path: string): Promise<Uint8Array>;
	/** Bytes [offset, offset+length) of a file; fewer only at EOF. Only called for files where `streams()` is true. */
	readRange(path: string, offset: number, length: number): Promise<Uint8Array>;
	/** Appends to an existing file (created by writeNew). `mtime` is requested on the final append. */
	append(path: string, bytes: Uint8Array, mtime?: number): Promise<void>;
	/**
	 * Writes a file at a path the caller checked to be absent (temporaries,
	 * mirror). `mtime` is a request: some platforms ignore it (§2 "mtime").
	 */
	writeNew(path: string, bytes: Uint8Array, mtime?: number): Promise<void>;
	/**
	 * Plain rename. Whether an existing target makes it fail or be overwritten
	 * is platform dependent (V10): callers always check `exists(to)` first.
	 */
	rename(from: string, to: string): Promise<void>;
	/** `caseSensitive` false = match the platform's own lookup (adapter.exists semantics). */
	exists(path: string, caseSensitive?: boolean): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	/**
	 * Permanent delete. Only for our own partial temporaries and for a
	 * displaced file whose hash equals the expected one (§2 2b, §4).
	 */
	remove(path: string): Promise<void>;
	/**
	 * Removes an empty folder; rejects (ENOTEMPTY) if it holds anything, so a
	 * file created meanwhile is never carried away (§2 "Dossiers vides").
	 */
	rmdir(path: string): Promise<void>;
	/** Recoverable delete of a non-indexed file: system trash, else `.trash/` (§2 2c). */
	trash(path: string): Promise<void>;
	/**
	 * Case-sensitivity probe (§2 "Casse"): writes `.obsidx/case-probe` and
	 * tests `.obsidx/CASE-PROBE`. Result is cached in Meta.caseSensitive.
	 */
	probeCaseSensitive(): Promise<boolean>;
}

/** Vault change notification used to mark dirty paths between scans (§7). */
export type VaultEvent =
	| { type: "create" | "modify" | "delete"; path: string }
	| {
			type: "rename";
			path: string;
			oldPath: string;
			/** A folder moved with its subtree (§2 "Dossiers"); absent for a file. Its descendants get their own events. */
			kind?: "folder";
	  };

/**
 * Obsidian-level operations on indexed files and open editors (§2
 * "Écritures locales sûres" steps 1, 2a, 2c). Only src/plugin/ implements it
 * against the `obsidian` API.
 */
export interface EditorHost {
	/** Whether the path is an indexed TFile (else VaultFs is used). */
	isIndexed(path: string): boolean;
	/** `await view.save()` on every TextFileView showing `path` (step 1). */
	flushOpenViews(path: string): Promise<void>;
	/** In-memory `data` of the open text views on `path`; used to clear engineWrites (step 3). */
	openViewData(path: string): string[];
	/** Device time of the last `editor-change` on `path`, for the quiet delay (§2 step 4). */
	lastKeystroke(path: string): number | undefined;
	/** Fresh text read from disk (`vault.read`, never `cachedRead`). */
	readNote(path: string): Promise<string>;
	/**
	 * Atomic compare-and-write through `vault.process` (step 2a): writes `next`
	 * only if the current content is exactly `expected`, else writes nothing
	 * (the callback throws, it never returns the old text).
	 */
	processNote(path: string, expected: string, next: string, mtime?: number): Promise<"written" | "aborted">;
	/** `app.vault.rename`, so an open editor follows the file (§2 "Renommages", "Conflit"). */
	renameIndexed(from: string, to: string): Promise<void>;
	/**
	 * `app.fileManager.trashFile`: honours the user's trash setting and closes
	 * the views on the file (§2 2c).
	 */
	trashFile(path: string): Promise<void>;
	/** Subscribes to vault events; returns the unsubscribe function. */
	onVaultEvent(listener: (event: VaultEvent) => void): () => void;
}

/** Store name → row type of the IndexedDB database (§1 "État local"). */
export interface StoreRows {
	base: BaseRow;
	remote: RemoteRow;
	folders: FolderRow;
	journal: JournalOp;
	engineWrites: EngineWrite;
	folderBase: FolderBaseRow;
	/** Archived versions this device retired, keyed by archive uuid (§2 "Versions précédentes"). */
	retirements: RetirementRow;
	/** Single row under the key "meta". */
	meta: Meta;
}

export type StoreName = keyof StoreRows;

/** Operations available inside one transaction. */
export interface KvTx {
	get<S extends StoreName>(store: S, key: string): Promise<StoreRows[S] | undefined>;
	getAll<S extends StoreName>(store: S): Promise<[string, StoreRows[S]][]>;
	put<S extends StoreName>(store: S, key: string, value: StoreRows[S]): Promise<void>;
	delete(store: StoreName, key: string): Promise<void>;
}

/**
 * Transactional key-value store (IndexedDB `obsidx/<linkedVaultId>/<instanceId>`,
 * §1). A transaction is all-or-nothing: after a crash only committed
 * transactions survive (§2 step 6, §10). As with IndexedDB, the callback
 * must only await KvTx calls, never network or file I/O.
 */
export interface KvStore {
	read<T>(fn: (tx: KvTx) => Promise<T>): Promise<T>;
	transact<T>(fn: (tx: KvTx) => Promise<T>): Promise<T>;
}

/** Per-vault-registration localStorage holding the instanceId (§1 "Identités d'installation"). */
export interface InstanceStore {
	load(): string | null;
	save(instanceId: string): void;
}

/** Device clock and timers (injected so the harness controls time, §10). */
export interface Clock {
	/** Device time, epoch ms. Never compared across devices (§3). */
	now(): number;
	sleep(ms: number): Promise<void>;
}

// ---------------------------------------------------------------- rows

/** Last state both sides agreed on, keyed by NFC path (§1 store `base`). */
export interface BaseRow {
	uuid: string;
	folderUuid: string;
	fileId: string | null;
	size: number;
	/** Remote modificationTime. With fileId and size, defines "R changed" (§1 "Identités"). */
	rMtime: string;
	/** Remote updatedAt at commit (monotone filter reference). */
	updatedAt: string;
	sha256: string;
	/** Cached local stat; absent when no reliable stat could be taken (§2 "mtime"). */
	lMtime?: number;
	lSize?: number;
	/** Rehash once on the next scan even if (mtime, size) match. */
	verifyOnce: boolean;
}

/** Persistent remote snapshot of one file under the root, `.obsidx/` included (§1 store `remote`). */
export interface RemoteRow {
	meta: FileMeta;
	/**
	 * Device time of the first read that returned the current `meta.updatedAt`
	 * (reset when it advances). Without a `Date` header, `now − firstSeenAt`
	 * stands in for the server age of the last change, e.g. a retirement (§2 "En transition").
	 */
	firstSeenAt: number;
	/**
	 * Distinct cycles whose reads (delta page, listing or getFile) returned the
	 * current `meta.updatedAt` (or the same state under an older stamp: clock
	 * skew between API instances, v3.34), counted at most once per cycle; reset
	 * to 1 when it advances. A local edit follows a remote rename only from 2 on (§2 "Renommage distant").
	 */
	observations: number;
	/** Not seen by the last full listing: resolve with getFile before deciding (§2 step 1). */
	unconfirmed: boolean;
}

/** Remote folder tree under the root, keyed by uuid (§1 store `folders`). */
export interface FolderRow {
	parentUuid: string | null;
	name: string;
	status: ItemStatus;
	updatedAt: string;
	unconfirmed: boolean;
	/** Device time of the first read of the current `updatedAt` (reorder exception of the monotone filter, kv-rows). */
	seenAt?: number;
}

/**
 * A folder both sides agreed exists (§2 "Dossiers", store `folderBase`), keyed by the path key of the device
 * (`pathKey`: NFC, folded when case-insensitive). Written only when an op completes (create, adopt, move),
 * deleted when one removes or forgets it: a row is never predicted.
 */
export interface FolderBaseRow {
	/** Exact vault path. */
	path: string;
	/** The remote folder agreed on. */
	uuid: string;
}

/**
 * One version this device moved (or uploaded) into the archive (§2 "Versions précédentes"), keyed by its archive
 * uuid: archive names carry the base name only, so this is what ties a version to its path. Dropped when the
 * archive purge trashes it.
 */
export interface RetirementRow {
	/** Vault path of the file it was a version of, when archived. */
	path: string;
	/** Device time of the archiving. */
	at: number;
	reason: RetireReason;
	/** Name of this device then. */
	device: string;
}

/** Engine's last local write on a path, keyed by path (§2 step 3 "engineWrites"). */
export interface EngineWrite {
	prevBase: { fileId: string | null; sha256: string };
	written: { fileId: string | null; sha256: string };
	at: number;
}

/** Journal phases (§2 step 6). `planned` ops are dropped on restart, `started` ops are recovered (§4). */
type JournalPhase = "planned" | "started" | "done";

/** One journaled operation, keyed by opId (§1 store `journal`). */
export interface JournalOp {
	/** Random id of OP_ID_LENGTH characters in [0-9a-z] (src/sync/paths.ts), embedded in temporary and archive names (§1). */
	opId: string;
	op: PlanOp;
	phase: JournalPhase;
	/** Base row the op started from, for merge and recovery. */
	prevBase?: Pick<BaseRow, "uuid" | "fileId" | "sha256">;
	/** Device time; also the timestamp of conflict names, so a retry yields the same name (§2 "Conflit"). */
	createdAt: number;
	/** Device time; recovery waits startedAt + 60 s before concluding absence (§4). */
	startedAt?: number;
	/**
	 * Folder uuid a new version's temporary is sent into, noted before the upload (§4 "Nouvelle version"):
	 * recovery lists it by uuid, wherever other devices moved the folder since.
	 */
	tempFolder?: string;
	/** Remote file produced, once known (temporary or final). */
	result?: { uuid: string; fileId: string | null; sha256: string };
	/** Predecessor snapshot the plan was based on: u0 (new version, retire) or `theirs` (merge) (§3). */
	pred?: { uuid: string; fileId: string | null };
	/** Conflict name actually used, resolved at run time (`conflictPath` is only a hint, §2 "Conflit"). */
	chosenPath?: string;
	/** Recovery listings that did not find this op's temporary; absence needs two and 60 s (§4). */
	absentListings?: number;
	/** Progress marks that cannot be read back from the world (§4). */
	step?: "renamed-local" | "uploaded-ours";
	/** Merge: the pre-merge local version uploaded into the archive (§5), the `prevBase` of its engineWrites row. */
	ours?: { uuid: string; fileId: string | null; sha256: string };
}

/**
 * Remote deletion awaiting its second, direct read (§2 "D*"). Keyed by the
 * base path of a file, or by `<folder path>/\0<uuid>` for a folder-level proof: a
 * folder trashed or moved out of the root with its children still EXISTS
 * (V2) is proven once for its whole subtree, `uuid` being the folder's.
 */
export interface PendingDelete {
	uuid: string;
	/** Device time of the first proof; the confirming read happens ≥ `proofDelayMs` later. */
	firstAt: number;
	/** Folder-level proof: the second read is a getFolder of `uuid` and its chain. */
	folder?: true;
}

/**
 * A matured deletion proof an op of the plan consumed (§2 "D*"): its `pendingDeletes` key and entry, put
 * back by the executor when the op aborts before changing anything.
 */
export interface ConsumedProof {
	key: string;
	entry: PendingDelete;
}

/** One executed deletion counted by the mass-delete guard (§6). */
export interface DeleteWindowEntry {
	at: number;
	count: number;
	side: "local" | "remote";
}

/**
 * Deletions the user confirmed (§6), kept for 24 h so the later batches of
 * the same subtree pass without a new pause: whole folder subtrees, and loose
 * files by exact path. Nothing outside what was shown is ever covered.
 */
export interface DeleteApproval {
	side: "local" | "remote";
	/** Folder paths: every deletion below one of them is covered. */
	folders: string[];
	/** Exact paths of the loose files shown. */
	files: string[];
	/** Device time of the confirmation. */
	at: number;
}

/**
 * A file retired here because its folder was deleted here (§2 "Dossiers", "Courses"), kept until that
 * deletion is settled: the folder gone remotely (the deletion won), present here again, or renamed or moved
 * by another device, which brings the file back from the archive (`restore-retired`).
 */
export interface FolderRetirement {
	/** The retired file (its uuid survives the move into the archive). */
	uuid: string;
	/** Its base path when retired. */
	path: string;
	/** The remote folder that held it. */
	folderUuid: string;
}

/**
 * An archived version the user chose to restore (§2 "Versions précédentes"): over the synced file at `path`, as
 * a new version, or beside it as a new file at the absent `copyPath`. Planned once, never retried.
 */
export interface RestoreRequest {
	/** The archived uuid. */
	uuid: string;
	/** The vault file it is a version of. */
	path: string;
	/** Restore as a copy at this absent path instead. */
	copyPath?: string;
}

/** A folder that held synced files (§2 "Dossiers vides"). */
export interface KnownFolder {
	/** Vault path. */
	path: string;
	/** The remote folder that held them, when known: only this very folder is ever removed remotely. */
	uuid?: string;
}

/** Delta high-water: updatedAt of the last item of the last committed page (§2 step 1). */
interface DeltaHighWater {
	files: string | null;
	folders: string | null;
}

/** Singleton engine state (§1 store `meta`). */
export interface Meta {
	rootUuid: string;
	/** Parent of the root at link time: the root guard stops when it moves (§2 step 2). Absent on older rows. */
	rootParentUuid?: string;
	obsidxUuid: string;
	/** Root marker; its disappearance stops sync (§2 step 2, §6). */
	vaultJsonUuid: string;
	linkedVaultId: string;
	instanceId: string;
	/** Cached result of VaultFs.probeCaseSensitive. */
	caseSensitive: boolean;
	deltaHighWater: DeltaHighWater;
	/** Device time of the last full recursive listing (every 24 h). */
	lastFullReconcile: number | null;
	/**
	 * Resumable full listing in progress. `request`: the forced-listing request it runs for (§9 "Suspension",
	 * v3.36), absent for a due one.
	 */
	listing?: { serverStart: string; doneFolders: string[]; request?: number };
	/** Path → pending remote deletion. */
	pendingDeletes: Record<string, PendingDelete>;
	/** Sliding 24 h window of executed deletions. */
	deleteWindow: DeleteWindowEntry[];
	/** Confirmed deletion subtrees and files of the last 24 h (§6). Absent on older rows. */
	deleteApprovals?: DeleteApproval[];
	/**
	 * Folders that held synced files (§2 "Dossiers vides"): one gone on one side is removed, empty, on the
	 * other; a folder never known (created empty by the user) never is. Absent on older rows.
	 */
	knownFolders?: KnownFolder[];
	/**
	 * Set once the one-time folder migration ran (§2 "Dossiers", from `knownFolders` to `folderBase`):
	 * from then on a local folder without base row is new content. Absent on older rows.
	 */
	folderSyncMigrated?: boolean;
	/** Files retired with their deleted folder, until that deletion is settled (§2 "Dossiers"). Absent = none. */
	folderRetirements?: FolderRetirement[];
	/** Hash of the scope settings; a change forgets out-of-scope rows (§6). */
	scopeHash: string;
}

// ---------------------------------------------------------------- planning

/** One local file from the scan (§2 step 4). */
export interface LocalEntry {
	/** NFC path as planned. */
	path: string;
	/** Exact on-disk name of the last segment, case included (case guard, §2 "Casse"). */
	diskName: string;
	mtime: number;
	size: number;
	/** Set when hashed this cycle (changed or verifyOnce); else the cached base hash applies. */
	sha256?: string;
	/** Inside the quiet delay (mtime or keystroke < 5 s): deferred this cycle. */
	quiet: boolean;
}

/** Operating system of a device; decides which remote names it can represent (§2 "Autres cas"). */
export type Platform = "windows" | "macos" | "linux" | "android" | "ios";

/** Device profile that shapes the scope (§7, §8). */
export interface DeviceProfile {
	platform: Platform;
	caseSensitive: boolean;
	mobile: boolean;
	/**
	 * Largest local file this device uploads (§7): a larger one is kept, reported and never uploaded from here
	 * ("too-large-upload"); its row is suspended, never read as a deletion.
	 */
	maxUploadSize: number;
	/** Largest remote file this device downloads (§7): a larger one is skipped, reported, its row suspended. */
	maxDownloadSize: number;
	/**
	 * Largest file this device uploads as one body (§7). A file above it and below 100 MiB, where the server
	 * refuses a multipart upload, is never uploaded from here ("too-large-upload"). Absent = no such gap.
	 */
	maxSinglePartUpload?: number;
	/**
	 * Non-.md files larger than this are hashed (readRange) and downloaded (ranged GET, append) in chunks, and
	 * read in chunks for an upload. Absent = never.
	 */
	chunkAbove?: number;
	/**
	 * Largest .md synced either way; notes are always whole-file (editor text, diff3, vault.process). Absent =
	 * the smaller of maxUploadSize and maxDownloadSize.
	 */
	maxNoteSize?: number;
	/** Display name used in conflict names. */
	name: string;
}

/** One local folder from the scan (§2 "Dossiers vides"). */
export interface LocalFolder {
	/** Exact on-disk path. */
	path: string;
	/** Holds something the scan does not plan: an out-of-scope file or folder, a temporary, an op in progress. */
	foreign: boolean;
}

/**
 * Mass-delete guard thresholds (§6, setting, off by default): a side pauses when its deletions of the last
 * 24 h exceed `count` files and `percent` % of the base; a null limit is not checked.
 */
export interface MassDeleteLimits {
	count: number | null;
	percent: number | null;
}

/** Input of the pure planner `plan(input) → PlanResult` (§2 step 5). No I/O. */
export interface PlanInput {
	/** Keyed by NFC path. */
	base: ReadonlyMap<string, BaseRow>;
	/** Keyed by NFC path, after the exclusion predicate. */
	local: ReadonlyMap<string, LocalEntry>;
	/** Keyed by uuid: the persistent snapshot, never the cycle's delta batch. */
	remote: ReadonlyMap<string, RemoteRow>;
	/** Keyed by uuid. */
	folders: ReadonlyMap<string, FolderRow>;
	journal: readonly JournalOp[];
	engineWrites: ReadonlyMap<string, EngineWrite>;
	meta: Meta;
	/**
	 * Local renames observed since the last cycle (§2 "Renommages"); `kind` "folder" for a folder (absent = file).
	 * `waits`: consecutive plans the folder move of this rename waited for its target's chain (a held rename).
	 */
	localRenames: readonly { from: string; to: string; kind?: "folder"; waits?: number }[];
	/**
	 * Consecutive plans the folder move of a folder that follows the server (no vault event) waited for its
	 * target's chain, by folder uuid: the previous plan's `moveWaits` (§2 "Dossiers"). Absent = none.
	 */
	moveWaits?: ReadonlyMap<string, number>;
	/**
	 * Folder moves the server refused (409) this run, by folder uuid: the target path of the refused move
	 * (§2 "Dossiers"). A local rename of that folder onto that target then moves its files one by one, by uuid.
	 * Kept in memory by the engine; absent = none.
	 */
	refusedMoves?: ReadonlyMap<string, string>;
	/** Single exclusion predicate applied to both sides (§8). */
	inScope: (path: string) => boolean;
	device: DeviceProfile;
	/** Device time, epoch ms. */
	now: number;
	/** Server time (Date header), or null (§2 "En transition"). */
	serverNow: string | null;
	/**
	 * The paused deletions the user just confirmed (§6), as shown: per side, the folder subtrees and loose
	 * files of the pause. They join `meta.deleteApprovals`; anything outside them is checked as usual.
	 */
	deleteConfirmed?: readonly DeleteConfirmation[];
	/** Mass-delete guard (§6); absent = off (the default setting). */
	massDelete?: MassDeleteLimits;
	/** Archived versions the user chose to restore (§2 "Versions précédentes"); absent = none. */
	restores?: readonly RestoreRequest[];
	/** Local folders under the vault (in scope), keyed by NFC path (§2 "Dossiers vides"). Absent = none known. */
	localFolders?: ReadonlyMap<string, LocalFolder>;
	/** 3-way merge of `.md` edited on both sides (§5); false = conflict copy instead. Default true. */
	mergeMarkdown?: boolean;
	/**
	 * Folders both sides agreed on (store `folderBase`), by store key (§2 "Dossiers"). Present: folders are
	 * synced entities (created, removed, moved). Absent: the legacy `knownFolders` rules of §2 "Dossiers
	 * vides" apply, until the engine passes the store.
	 */
	folderBase?: ReadonlyMap<string, FolderBaseRow>;
	/** `app.vault.configDir`: no folder under it is a synced entity (§8). Default ".obsidian". */
	configDir?: string;
	/**
	 * Uuids of matured pending deletes read directly (getFile, getFolder of the
	 * chain) this cycle: only these may confirm a `D*` proof (§2 "D*").
	 */
	directReads: ReadonlySet<string>;
	/**
	 * Deletion proof delay (§2 "D*", a setting): minimum gap between the two
	 * reads of a proof, and after our last write on the path.
	 */
	proofDelayMs: number;
}

/** The plan input as the executor and recovery see it: the proof delay is the planner's only. */
export type ExecSnapshot = Omit<PlanInput, "proofDelayMs">;

/** Remote archive reason (§0, §1). */
export type RetireReason = "e" | "d";

/**
 * Operations produced by the planner (§2 "Table de décision"). Each executed
 * op is journaled as a JournalOp.
 */
export type PlanOp =
	/** N,∅ and M,D*: upload directly to `path` (path claim; 409 → replan as N,N). */
	| { kind: "upload"; path: string; expectedSha: string }
	/** M,= or clean merge: temporary, re-verify, retire `predecessorUuid` ~e~, claim `path` (§3). */
	| { kind: "new-version"; path: string; predecessorUuid: string; expectedSha: string }
	/**
	 * ∅,N / =,M / D,M: download, then safe local write (§2 2a/2b); `expectedSha`
	 * null = path absent. `compareOnly`: N,N of equal size, adopt if identical
	 * else conflict, never overwrite. `restore`: an archived version the user chose (§2 "Versions
	 * précédentes"), written like a user edit: the base row is kept (the next cycle sends a new version,
	 * the current one going to the archive) or, at an absent path, none is written (the next cycle uploads it).
	 */
	| {
			kind: "download";
			path: string;
			uuid: string;
			expectedSha: string | null;
			compareOnly?: boolean;
			restore?: true;
	  }
	/** M,M on an eligible .md: fetch base by fileId, diff3 (§5). */
	| { kind: "merge"; path: string; baseFileId: string | null; theirsUuid: string; oursSha: string }
	/**
	 * Keep both: rename local to `conflictPath`, upload it, download theirs to `path` (§2 "Conflit").
	 * `theirsUuid` null: `path` is a remote folder (§2 "Fichier ↔ dossier"), so only the
	 * rename and upload happen and the base row of `path`, if any, is dropped.
	 */
	| { kind: "conflict"; path: string; conflictPath: string; theirsUuid: string | null; oursSha: string }
	/**
	 * D,=: retire to the archive after a fresh getFile check (§2 table). `confirmed`: a user confirmation
	 * covers it (§6), so it is not counted in the guard's window.
	 */
	| {
			kind: "retire";
			path: string;
			uuid: string;
			reason: RetireReason;
			confirmed?: true;
			/**
			 * Retired because its folder was deleted here (§2 "Dossiers"): the remote folder holding it. The commit
			 * records a {@link FolderRetirement}, so a rename of that folder (or an ancestor) landing meanwhile
			 * brings the file back (rename wins over deletion).
			 */
			folderUuid?: string;
	  }
	/**
	 * =,D* (`cause` "delete", counted by the mass-delete guard unless `confirmed`) or old path of a
	 * remote rename (`cause` "rename", not counted): safe local trash (§2 2c, §6).
	 */
	| { kind: "local-trash"; path: string; expectedSha: string; cause: "delete" | "rename"; confirmed?: true }
	/**
	 * A known folder empty on both sides (§2 "Dossiers vides"): local `rmdir` (never recursive) or remote
	 * `trash` of folder `uuid`, each only after a fresh listing finds it empty.
	 */
	| { kind: "remove-folder"; side: "local" | "remote"; path: string; uuid?: string }
	/**
	 * A folder present on one side only, without base row (§2 "Dossiers"): remote `ensureFolder` (409 adopts
	 * the existing one) or local `mkdir` of the remote folder `uuid`. Commits the `folderBase` row.
	 */
	| { kind: "create-folder"; side: "remote"; path: string }
	| { kind: "create-folder"; side: "local"; path: string; uuid: string }
	/** A folder present on both sides without (or with another) base row: records it, no I/O. */
	| { kind: "adopt-folder"; path: string; uuid: string }
	/**
	 * Rename wins over deletion (§2 "Dossiers"): a file this device retired with its deleted folder, whose
	 * folder another device renamed or moved meanwhile, goes back from the archive into that folder (by
	 * uuid, original name) at `path`, its current place. Never over an occupant: a 409 leaves it archived.
	 */
	| { kind: "restore-retired"; path: string; uuid: string; folderUuid: string }
	/** A folder gone on both sides, or whose deletion lost to a rename: drops its row, no I/O. */
	| { kind: "forget-folder"; path: string }
	/**
	 * Folder rename or move (§2 "Dossiers"). `local`: `rename(path, toPath)` of the local folder after a remote
	 * one (a temporary for a case-only rename on a case-insensitive disk). `remote`: `renameFolder`/`moveFolder`
	 * of `uuid` within the root after a local one; 409 aborts, and the next plan moves the files one by one
	 * (`PlanInput.refusedMoves`). The commit re-keys
	 * the base and folder rows of the subtree from `basePath` (default `path`) to `toPath`. `ontoStrangers`: the
	 * move waited past its bound on rows of other entities no plan decides (suspended), at the very paths its rows
	 * take, and goes through onto them; the executor does not abort on them.
	 */
	| {
			kind: "move-folder";
			side: "local" | "remote";
			path: string;
			toPath: string;
			uuid: string;
			basePath?: string;
			ontoStrangers?: true;
	  }
	/**
	 * Local rename with R `=`: move/rename u0 onto `toPath` (path claim); the base
	 * row follows. Also moves a remote file out of the way of a local folder
	 * (§2 "Fichier ↔ dossier"), only when it has no base row.
	 */
	| { kind: "remote-move"; path: string; toPath: string; uuid: string }
	/** Remote rename (ρ): rename the local file, carrying a local edit if any (§2 "Renommage distant"). */
	| { kind: "local-move"; path: string; toPath: string; uuid: string }
	/**
	 * Case-only rename of the last segment (§2 "Casse"). Remote side: `renameFile(uuid,
	 * baseName(toPath))` in u0's current folder; local side: through a temporary on
	 * case-insensitive disks. The base row moves to `toPath` unchanged, so a concurrent
	 * content change is planned on the next cycle.
	 */
	| { kind: "case-rename"; side: "local" | "remote"; path: string; toPath: string; uuid: string }
	/** Identical contents on both sides: record the base row. */
	| { kind: "adopt"; path: string; uuid: string; sha256: string }
	/** D,D, D,ρ or scope change: drop the base row, no I/O. */
	| { kind: "forget"; path: string }
	/** Archive purge after the retention delay (§6). */
	| { kind: "purge-archive"; uuid: string };

/** Something the planner reports instead of acting on (§2 "Autres cas", §6). */
export interface PlanNotice {
	path: string;
	reason:
		| "case-collision"
		/**
		 * A file and a folder of the same name on the server (V13; same folded name on a case-insensitive
		 * device), which a disk cannot hold: both ignored, rows suspended, nothing renamed or removed (§2).
		 */
		| "file-folder-collision"
		| "forbidden-name"
		| "too-large"
		/** A local file above this device's upload limit: kept here, not uploaded, its row untouched (§7). */
		| "too-large-upload"
		| "suspended"
		| "transition"
		| "quiet"
		| "awaiting-delete-proof"
		/** L=M on a remote rename seen by a single read: a direct read is requested (§2 "Renommage distant"). */
		| "awaiting-rename-proof"
		| "unconfirmed"
		/** Changed local stat without a hash: the scan must hash it (§2 step 4). */
		| "unhashed"
		/** Migration (§2 "Dossiers"): an empty remote folder recreated locally; deleting it here propagates. */
		| "folder-recreated"
		/**
		 * A version restore not run (§2 "Versions précédentes"): the file is not in sync here (unsynced edit,
		 * remote change, transition), the copy path is taken, or the version left the archive or is too large.
		 */
		| "restore-blocked"
		/**
		 * A folder move that waited two cycles of plans for a move of its target's chain (stuck in the journal,
		 * or a chain that cannot follow here): it stops asking for replans, its subtrees stay held (§2 "Dossiers").
		 */
		| "folder-move-blocked"
		/**
		 * An op (by its path; an archive purge by its uuid) whose run aborted on the same inputs in several
		 * consecutive cycles: not run, tried again after a growing delay or when its inputs change (§2 étape 6).
		 */
		| "postponed";
}

/**
 * What one confirmation covers (§6): a deleted folder subtree (the topmost folder gone on the side the
 * deletion comes from), or the loose files of the plan, by exact path.
 */
export type DeleteUnit = { kind: "folder"; path: string; count: number } | { kind: "files"; paths: string[] };

/** One side of the plan stopped by the mass-delete guard (§6). */
export interface MassDeletePause {
	side: "local" | "remote";
	/** Deletions already executed in the sliding 24 h window. */
	recent: number;
	/** Deletions of this plan, withheld until the user confirms. */
	planned: number;
	threshold: number;
	/** The withheld deletions, by subtree and loose files: what a confirmation covers. */
	units: DeleteUnit[];
}

/** A mass deletion the user confirmed for one side (§6): the subtrees and files of the pause they were shown. */
export interface DeleteConfirmation {
	side: "local" | "remote";
	folders: string[];
	files: string[];
}

/** Output of the planner. */
export interface PlanResult {
	ops: PlanOp[];
	notices: PlanNotice[];
	/** Updated pending deletes (first proofs recorded, confirmed ones removed). */
	pendingDeletes: Record<string, PendingDelete>;
	/** The proofs the ops of the plan consumed, by op: kept if the op aborts before any change (§2 "D*"). */
	consumedProofs: ReadonlyMap<PlanOp, ConsumedProof>;
	/** Uuids to read directly (getFile) before the next plan; each read is an observation (§2 "Renommage distant"). */
	reread: string[];
	/** Schedule a confirmation cycle (§9). */
	needsConfirmationCycle: boolean;
	/** A deletion or rename proof awaits its second read: the confirmation cycle follows the proof delay (§9). */
	awaitsProof: boolean;
	/** Sides whose deletions were withheld by the mass-delete guard; empty when none (§6). */
	paused: MassDeletePause[];
	/** Sides whose deletions a confirmation let through: their 24 h window restarts (§6). */
	released: ("local" | "remote")[];
	/** Approvals to keep in `meta.deleteApprovals` (the unexpired ones plus this cycle's confirmations). */
	approvals: DeleteApproval[];
	/** Next `meta.knownFolders` (§2 "Dossiers vides"); empty once `folderBase` replaced them. */
	knownFolders: KnownFolder[];
	/** The one-time folder migration is complete: set `meta.folderSyncMigrated` and drop `knownFolders`. */
	folderSyncMigrated?: true;
	/** Next `meta.folderRetirements`, the settled ones dropped; absent when there were none (§2 "Dossiers"). */
	folderRetirements?: FolderRetirement[];
	/** The plan moves folders: replan right after executing it, their subtrees were skipped (§2 "Dossiers"). */
	replan?: true;
	/**
	 * Vault folder renames of the moves that wait for the replan, and vault renames of folders and files into
	 * or out of a subtree this plan moves: given back to it (§2 "Dossiers"), at the paths the finished moves
	 * give them.
	 */
	heldRenames?: { from: string; to: string; kind?: "folder"; waits?: number }[];
	/** The moves without a vault event that waited for their target's chain: the next plan's `moveWaits`. */
	moveWaits?: Map<string, number>;
	/** The refused folder moves whose rename is held for the next plan (the files not all moved): its `refusedMoves`. */
	refusedMoves?: Map<string, string>;
}
