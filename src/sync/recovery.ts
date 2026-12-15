/**
 * Crash recovery (§2 step 3, §4).
 *
 * At the start of a cycle, after the root guard: `planned` ops are dropped
 * (a plan is never resumed), then every `started` op runs its idempotent
 * recovery, which reads the world back (temporaries and archive names carry
 * the opId) and either finishes the op (C), drops it (the path is replanned)
 * or leaves it `started` for the next cycle. Then the orphan temporaries of
 * dead ops and devices are resolved; an orphan is never deleted without
 * being hashed first: it may be the only copy (§4).
 *
 * An upload killed between the parts of a multipart transfer (100 MiB and
 * more, §7) finished nothing and registered nothing: its op recovers like
 * any upload that never created its entry. There is no abort endpoint, so
 * the open server-side upload is left to expire.
 *
 * The recovery matrices are those of executor-plan §2, one function per op kind.
 */

import { splitNameExt } from "../internxt/names";
import type { FileMeta } from "../internxt/types";
import { classify, OpAborted } from "./errors";
import {
	abort,
	ABSENCE_DELAY_MS,
	bytesOf,
	caseSensitive,
	caseTempPath,
	claimVersion,
	commit,
	commitDownload,
	commitLocalMove,
	commitLocalTrash,
	commitMerge,
	commitMoveFolder,
	commitNewVersion,
	commitRemoteMove,
	conflictNameFor,
	dropMergeTemp,
	dropPartial,
	type ExecCtx,
	finishFolderCaseMove,
	finishLocalCaseRename,
	finishLocalMove,
	finishLostRaceCopy,
	finishNewVersion,
	folderTempPath,
	guarded,
	isTempOf,
	type LocalContent,
	markRenamedLocal,
	moveTempPath,
	nameOf,
	newRun,
	type OpOutcome,
	partialPath,
	putRemote,
	readLocal,
	readRemote,
	remoteFolderPath,
	remotePathOf,
	renameLocal,
	type Run,
	runBody,
	runPurge,
	runRetire,
	samePath,
	save,
	uploadConflictCopy,
	type VersionClaim,
	writeMerged,
} from "./executor";
import { dropPlanned, startedOps } from "./journal";
import { movedMeta } from "./kv-rows";
import { displacedPath, freeConflictName, parseDisplaced } from "./local-write";
import { baseNameOf, decodeTempName, isMarkdown, joinPath, nfc, parentOf, parseArchiveName, pathKey } from "./paths";
import { TRANSITION_MS } from "./planner";
import { FolderTree, type LocatedFile, locateFile } from "./remote-index";
import { PARTIAL_DIR } from "./scan";
import { downloadCap, readCap, remoteSha, streams } from "./stream";
import type { ExecSnapshot, JournalOp, PlanOp, RemoteRow } from "./types";

/** Recovery needs the executor context except the plan snapshot, which it reads from the store. */
export type RecoveryCtx = Omit<ExecCtx, "snapshot">;

/** Local leftovers found by the scan (§4 "Temporaires", "displaced/", chunked-plan §5 partials). */
export interface LocalOrphans {
	localTemps: readonly string[];
	displaced: readonly string[];
	/** Files of `.obsidx/partial/`: torn chunked downloads, removed when their op is dead. */
	partials?: readonly string[];
}

/** What recovery left for later. */
export interface RecoveryReport {
	/** Some op is still `started` (in transition): schedule a confirmation cycle (§9). */
	deferred: boolean;
}

type OpOf<K extends PlanOp["kind"]> = Extract<PlanOp, { kind: K }>;

const dec = new TextDecoder();

/**
 * Recovery of one cycle (§2 step 3): drop `planned` ops, recover `started`
 * ones, then resolve remote orphans and, when the scan's leftovers are given,
 * local ones. Transient errors propagate (the cycle stops, ops stay `started`).
 */
export async function recover(x: RecoveryCtx, local?: LocalOrphans): Promise<RecoveryReport> {
	await x.kv.transact((tx) => dropPlanned(tx));
	let deferred = false;
	for (const op of await x.kv.read((tx) => startedOps(tx))) {
		const outcome = await recoverOp(op, { ...x, snapshot: await loadSnapshot(x) });
		if (outcome === "deferred") deferred = true;
	}
	const snapshot = await loadSnapshot(x);
	const active = new Set(snapshot.journal.map((op) => op.opId));
	await handleRemoteOrphans({ ...x, snapshot }, active);
	if (local) await handleLocalOrphans({ ...x, snapshot }, local, active);
	return { deferred };
}

/**
 * Local leftovers only (§4), for the engine: it recovers the `started` ops
 * before scanning (a half-recovered path must not be scanned), so the scan's
 * temporaries and set-aside files come after {@link recover}.
 */
export async function recoverLocalOrphans(x: RecoveryCtx, local: LocalOrphans): Promise<void> {
	const snapshot = await loadSnapshot(x);
	const active = new Set(snapshot.journal.map((op) => op.opId));
	await handleLocalOrphans({ ...x, snapshot }, local, active);
}

/** The store as a plan input, for the executor helpers (no local scan yet). */
async function loadSnapshot(x: RecoveryCtx): Promise<ExecSnapshot> {
	return x.kv.read(async (tx) => {
		const meta = await tx.get("meta", "meta");
		if (!meta) throw new Error("recovery: the vault is not linked (no meta row)");
		return {
			base: new Map(await tx.getAll("base")),
			remote: new Map(await tx.getAll("remote")),
			folders: new Map(await tx.getAll("folders")),
			journal: (await tx.getAll("journal")).map(([, op]) => op),
			engineWrites: new Map(await tx.getAll("engineWrites")),
			meta,
			local: new Map(),
			localRenames: [],
			inScope: () => true,
			device: x.device,
			now: x.clock.now(),
			serverNow: x.remote.lastServerDate(),
			directReads: new Set(),
		};
	});
}

/**
 * Recovery of one `started` op. Local state may have changed before the
 * crash, so a local IO error keeps the op `started`; so does a file this
 * device cannot read ({@link BeyondCap}): `left`.
 */
async function recoverOp(op: JournalOp, x: ExecCtx): Promise<OpOutcome | "left"> {
	const r = newRun(x, op);
	r.localMutated = true;
	try {
		return await guarded(r, () => recoverBody(r));
	} catch (e) {
		if (e instanceof BeyondCap) return "left";
		throw e;
	}
}

/**
 * A local file above this device's read cap (`readCap`) that it could only read whole
 * (no streaming path in this session, e.g. a whole-file mobile profile after
 * a chunked one): recovery never reads it and leaves it, and its op, in place.
 */
class BeyondCap extends Error {}

/** {@link readLocal}, but throws {@link BeyondCap} rather than read a file above the cap whole. */
async function readSyncable(r: Run, path: string): Promise<LocalContent | null> {
	const { fs, device } = r.x;
	const st = await fs.stat(path);
	if (st?.kind === "file" && st.size > readCap(device, path) && !streams(device, path, st.size)) {
		throw new BeyondCap(path);
	}
	return readLocal(r, path);
}

function recoverBody(r: Run): Promise<OpOutcome> {
	const op = r.op.op;
	switch (op.kind) {
		case "upload":
			// The next plan sees N,N and adopts our own bytes if the upload landed (§4 "Envoi direct").
			return abort(r);
		case "new-version":
		case "merge":
			return recoverVersion(r, op);
		case "conflict":
			return recoverConflict(r, op);
		case "download":
			return recoverDownload(r, op);
		case "retire":
			return runRetire(r, op);
		case "local-trash":
			return recoverLocalTrash(r, op);
		case "remote-move":
			return recoverRemoteMove(r, op);
		case "local-move":
			return recoverLocalMove(r, op);
		case "case-rename":
			return recoverCaseRename(r, op);
		case "purge-archive":
			return runPurge(r, op);
		case "remove-folder":
		case "restore-retired":
		case "create-folder":
		case "adopt-folder":
		case "forget-folder":
			// Idempotent: run again (a folder already there or gone, a file already out of the archive, only commits).
			return runBody(r);
		case "move-folder":
			return recoverMoveFolder(r, op);
		case "adopt":
		case "forget":
			return abort(r);
	}
}

// ---------------------------------------------------------------- remote helpers

/** getFile, or null when the uuid is gone (404). */
async function fileOrNull(r: Run, uuid: string): Promise<FileMeta | null> {
	try {
		return await readRemote(r, () => r.x.remote.getFile(uuid));
	} catch (e) {
		if (classify(e) === "not-found") return null;
		throw e;
	}
}

/** Uuid of a vault folder from the folder tree (no creation), or null when unknown. */
function folderUuidOf(r: Run, dir: string): string | null {
	const { rootUuid, obsidxUuid } = r.x.snapshot.meta;
	if (dir === "") return rootUuid;
	const tree = new FolderTree(r.x.snapshot.folders, rootUuid, obsidxUuid);
	const key = pathKey(dir, caseSensitive(r));
	for (const uuid of r.x.snapshot.folders.keys()) {
		const loc = tree.locate(uuid);
		if (loc.kind === "root" && pathKey(loc.path, caseSensitive(r)) === key) return uuid;
	}
	return null;
}

/** Files of a vault folder, or [] when the folder is unknown or gone. */
async function listFolder(r: Run, dir: string): Promise<FileMeta[]> {
	const folder = folderUuidOf(r, dir);
	return folder === null ? [] : listUuid(r, folder);
}

/** Files of a remote folder, or [] when it is gone. */
async function listUuid(r: Run, folder: string): Promise<FileMeta[]> {
	try {
		return (await readRemote(r, () => r.x.remote.list(folder))).files;
	} catch (e) {
		if (classify(e) === "not-found") return [];
		throw e;
	}
}

// ---------------------------------------------------------------- new version and merge

/**
 * New version / merge (§4 "Nouvelle version"). Without a known temporary, the
 * folder is listed for `.obsidx-tmp-<opId>-*`; absence is only concluded after
 * `startedAt + 60 s` and two listings. With one, the temporary's name tells
 * the step reached: claimed (C, no second claim), conflict name, still
 * temporary, or gone. While it is live the op stays `started` on any abort,
 * so the temporary never outlives its journal row.
 */
async function recoverVersion(r: Run, op: OpOf<"new-version"> | OpOf<"merge">): Promise<OpOutcome> {
	if (op.kind === "merge" && r.op.step !== "uploaded-ours" && !r.op.result) return abort(r);
	const temp = r.op.result ? await fileOrNull(r, r.op.result.uuid) : await findTemp(r, op);
	if (temp === undefined) return absent(r);
	if (temp?.status !== "EXISTS" || !r.op.result) return abort(r);
	r.remoteMutated = true;
	const c: VersionClaim = {
		path: op.path,
		folder: temp.folderUuid,
		temp,
		pred: r.op.pred ?? { uuid: op.kind === "merge" ? op.theirsUuid : op.predecessorUuid, fileId: null },
		sha: r.op.result.sha256,
	};
	const name = nameOf(temp);
	// Claimed (the server may have kept the predecessor's case, §2 "Casse"): go to C.
	if (samePath(r, name, baseNameOf(op.path))) {
		return op.kind === "merge" ? recoverMergeWrite(r, op, temp) : commitNewVersion(r, c, temp, null, null);
	}
	const chosen = r.op.chosenPath;
	if (chosen !== undefined && name === baseNameOf(chosen)) {
		// Lost race already renamed the temporary: only the non-mergeable branch has local work left.
		if (op.kind === "merge" || isMarkdown(op.path)) return abort(r);
		return finishLostRaceCopy(r, c, chosen);
	}
	if (!isTempOf(name, r.op.opId)) return abort(r);
	if (op.kind === "new-version") return finishNewVersion(r, c, null);
	const res = await claimVersion(r, c);
	if (!res.claimed) return dropMergeTemp(r, c, res.stale);
	return recoverMergeWrite(r, op, res.meta);
}

/**
 * Lists the destination folder for this op's temporary; records its result.
 * Returns undefined when it is not there. The folder is listed by the uuid
 * noted before the upload (`tempFolder`): another device may have moved it
 * any number of times since, and the temporary moved with it (§2 "Dossiers").
 * A row written before that field existed falls back to the folder at the
 * path's parent, then to `base[path]`'s folder.
 */
async function findTemp(r: Run, op: OpOf<"new-version"> | OpOf<"merge">): Promise<FileMeta | undefined> {
	const folders = new Set<string>();
	if (r.op.tempFolder !== undefined) folders.add(r.op.tempFolder);
	else
		for (const uuid of [folderUuidOf(r, parentOf(op.path)), r.x.snapshot.base.get(op.path)?.folderUuid])
			if (uuid !== undefined && uuid !== null) folders.add(uuid);
	let temp: FileMeta | undefined;
	for (const folder of folders) {
		temp = (await listUuid(r, folder)).find((f) => isTempOf(nameOf(f), r.op.opId));
		if (temp) break;
	}
	if (!temp) return undefined;
	// The merged bytes are not in the journal: hash the temporary itself.
	const sha =
		op.kind === "new-version" ? op.expectedSha : await readRemote(r, () => remoteSha(r.x.remote, r.x.device, temp));
	await save(r, { result: { uuid: temp.uuid, fileId: temp.fileId, sha256: sha } });
	return temp;
}

/** Temporary not found: drop after 60 s and two listings, else wait (the path is in transition). */
async function absent(r: Run): Promise<OpOutcome> {
	const listings = (r.op.absentListings ?? 0) + 1;
	const since = r.op.startedAt ?? r.op.createdAt;
	if (listings >= 2 && r.x.clock.now() >= since + ABSENCE_DELAY_MS) return abort(r);
	await save(r, { absentListings: listings });
	return "deferred";
}

/**
 * Merge claimed: re-read `p` (§4 "Écriture vault.process"). Merged on disk → C;
 * still the pre-merge text → write it again; anything else (torn write,
 * keystroke) → kept as a conflict copy and `base[p]` dropped, so the next
 * cycle downloads the merged version and uploads the copy. A missing `p` is
 * not taken as a delete: `base[p]` is dropped and the merged version comes back.
 */
async function recoverMergeWrite(r: Run, op: OpOf<"merge">, meta: FileMeta): Promise<OpOutcome> {
	const local = await readSyncable(r, op.path);
	const merged = r.op.result?.sha256;
	if (local?.sha === merged) return commitMerge(r, op.path, meta, null);
	if (local?.sha === op.oursSha) {
		const text = dec.decode(await readRemote(r, () => r.x.remote.download(meta)));
		return writeMerged(r, op.path, local.text ?? dec.decode(bytesOf(local)), text, meta, null);
	}
	if (local) await renameLocal(r, op.path, await conflictNameFor(r, op.path));
	const now = r.x.clock.now();
	return commit(r, async (tx) => {
		await tx.delete("base", op.path);
		await tx.delete("engineWrites", op.path);
		await putRemote(tx, meta, now);
	});
}

// ---------------------------------------------------------------- conflict

/**
 * Conflict: before the local rename (no `c` on disk) → drop; renamed but not
 * marked → mark, upload; marked → upload unless `c` is already on the server
 * (then N,N adopts next cycle).
 */
async function recoverConflict(r: Run, op: OpOf<"conflict">): Promise<OpOutcome> {
	const c = r.op.chosenPath;
	if (c === undefined || !(await r.x.fs.exists(c))) return abort(r);
	if (r.op.step !== "renamed-local") {
		await markRenamedLocal(r, op.path);
		return uploadConflictCopy(r, op, c);
	}
	const files = await listFolder(r, parentOf(c));
	if (files.some((f) => nameOf(f) === baseNameOf(c))) return abort(r);
	return uploadConflictCopy(r, op, c);
}

// ---------------------------------------------------------------- download

/** Local temporary of a 2b write (§2 2b step 1). */
function downloadTempPath(path: string, opId: string): string {
	return `${path}.obsidx-tmp-${opId}`;
}

/** Removes our own local temporary, if present (its bytes are on the server or partial). */
async function removeOwnTemp(r: Run, path: string): Promise<void> {
	if (await r.x.fs.exists(path, true)) await r.x.fs.remove(path);
}

/**
 * The file set aside by 2b: removed when it holds the expected bytes (they
 * are the base, on the server), else restored under a conflict name (§2 2b step 4).
 */
async function settleDisplaced(r: Run, path: string, displaced: string, expected: string | null): Promise<void> {
	const local = await readSyncable(r, displaced);
	if (!local) return;
	if (expected !== null && local.sha === expected) await r.x.fs.remove(displaced);
	else await r.x.fs.rename(displaced, await conflictNameFor(r, path));
}

/**
 * Download (§4 "Téléchargement", "Écriture vault.process"): our bytes on `p`
 * → C (the set-aside file is settled); `p` gone but set aside → put back,
 * drop; otherwise our temporary is removed and the op dropped, except a 2a
 * write that left foreign bytes in place: kept as a conflict copy, `base[p]` dropped.
 * A chunked download's partial file is removed first: the op never resumes it.
 */
async function recoverDownload(r: Run, op: OpOf<"download">): Promise<OpOutcome> {
	const { fs } = r.x;
	await removeOwnTemp(r, partialPath(r.op.opId));
	const tmp = downloadTempPath(op.path, r.op.opId);
	const displaced = displacedPath(r.op.opId, op.path);
	const hasDisplaced = await fs.exists(displaced, true);
	const cur = await readSyncable(r, op.path);
	const result = r.op.result;
	if (result && cur?.sha === result.sha256 && op.compareOnly !== true) {
		if (hasDisplaced) await settleDisplaced(r, op.path, displaced, op.expectedSha);
		await removeOwnTemp(r, tmp);
		const meta = r.x.snapshot.remote.get(op.uuid)?.meta ?? (await readRemote(r, () => r.x.remote.getFile(op.uuid)));
		return commitDownload(r, op, meta, result.sha256, null, true);
	}
	if (!cur && hasDisplaced) {
		await fs.rename(displaced, op.path);
		await removeOwnTemp(r, tmp);
		return abort(r);
	}
	await removeOwnTemp(r, tmp);
	if (hasDisplaced) await settleDisplaced(r, op.path, displaced, op.expectedSha);
	const tornInPlace =
		cur !== null &&
		op.expectedSha !== null &&
		cur.sha !== op.expectedSha &&
		cur.text !== null &&
		result !== undefined;
	if (!tornInPlace) return abort(r);
	await renameLocal(r, op.path, await conflictNameFor(r, op.path));
	return abort(r, async (tx) => {
		await tx.delete("base", op.path);
		await tx.delete("engineWrites", op.path);
	});
}

// ---------------------------------------------------------------- trash and renames

/** Local trash: `p` absent → C; present → drop (§4 "Corbeille locale"). */
async function recoverLocalTrash(r: Run, op: OpOf<"local-trash">): Promise<OpOutcome> {
	return (await r.x.fs.exists(op.path)) ? abort(r) : commitLocalTrash(r, op);
}

/** Remote move: u0 at `toPath` → C; elsewhere → drop. */
async function recoverRemoteMove(r: Run, op: OpOf<"remote-move">): Promise<OpOutcome> {
	const cur = await fileOrNull(r, op.uuid);
	const at = cur ? await remotePathOf(r, cur) : null;
	if (!cur || at === null || !samePath(r, at, op.toPath)) return abort(r);
	return commitRemoteMove(r, op, cur);
}

/** Local move: its temporary there → finish; `path` absent and `toPath` present → C; otherwise drop. */
async function recoverLocalMove(r: Run, op: OpOf<"local-move">): Promise<OpOutcome> {
	const { fs } = r.x;
	const tmp = moveTempPath(r.op.opId, op);
	if (await fs.exists(tmp, true)) return finishLocalMove(r, op, tmp);
	if (!(await fs.exists(op.path)) && (await fs.exists(op.toPath))) return commitLocalMove(r, op);
	return abort(r);
}

/**
 * Case rename (§4 "Renommage de casse local"): remote → C if the name took;
 * local → finish from the temporary (never deleted), or C if the target is
 * already there with its exact name.
 */
async function recoverCaseRename(r: Run, op: OpOf<"case-rename">): Promise<OpOutcome> {
	const { fs } = r.x;
	if (op.side === "remote") {
		const cur = await fileOrNull(r, op.uuid);
		return cur && nameOf(cur) === baseNameOf(op.toPath) ? commitCase(r, op) : abort(r);
	}
	const tmp = caseTempPath(r.op.opId, op);
	if (await fs.exists(tmp, true)) return finishLocalCaseRename(r, op, tmp);
	return (await fs.exists(op.toPath, true)) ? commitCase(r, op) : abort(r);
}

async function commitCase(r: Run, op: OpOf<"case-rename">): Promise<OpOutcome> {
	return commit(r, async (tx) => {
		const row = await tx.get("base", op.path);
		if (!row) return;
		await tx.delete("base", op.path);
		await tx.put("base", op.toPath, row);
	});
}

// ---------------------------------------------------------------- folders (§2 "Dossiers")

/**
 * Folder move (§4, §2 "Dossiers"): never resumed from scratch. Local: the case temporary takes the
 * target; source gone and target there → C; anything else (both there: never merged) → drop. Remote:
 * getFolder; at the target → C, elsewhere or gone → drop.
 */
async function recoverMoveFolder(r: Run, op: OpOf<"move-folder">): Promise<OpOutcome> {
	const { fs } = r.x;
	if (op.side === "remote") {
		const at = await remoteFolderPath(r, op.uuid);
		const there = at !== null && samePath(r, at.path, op.toPath) && baseNameOf(at.path) === baseNameOf(op.toPath);
		return there ? commitMoveFolder(r, op, at.meta) : abort(r);
	}
	const tmp = folderTempPath(r.op.opId, op);
	if ((await fs.stat(tmp))?.kind === "folder") return finishFolderCaseMove(r, op, tmp);
	const moved = !(await fs.exists(op.path, true)) && (await fs.exists(op.toPath, true));
	return moved && (await fs.stat(op.toPath))?.kind === "folder" ? commitMoveFolder(r, op) : abort(r);
}

// ---------------------------------------------------------------- remote orphans

/**
 * Remote temporaries of no live op, older than 24 h on the server clock
 * (else since first seen), §4 "Temporaires distants orphelins". Each is hashed
 * first: identical to the target's occupant → trash; predecessor archived
 * `~e~` under the same name and target empty → claim the target; otherwise a
 * conflict name. Per-orphan 404/409 are skipped (another device acted). An
 * orphan above this device's size cap is left for a device that can hash it.
 */
async function handleRemoteOrphans(x: ExecCtx, active: ReadonlySet<string>): Promise<void> {
	const { snapshot } = x;
	const tree = new FolderTree(snapshot.folders, snapshot.meta.rootUuid, snapshot.meta.obsidxUuid);
	const located = [...snapshot.remote.values()].map((row) => locateFile(row, tree));
	const r = newRun(x, { opId: "", op: { kind: "forget", path: "" }, phase: "started", createdAt: x.clock.now() });
	for (const file of located) {
		if (file.loc.kind !== "temp" || file.unconfirmed) continue;
		const decoded = decodeTempName(nameOf(file.meta));
		if (!decoded || active.has(decoded.opId) || orphanAge(file.row, snapshot) <= TRANSITION_MS) continue;
		try {
			await resolveRemoteOrphan(r, file, file.loc.target, decoded.predecessor8, located);
		} catch (e) {
			const kind = classify(e);
			if (kind !== "not-found" && kind !== "name-conflict") throw e;
		}
	}
}

/** Server age of the temporary's last change, else device time since first seen (§2 "En transition"). */
function orphanAge(row: RemoteRow, snapshot: ExecSnapshot): number {
	const { serverNow } = snapshot;
	if (serverNow !== null) return Date.parse(serverNow) - Date.parse(row.meta.updatedAt);
	return snapshot.now - row.firstSeenAt;
}

async function resolveRemoteOrphan(
	r: Run,
	file: LocatedFile,
	target: string,
	pred8: string | null,
	located: readonly LocatedFile[],
): Promise<void> {
	const { remote, kv, device } = r.x;
	const now = r.x.clock.now();
	const cap = downloadCap(device, target);
	// Too large to download on this device (whole through the bridge on mobile): left to a device that can.
	if (file.meta.size > cap) return;
	const sha = await readRemote(r, () => remoteSha(remote, device, file.meta));
	const occupant = located.find((f) => f.loc.kind === "path" && samePath(r, f.loc.path, target));
	if (occupant) {
		// An occupant above the cap is larger than the orphan, so not identical: not downloaded.
		const same =
			occupant.meta.size <= cap && (await readRemote(r, () => remoteSha(remote, device, occupant.meta))) === sha;
		if (same) {
			await remote.trash([{ uuid: file.meta.uuid, type: "file" }]);
			await kv.transact((tx) => putRemote(tx, { ...file.meta, status: "TRASHED" }, now));
			return;
		}
	} else if (pred8 !== null && predecessorRetired(located, pred8, baseNameOf(target))) {
		try {
			await remote.renameFile(file.meta.uuid, baseNameOf(target));
			await kv.transact((tx) => putRemote(tx, renamed(file.meta, baseNameOf(target)), now));
			return;
		} catch (e) {
			if (classify(e) !== "name-conflict") throw e;
		}
	}
	const c = await freeConflictName(r.x.fs, r.x.snapshot, target, r.x.device, now);
	await remote.renameFile(file.meta.uuid, baseNameOf(c));
	await kv.transact((tx) => putRemote(tx, renamed(file.meta, baseNameOf(c)), now));
}

/** Whether a uuid starting with `pred8` is archived `~e~` under the original name `name` (any opId). */
function predecessorRetired(located: readonly LocatedFile[], pred8: string, name: string): boolean {
	return located.some((f) => {
		if (f.loc.kind !== "archived" || f.loc.reason !== "e" || !f.meta.uuid.startsWith(pred8)) return false;
		const parsed = parseArchiveName(nameOf(f.meta));
		return parsed !== null && nfc(parsed.original) === nfc(name);
	});
}

function renamed(meta: FileMeta, name: string): FileMeta {
	const [plainName, type] = splitNameExt(name);
	return movedMeta(meta, meta.folderUuid, plainName, type);
}

// ---------------------------------------------------------------- local orphans

/** opId embedded in a local temporary name (`p.obsidx-tmp-<opId>` or `.obsidx-tmp-<opId>-…`). */
function localTempOpId(path: string): string | null {
	return /\.obsidx-tmp-([0-9a-z]{12})(?:$|-)/.exec(baseNameOf(path))?.[1] ?? null;
}

/**
 * Local temporaries and set-aside files of no live op (§4): a temporary
 * identical to its target is removed (its bytes are there); otherwise it is
 * renamed to its target when free, else to a conflict name, and then
 * uploaded as `N`. A set-aside file identical to the local file of a base row
 * with that hash is removed; otherwise restored under a conflict name. A
 * partial file of no live op is removed unhashed: it is our own unverified
 * download, never the only copy of anything (chunked-plan §5).
 */
async function handleLocalOrphans(x: ExecCtx, orphans: LocalOrphans, active: ReadonlySet<string>): Promise<void> {
	const r = newRun(x, { opId: "", op: { kind: "forget", path: "" }, phase: "started", createdAt: x.clock.now() });
	for (const tmp of orphans.localTemps) {
		const opId = localTempOpId(tmp);
		if (opId !== null && active.has(opId)) continue;
		await unlessUnreadable(() => resolveLocalTemp(r, tmp));
	}
	for (const d of orphans.displaced) {
		if (active.has(parseDisplaced(d).opId)) continue;
		await unlessUnreadable(() => resolveDisplaced(r, d));
	}
	for (const part of orphans.partials ?? []) {
		if (parentOf(part) !== PARTIAL_DIR || active.has(baseNameOf(part))) continue;
		await dropPartial(x.fs, part);
	}
}

/**
 * Runs the resolution of one local orphan; a file beyond this device's cap
 * ({@link BeyondCap}) or one that changed while it was hashed (`OpAborted`)
 * leaves the orphan in place for a later cycle or another session.
 */
async function unlessUnreadable(resolve: () => Promise<void>): Promise<void> {
	try {
		await resolve();
	} catch (e) {
		if (!(e instanceof BeyondCap) && !(e instanceof OpAborted)) throw e;
	}
}

/** Target of a local temporary: `p` for `p.obsidx-tmp-…`, the decoded name for a case temporary. */
function localTempTarget(tmp: string): string {
	const decoded = decodeTempName(baseNameOf(tmp));
	if (decoded) return joinPath(parentOf(tmp), decoded.target);
	return tmp.slice(0, tmp.indexOf(".obsidx-tmp"));
}

async function resolveLocalTemp(r: Run, tmp: string): Promise<void> {
	const { fs } = r.x;
	const target = localTempTarget(tmp);
	const mine = await readSyncable(r, tmp);
	if (!mine || target === "" || baseNameOf(target) === "") return;
	const there = await readSyncable(r, target);
	if (there?.sha === mine.sha) {
		await fs.remove(tmp);
		return;
	}
	const dest = there ? await freeConflictName(fs, r.x.snapshot, target, r.x.device, r.x.clock.now()) : target;
	await fs.rename(tmp, dest);
}

/** Restored next to its original path when the name carries it, else at the root under its own name. */
async function resolveDisplaced(r: Run, d: string): Promise<void> {
	const { fs, snapshot } = r.x;
	const mine = await readSyncable(r, d);
	if (!mine) return;
	for (const [path, row] of snapshot.base) {
		if (row.sha256 !== mine.sha) continue;
		if ((await readSyncable(r, path))?.sha === mine.sha) {
			await fs.remove(d);
			return;
		}
	}
	const original = parseDisplaced(d).path ?? baseNameOf(d);
	const dir = parentOf(original);
	if (dir !== "" && !(await fs.exists(dir))) await fs.mkdir(dir);
	await fs.rename(d, await freeConflictName(fs, snapshot, original, r.x.device, r.x.clock.now()));
}
