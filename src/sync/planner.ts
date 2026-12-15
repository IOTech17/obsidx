/**
 * Pure planner (§2 step 5): compares `base` with the persistent remote
 * snapshot and the local scan, path by path, and returns the operations of
 * the decision table. No I/O and no clock: time comes from the input.
 *
 * Assumption (§2 step 1, "D*"): before planning, the engine resolves
 * `unconfirmed` rows and re-reads with getFile/getFolder the uuids of
 * `meta.pendingDeletes` older than `proofDelayMs`, listed in `directReads`: a matured
 * pending delete in that set whose row still says "gone" is the second,
 * direct read. Likewise it reads with getFile the uuids of the previous
 * plan's `reread` (§2 "Renommage distant").
 */

import type { FileMeta } from "../internxt/types";
import { applyMassDeleteGuard } from "./guards";
import {
	ancestorsOf,
	baseNameOf,
	conflictPath,
	fold,
	hasForbiddenName,
	isMarkdown,
	joinPath,
	nfc,
	parentOf,
	pathKey,
} from "./paths";
import { FolderTree, type LocatedFile, locateFile } from "./remote-index";
import { isAlwaysExcluded } from "./scope";
import { downloadCap, noteCap, readCap, uploadable } from "./stream";
import type {
	BaseRow,
	ConsumedProof,
	FolderBaseRow,
	FolderRetirement,
	KnownFolder,
	LocalEntry,
	PendingDelete,
	PlanInput,
	PlanNotice,
	PlanOp,
	PlanResult,
	RestoreRequest,
} from "./types";

/** Folder that cut a file off the root while the file itself stays EXISTS (V2): trashed, deleted or moved out. */
interface CutFolder {
	uuid: string;
	/** Former path of the folder, from the base path of the file (or the folder chain, §2 "Dossiers vides"). */
	path: string;
}

/**
 * Default delay between the two reads of a deletion proof, and after our last
 * write (§2 "D*"); the setting flows in as `PlanInput.proofDelayMs`.
 */
export const DEFAULT_PROOF_DELAY_MS = 15_000;
/**
 * Margin on server timestamps from different API instances (V3: second
 * precision; instance clocks differ by a few seconds), when a file's
 * updatedAt is compared with its cut folder's (§2 "Preuve au niveau du dossier").
 */
const SERVER_SKEW_MS = 10_000;
/** Age after which a `~e~` retirement without successor counts as `~d~` (§2 "En transition"). */
export const TRANSITION_MS = 24 * 60 * 60 * 1000;
/** Archive retention before purge (§6). */
export const ARCHIVE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** Reads of a remote rename before a local edit follows it (§2 "Renommage distant"). */
const RENAME_OBSERVATIONS = 2;
/**
 * Consecutive plans a folder renamed here may wait for its target's chain (§2 "Dossiers"): a whole cycle of
 * replans (the engine's MAX_PLAN_PASSES). A chain that moves settles within it; a longer wait has no end.
 */
const MAX_MOVE_WAITS = 4;
/**
 * Consecutive plans any folder move may wait for its target's chain while asking for replans (§2 "Dossiers"):
 * two cycles of them, so a held rename's move back (past MAX_MOVE_WAITS) settles first. A longer wait has a
 * blocker no replan clears (a move stuck in the journal, a chain that cannot follow here): the move stops
 * asking for replans, its subtrees stay held, it is reported and checked again by each regular cycle.
 */
const MAX_FOLLOW_WAITS = 2 * MAX_MOVE_WAITS;

/** Remote file occupying a user path. */
interface Occupant {
	file: LocatedFile;
	path: string;
}

/** Everything known about one path key (folded on a case-insensitive device). */
interface Slot {
	key: string;
	base: { path: string; row: BaseRow }[];
	local: LocalEntry[];
	occupants: Occupant[];
	/** An unconfirmed remote file or folder was last seen here. */
	unconfirmed: boolean;
}

/** L relative to the base. */
type LocalState = { s: "D" } | { s: "=" | "M"; entry: LocalEntry; sha: string };

/** R relative to the base (§2 "État distant d'un chemin"). */
type RemoteState =
	| { s: "=" | "M"; occupant: Occupant }
	| { s: "rho"; to: string }
	| { s: "D*"; uuid: string; folder?: CutFolder; landedAfter?: boolean }
	| { s: "T" }
	| { s: "S"; reason: PlanNotice["reason"]; renamedAway: boolean }
	| { s: "unknown" };

/**
 * Op kinds in execution order (§2 step 6, "Dossiers"): folder moves, folder creations, uploads before
 * retirements, creations before deletions, empty folders last.
 */
const OP_ORDER: Record<PlanOp["kind"], number> = {
	"move-folder": 0,
	"create-folder": 1,
	upload: 2,
	"new-version": 3,
	merge: 4,
	conflict: 5,
	download: 6,
	adopt: 7,
	"adopt-folder": 8,
	"remote-move": 9,
	"local-move": 10,
	"case-rename": 11,
	forget: 12,
	"forget-folder": 13,
	"restore-retired": 14,
	retire: 15,
	"local-trash": 16,
	"remove-folder": 17,
	"purge-archive": 18,
};

/** R of a folder row (§2 "Dossiers"): at its path, renamed or moved within the root, gone, or unconfirmed. */
type FolderRemote = { s: "="; path: string } | { s: "rho"; to: string } | { s: "gone"; cut: CutFolder } | { s: "U" };

/** A folder row of the plan: stored, implied by the files of the base, or seeded by the migration. */
interface FolderRowOf extends FolderBaseRow {
	/** Stored in `folderBase` (else implied or seeded: nothing to forget). */
	stored: boolean;
	/** A legacy known folder of the migration: stored by an `adopt-folder` as soon as it is kept. */
	seeded?: true;
}

type MoveFolder = Extract<PlanOp, { kind: "move-folder" }>;

/**
 * Key of a folder-level proof in `pendingDeletes`: the folder path and its uuid, so two folders cut at the
 * same path (one trashed, then another created there and trashed in turn) keep their own proofs instead of
 * resetting each other's on every plan. NUL never occurs in a path.
 */
function folderProofKey(folder: CutFolder): string {
	return `${folder.path}/\u0000${folder.uuid}`;
}

/** Records a folder row, no I/O. */
function adopt(path: string, uuid: string): PlanOp {
	return { kind: "adopt-folder", path, uuid };
}

/** Computes the plan of one cycle. */
export function plan(input: PlanInput): PlanResult {
	return new Planner(input).run();
}

/** Paths an op touches, for the "in transition" rule on started journal ops. */
function opPaths(op: PlanOp): string[] {
	switch (op.kind) {
		case "remote-move":
		case "local-move":
		case "case-rename":
			return [op.path, op.toPath];
		case "move-folder":
			return op.basePath === undefined ? [op.path, op.toPath] : [op.path, op.toPath, op.basePath];
		case "conflict":
			return [op.path, op.conflictPath];
		case "purge-archive":
			return [];
		default:
			return [op.path];
	}
}

/** Depth of a path ("a" = 1, "a/b" = 2). */
function depth(path: string): number {
	return path.split("/").length;
}

/** Same remote content as the base: `(fileId, size, modificationTime)` (§1 "Identités"). */
function sameContent(meta: FileMeta, row: BaseRow): boolean {
	return (
		meta.uuid === row.uuid &&
		meta.fileId === row.fileId &&
		meta.size === row.size &&
		meta.modificationTime === row.rMtime
	);
}

/** Local hash, or null when the stat changed and the scan did not hash (§1 "Changement local"). */
function localSha(entry: LocalEntry, row: BaseRow | undefined): string | null {
	if (entry.sha256 !== undefined) return entry.sha256;
	if (row && !row.verifyOnce && row.lMtime === entry.mtime && row.lSize === entry.size) return row.sha256;
	return null;
}

/** Collapses chains a→b, b→c into a→c and drops no-op renames. */
function collapseRenames(renames: PlanInput["localRenames"]): { from: string; to: string }[] {
	const out: { from: string; to: string }[] = [];
	for (const ev of renames) {
		if (ev.kind === "folder") continue;
		const from = nfc(ev.from);
		const to = nfc(ev.to);
		const chain = out.find((p) => p.to === from);
		if (chain) chain.to = to;
		else out.push({ from, to });
	}
	return out.filter((p) => p.from !== p.to);
}

class Planner {
	private readonly cs: boolean;
	private readonly slots = new Map<string, Slot>();
	private readonly files = new Map<string, LocatedFile>();
	/** Keys in transition: live temporary or started journal op (§2 "En transition"). */
	private readonly transition = new Set<string>();
	/** The keys of `transition` a started journal op of this device writes. */
	private readonly started = new Set<string>();
	/** Keys already decided this cycle. */
	private readonly handled = new Set<string>();
	/** Keys whose subtree waits for a file↔folder resolution. */
	private readonly blocked = new Set<string>();
	/** Remote files waiting for a gone synced folder of their name to leave (`homonymWaitPass`). */
	private readonly homonymWaits: {
		key: string;
		occupant: Occupant;
		basePath: string | undefined;
		unconfirmed: boolean;
	}[] = [];
	private readonly remoteFolderKeys = new Set<string>();
	/** Remote folders under the root by key (§2 "Dossiers vides"). */
	private readonly remoteFolders = new Map<string, { uuid: string; path: string; unconfirmed: boolean }>();
	private readonly localFolderKeys = new Set<string>();
	/** Keys of the remote folders holding a live file (EXISTS in the root, or not yet confirmed gone). */
	private readonly liveRemoteKeys = new Set<string>();
	/**
	 * Remote folder keys held by several exact paths (V7) on a case-insensitive device, or by a folder and a
	 * file at once (V13): their subtrees are suspended.
	 */
	private readonly collidedFolderKeys = new Set<string>();
	/**
	 * Keys held remotely by a file and a folder at once (V13; folded on a case-insensitive device), which a
	 * disk cannot hold: both are suspended and reported, nothing is renamed or removed (§2 "Fichier et dossier
	 * homonymes").
	 */
	private readonly homonymKeys = new Set<string>();
	private readonly conflictKeys = new Set<string>();
	private readonly ops: PlanOp[] = [];
	private readonly notices: PlanNotice[] = [];
	/** A Map, not an object: a vault path such as "__proto__" must stay an ordinary key. */
	private readonly pending = new Map<string, PendingDelete>();
	/** Proven pending deletes consumed by an op, restored if the guard withholds it. */
	private readonly proven = new Map<PlanOp, ConsumedProof>();
	private readonly reread = new Set<string>();
	private needsConfirmation = false;
	private awaitsProof = false;
	/** Folder tree of the remote snapshot. */
	private tree!: FolderTree;
	/** Folders are synced entities (`folderBase` given, §2 "Dossiers"); else the legacy known-folder rules. */
	private readonly folderSync: boolean;
	/** Folder rows by key: stored, implied by base files, seeded by the migration. */
	private readonly folderRows = new Map<string, FolderRowOf>();
	/** In-scope local folders of the scan by key. */
	private readonly localDirs = new Map<string, { path: string; foreign: boolean }>();
	/** In-scope confirmed remote folders by key, collisions excluded. */
	private readonly remoteDirs = new Map<string, { uuid: string; path: string }>();
	/** Valid local folder renames (§2 "Dossiers"), by key of the old path: the event's old path, the folder's path. */
	private readonly folderRenames = new Map<string, { from: string; to: string; waits?: number }>();
	/**
	 * Keys of {@link folderRenames} whose old path holds a local folder again (§2 "Dossiers", v3.31): the vault
	 * event proves the folder left it, so the folder there is a new one, never the renamed folder's row.
	 */
	private readonly reborn = new Set<string>();
	/** The waiting moves of such renames, by keys: old path, new path. */
	private readonly rebornWaits: { from: string; to: string }[] = [];
	/** Keys of the subtrees a folder move touches this cycle (planned or started): skipped as in transition. */
	private readonly moving: string[] = [];
	/** Entries of `moving` pushed by a move waiting on stranger rows under its target (§2 "Casse"). */
	private readonly strangerMoves = new Set<string>();
	/** Stranger file rows such a move waits on, by slot key: each decided on its own view of the slot. */
	private readonly awaitedSlots = new Map<string, Slot>();
	/** Stranger folder rows such a move waits on, by key: decided without the moving folder's dirs. */
	private readonly awaitedFolders = new Set<string>();
	/** A folder move waits for a move of its target's chain (§2 "Dossiers"): the plan asks for a replan. */
	private deferredMove = false;
	/** The vault rename events of the deferred moves: the replan needs them to find those moves again. */
	private readonly heldRenames: { from: string; to: string; kind?: "folder"; waits?: number }[] = [];
	/** Consecutive plans the moves without a vault event (following the server) waited, by folder uuid. */
	private readonly moveWaits = new Map<string, number>();
	/**
	 * Local folder renames whose remote move the server refused (`PlanInput.refusedMoves`): their files move one
	 * by one, by uuid (§2 "Dossiers"). `held`: a file waits, the rename goes back to the next plan.
	 */
	private readonly fileByFile: { from: string; key: string; to: string; uuid: string; held?: true }[] = [];
	/** A file of such a rename moves in this plan: replan, so the emptied folder goes in the same cycle. */
	private fileByFileMoved = false;
	/** The refusals still pending after this plan: the next plan's `refusedMoves`. */
	private readonly refusedKept = new Map<string, string>();
	/** Old paths of the refused renames' files deleted remotely (see {@link fallbackDelete}): they keep their folders. */
	private readonly fallbackDeleted: string[] = [];
	/** The one-time migration of `knownFolders` runs this cycle (§2 "Dossiers"). */
	private migrating = false;
	/** Migration seeds without uuid (legacy known folders): removed locally only, as before. */
	private readonly uuidlessSeeds = new Set<string>();
	/** Keys of local folders renamed out of the scope: their rows are forgotten, never deleted (I5). */
	private readonly scopeExits: string[] = [];
	/** Version restores over a synced file, by key of its path (§2 "Versions précédentes"); planned ones leave. */
	private readonly restoresOver = new Map<string, RestoreRequest>();

	constructor(private readonly input: PlanInput) {
		this.cs = input.device.caseSensitive;
		// Without the scan's folders, an absent local folder would read as a deletion: legacy rules then.
		this.folderSync = input.folderBase !== undefined && input.localFolders !== undefined;
		for (const req of input.restores ?? [])
			if (req.copyPath === undefined) this.restoresOver.set(this.key(nfc(req.path)), req);
	}

	run(): PlanResult {
		this.index();
		const order = [...this.slots.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
		if (this.folderSync) {
			this.indexFolders();
			this.folderMovePass();
		}
		this.fileFolderPass(order);
		this.localRenamePass(order);
		// Remote renames first, so the targets they claim are not also downloaded.
		for (const slot of order) if (this.isRemoteRename(slot)) this.decide(slot);
		for (const slot of order) this.decide(slot);
		this.versionRestorePass();
		this.purgePass();
		const folderRetirements = this.restorePass();

		const { meta, now } = this.input;
		const guard = applyMassDeleteGuard({
			ops: this.ops,
			window: meta.deleteWindow,
			baseSize: this.input.base.size,
			now,
			...(this.input.massDelete ? { limits: this.input.massDelete } : {}),
			approvals: meta.deleteApprovals ?? [],
			confirmed: this.input.deleteConfirmed ?? [],
			unitFolder: (op, side) => this.unitFolder(op.path, side),
			key: (p) => this.key(p),
		});
		for (const op of guard.withheld) {
			const proof = this.proven.get(op);
			if (proof) this.pending.set(proof.key, proof.entry);
		}
		const folders = this.folderSync ? this.folderPass(guard.ops) : null;
		const knownFolders = folders ? folders.knownFolders : this.emptyFolderPass(guard.ops);
		this.homonymWaitPass(guard.ops);
		// After the folder passes: a folder removal consumes the proof of the folder that cut it off too.
		const consumedProofs = new Map<PlanOp, ConsumedProof>();
		for (const op of guard.ops) {
			const proof = this.proven.get(op);
			if (proof) consumedProofs.set(op, proof);
		}
		const ops = guard.ops.sort(
			(a, b) =>
				OP_ORDER[a.kind] - OP_ORDER[b.kind] ||
				// Empty folders deepest first, so a parent is listed after its children went.
				(a.kind === "remove-folder" && b.kind === "remove-folder" ? depth(b.path) - depth(a.path) : 0) ||
				// Created folders shallowest first, so a parent exists before its child.
				(a.kind === "create-folder" && b.kind === "create-folder" ? depth(a.path) - depth(b.path) : 0) ||
				sortKey(a).localeCompare(sortKey(b)),
		);
		return {
			ops,
			notices: this.notices,
			// fromEntries defines own properties, so even "__proto__" survives as a key.
			pendingDeletes: Object.fromEntries(this.pending),
			consumedProofs,
			reread: [...this.reread].sort(),
			needsConfirmationCycle: this.needsConfirmation,
			awaitsProof: this.awaitsProof,
			paused: guard.paused,
			released: guard.released,
			approvals: guard.approvals,
			knownFolders,
			...(folders?.migrated === true ? { folderSyncMigrated: true as const } : {}),
			...(folderRetirements ? { folderRetirements } : {}),
			...(this.deferredMove || this.fileByFileMoved || ops.some((o) => o.kind === "move-folder")
				? { replan: true as const }
				: {}),
			...(this.heldRenames.length > 0 ? { heldRenames: this.heldRenames } : {}),
			...(this.moveWaits.size > 0 ? { moveWaits: this.moveWaits } : {}),
			...(this.refusedKept.size > 0 ? { refusedMoves: this.refusedKept } : {}),
		};
	}

	// ------------------------------------------------------------ indexing

	private key(path: string): string {
		return pathKey(path, this.cs);
	}

	private inScope(path: string): boolean {
		return !isAlwaysExcluded(path) && this.input.inScope(path);
	}

	private slot(key: string): Slot {
		let slot = this.slots.get(key);
		if (!slot) {
			slot = { key, base: [], local: [], occupants: [], unconfirmed: false };
			this.slots.set(key, slot);
		}
		return slot;
	}

	private index(): void {
		const { meta, remote, base, local, journal } = this.input;
		const tree = new FolderTree(this.input.folders, meta.rootUuid, meta.obsidxUuid);
		/** Keys of the in-scope remote files, confirmed or not (file↔folder homonyms, V13). */
		const fileKeys = new Set<string>();
		for (const row of remote.values()) {
			const file = locateFile(row, tree);
			this.files.set(row.meta.uuid, file);
			const loc = file.loc;
			if (loc.kind === "temp") {
				this.transition.add(this.key(loc.target));
				for (const dir of ancestorsOf(loc.target)) this.liveRemoteKeys.add(this.key(dir));
				continue;
			}
			if (loc.kind === "path") for (const dir of ancestorsOf(loc.path)) this.liveRemoteKeys.add(this.key(dir));
			if (loc.kind !== "path" || !this.inScope(loc.path)) continue;
			const slot = this.slot(this.key(loc.path));
			fileKeys.add(slot.key);
			if (file.unconfirmed) slot.unconfirmed = true;
			else slot.occupants.push({ file, path: loc.path });
			for (const dir of ancestorsOf(loc.path)) this.remoteFolderKeys.add(this.key(dir));
		}
		const folderPaths = new Map<string, string>();
		for (const dir of tree.paths()) {
			if (!this.remoteFolders.has(this.key(dir.path))) this.remoteFolders.set(this.key(dir.path), dir);
			if (!this.inScope(dir.path)) continue;
			const key = this.key(dir.path);
			const seen = folderPaths.get(key);
			if (seen === undefined) folderPaths.set(key, dir.path);
			else if (seen !== dir.path && !this.collidedFolderKeys.has(key)) {
				// Folders differing only by case (V7): ignored and reported, never merged (§2 "Collision de casse").
				this.collidedFolderKeys.add(key);
				this.notice(seen < dir.path ? seen : dir.path, "case-collision");
			}
			// A folder named like a sibling file (V13): ignored and reported with it, never renamed (§2). A name
			// forbidden here is reported as such.
			if (
				fileKeys.has(key) &&
				!this.homonymKeys.has(key) &&
				!hasForbiddenName(dir.path, this.input.device.platform)
			) {
				this.homonymKeys.add(key);
				this.collidedFolderKeys.add(key);
				this.notice(dir.path, "file-folder-collision");
			}
			if (dir.unconfirmed) this.slot(key).unconfirmed = true;
			else this.remoteFolderKeys.add(key);
		}
		for (const [path, row] of base) {
			// Out of scope: the settings changed, the row is forgotten, never deleted (§6).
			if (!this.inScope(path)) this.ops.push({ kind: "forget", path });
			else this.slot(this.key(path)).base.push({ path, row });
		}
		for (const entry of local.values()) {
			if (!this.inScope(entry.path)) continue;
			this.slot(this.key(entry.path)).local.push(entry);
			for (const dir of ancestorsOf(entry.path)) this.localFolderKeys.add(this.key(dir));
		}
		for (const op of journal) {
			if (op.phase !== "started") continue;
			for (const path of opPaths(op.op)) {
				this.transition.add(this.key(path));
				this.started.add(this.key(path));
			}
			// A folder move in progress: its whole subtrees are in transition (§2 "Dossiers").
			if (op.op.kind === "move-folder") for (const path of opPaths(op.op)) this.moving.push(this.key(path));
		}
		this.tree = tree;
	}

	// ------------------------------------------------------------ helpers

	private notice(path: string, reason: PlanNotice["reason"]): void {
		this.notices.push({ path, reason });
		if (reason === "awaiting-delete-proof" || reason === "awaiting-rename-proof") {
			this.needsConfirmation = true;
			this.awaitsProof = true;
		} else if (reason === "quiet" || reason === "transition") {
			this.needsConfirmation = true;
		}
	}

	/** Reports `path` and does nothing; a pending delete of `basePath` is kept as is. */
	private skip(path: string, reason: PlanNotice["reason"], basePath?: string): void {
		this.notice(path, reason);
		const prev = basePath === undefined ? undefined : this.previousProof(basePath);
		if (basePath !== undefined && prev) this.pending.set(basePath, prev);
	}

	/**
	 * A local file this device cannot upload (§7: above its upload limit, or between its one-body limit and
	 * 100 MiB): whatever the plan would send is withheld, the file is kept as is, reported, and its row (if any)
	 * is left untouched, never read as a deletion. Returns true if so.
	 */
	private tooLargeToUpload(entry: LocalEntry, basePath?: string): boolean {
		if (uploadable(this.input.device, entry.path, entry.size)) return false;
		this.skip(entry.path, "too-large-upload", basePath);
		return true;
	}

	private taken(path: string): boolean {
		const key = this.key(path);
		const slot = this.slots.get(key);
		const used =
			slot !== undefined &&
			(slot.base.length > 0 || slot.local.length > 0 || slot.occupants.length > 0 || slot.unconfirmed);
		return used || this.remoteFolderKeys.has(key) || this.localFolderKeys.has(key) || this.conflictKeys.has(key);
	}

	/** Under a remote folder collision: every slot below it is suspended. */
	private underCollision(key: string): boolean {
		return ancestorsOf(key).some((k) => this.collidedFolderKeys.has(k));
	}

	/** Reason of a collision at or above `key`: a file↔folder homonym (V13) there, else a case collision. */
	private collisionReason(key: string): "case-collision" | "file-folder-collision" {
		return [...ancestorsOf(key), key].some((k) => this.homonymKeys.has(k))
			? "file-folder-collision"
			: "case-collision";
	}

	private conflictName(path: string): string {
		const name = conflictPath(path, this.input.device.name, this.input.now, (p) => this.taken(p));
		this.conflictKeys.add(this.key(name));
		return name;
	}

	private conflict(path: string, theirsUuid: string | null, oursSha: string): void {
		this.ops.push({ kind: "conflict", path, conflictPath: this.conflictName(path), theirsUuid, oursSha });
	}

	/** Merge eligibility (§5): a `.md` within the size limit on both sides. */
	private mergeable(path: string, ...sizes: number[]): boolean {
		if (this.input.mergeMarkdown === false) return false;
		const max = noteCap(this.input.device);
		return isMarkdown(path) && sizes.every((s) => s <= max);
	}

	/** Server age of an `updatedAt`, or null without a server clock. */
	private serverAge(updatedAt: string): number | null {
		const { serverNow } = this.input;
		return serverNow === null ? null : Date.parse(serverNow) - Date.parse(updatedAt);
	}

	/**
	 * Age of a file's last change (§2 "En transition"): server age, else device
	 * time since the first read of that change, which never exceeds the real age.
	 */
	private changeAge(file: LocatedFile): number {
		return this.serverAge(file.meta.updatedAt) ?? this.input.now - file.row.firstSeenAt;
	}

	/** Device time of our last write on `path` (engineWrites or a journaled op). */
	private lastWrite(path: string): number {
		let last = this.input.engineWrites.get(path)?.at ?? -Infinity;
		for (const op of this.input.journal) {
			if (opPaths(op.op).includes(path)) last = Math.max(last, op.startedAt ?? op.createdAt);
		}
		return last;
	}

	/**
	 * Pending delete recorded for `path` by the previous plan. Own properties only: the record comes from
	 * persisted JSON, and a path named after an Object.prototype member ("constructor", "toString") must
	 * not read the inherited value.
	 */
	private previousProof(path: string): PendingDelete | undefined {
		const recorded = this.input.meta.pendingDeletes;
		return Object.prototype.hasOwnProperty.call(recorded, path) ? recorded[path] : undefined;
	}

	/**
	 * Two-read deletion proof (§2 "D*"): true once a first proof for the same
	 * uuid is at least `proofDelayMs` old and was read directly this cycle, and
	 * `proofDelayMs` after our last write on `path`. Otherwise records the first proof and
	 * reports the path.
	 */
	private proof(basePath: string, uuid: string, path: string): PendingDelete | null {
		const { now, proofDelayMs } = this.input;
		const prev = this.previousProof(basePath);
		const first = prev?.uuid === uuid ? prev : { uuid, firstAt: now };
		if (
			first === prev &&
			now - first.firstAt >= proofDelayMs &&
			this.input.directReads.has(first.uuid) &&
			now - this.lastWrite(basePath) >= proofDelayMs
		) {
			return first;
		}
		this.pending.set(basePath, first);
		this.notice(path, "awaiting-delete-proof");
		return null;
	}

	/**
	 * Folder-level proof (§2 "D*"): the files of a folder trashed or moved out
	 * stay EXISTS (V2), so the folder carries one two-read proof for its whole
	 * subtree, keyed `<folder path>/`; the second read is a getFolder of the
	 * folder. Each file still waits `proofDelayMs` after our last write on it.
	 */
	private folderProof(basePath: string, folder: CutFolder, path: string): ConsumedProof | null {
		const { now, proofDelayMs } = this.input;
		const key = folderProofKey(folder);
		const prev = this.previousProof(key);
		const first: PendingDelete =
			prev?.uuid === folder.uuid && prev.folder === true
				? prev
				: { uuid: folder.uuid, firstAt: now, folder: true };
		if (
			first === prev &&
			now - first.firstAt >= proofDelayMs &&
			this.input.directReads.has(first.uuid) &&
			now - this.lastWrite(basePath) >= proofDelayMs
		) {
			return { key, entry: first };
		}
		this.pending.set(key, first);
		this.notice(path, "awaiting-delete-proof");
		return null;
	}

	/**
	 * The folder that cut a still-EXISTS file off the root, walking up its
	 * chain: the first folder that is not EXISTS, or whose parent is unknown
	 * (moved out). Its former path comes from the file's base path; null when
	 * the chain and the base path disagree (the file-level proof applies).
	 */
	private cutFolder(folderUuid: string, basePath: string): CutFolder | null {
		const { rootUuid, obsidxUuid } = this.input.meta;
		const seen = new Set<string>();
		let level = 0;
		let prev: string | null = null;
		let cut: { uuid: string; level: number } | null = null;
		for (let id = folderUuid; !seen.has(id); level++) {
			seen.add(id);
			if (id === rootUuid || id === obsidxUuid) return null;
			const row = this.input.folders.get(id);
			if (!row) {
				if (prev !== null) cut = { uuid: prev, level: level - 1 };
				break;
			}
			if (row.status !== "EXISTS" || row.parentUuid === null) {
				cut = { uuid: id, level };
				break;
			}
			prev = id;
			id = row.parentUuid;
		}
		if (!cut) return null;
		const dirs = ancestorsOf(basePath);
		const path = dirs[dirs.length - 1 - cut.level];
		return path === undefined ? null : { uuid: cut.uuid, path };
	}

	/**
	 * Whether an item (a file, or the folder `from`) arrived in `folder` after the folder was cut off the
	 * root (an upload, a folder created or moved into a folder trashed meanwhile): it was not part of that
	 * removal (§2 "Preuve au niveau du dossier"). A folder move keeps its children's updatedAt (V2), so the
	 * folders between the item and the cut folder count too: `from` and its ancestors below `folder`.
	 */
	private landedAfter(updatedAt: string | null, from: string, folder: CutFolder): boolean {
		const row = this.input.folders.get(folder.uuid);
		if (!row) return false;
		const after = (t: string): boolean => Date.parse(t) >= Date.parse(row.updatedAt) - SERVER_SKEW_MS;
		if (updatedAt !== null && after(updatedAt)) return true;
		const seen = new Set<string>();
		for (let id: string | null = from; id !== null && id !== folder.uuid && !seen.has(id);) {
			seen.add(id);
			const f = this.input.folders.get(id);
			if (!f) return false;
			if (after(f.updatedAt)) return true;
			id = f.parentUuid;
		}
		return false;
	}

	// ------------------------------------------------------------ remote state

	private remoteState(slot: Slot, bp: string, row: BaseRow): RemoteState {
		const device = this.input.device;
		if (this.homonymKeys.has(slot.key)) return { s: "S", reason: "file-folder-collision", renamedAway: false };
		if (slot.occupants.length > 1) return { s: "S", reason: "case-collision", renamedAway: false };
		const occupant = slot.occupants[0];
		if (occupant) {
			if (occupant.file.meta.size > downloadCap(device, occupant.path))
				return { s: "S", reason: "too-large", renamedAway: false };
			// A different uuid is a new version from another device (§2 table).
			return { s: sameContent(occupant.file.meta, row) ? "=" : "M", occupant };
		}
		const file = this.files.get(row.uuid);
		if (!file || file.unconfirmed) return { s: "unknown" };
		switch (file.loc.kind) {
			case "path": {
				const to = file.loc.path;
				if (!this.inScope(to)) return { s: "S", reason: "suspended", renamedAway: true };
				const tk = this.key(to);
				if (this.underCollision(tk) || this.homonymKeys.has(tk))
					return { s: "S", reason: this.collisionReason(tk), renamedAway: true };
				if (file.meta.size > downloadCap(device, to)) return { s: "S", reason: "too-large", renamedAway: true };
				if (hasForbiddenName(to, this.input.device.platform))
					return { s: "S", reason: "forbidden-name", renamedAway: true };
				const target = this.slots.get(this.key(to));
				if (target && target.occupants.length > 1)
					return { s: "S", reason: "case-collision", renamedAway: true };
				return { s: "rho", to };
			}
			case "archived": {
				if (file.loc.reason === "d") return { s: "D*", uuid: row.uuid };
				return this.changeAge(file) < TRANSITION_MS ? { s: "T" } : { s: "D*", uuid: row.uuid };
			}
			case "gone": {
				const folder = file.meta.status === "EXISTS" ? this.cutFolder(file.meta.folderUuid, bp) : null;
				if (!folder) return { s: "D*", uuid: row.uuid };
				return this.landedAfter(file.meta.updatedAt, file.meta.folderUuid, folder)
					? { s: "D*", uuid: row.uuid, folder, landedAfter: true }
					: { s: "D*", uuid: row.uuid, folder };
			}
			case "obsidx":
			case "temp":
				// Not our retirement nor our temporary: a rename to a name excluded everywhere.
				// Suspended like a rename to an excluded path; the orphan manager names a temporary (§4).
				return { s: "S", reason: "suspended", renamedAway: true };
		}
	}

	// ------------------------------------------------------------ passes

	/**
	 * "Fichier ↔ dossier" (§2): the folder wins, the file takes a conflict name. A file and a folder both
	 * remote (V13) are a homonym, left to `decide` (suspended).
	 */
	private fileFolderPass(order: Slot[]): void {
		for (const slot of order) {
			if (this.underCollision(slot.key) || this.homonymKeys.has(slot.key) || this.underMove(slot.key)) continue;
			const entry = slot.local[0];
			const b = slot.base[0];
			if (entry && slot.local.length === 1 && this.remoteFolderKeys.has(slot.key)) {
				this.blocked.add(slot.key);
				// The synced file was renamed remotely (a homonym resolved in the web app): the rename is followed
				// first (`decide`), the folder comes next cycle; no conflict copy. Trashed remotely and unedited
				// here: the deletion is followed the same way (archive, or its proof awaited).
				if (b && slot.base.length === 1 && !entry.quiet) {
					const s = this.remoteState(slot, b.path, b.row).s;
					if (s === "rho") continue;
					if ((s === "D*" || s === "T") && localSha(entry, b.row) === b.row.sha256) continue;
				}
				this.handled.add(slot.key);
				if (entry.quiet) {
					this.skip(entry.path, "quiet", b?.path);
					continue;
				}
				const sha = localSha(entry, b?.row);
				if (sha === null) this.skip(entry.path, "unhashed", b?.path);
				// A copy this device cannot send stays here as it is, reported (§7): the folder waits.
				else if (!this.tooLargeToUpload(entry, b?.path)) this.conflict(entry.path, null, sha);
				continue;
			}
			const occupant = slot.occupants[0];
			const localDir = this.localFolderKeys.has(slot.key) || this.localDirs.has(slot.key);
			if (occupant && slot.occupants.length === 1 && !entry && localDir) {
				this.handled.add(slot.key);
				// A synced folder trashed remotely (a homonym resolved by trashing the folder), or not confirmed: its
				// local copy is left to the folder pass, the file waits and then arrives under its own name; decided
				// once the folder pass ran (`homonymWaitPass`). A folder moved away remotely but still here keeps the
				// rule below.
				const row = this.folderRows.get(slot.key);
				const gone = row ? this.folderRemote(row).s : "=";
				if (gone === "gone" || gone === "U") {
					this.homonymWaits.push({ key: slot.key, occupant, basePath: b?.path, unconfirmed: gone === "U" });
					continue;
				}
				this.blocked.add(slot.key);
				if (this.transition.has(slot.key)) {
					this.skip(occupant.path, "transition", b?.path);
				} else {
					this.fileYieldsToFolder(occupant, b?.path);
				}
			}
		}
	}

	/** "Fichier ↔ dossier" (§2): the remote file at a local folder's name takes a conflict name. */
	private fileYieldsToFolder(occupant: Occupant, basePath: string | undefined, ops: PlanOp[] = this.ops): void {
		if (basePath !== undefined) {
			// Drop the base first, so the moved file is downloaded, never retired (next cycle moves it).
			ops.push({ kind: "forget", path: basePath });
			this.notice(occupant.path, "transition");
		} else {
			const toPath = this.conflictName(occupant.path);
			ops.push({ kind: "remote-move", path: occupant.path, toPath, uuid: occupant.file.meta.uuid });
		}
	}

	/**
	 * A remote file waiting for a synced folder of its name, trashed remotely or unconfirmed, to leave this
	 * device (`fileFolderPass`): it keeps waiting while the folder is unconfirmed, removed this cycle, or
	 * something below it is still on its way out (an op, a proof awaited, a file in transition). A folder held
	 * here by content that never leaves (too large to send, excluded, a foreign folder) would make it wait
	 * forever: the file then takes a conflict name ("Fichier ↔ dossier").
	 */
	private homonymWaitPass(ops: PlanOp[]): void {
		const notices = this.notices.slice();
		const under = (p: string, k: string): boolean => {
			const pk = this.key(p);
			return pk === k || pk.startsWith(`${k}/`);
		};
		const moving: PlanNotice["reason"][] = [
			"awaiting-delete-proof",
			"awaiting-rename-proof",
			"quiet",
			"transition",
		];
		for (const { key, occupant, basePath, unconfirmed } of this.homonymWaits) {
			const waits =
				unconfirmed ||
				ops.some((op) => opPaths(op).some((p) => under(p, key))) ||
				notices.some((n) => moving.includes(n.reason) && under(n.path, key));
			if (waits) this.skip(occupant.path, "transition", basePath);
			else this.fileYieldsToFolder(occupant, basePath, ops);
		}
	}

	/**
	 * Local renames (§2 "Renommages"), from vault events or a unique hash
	 * between a vanished base path and a new local path. With R `=` on the old
	 * path: move u0 (path claim). Otherwise both halves go through the table.
	 */
	private localRenamePass(order: Slot[]): void {
		for (const slot of order) {
			// Under a folder renamed out of the scope: forgotten like a file renamed out of it.
			const b = slot.base[0];
			if (!b || slot.local.length > 0 || this.handled.has(slot.key)) continue;
			if (!this.scopeExits.some((x) => slot.key.startsWith(`${x}/`))) continue;
			this.handled.add(slot.key);
			this.ops.push({ kind: "forget", path: b.path });
		}
		const pairs = collapseRenames(this.input.localRenames);
		/** The file pairs of the refused folder renames (§2 "Dossiers"), first: each file as if renamed by the user. */
		const fileByFile = new Map<{ from: string; to: string }, (typeof this.fileByFile)[number]>();
		for (const fb of this.fileByFile) {
			const depthFrom = depth(fb.from);
			const below = [...this.slots.values()].filter((s) => s.key.startsWith(`${fb.key}/`) && s.base.length === 1);
			for (const slot of below.sort((a, b) => (a.key < b.key ? -1 : 1))) {
				const from = slot.base[0]?.path ?? "";
				const pair = { from, to: joinPath(fb.to, from.split("/").slice(depthFrom).join("/")) };
				fileByFile.set(pair, fb);
			}
		}
		pairs.unshift(...fileByFile.keys());
		for (const { from, to } of pairs) {
			const fromSlot = this.slots.get(this.key(from));
			const b = fromSlot?.base[0];
			if (!fromSlot || !b || fromSlot.base.length !== 1 || fromSlot.local.length > 0) continue;
			if (!this.inScope(to) && this.key(from) !== this.key(to)) {
				// Leaving the scope is never a deletion (I5): forget the row, as a scope change does (§6).
				this.handled.add(fromSlot.key);
				this.ops.push({ kind: "forget", path: b.path });
			}
		}
		const vanished = new Map<string, Slot[]>();
		const fresh = new Map<string, Slot[]>();
		for (const slot of order) {
			if (this.handled.has(slot.key)) continue;
			const b = slot.base[0];
			const entry = slot.local[0];
			if (b && slot.base.length === 1 && slot.local.length === 0) push(vanished, b.row.sha256, slot);
			if (
				entry &&
				slot.base.length === 0 &&
				slot.local.length === 1 &&
				entry.sha256 !== undefined &&
				!entry.quiet
			) {
				push(fresh, entry.sha256, slot);
			}
		}
		for (const [sha, froms] of vanished) {
			const tos = fresh.get(sha);
			const f = froms[0];
			const t = tos?.[0];
			if (froms.length === 1 && tos?.length === 1 && f && t && f.base[0] && t.local[0]) {
				pairs.push({ from: f.base[0].path, to: t.local[0].path });
			}
		}
		for (const pair of pairs) {
			const fb = fileByFile.get(pair);
			const moved = this.localRename(pair.from, pair.to, fb !== undefined);
			if (fb === undefined) continue;
			if (moved === "moved") this.fileByFileMoved = true;
			else if (moved === "waits") {
				// Never read as a deletion and an upload while it waits: both halves wait, the rename goes back.
				for (const [p, basePath] of [
					[pair.from, pair.from],
					[pair.to, undefined],
				] as const) {
					const slot = this.slots.get(this.key(p));
					if (!slot || this.handled.has(slot.key)) continue;
					this.handled.add(slot.key);
					this.skip(slot.local[0]?.path ?? p, "transition", basePath);
				}
				fb.held = true;
			}
		}
		for (const fb of this.fileByFile) {
			if (fb.held !== true) continue;
			this.heldRenames.push({ from: fb.from, to: fb.to, kind: "folder" });
			this.refusedKept.set(fb.uuid, fb.to);
		}
	}

	/**
	 * Returns "moved" when the rename is planned (remote move or case rename), "waits" when it waits for a
	 * later plan (an edit in progress, an op in transition, a folder move), undefined when the table decides.
	 * A file of a refused folder rename (`fallback`) also waits for an unconfirmed or transitional row, and
	 * follows a remote edit by uuid, as the folder move would carry it: never retired nor uploaded again.
	 */
	private localRename(from: string, to: string, fallback = false): "moved" | "waits" | undefined {
		const fromKey = this.key(from);
		const toKey = this.key(to);
		if (fromKey === toKey || this.handled.has(fromKey) || this.handled.has(toKey)) return;
		if (this.underCollision(fromKey) || this.underCollision(toKey)) return;
		const fromSlot = this.slots.get(fromKey);
		const toSlot = this.slots.get(toKey);
		const b = fromSlot?.base[0];
		const entry = toSlot?.local[0];
		if (!fromSlot || !b || fromSlot.base.length !== 1 || fromSlot.local.length > 0) return;
		if (!toSlot || !entry || toSlot.local.length !== 1 || toSlot.base.length > 0) return;
		const fromMoves = this.underMove(fromKey);
		const toMoves = this.underMove(toKey);
		if (fromMoves || toMoves) {
			// Into or out of a folder this plan moves (within one, the folder's move carries it): the event goes back
			// for the replan, at the paths the finished moves give it, and the old path waits with it, never read
			// as a deletion (§2 "Dossiers"); out of one, the new path waits too, never uploaded as a new file.
			// Within a waiting move of a folder renamed away from a new folder (v3.31), too: see folderMove.
			const under = (key: string, top: string): boolean => key === top || key.startsWith(`${top}/`);
			const inReborn = this.rebornWaits.some((w) => under(fromKey, w.from) && under(toKey, w.to));
			if (fromMoves !== toMoves || inReborn) this.heldRenames.push({ from, to });
			if (!fromMoves) {
				this.handled.add(fromKey);
				this.skip(b.path, "transition", b.path);
			}
			if (!toMoves) {
				this.handled.add(toKey);
				this.skip(entry.path, "transition");
			}
			return "waits";
		}
		if (entry.quiet) {
			// Wait for the new path rather than retiring the old one this cycle.
			this.handled.add(fromKey);
			this.skip(b.path, "quiet", b.path);
			return "waits";
		}
		if (this.transition.has(fromKey) || this.transition.has(toKey)) return "waits";
		if (fallback && (fromSlot.unconfirmed || toSlot.unconfirmed)) return "waits";
		if (toSlot.unconfirmed || toSlot.occupants.length > 0) return;
		const rs = this.remoteState(fromSlot, b.path, b.row);
		if (fallback && (rs.s === "unknown" || rs.s === "T")) return "waits";
		if (fallback && rs.s === "D*" && rs.landedAfter !== true && localSha(entry, b.row) === b.row.sha256)
			return this.fallbackDelete(b, entry, rs);
		// A remote edit moves with the file (the next plan merges it at the new path), as in a folder move.
		const uuid = rs.s === "=" ? b.row.uuid : fallback && rs.s === "M" ? rs.occupant.file.meta.uuid : undefined;
		if (uuid === undefined) return;
		this.handled.add(fromKey);
		this.handled.add(toKey);
		this.ops.push(
			isCaseRename(b.path, entry.path)
				? { kind: "case-rename", side: "remote", path: b.path, toPath: entry.path, uuid }
				: { kind: "remote-move", path: b.path, toPath: entry.path, uuid },
		);
		return "moved";
	}

	/**
	 * A file of a refused folder rename deleted remotely, unchanged here since its base: the folder move would
	 * have carried it and the deletion followed here (D*), so it does, on the same proof and as a local trash of
	 * the new path (the old row is forgotten by the next plan, as D,D*). The pair waits meanwhile, its rename
	 * and refusal given back, and the old folder is kept (removing it would drop the refusal): never read as an
	 * upload. An edited copy never comes here (the table sends it).
	 */
	private fallbackDelete(
		b: { path: string; row: BaseRow },
		entry: LocalEntry,
		rs: Extract<RemoteState, { s: "D*" }>,
	): "waits" {
		this.handled.add(this.key(b.path));
		this.handled.add(this.key(entry.path));
		this.fallbackDeleted.push(b.path);
		let proven: ConsumedProof | null;
		if (rs.folder) proven = this.folderProof(b.path, rs.folder, entry.path);
		else {
			const first = this.proof(b.path, rs.uuid, entry.path);
			proven = first && { key: b.path, entry: first };
		}
		if (proven) {
			const op: PlanOp = { kind: "local-trash", path: entry.path, expectedSha: b.row.sha256, cause: "delete" };
			this.ops.push(op);
			this.proven.set(op, proven);
		}
		return "waits";
	}

	private isRemoteRename(slot: Slot): boolean {
		const b = slot.base[0];
		return (
			b !== undefined &&
			slot.base.length === 1 &&
			!this.handled.has(slot.key) &&
			this.remoteState(slot, b.path, b.row).s === "rho"
		);
	}

	/** Archive items past retention, unless a base row still points at them (§6). */
	private purgePass(): void {
		if (this.input.serverNow === null) return;
		const referenced = new Set([...this.input.base.values()].map((r) => r.uuid));
		for (const file of this.files.values()) {
			if (file.loc.kind !== "archived" || file.unconfirmed || referenced.has(file.meta.uuid)) continue;
			const age = this.serverAge(file.meta.updatedAt);
			if (age !== null && age > ARCHIVE_RETENTION_MS)
				this.ops.push({ kind: "purge-archive", uuid: file.meta.uuid });
		}
	}

	/**
	 * D,=: retirement `~d~`. A file whose folder is gone here was deleted with it (§2 "Dossiers"): the op
	 * carries the folder, so its commit records it and a rename of that folder landing meanwhile restores it.
	 */
	private retire(path: string, row: BaseRow): void {
		const dir = parentOf(path);
		const withFolder = this.folderSync && dir !== "" && !this.localDirs.has(this.key(dir));
		this.ops.push({
			kind: "retire",
			path,
			uuid: row.uuid,
			reason: "d",
			...(withFolder ? { folderUuid: row.folderUuid } : {}),
		});
	}

	/**
	 * Rename wins over deletion, for the files already retired (§2 "Dossiers", "Courses"). A file retired
	 * with its deleted folder goes back from the archive when that folder (or an ancestor) was renamed or
	 * moved by another device meanwhile; its record is kept while the deletion is in progress (folder at its
	 * old place, absent here) and dropped once settled: the folder gone remotely (the deletion won), present
	 * here again, the file no longer archived, or the restore committed. Returns the records to keep, or
	 * undefined when there were none.
	 */
	private restorePass(): FolderRetirement[] | undefined {
		const records = this.input.meta.folderRetirements;
		if (records === undefined) return undefined;
		const kept: FolderRetirement[] = [];
		for (const rec of records) {
			const file = this.files.get(rec.uuid);
			const folder = this.tree.locate(rec.folderUuid);
			if (file?.unconfirmed === true || folder.unconfirmed) {
				kept.push(rec);
				continue;
			}
			const archived = file?.loc.kind === "archived" && file.loc.reason === "d";
			const oldDir = parentOf(rec.path);
			if (!archived || folder.kind !== "root" || this.localDirs.has(this.key(oldDir))) continue;
			kept.push(rec);
			if (this.key(folder.path) === this.key(oldDir)) continue;
			const path = joinPath(folder.path, baseNameOf(rec.path));
			const k = this.key(path);
			if (this.transition.has(k) || this.underMove(k)) continue;
			this.ops.push({ kind: "restore-retired", path, uuid: rec.uuid, folderUuid: rec.folderUuid });
		}
		return kept;
	}

	// ------------------------------------------------------------ version restores (§2 "Versions précédentes")

	/**
	 * A file in sync on both sides (L `=`, R `=`) the user asked to restore an archived version over: that
	 * version is written here like a user edit, only while the file still has its base content, and the next
	 * cycle sends it as a new version (the current one goes to the archive).
	 */
	private restoreOver(path: string, row: BaseRow): void {
		const k = this.key(path);
		const req = this.restoresOver.get(k);
		if (!req || !this.restorable(req.uuid, path)) return;
		this.restoresOver.delete(k);
		this.ops.push({ kind: "download", path, uuid: req.uuid, expectedSha: row.sha256, restore: true });
	}

	/**
	 * Version restores as a copy, at a path free on both sides and in the base; then every request not planned
	 * (over a file not in sync, onto a taken path, a version gone or too large) is reported. Never retried.
	 */
	private versionRestorePass(): void {
		const restores = this.input.restores ?? [];
		for (const req of restores) {
			const target = req.copyPath === undefined ? undefined : nfc(req.copyPath);
			if (target === undefined) continue;
			const k = this.key(target);
			const free =
				!this.slots.has(k) &&
				!this.handled.has(k) &&
				!this.transition.has(k) &&
				!this.underMove(k) &&
				this.inScope(target) &&
				!hasForbiddenName(target, this.input.device.platform);
			if (free && this.restorable(req.uuid, target)) {
				this.handled.add(k);
				this.ops.push({ kind: "download", path: target, uuid: req.uuid, expectedSha: null, restore: true });
			} else this.notice(target, "restore-blocked");
		}
		for (const req of this.restoresOver.values()) this.notice(req.path, "restore-blocked");
	}

	/**
	 * Whether archived `uuid` can be restored at `path` here: still in the archive, confirmed, and within
	 * this device's limits both ways (it is downloaded now, then sent as a new version or a new file, §7).
	 */
	private restorable(uuid: string, path: string): boolean {
		const file = this.files.get(uuid);
		if (file?.loc.kind !== "archived" || file.unconfirmed) return false;
		const { device } = this.input;
		return file.meta.size <= downloadCap(device, path) && uploadable(device, path, file.meta.size);
	}

	// ------------------------------------------------------------ deletion units and empty folders

	/**
	 * Unit of a deletion for the mass-delete guard (§6): the topmost folder of
	 * `path` left without any file on the side the deletion comes from (remote
	 * for a local trash, local for a retirement), so one confirmation covers a
	 * deleted subtree; null for a loose file.
	 */
	private unitFolder(path: string, side: "local" | "remote"): string | null {
		const live = side === "local" ? this.liveRemoteKeys : this.localFolderKeys;
		for (const dir of ancestorsOf(path)) if (!live.has(this.key(dir))) return dir;
		return null;
	}

	/**
	 * Known folders (§2 "Dossiers vides"): those of the previous plan, plus the
	 * folders of every base row, each with the uuid of the remote folder that
	 * held its files (from the row's `folderUuid` up the stored chain), when
	 * known. Keyed by path key.
	 */
	private knownFolders(): Map<string, KnownFolder> {
		const known = new Map<string, KnownFolder>();
		const add = (f: KnownFolder): void => {
			if (f.path === "" || !this.inScope(f.path)) return;
			const k = this.key(f.path);
			const prev = known.get(k);
			known.set(k, f.uuid === undefined && prev?.uuid !== undefined ? { ...f, uuid: prev.uuid } : f);
		};
		for (const f of this.input.meta.knownFolders ?? []) add(f);
		for (const [path, row] of this.input.base) {
			let uuid: string | undefined = row.folderUuid;
			for (const dir of ancestorsOf(path).reverse()) {
				add(uuid === undefined ? { path: dir } : { path: dir, uuid });
				uuid = uuid === undefined ? undefined : (this.input.folders.get(uuid)?.parentUuid ?? undefined);
			}
		}
		return known;
	}

	/**
	 * Remote traces of gone folders (§2 "Dossiers vides"), by path key: every
	 * folder row whose chain, followed whatever the status, reaches the root
	 * through a TRASHED or DELETED folder (itself or an ancestor), with the
	 * folder that cut it off and its former path. A chain that leaves the root
	 * (moved out: its former path is unknown), holds an unconfirmed row or an
	 * unusable name gives no trace. The path uses today's names: an EXISTS
	 * folder above the cut changed since it (renamed, moved: updatedAt, V2)
	 * gives no trace; a gone one becomes the cut. Several traces at one path:
	 * the one whose proof is pending, else the smallest cut uuid.
	 */
	private goneFolders(): Map<string, CutFolder> {
		const { folders, meta } = this.input;
		const out = new Map<string, CutFolder>();
		for (const uuid of folders.keys()) {
			const names: string[] = [];
			const seen = new Set<string>();
			let cut: { uuid: string; level: number; at: number } | null = null;
			let id: string | null = uuid;
			for (; id !== null && id !== meta.rootUuid;) {
				const row = folders.get(id);
				const name = nfc(row?.name ?? "");
				if (
					!row ||
					seen.has(id) ||
					id === meta.obsidxUuid ||
					row.unconfirmed ||
					name === "" ||
					name.includes("/")
				)
					break;
				seen.add(id);
				const at = Date.parse(row.updatedAt);
				// Changed since the cut (10 s margin): its name may not be the one the path had then.
				if (cut !== null && at > cut.at - SERVER_SKEW_MS) {
					if (row.status === "EXISTS") break;
					cut = { uuid: id, level: names.length, at }; // gone itself since: its own deletion covers the subtree
				}
				if (row.status !== "EXISTS" && cut === null) cut = { uuid: id, level: names.length, at };
				names.unshift(name);
				id = row.parentUuid;
			}
			if (id !== meta.rootUuid || cut === null) continue;
			const trace = { uuid: cut.uuid, path: names.slice(0, names.length - cut.level).join("/") };
			const k = this.key(names.join("/"));
			const prev = out.get(k);
			const pending = (f: CutFolder): boolean => this.previousProof(folderProofKey(f))?.uuid === f.uuid;
			if (!prev || (!pending(prev) && (pending(trace) || trace.uuid < prev.uuid))) out.set(k, trace);
		}
		return out;
	}

	/**
	 * The matured proof that the remote trace of a local folder is gone: the
	 * folder-level two-read proof of the folder that cut it off (§2 "D*"),
	 * recorded and reported while it matures (null then).
	 */
	private provenGone(trace: CutFolder | undefined, path: string): ConsumedProof | null {
		return trace === undefined ? null : this.folderProof(path, trace, path);
	}

	/** A local folder removal that consumes `proof` (§2 "D*"): an abort before any change puts it back. */
	private removeLocalFolder(ops: PlanOp[], path: string, proof: ConsumedProof | null): void {
		const op: PlanOp = { kind: "remove-folder", side: "local", path };
		ops.push(op);
		if (proof) this.proven.set(op, proof);
	}

	/**
	 * What keeps a folder (§2 "Dossiers vides"): anything the plan does not delete below it, on either side
	 * (files kept, ops, started journal ops, temporaries, unconfirmed files), and collided or blocked keys.
	 * `holdDir` keeps a folder and its ancestors.
	 */
	private holdState(ops: readonly PlanOp[]): { held: Set<string>; holdDir: (dir: string) => void } {
		const key = (p: string): string => this.key(p);
		const held = new Set<string>();
		const hold = (path: string): void => {
			for (const dir of ancestorsOf(path)) held.add(key(dir));
		};
		const holdDir = (dir: string): void => {
			held.add(key(dir));
			hold(dir);
		};
		const localGone = new Set<string>();
		const remoteGone = new Set<string>();
		for (const op of ops) {
			if (op.kind === "local-trash") localGone.add(key(op.path));
			else if (op.kind === "retire") remoteGone.add(key(op.path));
			else for (const p of opPaths(op)) hold(p);
		}
		for (const op of this.input.journal) if (op.phase === "started") for (const p of opPaths(op.op)) hold(p);
		for (const p of this.fallbackDeleted) hold(p);
		for (const entry of this.input.local.values()) if (!localGone.has(key(entry.path))) hold(entry.path);
		for (const file of this.files.values()) {
			const loc = file.loc;
			if (loc.kind === "temp") hold(loc.target);
			else if (loc.kind === "path" && (file.unconfirmed || !remoteGone.has(key(loc.path)))) hold(loc.path);
		}
		for (const k of [...this.collidedFolderKeys, ...this.blocked]) held.add(k);
		return { held, holdDir };
	}

	/**
	 * Empty folders (§2 "Dossiers vides"): a folder deletion propagates like a
	 * file's. A known folder (one that held synced files) that is gone on one
	 * side (deleted, renamed or moved there) and has nothing left below it on
	 * either side once `ops` ran is removed on the other side; the executor
	 * lists it again first and leaves it if anything appeared. Remotely, only
	 * the very folder that held our files (same uuid): one created since at the
	 * same path (another device's upload in progress) is new content. A folder
	 * empty on both sides stays on both (the user kept it). A local folder never
	 * known (emptied under an older version) goes only on positive remote
	 * evidence: a trace of a gone remote folder at its path, proven like a
	 * folder-level deletion; without any trace (created empty by the user) it
	 * is never touched. Never removed either: a folder holding
	 * anything the plan does not delete (out-of-scope files, temporaries, a
	 * file awaiting its proof, a paused deletion). Appends the ops; returns the
	 * next known set.
	 */
	private emptyFolderPass(ops: PlanOp[]): KnownFolder[] {
		const key = (p: string): string => this.key(p);
		const known = this.knownFolders();
		const gone = this.goneFolders();

		const { held, holdDir } = this.holdState(ops);

		const local = new Map<string, { path: string; foreign: boolean }>();
		for (const [path, f] of this.input.localFolders ?? []) {
			local.set(key(path), f);
			if (f.foreign) holdDir(path);
		}
		const all = new Map<string, string>();
		for (const [k, f] of known) all.set(k, f.path);
		for (const [k, f] of local) all.set(k, f.path);
		for (const [k, f] of this.remoteFolders) all.set(k, f.path);
		const next: KnownFolder[] = [];
		for (const [k, path] of [...all].sort(([, a], [, b]) => depth(b) - depth(a) || (a < b ? -1 : 1))) {
			const lf = local.get(k);
			const rf = this.remoteFolders.get(k);
			const kf = known.get(k);
			if (!lf && !rf) continue;
			if (kf) next.push(kf);
			// Gone on one side only: the folder was deleted, renamed or moved there; on both sides it stays.
			const removable =
				kf !== undefined &&
				!held.has(k) &&
				(lf === undefined) !== (rf === undefined) &&
				(rf === undefined || (rf.uuid === kf.uuid && !rf.unconfirmed)) &&
				this.inScope(path) &&
				!this.underCollision(k);
			// Never known here (emptied under an older version): removed locally only on remote evidence.
			const evidence =
				!removable &&
				kf === undefined &&
				lf !== undefined &&
				rf === undefined &&
				!held.has(k) &&
				this.inScope(path) &&
				!this.underCollision(k)
					? this.provenGone(gone.get(k), lf.path)
					: null;
			if (!removable && !evidence) {
				holdDir(path);
				continue;
			}
			if (lf) this.removeLocalFolder(ops, lf.path, evidence);
			if (rf) ops.push({ kind: "remove-folder", side: "remote", path: rf.path, uuid: rf.uuid });
		}
		return next.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	}

	// ------------------------------------------------------------ folders as synced entities (§2 "Dossiers")

	/** Whether `key` lies in a subtree a folder move touches this cycle. */
	private underMove(key: string): boolean {
		return this.moving.some((m) => key === m || key.startsWith(`${m}/`));
	}

	/**
	 * {@link underMove} for the decisions of a slot or folder row: a stranger row a waiting move waits on is
	 * not held by that move (it is what the move waits for), only by another.
	 */
	private movesOver(key: string): boolean {
		const awaited = this.awaitedSlots.has(key) || this.awaitedFolders.has(key);
		return this.moving.some(
			(m) => (key === m || key.startsWith(`${m}/`)) && !(awaited && this.strangerMoves.has(m)),
		);
	}

	/**
	 * Scope of folder entities (§2 "Dossiers", §8): the file scope minus the config folder, whose folders
	 * stay implicit (an empty `plugins/<id>/` would read as a broken plugin).
	 */
	private folderInScope(path: string): boolean {
		const first = path.split("/")[0] ?? "";
		return this.inScope(path) && fold(first) !== fold(this.input.configDir ?? ".obsidian");
	}

	/**
	 * Folder rows, local and remote folders, local folder renames (§2 "Dossiers"). Rows are the stored
	 * ones, then those implied by the base files (a synced file proves its folders existed on both sides,
	 * with the uuids of its stored chain), then, during the one-time migration, the legacy known folders.
	 */
	private indexFolders(): void {
		const { meta, base, folders } = this.input;
		const stored = this.input.folderBase ?? new Map<string, FolderBaseRow>();
		for (const row of stored.values()) {
			// Out of scope: forgotten, never deleted (§6).
			if (!this.folderInScope(row.path)) this.ops.push({ kind: "forget-folder", path: row.path });
			else this.folderRows.set(this.key(row.path), { ...row, stored: true });
		}
		this.migrating =
			meta.folderSyncMigrated !== true && stored.size === 0 && (meta.knownFolders !== undefined || base.size > 0);
		for (const [path, f] of this.input.localFolders ?? []) {
			if (this.folderInScope(path)) this.localDirs.set(this.key(path), { path: f.path, foreign: f.foreign });
		}
		for (const dir of this.tree.paths()) {
			const k = this.key(dir.path);
			if (dir.unconfirmed || !this.folderInScope(dir.path) || this.collidedFolderKeys.has(k)) continue;
			if (!this.remoteDirs.has(k)) this.remoteDirs.set(k, { uuid: dir.uuid, path: dir.path });
		}
		for (const [path, row] of base) {
			let uuid: string | null = row.folderUuid;
			const known = (u: string | null): u is string =>
				u !== null && u !== meta.rootUuid && u !== meta.obsidxUuid && folders.has(u);
			for (let dir = parentOf(path); dir !== "" && known(uuid); dir = parentOf(dir)) {
				const k = this.key(dir);
				if (this.folderInScope(dir) && !this.folderRows.has(k))
					this.folderRows.set(k, { path: dir, uuid, stored: false });
				// Above the file's own folder, only an ancestor still named as in the path is the same folder.
				const parent: string | null = folders.get(uuid)?.parentUuid ?? null;
				const up = parentOf(dir);
				const name: string | undefined = parent === null ? undefined : folders.get(parent)?.name;
				uuid = up !== "" && name !== undefined && nfc(name) === baseNameOf(up) ? parent : null;
			}
		}
		if (this.migrating) {
			for (const f of meta.knownFolders ?? []) {
				const k = this.key(f.path);
				if (f.path === "" || !this.folderInScope(f.path) || this.folderRows.has(k)) continue;
				const uuid = f.uuid ?? this.remoteDirs.get(k)?.uuid;
				if (uuid === undefined) this.uuidlessSeeds.add(k);
				else this.folderRows.set(k, { path: f.path, uuid, stored: false, seeded: true });
			}
		}
		this.indexFolderRenames();
	}

	/**
	 * Local folder renames (vault events, §2 "Dossiers"): chains collapsed, those explained by an
	 * ancestor's rename dropped, and kept only when the new path is there. An old path that holds a local
	 * folder again holds a new folder (`reborn`, v3.31): the event is the evidence that the folder left it.
	 * A rename out of the scope forgets the rows below the old path (I5).
	 */
	private indexFolderRenames(): void {
		const pairs: { from: string; to: string; waits?: number }[] = [];
		for (const ev of this.input.localRenames) {
			if (ev.kind !== "folder") continue;
			const from = nfc(ev.from);
			const to = nfc(ev.to);
			const chain = pairs.find((p) => p.to === from);
			if (chain) chain.to = to;
			else pairs.push({ from, to, ...(ev.waits !== undefined ? { waits: ev.waits } : {}) });
		}
		for (const { from, to, waits } of pairs) {
			const fk = this.key(from);
			if (fk === this.key(to)) continue;
			const reborn = this.localDirs.has(fk);
			// A folder without a row there has no identity to keep: as before, the folder there is all that counts.
			if (reborn && !this.folderRows.has(fk)) continue;
			const subsumed = pairs.some(
				(o) => o.from !== from && from.startsWith(`${o.from}/`) && to === o.to + from.slice(o.from.length),
			);
			if (subsumed) continue;
			if (!this.inScope(to)) {
				if (!reborn) this.scopeExits.push(fk);
				continue;
			}
			const target = this.localDirs.get(this.key(to));
			if (!target) continue;
			// Renamed away again (a → c, new a, a → d): the first event is the departure of the row's folder.
			if (this.folderRenames.has(fk)) continue;
			this.folderRenames.set(fk, { from, to: target.path, ...(waits !== undefined ? { waits } : {}) });
			if (reborn) this.reborn.add(fk);
		}
	}

	/** R of a folder row (§2 "Dossiers"): the stored row of its uuid located through its chain. */
	private folderRemote(row: FolderBaseRow): FolderRemote {
		const cut = (): CutFolder =>
			this.cutFolder(row.uuid, joinPath(row.path, "x")) ?? { uuid: row.uuid, path: row.path };
		if (!this.input.folders.has(row.uuid)) return { s: "gone", cut: { uuid: row.uuid, path: row.path } };
		const loc = this.tree.locate(row.uuid);
		if (loc.unconfirmed) return { s: "U" };
		if (loc.kind !== "root") return { s: "gone", cut: cut() };
		return this.key(loc.path) === this.key(row.path) ? { s: "=", path: loc.path } : { s: "rho", to: loc.path };
	}

	/** Whether a key or one of its ancestors is in transition (a started op writes there). */
	private transitionWithin(key: string, keys: ReadonlySet<string> = this.transition): boolean {
		for (const t of keys) if (t === key || t.startsWith(`${key}/`)) return true;
		return false;
	}

	/**
	 * Whether a folder of `to`'s chain is about to move (§2 "Dossiers"): renamed here (a vault event), or
	 * moved remotely and not yet followed here. A folder move into it now would create the old name again,
	 * an empty ghost on every device; it waits for the next plan, which sees the chain moved.
	 */
	private chainMoves(to: string): boolean {
		return ancestorsOf(to).some((dir) => {
			const k = this.key(dir);
			if (this.folderRenames.has(k)) return true;
			const row = this.folderRows.get(k);
			return row !== undefined && this.localDirs.has(k) && this.folderRemote(row).s === "rho";
		});
	}

	/**
	 * A local folder can follow its remote move to `to`: free here, in scope, nameable, nothing in progress.
	 * A live temporary under `to` sits in the remote folder being followed: it moves with it and the local
	 * rename does not touch it, so only a started op of this device holds the target. A move held back
	 * falls through to file moves: the siblings would arrive in a new local folder, which rules the move out
	 * for good (two local folders, the edits under the old one held as `~e~` for 24 h).
	 */
	private localMovable(from: { path: string; foreign: boolean }, to: string): boolean {
		const fk = this.key(from.path);
		const tk = this.key(to);
		if (from.foreign || !this.folderInScope(to) || hasForbiddenName(to, this.input.device.platform)) return false;
		if (this.underCollision(tk) || this.collidedFolderKeys.has(tk) || tk.startsWith(`${fk}/`)) return false;
		if (this.localDirs.has(tk) || (this.slots.get(tk)?.local.length ?? 0) > 0) return false;
		return !this.transitionWithin(fk) && !this.transitionWithin(tk, this.started);
	}

	/**
	 * A remote folder can follow a local rename to `to`: no remote folder or file there, nothing in progress
	 * (a target under a folder this plan moves waits for the replan, see {@link folderMovePass}).
	 * A live temporary under `from` commits by folder uuid: it moves with the remote folder, so only a started
	 * op of this device holds the source (file moves would split the folder in two on the server).
	 */
	private remoteMovable(from: string, to: string): boolean {
		const tk = this.key(to);
		const slot = this.slots.get(tk);
		if (this.remoteFolders.has(tk) || (slot !== undefined && (slot.occupants.length > 0 || slot.unconfirmed)))
			return false;
		return !this.transitionWithin(this.key(from), this.started) && !this.transitionWithin(tk);
	}

	/**
	 * Case-only difference of the last segment on a case-insensitive device (§2 "Casse", "Dossiers"): a
	 * local case rename goes to the server; otherwise the server's name wins, as on every device.
	 */
	private caseMove(row: FolderBaseRow, lp: string, rp: string): MoveFolder | null {
		const b = baseNameOf(row.path);
		const l = baseNameOf(lp);
		const r = baseNameOf(rp);
		if (l === r) return null;
		if (r === b) {
			return { kind: "move-folder", side: "remote", path: rp, toPath: joinPath(parentOf(rp), l), uuid: row.uuid };
		}
		return { kind: "move-folder", side: "local", path: lp, toPath: joinPath(parentOf(lp), r), uuid: row.uuid };
	}

	/**
	 * Folder moves (§2 "Dossiers"), topmost first: a remote rename moves the local folder, a local one
	 * (vault event) the remote folder, in one call each. Their subtrees are skipped this cycle as in
	 * transition, and the plan asks for a replan: the planner never predicts a moved tree.
	 */
	private folderMovePass(): void {
		const rows = [...this.folderRows].sort(
			([, a], [, b]) => depth(a.path) - depth(b.path) || (a.path < b.path ? -1 : 1),
		);
		/** Keys of the rename events a move of this pass took or held. */
		const taken = new Set<string>();
		for (const [k, row] of rows) this.folderMove(k, row, taken);
		// A folder renamed here inside a subtree this pass moves is skipped above: its event goes back for the
		// replan too (the engine moves it with the finished moves), else the replan sees a folder gone and a new one.
		for (const [k, ev] of this.folderRenames) {
			if (taken.has(k) || !(this.underMove(k) || this.underMove(this.key(ev.to)))) continue;
			this.heldRenames.push({ from: ev.from, to: ev.to, kind: "folder" });
		}
	}

	/**
	 * The old rule for a folder renamed here whose old path holds a new folder (§2 "Dossiers", v3.31), when its
	 * own move cannot be planned: the event is dropped and the folder at the row's path is that folder, as before.
	 */
	private oldRule(k: string): void {
		this.reborn.delete(k);
		this.folderRenames.delete(k);
	}

	/** The move of one folder row (see {@link folderMovePass}); `taken` collects the rename events it took. */
	private folderMove(k: string, row: FolderRowOf, taken: Set<string>): void {
		const reborn = this.reborn.has(k);
		if (this.underMove(k)) return;
		if (this.underCollision(k) || this.collidedFolderKeys.has(k)) {
			if (reborn) this.oldRule(k);
			return;
		}
		const occupant = this.remoteDirs.get(k);
		if (occupant && occupant.uuid !== row.uuid) {
			if (reborn) this.oldRule(k);
			return;
		}
		const R = this.folderRemote(row);
		// A new folder at the old path of a folder renamed here is not this row's: the row follows the rename.
		const local = reborn ? undefined : this.localDirs.get(k);
		const renamed = local ? undefined : this.folderRenames.get(k);
		const event = renamed?.to;
		let op: MoveFolder | null = null;
		if (local && R.s === "rho") {
			if (this.localMovable(local, R.to))
				op = { kind: "move-folder", side: "local", path: local.path, toPath: R.to, uuid: row.uuid };
		} else if (local && R.s === "=" && !this.cs) {
			op = this.caseMove(row, local.path, R.path);
		} else if (event !== undefined && R.s === "=") {
			if (this.remoteMovable(row.path, event))
				op = { kind: "move-folder", side: "remote", path: R.path, toPath: event, uuid: row.uuid };
		} else if (event !== undefined && R.s === "rho") {
			const moved = this.localDirs.get(this.key(event));
			// Both sides renamed: the same name only re-keys; otherwise the server's name wins (§2 "Casse").
			if (this.key(R.to) === this.key(event))
				op = { kind: "move-folder", side: "remote", path: row.path, toPath: event, uuid: row.uuid };
			else if (moved && this.localMovable(moved, R.to))
				op = {
					kind: "move-folder",
					side: "local",
					path: event,
					toPath: R.to,
					uuid: row.uuid,
					basePath: row.path,
				};
		}
		if (event !== undefined && R.s === "=" && this.refused(row, event, op !== null)) {
			taken.add(k);
			this.moveFileByFile(row, R.path, event, renamed?.waits);
			return;
		}
		if (!op) {
			// No move for the renamed folder (gone or unconfirmed remotely, its target taken): the old rule.
			if (reborn) {
				this.oldRule(k);
				this.folderMove(k, row, taken);
			}
			return;
		}
		if (event !== undefined) taken.add(k);
		// Rows of other entities on the keys the subtree takes (a stale row on a folded key, seed 320173965): moved onto
		// them, the folder's rows would share their keys. The move waits while they are decided on their own.
		const strangers = this.strangers(k, op);
		const chain = this.waitsForChain(op);
		const waited = ((event !== undefined ? renamed?.waits : this.input.moveWaits?.get(row.uuid)) ?? 0) + 1;
		// Past the bound, stranger rows no plan decides (suspended: a homonym, a case collision, too large, a name
		// forbidden here) would hold the move as long as their suspension lasts, its folder apart on this device
		// for good (seed 564887473): the move goes through as in 0.1.9, beside them (§2 "Casse", v3.23).
		// Only onto rows at the very paths the subtree takes: the moved row replaces them. A row on a case variant
		// stays beside it on one folded key, never forgotten if its file lives on elsewhere: the move keeps waiting.
		if (strangers !== null && strangers.exact && !chain && waited > MAX_FOLLOW_WAITS && this.undecided(strangers))
			op = { ...op, ontoStrangers: true };
		// A target under a folder this plan moves (a rename followed on either side first) waits the same way:
		// dropped, its files would go one by one into a new folder there, two folders for one uuid.
		else if (strangers !== null || chain) {
			// A local rename that waited a whole cycle of plans waits on a move that waits on it in turn (a moved
			// into b here, b into a by another device): the server wins, the folder goes back to its place there.
			// Stranger rows are no such cycle: the rename keeps waiting for their own decisions.
			const crossed = strangers === null && event !== undefined && R.s === "=" && waited > MAX_MOVE_WAITS;
			const back = crossed ? this.moveBack(row, event, R.path) : null;
			if (back === null && crossed && reborn) {
				// Its place there holds the new folder: the move back cannot run, and both moves would wait for the
				// user. The old rule ends the cycle as before: the new folder takes the place, the folder moved here
				// is a new folder where it went (§2 "Dossiers", v3.31).
				taken.delete(k);
				this.oldRule(k);
				this.folderMove(k, row, taken);
				return;
			}
			if (back === null) {
				// Its subtree waits as in transition; the replan sees the target's chain where it moved.
				for (const p of opPaths(op)) {
					this.moving.push(this.key(p));
					if (strangers !== null) this.strangerMoves.add(this.key(p));
				}
				if (strangers !== null) {
					for (const [key, view] of strangers.files) this.awaitedSlots.set(key, view);
					for (const key of strangers.folders) this.awaitedFolders.add(key);
				}
				// Past the bound no replan clears the blocker: reported, checked again by the next cycles.
				if (waited <= MAX_FOLLOW_WAITS) this.deferredMove = true;
				else this.notice(event ?? op.path, "folder-move-blocked");
				// The engine drops the vault events a plan saw: the move's own one goes back for the replan.
				if (event !== undefined)
					this.heldRenames.push({ from: row.path, to: event, kind: "folder", waits: waited });
				else this.moveWaits.set(row.uuid, waited);
				// Its file events go back with it: the old rule may end the wait, and they then move the files by uuid.
				if (reborn && event !== undefined) this.rebornWaits.push({ from: k, to: this.key(event) });
				return;
			}
			op = back;
		}
		this.ops.push(op);
		for (const p of opPaths(op)) this.moving.push(this.key(p));
	}

	/**
	 * Whether the server refused the move of folder `uuid` onto `event` (a 409, `PlanInput.refusedMoves`), and
	 * its files may follow one by one: the move was plannable (`movable`), or a folder that the snapshot did not
	 * show then holds the name (the 409's cause). Not for a case-only rename: one by one, the server would
	 * hold both names (V7), a case collision on every case-insensitive device.
	 */
	private refused(row: FolderBaseRow, event: string, movable: boolean): boolean {
		const to = this.input.refusedMoves?.get(row.uuid);
		if (to === undefined || this.key(to) !== this.key(event)) return false;
		if (pathKey(row.path, false) === pathKey(event, false)) return false;
		if (movable) return true;
		const k = this.key(event);
		const dir = this.remoteDirs.get(k);
		const slot = this.slots.get(k);
		return dir !== undefined && dir.uuid !== row.uuid && slot?.unconfirmed !== true && !slot?.occupants.length;
	}

	/**
	 * A local folder rename the server refused (§2 "Dossiers"): no folder move. Its files move one by one, by
	 * uuid (`remote-move`, see {@link localRenamePass}): the folder table creates the target and its empty
	 * subfolders, and removes the old folders once empty. A target whose chain moves, or stranger file rows on the
	 * keys its files take, wait as for a move (without its passage past the bound: the files would land on them).
	 * Folder rows there do not: no folder row moves, the files join the folders that hold their paths (those an
	 * earlier plan of this fallback created among them, when a file waited).
	 */
	private moveFileByFile(row: FolderRowOf, path: string, event: string, waits: number | undefined): void {
		const move: MoveFolder = { kind: "move-folder", side: "remote", path, toPath: event, uuid: row.uuid };
		const found = this.strangers(this.key(row.path), move);
		const strangers = found !== null && found.files.size > 0 ? { ...found, folders: [] } : null;
		if (strangers !== null || this.waitsForChain(move)) {
			const waited = (waits ?? 0) + 1;
			for (const p of opPaths(move)) {
				this.moving.push(this.key(p));
				if (strangers !== null) this.strangerMoves.add(this.key(p));
			}
			if (strangers !== null) {
				for (const [key, view] of strangers.files) this.awaitedSlots.set(key, view);
				for (const key of strangers.folders) this.awaitedFolders.add(key);
			}
			if (waited <= MAX_FOLLOW_WAITS) this.deferredMove = true;
			else this.notice(event, "folder-move-blocked");
			this.heldRenames.push({ from: row.path, to: event, kind: "folder", waits: waited });
			this.refusedKept.set(row.uuid, event);
			return;
		}
		this.fileByFile.push({ from: row.path, key: this.key(row.path), to: event, uuid: row.uuid });
	}

	/**
	 * Rows of other entities on the folded keys a folder move would write (§2 "Casse", "Dossiers"), as the
	 * executor checks them (`movesOntoStrangers`): a base row not below `source` (the moving folder's key), of
	 * another uuid, on the key a base row of the subtree takes once re-keyed under the target; a folder row
	 * there of another uuid on the key a folder row of the subtree (or the moved folder itself) takes. Rows
	 * elsewhere under the target never share a key with the subtree and do not hold it (seed 564887473). Each
	 * file slot comes with the view it is decided on while the move waits: its own rows only, without the
	 * moving folder's entries (its local files under a renamed target, its remote files under a followed one),
	 * which are not theirs. `exact` when every stranger row lies at the very path the subtree's row takes there
	 * (not a case variant). Null when there are none.
	 */
	private strangers(
		source: string,
		op: MoveFolder,
	): { files: Map<string, Slot>; folders: string[]; exact: boolean } | null {
		const tk = this.key(op.toPath);
		const under = (key: string, top: string): boolean => key === top || key.startsWith(`${top}/`);
		const moved = (key: string): string => tk + key.slice(source.length);
		const movedPath = (path: string): string => op.toPath + path.slice(source.length);
		/** Folded keys the subtree's base rows take, with their uuids. */
		const takes = new Map<string, Set<string>>();
		/** Exact paths the subtree's base rows take. */
		const paths = new Set<string>();
		for (const slot of this.slots.values())
			if (slot.base.length > 0 && under(slot.key, source)) {
				takes.set(moved(slot.key), new Set(slot.base.map((b) => b.row.uuid)));
				for (const b of slot.base) paths.add(movedPath(b.path));
			}
		const files = new Map<string, Slot>();
		let exact = true;
		for (const slot of this.slots.values()) {
			const taken = takes.get(slot.key);
			if (taken === undefined || under(slot.key, source)) continue;
			if (slot.base.every((b) => taken.has(b.row.uuid))) continue;
			if (slot.base.some((b) => !taken.has(b.row.uuid) && !paths.has(b.path))) exact = false;
			const uuids = new Set(slot.base.map((b) => b.row.uuid));
			const occupants = slot.occupants.filter((o) => uuids.has(o.file.meta.uuid));
			files.set(slot.key, {
				key: slot.key,
				base: slot.base,
				local: [],
				occupants,
				unconfirmed: slot.unconfirmed,
			});
		}
		/** Folded keys the subtree's folder rows take, with their uuids. */
		const folderTakes = new Map<string, { uuid: string; path: string }>([[tk, { uuid: op.uuid, path: op.toPath }]]);
		for (const [key, row] of this.folderRows)
			if (under(key, source)) folderTakes.set(moved(key), { uuid: row.uuid, path: movedPath(row.path) });
		const folders: string[] = [];
		for (const [key, row] of this.folderRows) {
			const take = folderTakes.get(key);
			if (take === undefined || !row.stored || under(key, source) || row.uuid === take.uuid) continue;
			folders.push(key);
			if (row.path !== take.path) exact = false;
		}
		return files.size > 0 || folders.length > 0 ? { files, folders, exact } : null;
	}

	/**
	 * Whether no plan decides the stranger rows of a folder move while they stay as they are: every file slot
	 * suspended on its own view (a homonym, a case collision, too large, a name forbidden here, renamed away
	 * onto such a path), every folder row under a remote collision.
	 */
	private undecided(strangers: { files: Map<string, Slot>; folders: string[] }): boolean {
		for (const view of strangers.files.values())
			if (view.base.some((b) => this.remoteState(view, b.path, b.row).s !== "S")) return false;
		return strangers.folders.every(
			(key) => this.underCollision(key) || this.homonymKeys.has(key) || this.collidedFolderKeys.has(key),
		);
	}

	/** A folder move whose target's chain moves, or lies under a move of this plan, waits for the replan. */
	private waitsForChain(op: MoveFolder): boolean {
		return this.chainMoves(op.toPath) || this.underMove(this.key(op.toPath));
	}

	/**
	 * The folder renamed here at `event` moved back to `to`, its place on the server, as a remote move is
	 * followed (§2 "Dossiers"); null when that place is not free here or waits in turn.
	 */
	private moveBack(row: FolderBaseRow, event: string, to: string): MoveFolder | null {
		const moved = this.localDirs.get(this.key(event));
		if (!moved || !this.localMovable(moved, to)) return null;
		const op: MoveFolder = {
			kind: "move-folder",
			side: "local",
			path: event,
			toPath: to,
			uuid: row.uuid,
			basePath: row.path,
		};
		return this.waitsForChain(op) ? null : op;
	}

	/**
	 * Folders as synced entities (§2 "Dossiers"), deepest first, after the file ops: a folder on one side
	 * only is created on the other (unless a file op creates it), present on both it is recorded, a known
	 * folder gone on one side is removed on the other once nothing is left below it (a remote deletion
	 * needs its two-read proof), and a known folder gone on both sides, or renamed, is forgotten. Content
	 * always wins: anything kept below a folder keeps it, and what a removal would carry away is created
	 * again instead. Appends the ops; returns the next `knownFolders` and whether the migration completed.
	 */
	private folderPass(ops: PlanOp[]): { knownFolders: KnownFolder[]; migrated: boolean } {
		const key = (p: string): string => this.key(p);
		const { held, holdDir } = this.holdState(ops);
		const platform = this.input.device.platform;
		// Folders a file op creates on its own side (mkdir before a download, ensureFolder before an upload).
		const implicitLocal = new Set<string>();
		const implicitRemote = new Set<string>();
		const implicit = (set: Set<string>, path: string): void => {
			for (const dir of ancestorsOf(path)) set.add(key(dir));
		};
		for (const op of ops) {
			if (op.kind === "download" || op.kind === "local-move")
				implicit(implicitLocal, "toPath" in op ? op.toPath : op.path);
			else if (op.kind === "upload" || op.kind === "new-version" || op.kind === "merge")
				implicit(implicitRemote, op.path);
			else if (op.kind === "remote-move") implicit(implicitRemote, op.toPath);
			else if (op.kind === "conflict") implicit(implicitRemote, op.conflictPath);
		}
		// Out of the folder scope: kept as they are, and they keep their parents.
		for (const dir of this.remoteFolders.values()) if (!this.folderInScope(dir.path)) holdDir(dir.path);
		for (const [path, f] of this.input.localFolders ?? []) if (!this.folderInScope(path)) holdDir(f.path);
		const gone = this.migrating ? this.goneFolders() : new Map<string, CutFolder>();
		let tracePending = false;
		/** Row writes (create, adopt): withheld while a migration trace matures, which ends the migration. */
		const writes: PlanOp[] = [];
		const recreated: string[] = [];
		const keys = new Set([...this.folderRows.keys(), ...this.localDirs.keys(), ...this.remoteDirs.keys()]);
		const sorted = [...keys].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0));
		for (const k of sorted) {
			const row = this.folderRows.get(k);
			// A stranger row a folder move waits on: the moving folder's dirs there are not its own.
			const awaited = this.awaitedFolders.has(k);
			const l = awaited ? undefined : this.localDirs.get(k);
			const r = awaited && this.remoteDirs.get(k)?.uuid !== row?.uuid ? undefined : this.remoteDirs.get(k);
			const path = l?.path ?? r?.path ?? row?.path ?? k;
			const keep = (write?: PlanOp): void => {
				// A migration seed is stored as soon as it is kept, so the next cycles keep deciding from it.
				const op = write ?? (row?.seeded === true ? adopt(l?.path ?? row.path, row.uuid) : undefined);
				if (op) writes.push(op);
				holdDir(path);
			};
			const removable = !held.has(k) && l?.foreign !== true;
			if (
				this.movesOver(k) ||
				this.underCollision(k) ||
				this.collidedFolderKeys.has(k) ||
				this.transition.has(k) ||
				this.blocked.has(k) ||
				this.remoteFolders.get(k)?.unconfirmed === true
			) {
				keep();
				continue;
			}
			if (!row) {
				if (l && r) {
					keep(adopt(l.path, r.uuid));
				} else if (l) {
					const trace = gone.get(k);
					if (this.uuidlessSeeds.has(k) || trace) {
						// Migration only (§2 "Dossiers"): a legacy known folder gone remotely, or a trace of a gone remote
						// folder at this path proven like a folder-level deletion, removes the local folder; never a guess.
						const seeded = this.uuidlessSeeds.has(k);
						const proof = seeded ? null : this.provenGone(trace, l.path);
						if (!seeded && !proof) tracePending = true;
						if ((seeded || proof) && removable) this.removeLocalFolder(ops, l.path, proof);
						else {
							// Proven but kept: the proof stays pending, as the plan would have recorded it.
							if (proof) this.pending.set(proof.key, proof.entry);
							keep();
						}
					} else {
						keep(
							implicitRemote.has(k) ? undefined : { kind: "create-folder", side: "remote", path: l.path },
						);
					}
				} else if (r) {
					if (hasForbiddenName(r.path, platform)) {
						this.notice(r.path, "forbidden-name");
						keep();
					} else if (implicitLocal.has(k)) {
						keep();
					} else {
						keep({ kind: "create-folder", side: "local", path: r.path, uuid: r.uuid });
						if (this.migrating) recreated.push(r.path);
					}
				}
				continue;
			}
			const R = this.folderRemote(row);
			if (R.s === "U") {
				keep();
				continue;
			}
			if (r && r.uuid !== row.uuid) {
				// Another folder holds the path remotely (created there since): the row follows it, content wins.
				if (l) keep(adopt(l.path, r.uuid));
				else if (implicitLocal.has(k)) keep();
				else keep({ kind: "create-folder", side: "local", path: r.path, uuid: r.uuid });
				continue;
			}
			if (l) {
				if (R.s === "=") {
					// Same folder on both sides: an implied row is stored, so it outlives the files that imply it (a
					// folder emptied on one side is then a deletion, not a new folder); a stored row whose case
					// differs from the disk follows the disk.
					keep(!row.stored || row.path !== l.path ? adopt(l.path, row.uuid) : undefined);
				} else if (R.s === "rho") {
					// Moved remotely but not followed here: suspended when the target cannot exist here, else
					// copy semantics (the files follow one by one; the old folder goes once empty). Kept here, an
					// implied row is stored: the folder stays the one moved away, even once its files are gone.
					const to = R.to;
					const suspended =
						!this.folderInScope(to) ||
						hasForbiddenName(to, platform) ||
						this.underCollision(key(to)) ||
						this.collidedFolderKeys.has(key(to));
					if (!suspended && removable) ops.push({ kind: "remove-folder", side: "local", path: l.path });
					else keep(row.stored ? undefined : adopt(l.path, row.uuid));
				} else if (R.cut.uuid !== row.uuid && this.landedAfter(null, row.uuid, R.cut)) {
					// Created or moved into a folder removed meanwhile: not part of that removal, created again.
					keep(implicitRemote.has(k) ? undefined : { kind: "create-folder", side: "remote", path: l.path });
				} else {
					const proof = this.folderProof(row.path, R.cut, l.path);
					if (proof && removable) {
						this.removeLocalFolder(ops, l.path, proof);
					} else {
						if (proof) this.pending.set(proof.key, proof.entry);
						keep();
					}
				}
				continue;
			}
			const exited = this.scopeExits.includes(k);
			if (R.s === "=" && !exited) {
				// Deleted here, or renamed without a folder move (the files move one by one): removed once empty.
				if (removable) ops.push({ kind: "remove-folder", side: "remote", path: R.path, uuid: row.uuid });
				else keep();
			} else if (row.stored) {
				// D,D or D,ρ (rename wins over deletion), or a move out of the scope: the row only.
				ops.push({ kind: "forget-folder", path: row.path });
			}
		}
		if (!tracePending) {
			ops.push(...writes);
			for (const p of recreated) this.notice(p, "folder-recreated");
		}
		const migrated = this.migrating && !tracePending;
		const knownFolders = this.migrating && !migrated ? [...(this.input.meta.knownFolders ?? [])] : [];
		return { knownFolders, migrated };
	}

	// ------------------------------------------------------------ decisions

	private decide(found: Slot): void {
		// A stranger row a folder move waits on is decided on its own view (see strangers).
		const slot = this.awaitedSlots.get(found.key) ?? found;
		if (this.handled.has(slot.key)) return;
		this.handled.add(slot.key);
		const entry = slot.local[0];
		const b = slot.base[0];
		const path = entry?.path ?? b?.path ?? slot.occupants[0]?.path ?? slot.key;
		if (slot.base.length > 1 || slot.local.length > 1) {
			const stale = this.staleVariants(slot);
			for (const row of slot.base) {
				if (stale.has(row.path)) this.ops.push({ kind: "forget", path: row.path });
				else this.skip(row.path, "case-collision", row.path);
			}
			return;
		}
		if (this.underCollision(slot.key) || this.homonymKeys.has(slot.key)) {
			this.skip(path, this.collisionReason(slot.key), b?.path);
			return;
		}
		if (ancestorsOf(slot.key).some((k) => this.blocked.has(k))) {
			this.skip(path, "transition", b?.path);
			return;
		}
		if (this.transition.has(slot.key) || this.movesOver(slot.key)) {
			this.skip(path, "transition", b?.path);
			return;
		}
		if (slot.unconfirmed) {
			if (b || entry) this.skip(path, "unconfirmed", b?.path);
			return;
		}
		if (entry?.quiet) {
			this.skip(path, "quiet", b?.path);
			return;
		}
		if (b) this.withBase(slot, b.path, b.row, entry);
		else this.withoutBase(slot, entry);
	}

	/**
	 * Base rows of a slot holding several (folded keys, case-insensitive device) whose own file is deleted
	 * remotely (D*) and that no local entry carries under their exact path: D,D* rows, forgotten as the table
	 * does. Only while the server shows no collision there (§2 "Casse"); a local folder move onto a folded
	 * key still held by such a row would otherwise suspend the slot forever (seed 320173965).
	 */
	private staleVariants(slot: Slot): Set<string> {
		const stale = new Set<string>();
		if (slot.base.length < 2 || slot.local.length > 1 || slot.occupants.length > 1 || slot.unconfirmed)
			return stale;
		if (this.underCollision(slot.key) || this.homonymKeys.has(slot.key)) return stale;
		if (this.transition.has(slot.key) || this.movesOver(slot.key)) return stale;
		if (ancestorsOf(slot.key).some((k) => this.blocked.has(k))) return stale;
		const own = { ...slot, occupants: [] };
		for (const { path, row } of slot.base) {
			if (slot.local[0]?.path === path || row.uuid === slot.occupants[0]?.file.meta.uuid) continue;
			if (this.remoteState(own, path, row).s === "D*") stale.add(path);
		}
		return stale;
	}

	/** Rows "non" of the table, and first sync: union only, never a deletion (§6). */
	private withoutBase(slot: Slot, entry: LocalEntry | undefined): void {
		const device = this.input.device;
		const occupant = slot.occupants[0];
		if (slot.occupants.length > 1) {
			this.skip(occupant?.path ?? slot.key, "case-collision");
			return;
		}
		if (entry && entry.size > readCap(device, entry.path)) {
			this.skip(entry.path, "too-large");
			return;
		}
		if (occupant && occupant.file.meta.size > downloadCap(device, occupant.path)) {
			this.skip(occupant.path, "too-large");
			return;
		}
		if (!entry) {
			if (!occupant) return;
			if (hasForbiddenName(occupant.path, this.input.device.platform)) {
				this.skip(occupant.path, "forbidden-name");
				return;
			}
			this.ops.push({ kind: "download", path: occupant.path, uuid: occupant.file.meta.uuid, expectedSha: null });
			return;
		}
		// Sending it (upload, conflict copy, or the conflict a differing N,N compare turns into) is not possible here.
		if (this.tooLargeToUpload(entry)) return;
		const sha = entry.sha256;
		if (sha === undefined) {
			this.skip(entry.path, "unhashed");
			return;
		}
		if (!occupant) {
			this.ops.push({ kind: "upload", path: entry.path, expectedSha: sha });
		} else if (occupant.file.meta.size !== entry.size) {
			this.conflict(entry.path, occupant.file.meta.uuid, sha);
		} else {
			this.ops.push({
				kind: "download",
				path: entry.path,
				uuid: occupant.file.meta.uuid,
				expectedSha: sha,
				compareOnly: true,
			});
		}
	}

	/** Rows "oui" of the table (§2). */
	private withBase(slot: Slot, bp: string, row: BaseRow, entry: LocalEntry | undefined): void {
		let L: LocalState = { s: "D" };
		if (entry) {
			if (entry.size > readCap(this.input.device, entry.path)) {
				this.skip(entry.path, "too-large", bp);
				return;
			}
			const sha = localSha(entry, row);
			if (sha === null) {
				this.skip(entry.path, "unhashed", bp);
				return;
			}
			L = { s: sha === row.sha256 ? "=" : "M", entry, sha };
		}
		const lp = entry?.path ?? bp;
		const R = this.remoteState(slot, bp, row);
		if ((R.s === "=" || R.s === "M") && this.caseOnly(bp, row, L, R)) return;
		switch (R.s) {
			case "S":
				// Exception: renamed away to a path excluded here while edited locally → re-upload at p.
				if (R.renamedAway && L.s === "M") {
					if (!this.tooLargeToUpload(L.entry, bp))
						this.ops.push({ kind: "upload", path: lp, expectedSha: L.sha });
				} else this.skip(lp, R.reason, bp);
				return;
			case "T": {
				this.skip(lp, "transition", bp);
				return;
			}
			case "unknown": {
				this.skip(lp, "unconfirmed", bp);
				return;
			}
			case "rho": {
				this.remoteRename(bp, row, L, R.to);
				return;
			}
			case "=":
				if (L.s === "M") {
					if (!this.tooLargeToUpload(L.entry, bp)) this.localEdit(lp, bp, row, L, R.occupant);
				} else if (L.s === "D") this.retire(bp, row);
				else this.restoreOver(lp, row);
				return;
			case "M": {
				const theirs = R.occupant.file.meta.uuid;
				if (L.s === "=") this.ops.push({ kind: "download", path: lp, uuid: theirs, expectedSha: row.sha256 });
				// Both edited, local too large to send: the local edit is kept, never overwritten (§7).
				else if (L.s === "M") {
					if (!this.tooLargeToUpload(L.entry, bp)) this.bothEdited(lp, row, L, R.occupant);
				}
				// Edit wins over delete: restore. On a case-insensitive device the occupant may differ
				// from the base path by case only: its row would stay beside the restored one (two
				// rows on one folded key read as a case collision forever), so it is forgotten.
				else {
					if (R.occupant.path !== bp) this.ops.push({ kind: "forget", path: bp });
					this.ops.push({ kind: "download", path: R.occupant.path, uuid: theirs, expectedSha: null });
				}
				return;
			}
			case "D*": {
				if (L.s === "D") {
					this.ops.push({ kind: "forget", path: bp });
					return;
				}
				// Kept and sent again (M,D*, or landed after the cut): not from this device if too large.
				if ((L.s === "M" || R.landedAfter === true) && this.tooLargeToUpload(L.entry, bp)) return;
				let proven: ConsumedProof | null;
				if (R.folder) {
					proven = this.folderProof(bp, R.folder, lp);
				} else {
					const entry = this.proof(bp, R.uuid, lp);
					proven = entry && { key: bp, entry };
				}
				if (!proven) return;
				// A file that landed in the folder after its removal is kept and sent again, like M,D*.
				const op: PlanOp =
					L.s === "=" && R.landedAfter !== true
						? { kind: "local-trash", path: lp, expectedSha: row.sha256, cause: "delete" }
						: { kind: "upload", path: lp, expectedSha: L.sha };
				this.ops.push(op);
				this.proven.set(op, proven);
				return;
			}
		}
	}

	/**
	 * Case-only renames, handled before the generic rules (§2 "Casse"). Only
	 * reachable on a case-insensitive device, where base, local and remote
	 * paths share a folded key but may differ in case. Only the last segment
	 * counts: folders differing by case are the same folder on this device,
	 * the executor resolves them by folded key, and no op renames a folder.
	 * Returns true if handled.
	 */
	private caseOnly(bp: string, row: BaseRow, L: LocalState, R: { s: "=" | "M"; occupant: Occupant }): boolean {
		const rp = R.occupant.path;
		if (R.occupant.file.meta.uuid !== row.uuid) return false; // another uuid: generic M; the case follows next cycle
		const uuid = row.uuid;
		const bName = baseNameOf(bp);
		const rName = baseNameOf(rp);
		if (L.s === "D") {
			if (rName === bName) return false;
			this.ops.push({ kind: "forget", path: bp }); // D,ρ: the new name is downloaded next cycle
			return true;
		}
		const lp = L.entry.path;
		const lName = baseNameOf(lp);
		if (lName === bName && rName === bName) return false;
		if (lName === rName) {
			// Same case on both sides: the base row moves to lp; with edits, the generic table applies there.
			this.ops.push({ kind: "forget", path: bp });
			if (R.s !== "=" || L.s !== "=") return false;
			this.ops.push({ kind: "adopt", path: lp, uuid, sha256: L.sha });
		} else if (rName === bName) {
			// Local rename, applied even if R=M: renaming moves no bytes, the edit is planned next cycle.
			this.ops.push({ kind: "case-rename", side: "remote", path: bp, toPath: lp, uuid });
		} else {
			// Remote rename, or a different case on each side: the server's name wins, as on every device.
			this.ops.push({
				kind: "case-rename",
				side: "local",
				path: lp,
				toPath: joinPath(parentOf(lp), rName),
				uuid,
			});
		}
		return true;
	}

	/** M,= (§2 table, §2 step 3 "engineWrites"). */
	private localEdit(
		lp: string,
		bp: string,
		row: BaseRow,
		L: { entry: LocalEntry; sha: string },
		occupant: Occupant,
	): void {
		const engineWrite = this.input.engineWrites.get(lp) ?? this.input.engineWrites.get(bp);
		if (engineWrite) {
			// A stale buffer may have overwritten our write: diff3(prevBase, local, written).
			const theirs = occupant.file.meta.uuid;
			if (this.mergeable(lp, L.entry.size, occupant.file.meta.size)) {
				this.ops.push({
					kind: "merge",
					path: lp,
					baseFileId: engineWrite.prevBase.fileId,
					theirsUuid: theirs,
					oursSha: L.sha,
				});
			} else {
				this.conflict(lp, theirs, L.sha);
			}
			return;
		}
		this.ops.push({ kind: "new-version", path: lp, predecessorUuid: row.uuid, expectedSha: L.sha });
	}

	/** M,M: merge an eligible `.md`, else compare equal sizes, else conflict (§2 table, §5). */
	private bothEdited(lp: string, row: BaseRow, L: { entry: LocalEntry; sha: string }, occupant: Occupant): void {
		const theirs = occupant.file.meta;
		if (this.mergeable(lp, L.entry.size, theirs.size)) {
			this.ops.push({ kind: "merge", path: lp, baseFileId: row.fileId, theirsUuid: theirs.uuid, oursSha: L.sha });
		} else if (theirs.size === L.entry.size) {
			this.ops.push({ kind: "download", path: lp, uuid: theirs.uuid, expectedSha: L.sha, compareOnly: true });
		} else {
			this.conflict(lp, theirs.uuid, L.sha);
		}
	}

	/** Remote rename ρ of u0 from `bp` to `to` (§2 "Renommage distant"). */
	private remoteRename(bp: string, row: BaseRow, L: LocalState, to: string): void {
		// Rename wins over delete: forget, never retire u0; `to` is downloaded as ∅,N.
		if (L.s === "D") {
			this.ops.push({ kind: "forget", path: bp });
			return;
		}
		const lp = L.entry.path;
		const toKey = this.key(to);
		const target = this.slots.get(toKey);
		if (this.transition.has(toKey) || target?.unconfirmed) {
			this.skip(lp, "transition", bp);
			return;
		}
		const occupied = target !== undefined && (target.local.length > 0 || target.base.length > 0);
		if (!occupied && !this.handled.has(toKey)) {
			this.handled.add(toKey);
			// An edit follows only a rename read twice; meanwhile neither path moves and u0 is read directly.
			if (L.s === "M" && (this.files.get(row.uuid)?.row.observations ?? 0) < RENAME_OBSERVATIONS) {
				this.reread.add(row.uuid);
				this.skip(lp, "awaiting-rename-proof", bp);
				return;
			}
			const uuid = row.uuid;
			this.ops.push(
				isCaseRename(bp, to)
					? { kind: "case-rename", side: "local", path: lp, toPath: to, uuid }
					: { kind: "local-move", path: lp, toPath: to, uuid },
			);
			return;
		}
		// Target taken locally: it follows its own row (N,N…); the old path is trashed (bytes live in u0)
		// or, if edited, re-uploaded at p like M,D*.
		if (L.s === "=") this.ops.push({ kind: "local-trash", path: lp, expectedSha: row.sha256, cause: "rename" });
		else if (!this.tooLargeToUpload(L.entry, bp)) this.ops.push({ kind: "upload", path: lp, expectedSha: L.sha });
	}
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

/** A same-folder rename changing only case: exact parents equal, folded names equal (§2 "Casse"). */
function isCaseRename(from: string, to: string): boolean {
	return fold(from) === fold(to) && parentOf(from) === parentOf(to);
}

function sortKey(op: PlanOp): string {
	return op.kind === "purge-archive" ? op.uuid : op.path;
}
