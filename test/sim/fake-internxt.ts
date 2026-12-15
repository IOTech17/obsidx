/**
 * In-memory Internxt Drive with the semantics measured by the real-server
 * probes (scripts/probe.ts, design §11). Each fact below is checked by
 * fake-internxt.test.ts:
 *
 *  - V1: names are unique per folder among EXISTS items, checked atomically
 *    on the primary at create, rename and move: a taken name rejects with
 *    NameConflictError (409) and creates nothing.
 *  - V7: the check is case-sensitive ("Case.md" and "case.md" coexist).
 *  - V13: files and folders hold names apart: a folder may take the exact
 *    name of a sibling file (probed with renameFolder: 200), and the fake
 *    allows the other ways too (create, upload, file rename); two files or
 *    two folders of one name still answer 409.
 *  - V2: rename, move and trash bump updatedAt; trashing a folder changes
 *    only the folder: its children keep status EXISTS and their updatedAt,
 *    so they never appear in the files delta.
 *  - V2 (2026-10-06): a write within the same second as the previous write
 *    of a record keeps its updatedAt (`sameSecondKeepsUpdatedAt`).
 *  - V11: a trashed file frees its name (`trashedHoldsName` off).
 *  - V15 (2026-10-07): a TRASHED folder can be renamed (it stays TRASHED)
 *    and moved: the move RESTORES it (EXISTS); its files, EXISTS all along,
 *    are untouched (their updatedAt too: not probed, as for a trash, V2).
 *  - V3: updatedAt has second precision (ties are common); the delta is
 *    sorted by (updatedAt, uuid) with a keyset cursor {updatedAt, uuid}
 *    (base64 JSON), stable under concurrent writes.
 *  - V5: a moved file keeps its fileId and stays downloadable; `replace`
 *    destroys the previous fileId at once.
 *  - read replicas: every read is served from a snapshot up to `maxLagMs`
 *    old (§10 "U(0, 2 s)"), and a write whose target is missing from the
 *    snapshot it is checked against answers 404 (`staleWrite404`).
 *  - bucket (src/internxt/network.ts, rclone-adapter multipart.go): a shard
 *    GET honours `Range` with 206 and an exact slice, or ignores it and
 *    answers 200 with the whole shard (`ignoreRange`); a multipart upload,
 *    refused below 100 MiB (V12b/c, `multipartMinSize`), is
 *    `start?multiparts=n` (one upload id, n part urls), one PUT per part
 *    answering an ETag, then `finish` with every `{PartNumber, ETag}`: every
 *    part but the last must hold `minPartSize` bytes (S3), the sizes must add
 *    up, and an upload never finished stays open (no abort endpoint).
 *
 * The engine talks to a per-device {@link RemoteConnection} (a SyncRemote).
 * Engine connections also expose `replace` and permanent deletes, which
 * record a {@link ForbiddenCall} and throw: the harness fails the run on any
 * of them (§0, §10 "sonde"). `renameFolder` and `moveFolder` are allowed to
 * an engine only within the vault root ({@link FakeInternxt.folderMoveAllowed},
 * §0 "Dossiers"); anything else is recorded the same way.
 */

import { NameConflictError } from "../../src/internxt/api";
import { InternxtHttpError, NetworkError } from "../../src/internxt/http";
import { joinNameExt, splitNameExt } from "../../src/internxt/names";
import { DOWNLOAD_CHUNK, MULTIPART_THRESHOLD, RangeUnsupportedError, UPLOAD_PART } from "../../src/internxt/network";
import type { ByteSink, ByteSource, FileMeta, FolderMeta, Page, SyncQuery, TrashItem } from "../../src/internxt/types";
import type { SyncRemote } from "../../src/sync/types";
import type { BridgeGuard } from "./bridge";
import { sha256hex, type VersionLedger } from "./ledger";
import type { IdGen, Rng } from "./rng";
import type { ActorRef, Sched } from "./scheduler";

/** Probabilities per call; each check draws from the Rng (0 = no fault). */
export interface FaultRates {
	/** 429 after the client's own retries gave up (with Retry-After 1 s). */
	http429?: number;
	/** 503 after the client's own retries gave up. */
	http5xx?: number;
	/** Request never reached the server: network error, nothing applied. */
	timeout?: number;
	/** Write applied on the server, response lost: network error (§10). */
	lostResponse?: number;
}

export interface FakeInternxtOptions {
	/** Max read-replica lag, ms; each read draws U(0, maxLagMs). Default 2000. */
	maxLagMs?: number;
	/** A write whose target is absent from its lagged snapshot answers 404. Default true. */
	staleWrite404?: boolean;
	/**
	 * API instances stamp updatedAt with clocks off by up to ± this, ms, so a
	 * write can become visible below a reader's high-water (§10). Default 3000.
	 */
	instanceSkewMs?: number;
	/** Responses carry a `Date` header (V8 open). Default true. */
	dateHeader?: boolean;
	/** Faults for engine connections (web/noise connections never fail). */
	faults?: FaultRates;
	/** A TRASHED file still holds its name. Default false: the name is free again (probe V11, 2026-10-06). */
	trashedHoldsName?: boolean;
	/**
	 * A write within the same second as the record's previous write keeps its updatedAt (probe V2, 2026-10-06:
	 * a rename right after a creation left updatedAt unchanged). Default true.
	 */
	sameSecondKeepsUpdatedAt?: boolean;
	/**
	 * Smallest total size of a multipart upload: a `start?multiparts=n` (n ≥ 2) below it answers 400 "Multipart
	 * is not allowed for files smaller than 100MB" (probe V12b/c, 2026-10-06). Default MULTIPART_THRESHOLD.
	 */
	multipartMinSize?: number;
	/** DELETED items appear in the delta (V4 open). Default true. */
	deletedInDelta?: boolean;
	/** Delta page size when the query has no limit (not probed). Default 50. */
	defaultDeltaLimit?: number;
	/** The bucket ignores `Range` and answers 200 with the whole shard (P10, V12a open). Default false. */
	ignoreRange?: boolean;
	/** S3 minimum size of every multipart part but the last, bytes. Default 5 MiB (UPLOAD_PART). */
	minPartSize?: number;
	/** Part PUT responses show their `etag` header to the client (P10b open on Android). Default true. */
	etagHeader?: boolean;
}

/** A multipart upload between `start` and `finish` (or forever: there is no abort endpoint). */
interface OpenUpload {
	size: number;
	urls: number;
	parts: Map<number, { bytes: Uint8Array; etag: string }>;
}

/** A network-level failure (timeout, connection reset): no HTTP status. */
export class SimNetworkError extends NetworkError {
	constructor(
		operation: string,
		/** True when the server applied the write before the response was lost. */
		readonly applied: boolean,
	) {
		super(operation, applied ? "response lost after the write was applied" : "no response");
		this.name = "SimNetworkError";
	}
}

/** Engine called something the design forbids (§0 "Règle d'or"). */
export class ForbiddenCallError extends Error {
	constructor(op: string) {
		super(`forbidden call: ${op} (the engine must never call it, §0)`);
		this.name = "ForbiddenCallError";
	}
}

export interface ForbiddenCall {
	actor: string;
	op: string;
	args: string;
	at: number;
}

/** One applied write, for the I7 checker and debugging. */
export interface ServerEvent {
	seq: number;
	at: number;
	actor: string;
	/** Whether the write came from an engine connection. */
	engine: boolean;
	op: "createFolder" | "uploadNew" | "rename" | "move" | "trash" | "restore" | "delete" | "replace" | "moveFolder";
	kind: "file" | "folder";
	uuid: string;
	/** Name after the operation (with extension for files). */
	name: string;
	/** Parent folder after the operation. */
	parentUuid: string | null;
}

interface Version<T> {
	/** Commit time on the primary (true time, ms). */
	at: number;
	rec: T | null;
}

interface Blob {
	bytes: Uint8Array;
	sha: string;
	/** Ledger record of the upload that stored it. */
	rec?: number;
}

interface OpCtx {
	actor: string;
	engine: boolean;
	/** Snapshot time for existence checks and reads. */
	t: number;
}

const encodeCursor = (updatedAt: string, uuid: string) => btoa(JSON.stringify({ updatedAt, uuid }));

function httpError(op: string, status: number, message: string, retryAfterMs?: number): InternxtHttpError {
	return new InternxtHttpError(op, status, JSON.stringify({ message }), retryAfterMs);
}

function conflict(op: string, message: string): NameConflictError {
	return new NameConflictError(httpError(op, 409, message));
}

const fileName = (f: FileMeta) => joinNameExt(f.plainName, f.type);

export class FakeInternxt {
	/** The account's root folder (Session.rootFolderUuid). */
	readonly accountRoot: string;
	readonly bucket = "sim-bucket";
	readonly events: ServerEvent[] = [];
	readonly forbidden: ForbiddenCall[] = [];
	/**
	 * Whether an engine may move or rename folder `uuid` into `dest` (§0: within the vault root only, never
	 * the root, `.obsidx/` or the archive). Null: every engine folder move is forbidden.
	 */
	folderMoveAllowed: ((uuid: string, dest: string) => boolean) | null = null;
	/** Renames of a TRASHED folder applied (it stays TRASHED, V15). */
	trashedFolderRenames = 0;
	/** Moves of a TRASHED folder applied (they restore it, V15). */
	trashedFolderMoves = 0;
	readonly opts: Required<Omit<FakeInternxtOptions, "faults">> & { faults: FaultRates };
	private readonly files = new Map<string, Version<FileMeta>[]>();
	private readonly folders = new Map<string, Version<FolderMeta>[]>();
	private readonly blobs = new Map<string, Blob>();
	/** Multipart uploads started and not finished, by upload id. */
	private readonly uploads = new Map<string, OpenUpload>();
	/** Current children per parent folder (any status), for name checks. */
	private readonly fileChildren = new Map<string, Set<string>>();
	private readonly folderChildren = new Map<string, Set<string>>();
	private readonly emptySha = sha256hex(new Uint8Array(0));

	constructor(
		readonly sched: Sched,
		readonly rng: Rng,
		private readonly ids: IdGen,
		readonly ledger?: VersionLedger,
		opts: FakeInternxtOptions = {},
	) {
		this.opts = {
			maxLagMs: opts.maxLagMs ?? 2000,
			staleWrite404: opts.staleWrite404 ?? true,
			instanceSkewMs: opts.instanceSkewMs ?? 3000,
			dateHeader: opts.dateHeader ?? true,
			faults: opts.faults ?? {},
			trashedHoldsName: opts.trashedHoldsName ?? false,
			sameSecondKeepsUpdatedAt: opts.sameSecondKeepsUpdatedAt ?? true,
			multipartMinSize: opts.multipartMinSize ?? MULTIPART_THRESHOLD,
			deletedInDelta: opts.deletedInDelta ?? true,
			defaultDeltaLimit: opts.defaultDeltaLimit ?? 50,
			ignoreRange: opts.ignoreRange ?? false,
			minPartSize: opts.minPartSize ?? UPLOAD_PART,
			etagHeader: opts.etagHeader ?? true,
		};
		this.accountRoot = this.ids.uuid();
		const time = this.stamp();
		this.put(this.folders, this.accountRoot, {
			uuid: this.accountRoot,
			plainName: "",
			parentUuid: null,
			creationTime: time,
			modificationTime: time,
			updatedAt: time,
			status: "EXISTS",
		});
	}

	/**
	 * A SyncRemote bound to an actor. `engine` connections get the fault
	 * injection and the forbidden-call probe; others act as the web app or
	 * another (trusted) client.
	 */
	connect(
		name: string,
		actor: () => ActorRef,
		opts: { engine?: boolean; faults?: FaultRates } = {},
	): RemoteConnection {
		const engine = opts.engine ?? true;
		return new RemoteConnection(this, name, actor, engine, opts.faults ?? (engine ? this.opts.faults : {}));
	}

	/** Synchronous fixture helpers: primary state, no lag, no faults, no interleaving. */
	readonly admin = {
		mkdir: (parentUuid: string, name: string): FolderMeta => this.createFolder(this.adminCtx(), parentUuid, name),
		/** Creates (or reuses) every segment of `path` under the account root; returns the last uuid. */
		mkdirp: (path: string): string => {
			let cur = this.accountRoot;
			for (const seg of path.split("/").filter(Boolean)) {
				const found = this.allFolders().find(
					(f) => f.parentUuid === cur && f.plainName === seg && f.status === "EXISTS",
				);
				cur = found ? found.uuid : this.createFolder(this.adminCtx(), cur, seg).uuid;
			}
			return cur;
		},
		upload: (folderUuid: string, name: string, bytes: Uint8Array, mtime = new Date(this.sched.now)): FileMeta =>
			this.uploadNew(this.adminCtx(), folderUuid, name, bytes, mtime),
		rename: (uuid: string, name: string): void => {
			this.renameFile(this.adminCtx(), uuid, name);
		},
		move: (uuid: string, dest: string, newName?: string): void => {
			this.moveFile(this.adminCtx(), uuid, dest, newName);
		},
		trash: (items: TrashItem[]): void => {
			this.trash(this.adminCtx(), items);
		},
		renameFolder: (uuid: string, name: string): void => {
			this.renameFolder(this.adminCtx(), uuid, name);
		},
		moveFolder: (uuid: string, dest: string): void => {
			this.moveFolder(this.adminCtx(), uuid, dest);
		},
		restore: (item: TrashItem): void => {
			this.restore(this.adminCtx(), item);
		},
		replace: (uuid: string, bytes: Uint8Array): FileMeta =>
			this.replace(this.adminCtx(), uuid, bytes, new Date(this.sched.now)),
		deletePermanently: (item: TrashItem): void => {
			this.deletePermanently(this.adminCtx(), item);
		},
		emptyTrash: (): void => {
			this.emptyTrash(this.adminCtx());
		},
	};

	/**
	 * Allows engine folder moves inside the vault root `root()` only (§0): the folder strictly below it and
	 * outside `.obsidx/`, into the root or a folder below it outside `.obsidx/`. Also a folder trashed less
	 * than `maxLagMs` ago that was inside then: the engine's location check, read from a lagging replica, may
	 * still show it in place (check-then-act, §2 "Dossiers"); the server applies it (V15). Likewise a rename in
	 * place (the destination is its current parent) of a folder that was inside `maxLagMs` ago and whose
	 * ancestor chain has left the vault since (an ancestor trashed or moved out): the folder stays where it
	 * is, a rename under a trashed parent leaves it in the trash (as V15), nothing enters or leaves the vault.
	 */
	confineFolderMoves(root: () => string | undefined): void {
		this.folderMoveAllowed = (uuid, dest) => {
			const r = root();
			if (r === undefined) return false;
			/** Whether `id` is `r` or below it, outside `.obsidx/`. */
			const inside = (id: string, at = (u: string) => this.folderNow(u)): boolean => {
				for (let cur: string | null = id, child: FolderMeta | null = null; cur !== null;) {
					const f = at(cur);
					if (f?.status !== "EXISTS") return false;
					if (cur === r) return child?.plainName !== ".obsidx";
					child = f;
					cur = f.parentUuid;
				}
				return false;
			};
			if (uuid === r) return false;
			const then = this.sched.now - this.opts.maxLagMs;
			const wasInside = inside(uuid, (u) => this.folderAt(u, then));
			if (!inside(dest)) return wasInside && dest === this.folderNow(uuid)?.parentUuid;
			if (inside(uuid)) return true;
			return this.folderNow(uuid)?.status === "TRASHED" && wasInside;
		};
	}

	// ------------------------------------------------------------ inspection (primary, no lag)

	fileNow(uuid: string): FileMeta | undefined {
		return clone(last(this.files.get(uuid))?.rec ?? undefined);
	}

	folderNow(uuid: string): FolderMeta | undefined {
		return clone(last(this.folders.get(uuid))?.rec ?? undefined);
	}

	allFiles(): FileMeta[] {
		const out: FileMeta[] = [];
		for (const v of this.files.values()) {
			const r = last(v)?.rec;
			if (r) out.push(r);
		}
		return out;
	}

	allFolders(): FolderMeta[] {
		const out: FolderMeta[] = [];
		for (const v of this.folders.values()) {
			const r = last(v)?.rec;
			if (r) out.push(r);
		}
		return out;
	}

	/** Plaintext of a stored fileId, or undefined once destroyed. */
	blob(fileId: string | null): Uint8Array | undefined {
		if (fileId === null) return new Uint8Array(0);
		return this.blobs.get(fileId)?.bytes.slice();
	}

	/** sha256 of a file's current content, or undefined when its blob is gone. */
	fileSha(f: Pick<FileMeta, "fileId" | "size">): string | undefined {
		if (f.fileId === null || f.size === 0) return this.emptySha;
		return this.blobs.get(f.fileId)?.sha;
	}

	/** Paths of every EXISTS folder whose whole chain up to `rootUuid` is EXISTS (the root itself excluded). */
	folderTree(rootUuid: string): Set<string> {
		return new Set(this.folderPaths(rootUuid).values());
	}

	/** Uuid → path of every EXISTS folder below `rootUuid` (EXISTS chains only), the root left out. */
	folderPaths(rootUuid: string): Map<string, string> {
		const memo = new Map<string, string | null>();
		const pathOf = (uuid: string): string | null => {
			if (memo.has(uuid)) return memo.get(uuid) ?? null;
			memo.set(uuid, null);
			let res: string | null = null;
			const f = this.folderNow(uuid);
			if (f?.status === "EXISTS") {
				if (uuid === rootUuid) res = "";
				else if (f.parentUuid) {
					const p = pathOf(f.parentUuid);
					res = p === null ? null : p === "" ? f.plainName : `${p}/${f.plainName}`;
				}
			}
			memo.set(uuid, res);
			return res;
		};
		const out = new Map<string, string>();
		for (const f of this.allFolders()) {
			const p = pathOf(f.uuid);
			if (p !== null && p !== "") out.set(f.uuid, p);
		}
		return out;
	}

	/**
	 * Path → file of every EXISTS file whose whole folder chain up to
	 * `rootUuid` is EXISTS (the membership rule of §2 step 1).
	 */
	tree(rootUuid: string): Map<string, FileMeta & { sha: string | undefined }> {
		const prefix = new Map<string, string | null>();
		const pathOf = (folderUuid: string): string | null => {
			if (prefix.has(folderUuid)) return prefix.get(folderUuid) ?? null;
			let res: string | null = null;
			const f = this.folderNow(folderUuid);
			if (f?.status === "EXISTS") {
				if (folderUuid === rootUuid) res = "";
				else if (f.parentUuid) {
					const p = pathOf(f.parentUuid);
					res = p === null ? null : p === "" ? f.plainName : `${p}/${f.plainName}`;
				}
			}
			prefix.set(folderUuid, res);
			return res;
		};
		const out = new Map<string, FileMeta & { sha: string | undefined }>();
		for (const f of this.allFiles()) {
			if (f.status !== "EXISTS") continue;
			const dir = pathOf(f.folderUuid);
			if (dir === null) continue;
			const path = dir === "" ? fileName(f) : `${dir}/${fileName(f)}`;
			out.set(path, { ...f, sha: this.fileSha(f) });
		}
		return out;
	}

	/** sha256 of every content a user could still get back (vault, archive, Internxt trash). */
	recoverableShas(): Set<string> {
		const out = new Set<string>();
		for (const f of this.allFiles()) {
			if (f.status === "DELETED" || this.underDeleted(f.folderUuid)) continue;
			const sha = this.fileSha(f);
			if (sha) out.add(sha);
		}
		return out;
	}

	// ------------------------------------------------------------ operations

	/** @internal Snapshot time for one read: now − U(0, maxLagMs). */
	viewTime(label: string): number {
		return this.sched.now - this.rng.int(this.opts.maxLagMs + 1, label);
	}

	/** @internal */
	list(ctx: OpCtx, folderUuid: string, tFiles: number): { files: FileMeta[]; folders: FolderMeta[] } {
		const parent = this.folderAt(folderUuid, ctx.t);
		if (!parent || parent.status === "DELETED") throw httpError("list folder", 404, "Folder not found");
		const folders = this.recsAt(this.folders, ctx.t).filter(
			(f) => f.parentUuid === folderUuid && f.status === "EXISTS",
		);
		const files = this.recsAt(this.files, tFiles).filter(
			(f) => f.folderUuid === folderUuid && f.status === "EXISTS",
		);
		const byName = (a: { plainName: string }, b: { plainName: string }) =>
			a.plainName < b.plainName ? -1 : a.plainName > b.plainName ? 1 : 0;
		return { files: files.sort(byName), folders: folders.sort(byName) };
	}

	/** @internal */
	getFile(ctx: OpCtx, uuid: string): FileMeta {
		const f = this.fileAt(uuid, ctx.t);
		if (!f) throw httpError("get file", 404, "File not found");
		return f;
	}

	/** @internal */
	getFolder(ctx: OpCtx, uuid: string): FolderMeta {
		const f = this.folderAt(uuid, ctx.t);
		if (!f) throw httpError("get folder", 404, "Folder not found");
		return f;
	}

	/** @internal */
	createFolder(ctx: OpCtx, parentUuid: string, name: string): FolderMeta {
		this.requireFolder(ctx, "create folder", parentUuid);
		if (this.folderNameTaken(parentUuid, name))
			throw conflict("create folder", "Folder with the same name already exists");
		const time = this.stamp();
		const rec: FolderMeta = {
			uuid: this.ids.uuid(),
			plainName: name,
			parentUuid,
			creationTime: time,
			modificationTime: time,
			updatedAt: time,
			status: "EXISTS",
		};
		this.put(this.folders, rec.uuid, rec);
		this.event(ctx, "createFolder", "folder", rec.uuid, name, parentUuid);
		return clone(rec);
	}

	/** @internal Network upload then meta creation (the blob survives a 409, like on the real service). */
	uploadNew(ctx: OpCtx, folderUuid: string, name: string, bytes: Uint8Array, mtime: Date): FileMeta {
		this.requireFolder(ctx, "create meta", folderUuid);
		return this.createEntry(ctx, folderUuid, name, this.storeBlob(bytes), mtime);
	}

	/** Multipart uploads started and never finished (left to expire on the server). */
	openUploads(): number {
		return this.uploads.size;
	}

	/** @internal `start?multiparts=n` with one upload spec of the total size: one upload id, n part urls. */
	startUpload(size: number, multiparts: number): string {
		if (!Number.isInteger(multiparts) || multiparts < 2 || multiparts > 10_000 || size < multiparts)
			throw httpError("start upload", 400, "Invalid multiparts");
		if (size < this.opts.multipartMinSize)
			throw httpError("start upload", 400, "Multipart is not allowed for files smaller than 100MB");
		const uploadId = this.ids.hex(32);
		this.uploads.set(uploadId, { size, urls: multiparts, parts: new Map() });
		return uploadId;
	}

	/** @internal PUT of part `partNumber` (1-based) on its presigned url; answers the part's ETag (quoted). */
	putPart(uploadId: string, partNumber: number, bytes: Uint8Array): string {
		const up = this.uploads.get(uploadId);
		if (!up || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > up.urls)
			throw httpError("upload part", 403, "AccessDenied");
		const etag = `"${sha256hex(bytes).slice(0, 32)}"`;
		up.parts.set(partNumber, { bytes: bytes.slice(), etag });
		return etag;
	}

	/**
	 * @internal `finish` of a multipart upload: the listed parts, in order,
	 * must be every uploaded part with its ETag, all but the last of at least
	 * `minPartSize` bytes, adding up to the declared size. Returns the fileId.
	 */
	finishUpload(uploadId: string, parts: readonly { PartNumber: number; ETag: string }[]): string {
		const up = this.uploads.get(uploadId);
		if (!up) throw httpError("finish upload", 404, "NoSuchUpload");
		if (parts.length !== up.urls) throw httpError("finish upload", 400, "InvalidPart: part count");
		const all = new Uint8Array(up.size);
		let size = 0;
		parts.forEach((p, i) => {
			const got = up.parts.get(p.PartNumber);
			if (p.PartNumber !== i + 1 || got?.etag.replace(/"/g, "") !== p.ETag.replace(/"/g, ""))
				throw httpError("finish upload", 400, "InvalidPart");
			const n = got.bytes.byteLength;
			if (i < parts.length - 1 && n < this.opts.minPartSize)
				throw httpError("finish upload", 400, "EntityTooSmall");
			if (size + n > up.size) throw httpError("finish upload", 400, "size mismatch");
			all.set(got.bytes, size);
			size += n;
		});
		if (size !== up.size) throw httpError("finish upload", 400, "size mismatch");
		this.uploads.delete(uploadId);
		return this.storeBlob(all) as string;
	}

	/**
	 * @internal GET of a shard, with `Range: bytes=start-end` when `range` is
	 * given: 206 and the exact slice, or 200 and the whole shard when the
	 * bucket ignores Range (or no range was asked).
	 */
	readShard(fileId: string, range: readonly [number, number] | null): { status: 200 | 206; bytes: Uint8Array } {
		const b = this.blobs.get(fileId);
		if (!b) throw httpError("download", 404, "Bucket entry not found");
		if (range === null || this.opts.ignoreRange) return { status: 200, bytes: b.bytes.slice() };
		const [start, end] = range;
		if (start >= b.bytes.byteLength) throw httpError("download", 416, "InvalidRange");
		return { status: 206, bytes: b.bytes.slice(start, end + 1) };
	}

	/** @internal The `info` call of a download: 404 once the shard is destroyed. */
	shardInfo(fileId: string): { size: number } {
		const b = this.blobs.get(fileId);
		if (!b) throw httpError("download", 404, "Bucket entry not found");
		return { size: b.bytes.byteLength };
	}

	/** @internal `createFileEntry` for a stored network object (null for an empty file). */
	createEntry(ctx: OpCtx, folderUuid: string, name: string, fileId: string | null, mtime: Date): FileMeta {
		this.requireFolder(ctx, "create meta", folderUuid);
		const size = fileId === null ? 0 : this.shardInfo(fileId).size;
		const [plainName, type] = splitNameExt(name);
		if (this.fileNameTaken(folderUuid, plainName, type)) throw conflict("create meta", "File already exists");
		const time = mtime.toISOString();
		const rec: FileMeta = {
			uuid: this.ids.uuid(),
			fileId,
			plainName,
			type,
			size,
			bucket: this.bucket,
			folderUuid,
			creationTime: time,
			modificationTime: time,
			updatedAt: this.stamp(),
			status: "EXISTS",
		};
		this.put(this.files, rec.uuid, rec);
		this.recordBlob(fileId, rec.uuid);
		this.event(ctx, "uploadNew", "file", rec.uuid, name, folderUuid);
		return clone(rec);
	}

	/** @internal */
	download(fileId: string | null, size: number): Uint8Array {
		if (fileId === null || size === 0) return new Uint8Array(0);
		const b = this.blobs.get(fileId);
		if (!b) throw httpError("download", 404, "Bucket entry not found");
		return b.bytes.slice();
	}

	/** @internal */
	renameFile(ctx: OpCtx, uuid: string, name: string): void {
		const f = this.requireFile(ctx, "rename file", uuid);
		const [plainName, type] = splitNameExt(name);
		if (this.fileNameTaken(f.folderUuid, plainName, type, uuid))
			throw conflict("rename file", "A file with this name already exists in this location");
		this.put(this.files, uuid, { ...f, plainName, type, updatedAt: this.restamp(this.files, uuid) });
		this.event(ctx, "rename", "file", uuid, name, f.folderUuid);
	}

	/** @internal */
	moveFile(ctx: OpCtx, uuid: string, dest: string, newName?: string): void {
		const f = this.requireFile(ctx, "move file", uuid);
		this.requireFolder(ctx, "move file", dest);
		const [plainName, type] = newName === undefined ? [f.plainName, f.type] : splitNameExt(newName);
		if (this.fileNameTaken(dest, plainName, type, uuid))
			throw conflict("move file", "A file with the same name already exists in destination folder");
		this.put(this.files, uuid, {
			...f,
			folderUuid: dest,
			plainName,
			type,
			updatedAt: this.restamp(this.files, uuid),
		});
		this.event(ctx, "move", "file", uuid, joinNameExt(plainName, type), dest);
	}

	/** @internal Folders: only the folder changes; children keep EXISTS and updatedAt (V2). */
	trash(ctx: OpCtx, items: TrashItem[]): void {
		for (const it of items) {
			if (it.type === "file") {
				const f = this.requireFile(ctx, "trash", it.uuid);
				this.put(this.files, it.uuid, {
					...f,
					status: "TRASHED",
					updatedAt: this.restamp(this.files, it.uuid),
				});
				this.event(ctx, "trash", "file", it.uuid, fileName(f), f.folderUuid);
			} else {
				const f = this.requireFolderRec(ctx, "trash", it.uuid);
				this.put(this.folders, it.uuid, {
					...f,
					status: "TRASHED",
					updatedAt: this.restamp(this.folders, it.uuid),
				});
				this.event(ctx, "trash", "folder", it.uuid, f.plainName, f.parentUuid);
			}
		}
	}

	/** @internal */
	renameFolder(ctx: OpCtx, uuid: string, name: string): void {
		const f = this.requireFolderRec(ctx, "rename folder", uuid);
		if (f.parentUuid && this.folderNameTaken(f.parentUuid, name, uuid))
			throw conflict("rename folder", "A folder with this name already exists in this location");
		if (f.status === "TRASHED") this.trashedFolderRenames++;
		this.put(this.folders, uuid, { ...f, plainName: name, updatedAt: this.restamp(this.folders, uuid) });
		this.event(ctx, "rename", "folder", uuid, name, f.parentUuid);
	}

	/** @internal A TRASHED folder is restored by the move (V15): EXISTS, its files untouched. */
	moveFolder(ctx: OpCtx, uuid: string, dest: string, newName?: string): void {
		const f = this.requireFolderRec(ctx, "move folder", uuid);
		this.requireFolder(ctx, "move folder", dest);
		const name = newName ?? f.plainName;
		if (this.folderNameTaken(dest, name, uuid))
			throw conflict("move folder", "A folder with the same name already exists in destination folder");
		if (f.status === "TRASHED") this.trashedFolderMoves++;
		this.put(this.folders, uuid, {
			...f,
			status: "EXISTS",
			parentUuid: dest,
			plainName: name,
			updatedAt: this.restamp(this.folders, uuid),
		});
		this.event(ctx, "moveFolder", "folder", uuid, name, dest);
	}

	/** @internal Web app "restore from trash". */
	restore(ctx: OpCtx, item: TrashItem): void {
		if (item.type === "file") {
			const f = this.requireFile(ctx, "restore", item.uuid);
			if (this.fileNameTaken(f.folderUuid, f.plainName, f.type, f.uuid))
				throw conflict("restore", "File already exists");
			this.put(this.files, f.uuid, { ...f, status: "EXISTS", updatedAt: this.restamp(this.files, f.uuid) });
			this.event(ctx, "restore", "file", f.uuid, fileName(f), f.folderUuid);
		} else {
			const f = this.requireFolderRec(ctx, "restore", item.uuid);
			this.put(this.folders, f.uuid, { ...f, status: "EXISTS", updatedAt: this.restamp(this.folders, f.uuid) });
			this.event(ctx, "restore", "folder", f.uuid, f.plainName, f.parentUuid);
		}
	}

	/** @internal Destroys the old fileId at once (V5); excused as §0 loss source n°2. */
	replace(ctx: OpCtx, uuid: string, bytes: Uint8Array, mtime: Date): FileMeta {
		const f = this.requireFile(ctx, "replace file", uuid);
		const fileId = this.storeBlob(bytes);
		this.destroyBlob(f, "replace by another client (§0 source 2)");
		const rec: FileMeta = {
			...f,
			fileId,
			size: bytes.byteLength,
			modificationTime: mtime.toISOString(),
			updatedAt: this.restamp(this.files, uuid),
		};
		this.put(this.files, uuid, rec);
		this.recordBlob(fileId, uuid);
		this.event(ctx, "replace", "file", uuid, fileName(f), f.folderUuid);
		return clone(rec);
	}

	/**
	 * @internal Permanent delete: status DELETED, content destroyed (excused,
	 * §0 source 1). A folder takes its whole subtree with it.
	 */
	deletePermanently(ctx: OpCtx, item: TrashItem): void {
		if (item.type === "file") {
			const f = this.requireFile(ctx, "delete file", item.uuid);
			this.destroyBlob(f, "permanent delete by the user (§0 source 1)");
			this.put(this.files, f.uuid, { ...f, status: "DELETED", updatedAt: this.restamp(this.files, f.uuid) });
			this.event(ctx, "delete", "file", f.uuid, fileName(f), f.folderUuid);
		} else {
			const f = this.requireFolderRec(ctx, "delete folder", item.uuid);
			this.deleteSubtree(ctx, f.uuid);
			this.put(this.folders, f.uuid, { ...f, status: "DELETED", updatedAt: this.restamp(this.folders, f.uuid) });
			this.event(ctx, "delete", "folder", f.uuid, f.plainName, f.parentUuid);
		}
	}

	/** @internal Web app "empty trash": every TRASHED item becomes DELETED. */
	emptyTrash(ctx: OpCtx): void {
		for (const f of this.allFiles())
			if (f.status === "TRASHED") this.deletePermanently(ctx, { uuid: f.uuid, type: "file" });
		// Re-read each folder: deleting a parent already took its trashed subfolders.
		for (const f of this.allFolders())
			if (this.folderNow(f.uuid)?.status === "TRASHED")
				this.deletePermanently(ctx, { uuid: f.uuid, type: "folder" });
	}

	/** @internal One delta page (V3). */
	delta<T extends FileMeta | FolderMeta>(kind: "files" | "folders", query: SyncQuery, t: number): Page<T> {
		const op = `${kind} delta`;
		const all = (kind === "files" ? this.recsAt(this.files, t) : this.recsAt(this.folders, t)) as T[];
		let after: { ms: number; uuid: string } | undefined;
		let since: number | undefined;
		if (query.cursor) {
			try {
				const c = JSON.parse(atob(query.cursor)) as { updatedAt: string; uuid: string };
				after = { ms: Date.parse(c.updatedAt), uuid: c.uuid };
			} catch {
				throw httpError(op, 400, "Invalid cursor");
			}
		} else if (query.updatedAt !== undefined) {
			since = Date.parse(query.updatedAt);
			if (Number.isNaN(since)) throw httpError(op, 400, "Invalid updatedAt");
		}
		const items = all
			.filter(
				(r) =>
					(this.opts.deletedInDelta || r.status !== "DELETED") &&
					(!query.status || r.status === query.status),
			)
			.map((r) => ({ r, ms: Date.parse(r.updatedAt) }))
			.filter(({ r, ms }) => {
				if (after) return ms > after.ms || (ms === after.ms && r.uuid > after.uuid);
				return since === undefined || ms >= since;
			})
			.sort((a, b) => a.ms - b.ms || (a.r.uuid < b.r.uuid ? -1 : a.r.uuid > b.r.uuid ? 1 : 0));
		const limit = Math.min(Math.max(query.limit ?? this.opts.defaultDeltaLimit, 1), 1000);
		const page = items.slice(0, limit).map(({ r }) => r);
		const lastItem = page[page.length - 1];
		return {
			items: page,
			nextCursor: page.length === limit && lastItem ? encodeCursor(lastItem.updatedAt, lastItem.uuid) : null,
		};
	}

	/** @internal */
	recordForbidden(actor: string, op: string, args: unknown[]): never {
		this.forbidden.push({ actor, op, args: JSON.stringify(args), at: this.sched.now });
		throw new ForbiddenCallError(op);
	}

	/** @internal HTTP `Date` of a response now (second precision), or null when disabled. */
	dateHeader(): string | null {
		return this.opts.dateHeader ? new Date(Math.floor(this.sched.now / 1000) * 1000).toISOString() : null;
	}

	// ------------------------------------------------------------ internals

	private adminCtx(): OpCtx {
		return { actor: "admin", engine: false, t: this.sched.now };
	}

	/** updatedAt of a write: second precision, from the stamping API instance's clock. */
	private stamp(): string {
		const s = this.opts.instanceSkewMs;
		const skew = s > 0 ? this.rng.int(2 * s + 1, "instance-skew") - s : 0;
		return new Date(Math.floor((this.sched.now + skew) / 1000) * 1000).toISOString();
	}

	/**
	 * updatedAt of an update of `uuid`: with `sameSecondKeepsUpdatedAt`, a write within the same second as the
	 * record's previous one keeps its stamp (probe V2, 2026-10-06), else a fresh {@link stamp}.
	 */
	private restamp<T extends FileMeta | FolderMeta>(map: Map<string, Version<T>[]>, uuid: string): string {
		const prev = last(map.get(uuid));
		const sameSecond = prev !== undefined && Math.floor(prev.at / 1000) === Math.floor(this.sched.now / 1000);
		const kept = sameSecond ? prev.rec?.updatedAt : undefined;
		return this.opts.sameSecondKeepsUpdatedAt && kept !== undefined ? kept : this.stamp();
	}

	private put<T extends FileMeta | FolderMeta>(map: Map<string, Version<T>[]>, uuid: string, rec: T): void {
		const versions = map.get(uuid) ?? [];
		const parentOf = (r: FileMeta | FolderMeta | null | undefined) =>
			r ? ("folderUuid" in r ? r.folderUuid : r.parentUuid) : null;
		const index = "folderUuid" in rec ? this.fileChildren : this.folderChildren;
		const before = parentOf(last(versions)?.rec);
		const after = parentOf(rec);
		if (before !== after) {
			if (before !== null) index.get(before)?.delete(uuid);
			if (after !== null) index.set(after, (index.get(after) ?? new Set()).add(uuid));
		}
		versions.push({ at: this.sched.now, rec: structuredClone(rec) });
		// Keep the newest version older than any possible snapshot, drop the rest.
		const horizon = this.sched.now - this.opts.maxLagMs - 1;
		while (versions.length > 1 && (versions[1] as Version<T>).at <= horizon) versions.shift();
		map.set(uuid, versions);
	}

	private recAt<T>(map: Map<string, Version<T>[]>, uuid: string, t: number): T | undefined {
		const versions = map.get(uuid);
		if (!versions) return undefined;
		for (let i = versions.length - 1; i >= 0; i--) {
			const v = versions[i] as Version<T>;
			if (v.at <= t) return v.rec ? structuredClone(v.rec) : undefined;
		}
		return undefined;
	}

	private recsAt<T>(map: Map<string, Version<T>[]>, t: number): T[] {
		const out: T[] = [];
		for (const uuid of map.keys()) {
			const r = this.recAt(map, uuid, t);
			if (r) out.push(r);
		}
		return out;
	}

	private fileAt(uuid: string, t: number): FileMeta | undefined {
		return this.recAt(this.files, uuid, t);
	}

	private folderAt(uuid: string, t: number): FolderMeta | undefined {
		return this.recAt(this.folders, uuid, t);
	}

	/** Existence check on the lagged snapshot (404 when stale), then the primary record. */
	private requireFile(ctx: OpCtx, op: string, uuid: string): FileMeta {
		const seen = this.fileAt(uuid, this.opts.staleWrite404 ? ctx.t : this.sched.now);
		const cur = last(this.files.get(uuid))?.rec;
		if (!seen || !cur || cur.status === "DELETED") throw httpError(op, 404, "File not found");
		return structuredClone(cur);
	}

	private requireFolderRec(ctx: OpCtx, op: string, uuid: string): FolderMeta {
		const seen = this.folderAt(uuid, this.opts.staleWrite404 ? ctx.t : this.sched.now);
		const cur = last(this.folders.get(uuid))?.rec;
		if (!seen || !cur || cur.status === "DELETED") throw httpError(op, 404, "Folder not found");
		return structuredClone(cur);
	}

	private requireFolder(ctx: OpCtx, op: string, uuid: string): void {
		this.requireFolderRec(ctx, op, uuid);
	}

	private fileNameTaken(folderUuid: string, plainName: string, type: string, except?: string): boolean {
		return this.childrenNow(this.fileChildren, this.files, folderUuid).some(
			(f) =>
				f.folderUuid === folderUuid &&
				f.plainName === plainName &&
				f.type === type &&
				f.uuid !== except &&
				(f.status === "EXISTS" || (this.opts.trashedHoldsName && f.status === "TRASHED")),
		);
	}

	private folderNameTaken(parentUuid: string, name: string, except?: string): boolean {
		return this.childrenNow(this.folderChildren, this.folders, parentUuid).some(
			(f) => f.parentUuid === parentUuid && f.plainName === name && f.uuid !== except && f.status === "EXISTS",
		);
	}

	private childrenNow<T>(index: Map<string, Set<string>>, map: Map<string, Version<T>[]>, parent: string): T[] {
		const out: T[] = [];
		for (const uuid of index.get(parent) ?? []) {
			const r = last(map.get(uuid))?.rec;
			if (r) out.push(r);
		}
		return out;
	}

	/** Marks every file and folder under `folderUuid` DELETED, destroying the files' content. */
	private deleteSubtree(ctx: OpCtx, folderUuid: string): void {
		for (const f of this.childrenNow(this.fileChildren, this.files, folderUuid)) {
			if (f.folderUuid !== folderUuid || f.status === "DELETED") continue;
			this.destroyBlob(f, "permanent delete of a parent folder by the user (§0 source 1)");
			this.put(this.files, f.uuid, { ...f, status: "DELETED", updatedAt: this.restamp(this.files, f.uuid) });
			this.event(ctx, "delete", "file", f.uuid, fileName(f), f.folderUuid);
		}
		for (const d of this.childrenNow(this.folderChildren, this.folders, folderUuid)) {
			if (d.parentUuid !== folderUuid || d.status === "DELETED") continue;
			this.deleteSubtree(ctx, d.uuid);
			this.put(this.folders, d.uuid, { ...d, status: "DELETED", updatedAt: this.restamp(this.folders, d.uuid) });
			this.event(ctx, "delete", "folder", d.uuid, d.plainName, d.parentUuid);
		}
	}

	/** Whether a folder or one of its ancestors is DELETED. */
	private underDeleted(folderUuid: string | null): boolean {
		const seen = new Set<string>();
		for (let id = folderUuid; id !== null && !seen.has(id);) {
			seen.add(id);
			const d = last(this.folders.get(id))?.rec;
			if (!d) return false;
			if (d.status === "DELETED") return true;
			id = d.parentUuid;
		}
		return false;
	}

	/** Ledger record of a stored upload, kept on its blob so its destruction excuses that record only. */
	private recordBlob(fileId: string | null, uuid: string): void {
		const b = fileId === null ? undefined : this.blobs.get(fileId);
		const id = this.ledger?.record(b?.sha ?? this.emptySha, `remote:${uuid}`, this.sched.now);
		if (b && id !== undefined) b.rec = id;
	}

	private storeBlob(bytes: Uint8Array): string | null {
		if (bytes.byteLength === 0) return null;
		const fileId = this.ids.hex(24);
		this.blobs.set(fileId, { bytes: bytes.slice(), sha: sha256hex(bytes) });
		return fileId;
	}

	private destroyBlob(f: FileMeta, reason: string): void {
		if (f.fileId === null) return;
		const b = this.blobs.get(f.fileId);
		if (!b) return;
		this.blobs.delete(f.fileId);
		this.ledger?.excuse(b.rec, reason);
	}

	private event(
		ctx: OpCtx,
		op: ServerEvent["op"],
		kind: ServerEvent["kind"],
		uuid: string,
		name: string,
		parentUuid: string | null,
	): void {
		this.events.push({
			seq: this.events.length,
			at: this.sched.now,
			actor: ctx.actor,
			engine: ctx.engine,
			op,
			kind,
			uuid,
			name,
			parentUuid,
		});
	}
}

/**
 * One client's connection: implements SyncRemote over the shared server.
 * Each call is an interleaving point before the request and after the
 * response; the write itself is applied atomically in between.
 */
export class RemoteConnection implements SyncRemote {
	/** Calls made (including failed ones). */
	calls = 0;
	/** Write calls made (including failed ones). */
	writes = 0;
	/** Operation names in call order. */
	readonly callLog: string[] = [];
	/** Ranged GET size of `downloadTo` (DOWNLOAD_CHUNK in src/internxt/network.ts). */
	chunkSize = DOWNLOAD_CHUNK;
	/** Multipart part size of a streamed `uploadNew` (UPLOAD_PART). */
	partSize = UPLOAD_PART;
	/**
	 * A source of this many bytes or more goes multipart, like InternxtClient (MULTIPART_THRESHOLD); a smaller
	 * one is read into one body. Lowered only by tests of the multipart path (with the server's `multipartMinSize`).
	 */
	multipartThreshold = MULTIPART_THRESHOLD;
	/** Test fault: the next `downloadTo` throws `error` after delivering `afterChunks` chunks. */
	downloadFault: { afterChunks: number; error: unknown } | null = null;
	/** Mobile: every request and response body is checked against the bridge limits (set by SimDevice). */
	bridge: BridgeGuard | null = null;
	private lastDate: string | null = null;

	constructor(
		readonly server: FakeInternxt,
		readonly name: string,
		private readonly actor: () => ActorRef,
		readonly engine: boolean,
		private readonly faults: FaultRates,
	) {}

	lastServerDate(): string | null {
		return this.lastDate;
	}

	list(folderUuid: string): Promise<{ files: FileMeta[]; folders: FolderMeta[]; dropped?: number }> {
		// The client lists folders then files: two requests, two replicas.
		return this.call("list", false, (ctx) => this.server.list(ctx, folderUuid, this.server.viewTime("lag")));
	}

	getFile(uuid: string): Promise<FileMeta> {
		return this.call("getFile", false, (ctx) => this.server.getFile(ctx, uuid));
	}

	getFolder(uuid: string): Promise<FolderMeta> {
		return this.call("getFolder", false, (ctx) => this.server.getFolder(ctx, uuid));
	}

	createFolder(parentUuid: string, name: string): Promise<FolderMeta> {
		return this.call("createFolder", true, (ctx) => this.server.createFolder(ctx, parentUuid, name));
	}

	/**
	 * Mirrors InternxtClient.uploadNew: bytes, or a ByteSource below
	 * `multipartThreshold` (read in order into one body, then sealed), go
	 * single-part (one PUT of the whole body); a larger source goes multipart
	 * like NetworkClient.uploadStream (`start`, one PUT per part read in
	 * order, `seal`, `finish`), then `createFileEntry`. A rejected seal
	 * finishes nothing and registers nothing; a run killed between parts
	 * leaves the upload open on the server. `retryEntry` runs the last call
	 * (single-part: blob and entry, the folder checked first, so a 404 stores
	 * nothing; multipart: the entry alone).
	 */
	async uploadNew(
		folderUuid: string,
		name: string,
		content: Uint8Array | ByteSource,
		mtime: Date,
		retryEntry: (create: () => Promise<FileMeta>) => Promise<FileMeta> = (create) => create(),
	): Promise<FileMeta> {
		if (!(content instanceof Uint8Array) && content.size >= this.multipartThreshold)
			return this.uploadMultipart(folderUuid, name, content, mtime, retryEntry);
		let copy: Uint8Array;
		if (content instanceof Uint8Array) copy = content.slice();
		else {
			copy = content.size === 0 ? new Uint8Array(0) : await content.read(0, content.size);
			if (copy.byteLength !== content.size) throw new Error("transfer: short read from the source");
			await content.seal?.();
		}
		if (copy.byteLength >= MULTIPART_THRESHOLD) throw new Error(`upload: ${copy.byteLength} bytes is too large`);
		this.bridge?.check("net:upload", name, copy.byteLength, copy.byteLength);
		return retryEntry(() =>
			this.call("uploadNew", true, (ctx) => this.server.uploadNew(ctx, folderUuid, name, copy, mtime)),
		);
	}

	private async uploadMultipart(
		folderUuid: string,
		name: string,
		src: ByteSource,
		mtime: Date,
		retryEntry: (create: () => Promise<FileMeta>) => Promise<FileMeta>,
	): Promise<FileMeta> {
		const n = Math.ceil(src.size / this.partSize);
		const uploadId = await this.call("uploadNew:start", true, () => this.server.startUpload(src.size, n));
		const parts: { PartNumber: number; ETag: string }[] = [];
		for (let i = 0; i < n; i++) {
			const off = i * this.partSize;
			const len = Math.min(this.partSize, src.size - off);
			const plain = await src.read(off, len);
			if (plain.byteLength !== len) throw new Error("transfer: short read from the source");
			this.bridge?.check("net:part", name, src.size, len);
			const etag = await this.call("uploadNew:part", true, () => this.server.putPart(uploadId, i + 1, plain));
			if (!this.server.opts.etagHeader) throw new Error("transfer: no ETag");
			parts.push({ PartNumber: i + 1, ETag: etag.replace(/"/g, "") });
		}
		await src.seal?.();
		const fileId = await this.call("uploadNew:finish", true, () => this.server.finishUpload(uploadId, parts));
		return retryEntry(() =>
			this.call("uploadNew", true, (ctx) => this.server.createEntry(ctx, folderUuid, name, fileId, mtime)),
		);
	}

	download(file: Pick<FileMeta, "fileId" | "size">): Promise<Uint8Array> {
		if (file.size >= MULTIPART_THRESHOLD)
			return Promise.reject(new Error(`download: ${file.size} bytes is too large`));
		return this.call(
			"download",
			false,
			() => {
				const bytes = this.server.download(file.fileId, file.size);
				this.bridge?.check("net:download", file.fileId ?? "", bytes.byteLength, bytes.byteLength);
				return bytes;
			},
			false,
		);
	}

	/**
	 * Mirrors NetworkClient.downloadStream: the `info` call, then one plain
	 * GET up to `chunkSize`, else ranged GETs of `chunkSize`, each an
	 * interleaving point and a bridge payload. A 200 to a ranged GET (the
	 * bucket ignored Range) is accepted only at offset 0 with the whole body,
	 * which has then crossed the bridge in one piece, else
	 * RangeUnsupportedError.
	 */
	async downloadTo(file: Pick<FileMeta, "fileId" | "size">, sink: ByteSink): Promise<void> {
		const fileId = file.fileId;
		if (fileId === null || file.size === 0) return;
		const { size } = await this.call("downloadTo", false, () => this.server.shardInfo(fileId), false);
		const fault = this.downloadFault;
		this.downloadFault = null;
		let sent = 0;
		const deliver = async (chunk: Uint8Array): Promise<void> => {
			if (fault && sent >= fault.afterChunks) throw fault.error;
			await sink(chunk);
			sent++;
		};
		for (let off = 0; off < size; off += this.chunkSize) {
			const range: [number, number] | null =
				size <= this.chunkSize ? null : [off, Math.min(off + this.chunkSize, size) - 1];
			const res = await this.call("downloadTo:chunk", false, () => this.server.readShard(fileId, range), false);
			this.bridge?.check("net:get", fileId, size, res.bytes.byteLength);
			if (res.status === 206) {
				if (range === null || res.bytes.byteLength !== range[1] - range[0] + 1)
					throw new RangeError("download: bad partial response");
				await deliver(res.bytes);
				continue;
			}
			if (off !== 0 || res.bytes.byteLength !== size) throw new RangeUnsupportedError();
			for (let o = 0; o < size; o += this.chunkSize) await deliver(res.bytes.slice(o, o + this.chunkSize));
			return;
		}
	}

	/** InternxtClient.probeRangedDownload: a `bytes=0-0` GET on the shard. */
	async probeRangedDownload(fileId: string): Promise<{ ranged: boolean; etag: boolean }> {
		const res = await this.call("probeRangedDownload", false, () => this.server.readShard(fileId, [0, 0]), false);
		this.bridge?.check("net:get", fileId, res.bytes.byteLength, res.bytes.byteLength);
		return { ranged: res.status === 206 && res.bytes.byteLength === 1, etag: this.server.opts.etagHeader };
	}

	renameFile(uuid: string, name: string): Promise<void> {
		return this.call("renameFile", true, (ctx) => {
			this.server.renameFile(ctx, uuid, name);
		});
	}

	moveFile(uuid: string, destinationFolderUuid: string, newName?: string): Promise<void> {
		return this.call("moveFile", true, (ctx) => {
			this.server.moveFile(ctx, uuid, destinationFolderUuid, newName);
		});
	}

	trash(items: TrashItem[]): Promise<void> {
		return this.call("trash", true, (ctx) => {
			this.server.trash(ctx, items);
		});
	}

	filesDelta(query: SyncQuery): Promise<Page<FileMeta>> {
		return this.call("filesDelta", false, (ctx) => this.server.delta<FileMeta>("files", query, ctx.t));
	}

	foldersDelta(query: SyncQuery): Promise<Page<FolderMeta>> {
		return this.call("foldersDelta", false, (ctx) => this.server.delta<FolderMeta>("folders", query, ctx.t));
	}

	// -------------------------------------------- not in SyncRemote

	/** An engine only within the vault root (§0, {@link FakeInternxt.folderMoveAllowed}). */
	renameFolder(uuid: string, name: string): Promise<void> {
		const parent = this.server.folderNow(uuid)?.parentUuid ?? "";
		if (!this.folderMoveAllowed(uuid, parent)) return this.guarded("renameFolder", [uuid, name], () => undefined);
		return this.call("renameFolder", true, (ctx) => {
			this.server.renameFolder(ctx, uuid, name);
		});
	}

	/** An engine only within the vault root (§0, {@link FakeInternxt.folderMoveAllowed}). */
	moveFolder(uuid: string, destinationFolderUuid: string, newName?: string): Promise<void> {
		if (!this.folderMoveAllowed(uuid, destinationFolderUuid))
			return this.guarded("moveFolder", [uuid, destinationFolderUuid, newName], () => undefined);
		return this.call("moveFolder", true, (ctx) => {
			this.server.moveFolder(ctx, uuid, destinationFolderUuid, newName);
		});
	}

	/** Non-engine clients move freely; an engine as the server's predicate says. */
	private folderMoveAllowed(uuid: string, dest: string): boolean {
		return !this.engine || (this.server.folderMoveAllowed?.(uuid, dest) ?? false);
	}

	/** Forbidden to the engine (§0): destroys the previous content (V5). */
	replace(uuid: string, bytes: Uint8Array, mtime: Date): Promise<FileMeta> {
		const copy = bytes.slice();
		return this.guarded("replace", [uuid], (ctx) => this.server.replace(ctx, uuid, copy, mtime));
	}

	/** Forbidden to the engine (§0). */
	deleteFilePermanently(uuid: string): Promise<void> {
		return this.guarded("deleteFilePermanently", [uuid], (ctx) => {
			this.server.deletePermanently(ctx, { uuid, type: "file" });
		});
	}

	/** Forbidden to the engine (§0). */
	deleteFolderPermanently(uuid: string): Promise<void> {
		return this.guarded("deleteFolderPermanently", [uuid], (ctx) => {
			this.server.deletePermanently(ctx, { uuid, type: "folder" });
		});
	}

	/** Web app only. */
	restore(item: TrashItem): Promise<void> {
		return this.guarded("restore", [item], (ctx) => {
			this.server.restore(ctx, item);
		});
	}

	/** Web app only. */
	emptyTrash(): Promise<void> {
		return this.guarded("emptyTrash", [], (ctx) => {
			this.server.emptyTrash(ctx);
		});
	}

	private guarded<T>(op: string, args: unknown[], fn: (ctx: OpCtx) => T): Promise<T> {
		if (this.engine) {
			this.calls++;
			this.callLog.push(op);
			return Promise.resolve().then(() => this.server.recordForbidden(this.name, op, args));
		}
		return this.call(op, true, fn);
	}

	private async call<T>(op: string, write: boolean, fn: (ctx: OpCtx) => T, gateway = true): Promise<T> {
		const me = this.actor();
		const s = this.server.sched;
		await s.point(me, `${this.name}:${op}`);
		this.calls++;
		if (write) this.writes++;
		this.callLog.push(op);
		const rng = this.server.rng;
		const f = this.faults;
		if (rng.chance(f.http429 ?? 0, "f429"))
			return this.fail(me, op, httpError(op, 429, "Too Many Requests", 1000), gateway);
		if (rng.chance(f.http5xx ?? 0, "f5xx"))
			return this.fail(me, op, httpError(op, 503, "Service Unavailable"), gateway);
		if (rng.chance(f.timeout ?? 0, "ftimeout")) return this.fail(me, op, new SimNetworkError(op, false), false);
		const ctx: OpCtx = { actor: this.name, engine: this.engine, t: this.server.viewTime("lag") };
		let result: T;
		try {
			result = fn(ctx);
		} catch (e) {
			return this.fail(me, op, e, gateway);
		}
		const lost = write && rng.chance(f.lostResponse ?? 0, "flost");
		await s.point(me, `${this.name}:${op}:res`);
		if (lost) throw new SimNetworkError(op, true);
		if (gateway) this.lastDate = this.server.dateHeader() ?? this.lastDate;
		return result;
	}

	private async fail(me: ActorRef, op: string, error: unknown, stampDate: boolean): Promise<never> {
		await this.server.sched.point(me, `${this.name}:${op}:err`);
		if (stampDate && error instanceof InternxtHttpError) this.lastDate = this.server.dateHeader() ?? this.lastDate;
		throw error;
	}
}

function last<T>(a: T[] | undefined): T | undefined {
	return a ? a[a.length - 1] : undefined;
}

function clone<T>(v: T): T {
	return v === undefined ? v : structuredClone(v);
}
