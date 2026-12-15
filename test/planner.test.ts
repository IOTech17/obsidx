import { describe, expect, it } from "vitest";

import { splitNameExt } from "../src/internxt/names";
import type { ItemStatus } from "../src/internxt/types";
import { DELETE_WINDOW_MS } from "../src/sync/guards";
import { parentOf, tempName } from "../src/sync/paths";
import { ARCHIVE_RETENTION_MS, DEFAULT_PROOF_DELAY_MS, plan, TRANSITION_MS } from "../src/sync/planner";
import { CONFIG_SYNC_NONE, makeInScope } from "../src/sync/scope";
import type {
	BaseRow,
	ConsumedProof,
	DeleteConfirmation,
	DeviceProfile,
	EngineWrite,
	FolderBaseRow,
	FolderRow,
	JournalOp,
	LocalEntry,
	MassDeleteLimits,
	Meta,
	PlanInput,
	PlanOp,
	PlanResult,
	Platform,
	RemoteRow,
	RestoreRequest,
} from "../src/sync/types";

const ROOT = "root-uuid";
const OBSIDX = "obsidx-uuid";
const NOW = Date.parse("2026-10-01T12:00:00Z");
const SERVER_NOW = "2026-10-01T12:00:00.000Z";
const RMTIME = "2026-09-01T00:00:00.000Z";
const OP = "op0123456789";
/** A full-length predecessor uuid for temporary names. */
const U0LONG = "u0aaaaaa-0000-4000-8000-000000000000";

const sha = (content: string): string => `sha:${content}`;

/** Small in-memory world from which PlanInputs are built. */
class World {
	base = new Map<string, BaseRow>();
	local = new Map<string, LocalEntry>();
	remote = new Map<string, RemoteRow>();
	folders = new Map<string, FolderRow>();
	engineWrites = new Map<string, EngineWrite>();
	journal: JournalOp[] = [];
	localRenames: { from: string; to: string; kind?: "folder"; waits?: number }[] = [];
	/** The previous plan's waits of folder moves following the server (the engine keeps them). */
	moveWaits: ReadonlyMap<string, number> | undefined = undefined;
	/** The folder moves the server refused, by folder uuid: the refused target (the engine keeps them). */
	refusedMoves: ReadonlyMap<string, string> | undefined = undefined;
	meta: Meta = {
		rootUuid: ROOT,
		obsidxUuid: OBSIDX,
		vaultJsonUuid: "vault-json",
		linkedVaultId: "vault",
		instanceId: "inst",
		caseSensitive: true,
		deltaHighWater: { files: null, folders: null },
		lastFullReconcile: null,
		pendingDeletes: {},
		deleteWindow: [],
		scopeHash: "h",
	};
	caseSensitive = true;
	platform: Platform = "linux";
	maxUploadSize = 1000;
	maxDownloadSize = 1000;
	/** Extra device profile fields (chunked paths, §7). */
	deviceExtra: Partial<DeviceProfile> = {};
	/** Sets both limits. */
	set maxFileSize(n: number) {
		this.maxUploadSize = n;
		this.maxDownloadSize = n;
	}
	serverNow: string | null = SERVER_NOW;
	now = NOW;
	/** Deletion proof delay (the setting). */
	proofDelayMs = DEFAULT_PROOF_DELAY_MS;
	inScope: (path: string) => boolean = makeInScope({
		configDir: ".obsidian",
		config: CONFIG_SYNC_NONE,
		exclude: ["private"],
	});
	deleteConfirmed: DeleteConfirmation[] = [];
	/** Pending deletes read directly before the plan; default: every matured one, as the engine does. */
	directReads: ReadonlySet<string> | null = null;
	/**
	 * Local folders of the scan; default: the folders of the local files and of the base rows (a deleted file
	 * leaves its folder, as in a vault).
	 */
	localDirs: Set<string> | null = null;
	/** Mass-delete guard thresholds; off by default, as in the settings. */
	massDelete: MassDeleteLimits | undefined = undefined;
	/** Folder rows (store `folderBase`); absent = the legacy known-folder rules. */
	folderBase: Map<string, FolderBaseRow> | undefined = undefined;
	configDir: string | undefined = undefined;
	/** Version restores the user asked for (§2 "Versions précédentes"). */
	restores: RestoreRequest[] = [];

	/** Folder uuid of a remote path, creating the chain ("" = root, ".obsidx" = marker folder). */
	dir(path: string): string {
		if (path === "") return ROOT;
		if (path === ".obsidx") return OBSIDX;
		const uuid = `dir:${path}`;
		if (!this.folders.has(uuid)) {
			const parent = this.dir(parentOf(path));
			this.folders.set(uuid, {
				parentUuid: parent,
				name: path.slice(path.lastIndexOf("/") + 1),
				status: "EXISTS",
				updatedAt: RMTIME,
				unconfirmed: false,
			});
		}
		return uuid;
	}

	remoteFile(
		uuid: string,
		path: string,
		content: string,
		extra: {
			status?: ItemStatus;
			updatedAt?: string;
			unconfirmed?: boolean;
			size?: number;
			firstSeenAt?: number;
			observations?: number;
		} = {},
	): RemoteRow {
		const [plainName, type] = splitNameExt(path.slice(path.lastIndexOf("/") + 1));
		const row: RemoteRow = {
			meta: {
				uuid,
				fileId: `fid:${content}`,
				plainName,
				type,
				size: extra.size ?? content.length,
				bucket: "b",
				folderUuid: this.dir(parentOf(path)),
				creationTime: RMTIME,
				modificationTime: RMTIME,
				updatedAt: extra.updatedAt ?? RMTIME,
				status: extra.status ?? "EXISTS",
			},
			firstSeenAt: extra.firstSeenAt ?? NOW - 1_000_000,
			observations: extra.observations ?? 2,
			unconfirmed: extra.unconfirmed ?? false,
		};
		this.remote.set(uuid, row);
		return row;
	}

	localFile(path: string, content: string, extra: Partial<LocalEntry> = {}): LocalEntry {
		const entry: LocalEntry = {
			path,
			diskName: path.slice(path.lastIndexOf("/") + 1),
			mtime: 1000,
			size: content.length,
			sha256: sha(content),
			quiet: false,
			...extra,
		};
		this.local.set(path, entry);
		return entry;
	}

	baseRow(path: string, uuid: string, content: string): BaseRow {
		const row: BaseRow = {
			uuid,
			folderUuid: this.dir(parentOf(path)),
			fileId: `fid:${content}`,
			size: content.length,
			rMtime: RMTIME,
			updatedAt: RMTIME,
			sha256: sha(content),
			lMtime: 1000,
			lSize: content.length,
			verifyOnce: false,
		};
		this.base.set(path, row);
		return row;
	}

	/** A converged path: same content locally, remotely and in base. */
	synced(path: string, uuid: string, content = "v1"): this {
		this.remoteFile(uuid, path, content);
		this.localFile(path, content, { sha256: undefined });
		this.baseRow(path, uuid, content);
		return this;
	}

	/** Moves an existing remote file (rename/move/retire); `observations` and `firstSeenAt` describe the read of the move. */
	moveRemote(
		uuid: string,
		path: string,
		extra: { updatedAt?: string; observations?: number; firstSeenAt?: number } = {},
	): void {
		const row = this.remote.get(uuid);
		if (!row) throw new Error(uuid);
		if (extra.observations !== undefined) row.observations = extra.observations;
		if (extra.firstSeenAt !== undefined) row.firstSeenAt = extra.firstSeenAt;
		const [plainName, type] = splitNameExt(path.slice(path.lastIndexOf("/") + 1));
		row.meta = {
			...row.meta,
			plainName,
			type,
			folderUuid: this.dir(parentOf(path)),
			updatedAt: extra.updatedAt ?? row.meta.updatedAt,
		};
	}

	editRemote(uuid: string, content: string): void {
		const row = this.remote.get(uuid);
		if (!row) throw new Error(uuid);
		row.meta = {
			...row.meta,
			fileId: `fid:${content}`,
			size: content.length,
			modificationTime: "2026-09-30T00:00:00.000Z",
		};
	}

	input(): PlanInput {
		return {
			base: this.base,
			local: this.local,
			remote: this.remote,
			folders: this.folders,
			journal: this.journal,
			engineWrites: this.engineWrites,
			meta: { ...this.meta, caseSensitive: this.caseSensitive },
			localRenames: this.localRenames,
			inScope: this.inScope,
			device: {
				platform: this.platform,
				caseSensitive: this.caseSensitive,
				mobile: false,
				maxUploadSize: this.maxUploadSize,
				maxDownloadSize: this.maxDownloadSize,
				name: "pc",
				...this.deviceExtra,
			},
			now: this.now,
			serverNow: this.serverNow,
			deleteConfirmed: this.deleteConfirmed,
			...(this.massDelete ? { massDelete: this.massDelete } : {}),
			...(this.folderBase ? { folderBase: this.folderBase } : {}),
			...(this.configDir === undefined ? {} : { configDir: this.configDir }),
			...(this.restores.length > 0 ? { restores: this.restores } : {}),
			...(this.moveWaits ? { moveWaits: this.moveWaits } : {}),
			...(this.refusedMoves ? { refusedMoves: this.refusedMoves } : {}),
			localFolders: new Map(
				[
					...(this.localDirs ??
						[...this.local.keys(), ...this.base.keys()].flatMap((p) =>
							p
								.split("/")
								.slice(0, -1)
								.map((_, i, a) => a.slice(0, i + 1).join("/")),
						)),
				].map((d) => [d, { path: d, foreign: false }]),
			),
			proofDelayMs: this.proofDelayMs,
			directReads:
				this.directReads ??
				new Set(
					Object.values(this.meta.pendingDeletes)
						.filter((p) => p.firstAt + this.proofDelayMs <= this.now)
						.map((p) => p.uuid),
				),
		};
	}

	plan(): PlanResult {
		return plan(this.input());
	}
}

/** Archive path of a retired file. */
const archived = (name: string, reason: "e" | "d", uuid: string): string => {
	const [stem, ext] = splitNameExt(name);
	return `.obsidx/archive/2026-10/${stem}~${reason}~${OP}~${uuid.slice(0, 8)}~deadbeef${ext ? `.${ext}` : ""}`;
};

const kinds = (r: PlanResult): string[] => r.ops.map((o) => o.kind);
const reasons = (r: PlanResult): string[] => r.notices.map((n) => `${n.path}:${n.reason}`);

/** Plans twice, the second time the proof delay + 1 s later with the first cycle's pending deletes. */
function planAfterProof(w: World): PlanResult {
	const first = w.plan();
	w.meta.pendingDeletes = first.pendingDeletes;
	w.now += w.proofDelayMs + 1000;
	return w.plan();
}

// ================================================================ table rows without base

describe("decision table: no base", () => {
	it("N,∅ uploads directly to p", () => {
		const w = new World();
		w.localFile("a.md", "hello");
		expect(w.plan().ops).toEqual([{ kind: "upload", path: "a.md", expectedSha: sha("hello") }]);
	});

	it("∅,N downloads to an absent path", () => {
		const w = new World();
		w.remoteFile("u1", "dir/a.md", "hello");
		expect(w.plan().ops).toEqual([{ kind: "download", path: "dir/a.md", uuid: "u1", expectedSha: null }]);
	});

	it("N,N with different sizes is a conflict, the server keeping the path", () => {
		const w = new World();
		w.localFile("a.md", "mine!");
		w.remoteFile("u1", "a.md", "theirs");
		const [op] = w.plan().ops;
		expect(op).toMatchObject({ kind: "conflict", path: "a.md", theirsUuid: "u1", oursSha: sha("mine!") });
		expect(op?.kind === "conflict" && op.conflictPath).toMatch(/^a \(conflit pc \d{4}-\d\d-\d\d \d{4}\)\.md$/);
	});

	it("N,N with equal sizes downloads to compare (adopt or conflict, never overwrite)", () => {
		const w = new World();
		w.localFile("a.md", "same");
		w.remoteFile("u1", "a.md", "same");
		expect(w.plan().ops).toEqual([
			{ kind: "download", path: "a.md", uuid: "u1", expectedSha: sha("same"), compareOnly: true },
		]);
	});

	it("conflict names avoid taken paths", () => {
		const w = new World();
		w.localFile("a.md", "mine!");
		w.remoteFile("u1", "a.md", "theirs");
		const first = w.plan().ops[0];
		if (first?.kind !== "conflict") throw new Error("expected conflict");
		w.localFile(first.conflictPath, "older");
		const second = w.plan().ops.find((o) => o.kind === "conflict");
		expect(second?.kind === "conflict" && second.conflictPath).toMatch(/ 2\)\.md$/);
	});
});

// ================================================================ table rows with base

describe("decision table: with base", () => {
	it("=,= does nothing", () => {
		const w = new World().synced("a.md", "u0");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(r.notices).toEqual([]);
	});

	it("M,= produces a new version with predecessor u0", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2");
		expect(w.plan().ops).toEqual([
			{ kind: "new-version", path: "a.md", predecessorUuid: "u0", expectedSha: sha("v2") },
		]);
	});

	it("a changed stat whose hash equals the base is `=`", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v1", { mtime: 999_999 });
		expect(w.plan().ops).toEqual([]);
	});

	it("=,M downloads with expected = base", () => {
		const w = new World().synced("a.md", "u0");
		w.editRemote("u0", "v2");
		expect(w.plan().ops).toEqual([{ kind: "download", path: "a.md", uuid: "u0", expectedSha: sha("v1") }]);
	});

	it("an occupant with another uuid is R=M (new version from another device)", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", archived("a.md", "e", "u0"));
		w.remoteFile("u1", "a.md", "v1"); // same bytes, different uuid
		expect(w.plan().ops).toEqual([{ kind: "download", path: "a.md", uuid: "u1", expectedSha: sha("v1") }]);
	});

	it("M,M on an eligible .md merges from the base fileId", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "mine");
		w.editRemote("u0", "theirs");
		expect(w.plan().ops).toEqual([
			{ kind: "merge", path: "a.md", baseFileId: "fid:v1", theirsUuid: "u0", oursSha: sha("mine") },
		]);
	});

	it("M,M on a .md with merge turned off is a conflict copy (or a compare at equal sizes)", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "mine");
		w.editRemote("u0", "theirs!");
		const r = plan({ ...w.input(), mergeMarkdown: false });
		expect(kinds(r)).toEqual(["conflict"]);
		w.editRemote("u0", "same");
		w.localFile("a.md", "SAME");
		expect(kinds(plan({ ...w.input(), mergeMarkdown: false }))).toEqual(["download"]);
	});

	it("M,M on a binary of equal sizes compares (adopt if identical)", () => {
		const w = new World().synced("a.png", "u0");
		w.localFile("a.png", "v2");
		w.editRemote("u0", "v3");
		expect(w.plan().ops).toEqual([
			{ kind: "download", path: "a.png", uuid: "u0", expectedSha: sha("v2"), compareOnly: true },
		]);
	});

	it("M,M on a binary of different sizes is a conflict", () => {
		const w = new World().synced("a.png", "u0");
		w.localFile("a.png", "v2");
		w.editRemote("u0", "longer");
		expect(kinds(w.plan())).toEqual(["conflict"]);
	});

	it("M,M on a .md over the size limit is suspended, not merged", () => {
		const w = new World().synced("a.md", "u0");
		w.maxFileSize = 4;
		w.localFile("a.md", "v2");
		w.editRemote("u0", "longer");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:too-large"]);
	});

	it("D,= retires u0 with reason d", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		expect(w.plan().ops).toEqual([{ kind: "retire", path: "a.md", uuid: "u0", reason: "d" }]);
	});

	it("D,M restores by downloading (edit wins over delete)", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.editRemote("u0", "v2");
		expect(w.plan().ops).toEqual([{ kind: "download", path: "a.md", uuid: "u0", expectedSha: null }]);
	});

	it("D,M with a new uuid at p also restores", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.moveRemote("u0", archived("a.md", "e", "u0"));
		w.remoteFile("u1", "a.md", "v2");
		expect(w.plan().ops).toEqual([{ kind: "download", path: "a.md", uuid: "u1", expectedSha: null }]);
	});

	it("D,D forgets the base row without waiting for a proof", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "forget", path: "a.md" }]);
		expect(r.pendingDeletes).toEqual({});
	});

	it("=,D* trashes locally only after the second proof (expected = base)", () => {
		const w = new World().synced("a.md", "u0");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		const first = w.plan();
		expect(first.ops).toEqual([]);
		expect(first.pendingDeletes).toEqual({ "a.md": { uuid: "u0", firstAt: NOW } });
		expect(first.needsConfirmationCycle).toBe(true);
		expect(reasons(first)).toEqual(["a.md:awaiting-delete-proof"]);
		expect(first.awaitsProof).toBe(true);
		w.meta.pendingDeletes = first.pendingDeletes;
		w.now += w.proofDelayMs + 1000;
		const second = w.plan();
		expect(second.ops).toEqual([{ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" }]);
		expect(second.pendingDeletes).toEqual({});
	});

	it.each(["__proto__", "constructor", "toString"])(
		"=,D* on a file named %s keeps its proof as a plain own entry",
		(name) => {
			const w = new World().synced(name, "u0");
			w.remoteFile("u0", name, "v1", { status: "TRASHED" });
			const first = w.plan();
			expect(first.ops).toEqual([]);
			expect(Object.keys(first.pendingDeletes)).toEqual([name]);
			expect(Object.getPrototypeOf(first.pendingDeletes)).toBe(Object.prototype);
			// Round-trips through the persisted meta (JSON) like the real store.
			w.meta.pendingDeletes = JSON.parse(JSON.stringify(first.pendingDeletes)) as Meta["pendingDeletes"];
			w.now += w.proofDelayMs + 1000;
			expect(w.plan().ops).toEqual([
				{ kind: "local-trash", path: name, expectedSha: sha("v1"), cause: "delete" },
			]);
		},
	);

	it("=,D* on a file named after an Object.prototype member needs its own first proof", () => {
		const w = new World().synced("constructor", "u0");
		w.remoteFile("u0", "constructor", "v1", { status: "TRASHED" });
		w.now += w.proofDelayMs + 1000;
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(r.pendingDeletes).toEqual({ constructor: { uuid: "u0", firstAt: w.now } });
	});

	it("M,D* re-uploads as a new file at p after proof", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2");
		w.remoteFile("u0", "a.md", "v1", { status: "DELETED" });
		expect(planAfterProof(w).ops).toEqual([{ kind: "upload", path: "a.md", expectedSha: sha("v2") }]);
	});

	it("reports the proof each op consumed, file- or folder-level; a withheld op's stays pending", () => {
		const w = new World().synced("a.md", "u0").synced("b.md", "u1").synced("d/c.md", "u2");
		w.localFile("b.md", "v2");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		w.remoteFile("u1", "b.md", "v1", { status: "DELETED" });
		const folder = w.folders.get("dir:d");
		if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW });
		const r = planAfterProof(w);
		const first = NOW;
		expect([...r.consumedProofs].map(([op, p]) => [op.kind, "path" in op ? op.path : null, p])).toEqual([
			["local-trash", "a.md", { key: "a.md", entry: { uuid: "u0", firstAt: first } }],
			["upload", "b.md", { key: "b.md", entry: { uuid: "u1", firstAt: first } }],
			["local-trash", "d/c.md", { key: "d/\u0000dir:d", entry: { uuid: "dir:d", firstAt: first, folder: true } }],
		]);
		expect(r.pendingDeletes).toEqual({});
		// Withheld by the guard: back in pendingDeletes, not reported as consumed.
		w.massDelete = { count: 1, percent: null };
		const held = w.plan();
		expect(kinds(held)).toEqual(["upload"]);
		expect([...held.consumedProofs.keys()].map((o) => ("path" in o ? o.path : null))).toEqual(["b.md"]);
		expect(Object.keys(held.pendingDeletes).sort()).toEqual(["a.md", "d/\u0000dir:d"]);
	});

	it("a proof put back after an abort proves nothing more: same uuid, gone, read directly, N after our write", () => {
		const setup = (): World => {
			const w = new World().synced("a.md", "u0");
			w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
			const proven = planAfterProof(w);
			expect(kinds(proven)).toEqual(["local-trash"]);
			// The trash aborted before any change: the executor put the consumed proof back.
			const [[, p] = []] = [...proven.consumedProofs];
			if (!p) throw new Error("no proof");
			w.meta.pendingDeletes = { [p.key]: p.entry };
			w.now += 5000;
			return w;
		};
		// Next cycle: still gone and read directly, acted on at once.
		expect(kinds(setup().plan())).toEqual(["local-trash"]);
		// Without the direct read of this cycle: nothing.
		const unread = setup();
		unread.directReads = new Set();
		expect(unread.plan().ops).toEqual([]);
		// Restored from the Internxt trash meanwhile: kept, the proof is dropped.
		const restored = setup();
		restored.remoteFile("u0", "a.md", "v1");
		const r = restored.plan();
		expect(r.ops).toEqual([]);
		expect(r.pendingDeletes).toEqual({});
		// Another file now at the path (another uuid, gone too): its own first proof, from zero.
		const other = setup();
		other.base.set("a.md", { ...(other.base.get("a.md") as BaseRow), uuid: "u9" });
		other.remoteFile("u9", "a.md", "v1", { status: "TRASHED" });
		const o = other.plan();
		expect(o.ops).toEqual([]);
		expect(o.pendingDeletes).toEqual({ "a.md": { uuid: "u9", firstAt: other.now } });
		// Our own write on the path less than N ago: waits.
		const written = setup();
		written.engineWrites.set("a.md", {
			prevBase: { fileId: null, sha256: "x" },
			written: { fileId: "fid:v1", sha256: sha("v1") },
			at: written.now - 1000,
		});
		expect(written.plan().ops).toEqual([]);
	});

	it("any L with R=T does nothing this cycle", () => {
		for (const edit of [false, true]) {
			const w = new World().synced("a.md", "u0");
			if (edit) w.localFile("a.md", "v2");
			w.remoteFile("tmp", tempName(OP, U0LONG, "a.md"), "v9");
			const r = w.plan();
			expect(r.ops).toEqual([]);
			expect(reasons(r)).toEqual(["a.md:transition"]);
			expect(r.needsConfirmationCycle).toBe(true);
			// Not a proof: the engine polls a transition at its fixed delay, not the proof delay (§9).
			expect(r.awaitsProof).toBe(false);
		}
	});
});

// ================================================================ D* evidence

describe("D* evidence", () => {
	const gone: [string, (w: World) => void][] = [
		["TRASHED", (w) => w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" })],
		["DELETED", (w) => w.remoteFile("u0", "a.md", "v1", { status: "DELETED" })],
		[
			"retired ~d~",
			(w) => {
				w.moveRemote("u0", archived("a.md", "d", "u0"));
			},
		],
		[
			"retired ~e~ > 24 h, no temporary",
			(w) => {
				w.moveRemote("u0", archived("a.md", "e", "u0"), { updatedAt: "2026-09-29T00:00:00.000Z" });
			},
		],
		[
			"moved out of the root",
			(w) => {
				w.folders.set("foreign", {
					parentUuid: null,
					name: "x",
					status: "EXISTS",
					updatedAt: RMTIME,
					unconfirmed: false,
				});
				const row = w.remote.get("u0");
				if (row) row.meta = { ...row.meta, folderUuid: "foreign" };
			},
		],
		[
			"ancestor folder trashed (children stay EXISTS, V2)",
			(w) => {
				const folder = w.folders.get("dir:d");
				if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW }); // a trash bumps updatedAt (V2)
			},
		],
		["ancestor folder unknown", (w) => w.folders.delete("dir:d")],
	];
	for (const [label, make] of gone) {
		it(`${label} is a deletion candidate, confirmed by a second read`, () => {
			const w = new World().synced("d/a.md", "u0");
			if (label !== "ancestor folder trashed (children stay EXISTS, V2)" && label !== "ancestor folder unknown") {
				// move the file to the root level for the simple cases
				w.base.clear();
				w.local.clear();
				w.remote.clear();
				w.synced("a.md", "u0");
			}
			make(w);
			const path = w.base.has("a.md") ? "a.md" : "d/a.md";
			expect(w.plan().ops).toEqual([]);
			// The folder gone remotely goes too once emptied (§2 "Dossiers vides").
			const folder: PlanOp[] = path === "d/a.md" ? [{ kind: "remove-folder", side: "local", path: "d" }] : [];
			expect(planAfterProof(w).ops).toEqual([
				{ kind: "local-trash", path, expectedSha: sha("v1"), cause: "delete" },
				...folder,
			]);
		});
	}

	it("a trashed folder carries one proof for its whole subtree, read with getFolder", () => {
		const w = new World().synced("d/a.md", "u0").synced("d/e/b.md", "u1").synced("c.md", "u2");
		const folder = w.folders.get("dir:d");
		if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW }); // a trash bumps updatedAt (V2)
		const first = w.plan();
		expect(first.ops).toEqual([]);
		// One folder-level proof keyed "<folder>/", none per file: the files stay EXISTS (V2).
		expect(first.pendingDeletes).toEqual({ "d/\u0000dir:d": { uuid: "dir:d", firstAt: NOW, folder: true } });
		expect(reasons(first)).toEqual(["d/a.md:awaiting-delete-proof", "d/e/b.md:awaiting-delete-proof"]);
		w.meta.pendingDeletes = first.pendingDeletes;
		w.now += w.proofDelayMs + 1000;
		// Without the direct read of the folder, nothing.
		w.directReads = new Set(["u0", "u1"]);
		expect(w.plan().ops).toEqual([]);
		w.directReads = new Set(["dir:d"]);
		const second = w.plan();
		expect(second.ops).toEqual([
			{ kind: "local-trash", path: "d/a.md", expectedSha: sha("v1"), cause: "delete" },
			{ kind: "local-trash", path: "d/e/b.md", expectedSha: sha("v1"), cause: "delete" },
			{ kind: "remove-folder", side: "local", path: "d/e" },
			{ kind: "remove-folder", side: "local", path: "d" },
		]);
		expect(second.pendingDeletes).toEqual({});
	});

	it("a folder moved out of the root is proven at the folder that left", () => {
		const w = new World().synced("d/e/a.md", "u0");
		w.folders.set("foreign", {
			parentUuid: null,
			name: "x",
			status: "EXISTS",
			updatedAt: RMTIME,
			unconfirmed: false,
		});
		const d = w.folders.get("dir:d");
		if (d) d.parentUuid = "elsewhere";
		expect(w.plan().pendingDeletes).toEqual({ "d/\u0000dir:d": { uuid: "dir:d", firstAt: NOW, folder: true } });
	});

	it("a file that landed in a folder after its trash (upload during the trash) is sent again, not trashed", () => {
		const trashedAt = (at: string) => {
			const w = new World().synced("d/a.md", "u0");
			const folder = w.folders.get("dir:d");
			if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: at });
			return planAfterProof(w).ops;
		};
		const upload: PlanOp = { kind: "upload", path: "d/a.md", expectedSha: sha("v1") };
		// The file's updatedAt is RMTIME: after the trash, or within the 10 s instance skew of it.
		expect(trashedAt("2026-08-31T23:59:00.000Z")).toEqual([upload]);
		expect(trashedAt("2026-09-01T00:00:10.000Z")).toEqual([upload]);
		expect(trashedAt("2026-09-01T00:00:11.000Z")).toEqual([
			{ kind: "local-trash", path: "d/a.md", expectedSha: sha("v1"), cause: "delete" },
			{ kind: "remove-folder", side: "local", path: "d" },
		]);
	});

	it("a folder moved into a folder trashed meanwhile keeps its subtree: the move's updatedAt counts (V2)", () => {
		const moved = (at: string): PlanOp | undefined => {
			const w = new World().synced("g/d/a.md", "u0");
			const g = w.folders.get("dir:g");
			if (g) Object.assign(g, { status: "TRASHED", updatedAt: "2026-10-01T11:00:00.000Z" });
			// A folder move keeps its children's updatedAt: only the moved folder's own is fresh.
			const d = w.folders.get("dir:g/d");
			if (d) d.updatedAt = at;
			return planAfterProof(w).ops[0];
		};
		expect(moved("2026-10-01T11:00:01.000Z")).toEqual({ kind: "upload", path: "g/d/a.md", expectedSha: sha("v1") });
		expect(moved(RMTIME)).toEqual({
			kind: "local-trash",
			path: "g/d/a.md",
			expectedSha: sha("v1"),
			cause: "delete",
		});
	});

	it("a folder proof keeps waiting the proof delay after our last write on each file", () => {
		const w = new World().synced("d/a.md", "u0").synced("d/b.md", "u1");
		const folder = w.folders.get("dir:d");
		if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW }); // a trash bumps updatedAt (V2)
		w.meta.pendingDeletes = w.plan().pendingDeletes;
		w.now += w.proofDelayMs + 1000;
		w.engineWrites.set("d/b.md", {
			prevBase: { fileId: null, sha256: sha("v0") },
			written: { fileId: "fid:v1", sha256: sha("v1") },
			at: w.now - 1000,
		});
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "local-trash", path: "d/a.md", expectedSha: sha("v1"), cause: "delete" }]);
		expect(r.pendingDeletes).toEqual({ "d/\u0000dir:d": { uuid: "dir:d", firstAt: NOW, folder: true } });
	});

	it("a recent ~e~ retirement is never a proof (T)", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", archived("a.md", "e", "u0"), { updatedAt: "2026-10-01T11:00:00.000Z" });
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:transition"]);
		expect(r.pendingDeletes).toEqual({});
	});

	it("an old ~e~ retirement with a live temporary stays in transition", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", archived("a.md", "e", "u0"), { updatedAt: "2026-09-01T00:00:00.000Z" });
		w.remoteFile("tmp", tempName(OP, U0LONG, "a.md"), "v2");
		expect(reasons(w.plan())).toEqual(["a.md:transition"]);
	});

	it("without a server clock a ~e~ retirement first read < 24 h ago stays in transition", () => {
		const w = new World().synced("a.md", "u0");
		w.serverNow = null;
		// updatedAt is old but means nothing without a server clock: the device time of the first read counts.
		w.moveRemote("u0", archived("a.md", "e", "u0"), {
			updatedAt: "2026-01-01T00:00:00.000Z",
			firstSeenAt: NOW - TRANSITION_MS + 60_000,
		});
		expect(reasons(w.plan())).toEqual(["a.md:transition"]);
	});

	it("without a server clock a ~e~ retirement first read ≥ 24 h ago becomes D* (two reads still required)", () => {
		const w = new World().synced("a.md", "u0");
		w.serverNow = null;
		w.moveRemote("u0", archived("a.md", "e", "u0"), {
			updatedAt: "2026-10-01T11:59:00.000Z",
			firstSeenAt: NOW - TRANSITION_MS,
		});
		expect(reasons(w.plan())).toEqual(["a.md:awaiting-delete-proof"]);
		expect(planAfterProof(w).ops).toEqual([
			{ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" },
		]);
	});

	it("absence from the snapshot is not a proof: unknown or unconfirmed u0 waits", () => {
		const w = new World().synced("a.md", "u0");
		w.remote.delete("u0");
		expect(w.plan().ops).toEqual([]);
		expect(reasons(w.plan())).toEqual(["a.md:unconfirmed"]);
		const w2 = new World().synced("a.md", "u0");
		w2.remoteFile("u0", "a.md", "v1", { unconfirmed: true });
		expect(w2.plan().ops).toEqual([]);
		expect(reasons(w2.plan())).toEqual(["a.md:unconfirmed"]);
	});

	it("an unconfirmed folder in the chain waits too", () => {
		const w = new World().synced("d/a.md", "u0");
		const folder = w.folders.get("dir:d");
		if (folder) folder.unconfirmed = true;
		w.local.delete("d/a.md");
		expect(w.plan().ops).toEqual([]);
	});

	it("the second read must be ≥ the proof delay after the first", () => {
		const w = new World().synced("a.md", "u0");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		const firstAt = NOW - w.proofDelayMs + 1000;
		w.meta.pendingDeletes = { "a.md": { uuid: "u0", firstAt } };
		w.directReads = new Set(["u0"]);
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(r.pendingDeletes).toEqual({ "a.md": { uuid: "u0", firstAt } });
	});

	it("a matured proof is not confirmed unless its uuid was read directly this cycle", () => {
		const w = new World().synced("a.md", "u0");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		// Matured between the engine's reread (which skipped it) and the plan's `now`.
		w.meta.pendingDeletes = { "a.md": { uuid: "u0", firstAt: NOW - 60_000 } };
		w.directReads = new Set();
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:awaiting-delete-proof"]);
		expect(r.pendingDeletes).toEqual({ "a.md": { uuid: "u0", firstAt: NOW - 60_000 } });
		w.directReads = new Set(["u0"]);
		expect(w.plan().ops).toEqual([{ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" }]);
	});

	it("a pending delete for another uuid restarts the clock", () => {
		const w = new World().synced("a.md", "u0");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		w.meta.pendingDeletes = { "a.md": { uuid: "older", firstAt: NOW - 600_000 } };
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(r.pendingDeletes).toEqual({ "a.md": { uuid: "u0", firstAt: NOW } });
	});

	it("the second read must be ≥ the proof delay after our last write on p", () => {
		const w = new World().synced("a.md", "u0");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		w.meta.pendingDeletes = { "a.md": { uuid: "u0", firstAt: NOW - 600_000 } };
		const write = (at: number): void => {
			w.engineWrites.set("a.md", {
				prevBase: { fileId: null, sha256: "x" },
				written: { fileId: "fid:v1", sha256: sha("v1") },
				at,
			});
		};
		write(NOW - w.proofDelayMs + 1000);
		expect(w.plan().ops).toEqual([]);
		write(NOW - w.proofDelayMs);
		expect(kinds(w.plan())).toEqual(["local-trash"]);
	});

	it("a pending delete whose evidence vanished is dropped", () => {
		const w = new World().synced("a.md", "u0");
		w.meta.pendingDeletes = { "a.md": { uuid: "u0", firstAt: NOW - 600_000 } };
		expect(w.plan().pendingDeletes).toEqual({});
	});

	it("a pending delete is kept while its path is quiet", () => {
		const w = new World().synced("a.md", "u0");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		w.localFile("a.md", "v1", { sha256: undefined, quiet: true });
		w.meta.pendingDeletes = { "a.md": { uuid: "u0", firstAt: NOW - 10_000 } };
		expect(w.plan().pendingDeletes).toEqual({ "a.md": { uuid: "u0", firstAt: NOW - 10_000 } });
	});
});

// ================================================================ proof delay setting

describe("D* proof delay (setting)", () => {
	/** A trashed synced file whose first proof was recorded at NOW; plans `after` ms later with a direct read. */
	function fileAfter(delayMs: number | null, after: number): PlanResult {
		const w = new World().synced("a.md", "u0");
		if (delayMs !== null) w.proofDelayMs = delayMs;
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		w.meta.pendingDeletes = w.plan().pendingDeletes;
		w.now += after;
		w.directReads = new Set(["u0"]);
		return w.plan();
	}

	/** Same with a trashed folder `d` (folder-level proof, read with getFolder). */
	function folderAfter(delayMs: number, after: number): PlanResult {
		const w = new World().synced("d/a.md", "u0");
		w.proofDelayMs = delayMs;
		const folder = w.folders.get("dir:d");
		if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW });
		w.meta.pendingDeletes = w.plan().pendingDeletes;
		w.now += after;
		w.directReads = new Set(["dir:d"]);
		return w.plan();
	}

	it("defaults to 15 s: not mature at 14 s, mature at 15 s", () => {
		expect(DEFAULT_PROOF_DELAY_MS).toBe(15_000);
		expect(new World().proofDelayMs).toBe(15_000);
		const early = fileAfter(null, 14_000);
		expect(early.ops).toEqual([]);
		expect(reasons(early)).toEqual(["a.md:awaiting-delete-proof"]);
		expect(early.pendingDeletes).toEqual({ "a.md": { uuid: "u0", firstAt: NOW } });
		expect(fileAfter(null, 15_000).ops).toEqual([
			{ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" },
		]);
	});

	it("respects a custom delay (60 s)", () => {
		expect(fileAfter(60_000, 15_000).ops).toEqual([]);
		expect(fileAfter(60_000, 59_999).ops).toEqual([]);
		expect(kinds(fileAfter(60_000, 60_000))).toEqual(["local-trash"]);
	});

	it("respects a custom delay for the last-write rule", () => {
		const w = new World().synced("a.md", "u0");
		w.proofDelayMs = 60_000;
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		w.meta.pendingDeletes = { "a.md": { uuid: "u0", firstAt: NOW - 600_000 } };
		w.directReads = new Set(["u0"]);
		w.engineWrites.set("a.md", {
			prevBase: { fileId: null, sha256: "x" },
			written: { fileId: "fid:v1", sha256: sha("v1") },
			at: NOW - 30_000,
		});
		// Mature under the 15 s default, not under 60 s.
		expect(w.plan().ops).toEqual([]);
		w.proofDelayMs = DEFAULT_PROOF_DELAY_MS;
		expect(kinds(w.plan())).toEqual(["local-trash"]);
	});

	it("respects a custom delay for a folder-level proof and the folder removal", () => {
		expect(folderAfter(30_000, 29_999).ops).toEqual([]);
		expect(folderAfter(30_000, 30_000).ops).toEqual([
			{ kind: "local-trash", path: "d/a.md", expectedSha: sha("v1"), cause: "delete" },
			{ kind: "remove-folder", side: "local", path: "d" },
		]);
	});

	it("still needs the direct read once mature", () => {
		const w = new World().synced("a.md", "u0");
		w.remoteFile("u0", "a.md", "v1", { status: "TRASHED" });
		w.meta.pendingDeletes = w.plan().pendingDeletes;
		w.now += 600_000;
		w.directReads = new Set();
		expect(w.plan().ops).toEqual([]);
	});
});

// ================================================================ suspended rows

describe("suspended rows (S)", () => {
	it("u0 renamed to a path excluded here: nothing, never a D", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "private/a.md");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:suspended"]);
	});

	it("u0 renamed to an excluded path while edited locally: re-upload at p", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "private/a.md");
		w.localFile("a.md", "v2");
		expect(w.plan().ops).toEqual([{ kind: "upload", path: "a.md", expectedSha: sha("v2") }]);
	});

	it("a local deletion of a suspended row is never propagated", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "private/a.md");
		w.local.delete("a.md");
		expect(w.plan().ops).toEqual([]);
	});

	it("an occupant too large for this device suspends the row", () => {
		const w = new World().synced("a.bin", "u0");
		w.maxFileSize = 10;
		w.remoteFile("u0", "a.bin", "v1", { size: 50 });
		w.local.delete("a.bin");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.bin:too-large"]);
	});

	it("a local file too large is not uploaded", () => {
		const w = new World();
		w.maxFileSize = 3;
		w.localFile("big.bin", "12345");
		expect(reasons(w.plan())).toEqual(["big.bin:too-large"]);
		expect(w.plan().ops).toEqual([]);
	});

	it("a remote file too large is not downloaded", () => {
		const w = new World();
		w.maxFileSize = 3;
		w.remoteFile("u1", "big.bin", "12345");
		expect(w.plan().ops).toEqual([]);
	});

	describe("upload limit below the download limit (a phone, §7)", () => {
		/** A device that downloads up to 10 bytes but uploads only up to 4. */
		const phone = (): World => {
			const w = new World();
			w.maxUploadSize = 4;
			w.maxDownloadSize = 10;
			return w;
		};

		it("a remote file within the download limit is downloaded even above the upload limit", () => {
			const w = phone();
			w.remoteFile("u1", "big.bin", "1234567");
			expect(w.plan().ops).toEqual([{ kind: "download", path: "big.bin", uuid: "u1", expectedSha: null }]);
		});

		it("a new local file above the upload limit is kept and reported, never uploaded, even unhashed", () => {
			const w = phone();
			w.localFile("big.bin", "1234567", { sha256: undefined });
			const r = w.plan();
			expect(r.ops).toEqual([]);
			expect(reasons(r)).toEqual(["big.bin:too-large-upload"]);
			expect(r.needsConfirmationCycle).toBe(false);
		});

		it("N,N above the upload limit: no conflict copy nor compare (both would send it)", () => {
			for (const theirs of ["1234567", "12345678"]) {
				const w = phone();
				w.localFile("big.bin", "7654321");
				w.remoteFile("u1", "big.bin", theirs);
				const r = w.plan();
				expect(r.ops).toEqual([]);
				expect(reasons(r)).toEqual(["big.bin:too-large-upload"]);
			}
		});

		it("=,M above the upload limit downloads; =,= does nothing", () => {
			const w = phone().synced("big.bin", "u0", "1234567");
			expect(w.plan().ops).toEqual([]);
			w.editRemote("u0", "7654321");
			expect(w.plan().ops).toEqual([
				{ kind: "download", path: "big.bin", uuid: "u0", expectedSha: sha("1234567") },
			]);
		});

		it("M,= above the upload limit keeps the local edit and reports it: no new version", () => {
			const w = phone().synced("big.bin", "u0", "1234567");
			w.localFile("big.bin", "7654321");
			const r = w.plan();
			expect(r.ops).toEqual([]);
			expect(reasons(r)).toEqual(["big.bin:too-large-upload"]);
		});

		it("M,M above the upload limit never overwrites the local edit: no merge, compare or conflict", () => {
			for (const theirs of ["abcdefg", "abcdefgh"]) {
				const w = phone().synced("big.bin", "u0", "1234567");
				w.localFile("big.bin", "7654321");
				w.editRemote("u0", theirs);
				const r = w.plan();
				expect(r.ops).toEqual([]);
				expect(reasons(r)).toEqual(["big.bin:too-large-upload"]);
			}
		});

		it("M,D* above the upload limit keeps the file, never trashed nor re-uploaded", () => {
			const w = phone().synced("big.bin", "u0", "1234567");
			w.localFile("big.bin", "7654321");
			w.remoteFile("u0", "big.bin", "1234567", { status: "DELETED" });
			const r = planAfterProof(w);
			expect(r.ops).toEqual([]);
			expect(reasons(r)).toEqual(["big.bin:too-large-upload"]);
		});

		it("=,D* above the upload limit still trashes locally after proof (its bytes live in u0)", () => {
			const w = phone().synced("big.bin", "u0", "1234567");
			w.remoteFile("u0", "big.bin", "1234567", { status: "DELETED" });
			expect(kinds(planAfterProof(w))).toEqual(["local-trash"]);
		});

		it("D,= above the upload limit retires u0 (no upload needed)", () => {
			const w = phone().synced("big.bin", "u0", "1234567");
			w.local.delete("big.bin");
			expect(kinds(w.plan())).toEqual(["retire"]);
		});

		it("a remote rename onto an occupied path while edited above the upload limit: kept, not re-uploaded", () => {
			const w = phone().synced("big.bin", "u0", "1234567");
			w.localFile("big.bin", "7654321");
			w.localFile("other.bin", "x");
			w.moveRemote("u0", "other.bin", { observations: 2 });
			expect(reasons(w.plan())).toContain("big.bin:too-large-upload");
			expect(w.plan().ops.filter((o) => "path" in o && o.path === "big.bin")).toEqual([]);
		});

		it("a local file above both limits is too large (not even read)", () => {
			const w = phone();
			w.localFile("huge.bin", "12345678901", { sha256: undefined });
			expect(reasons(w.plan())).toEqual(["huge.bin:too-large"]);
		});

		it("a note's limit is the smaller one when maxNoteSize is absent", () => {
			const w = phone();
			w.remoteFile("u1", "n.md", "1234567");
			expect(w.plan().ops).toEqual([]);
			expect(reasons(w.plan())).toEqual(["n.md:too-large"]);
		});
	});

	describe("large files (§7): one body below 100 MiB, multipart from 100 MiB when the file streams", () => {
		const MiB = 1024 * 1024;
		/** The plugin's chunked mobile profile with a 1 GiB setting (src/plugin/platform-info.ts). */
		const chunkedPhone = (): World => {
			const w = new World();
			w.maxUploadSize = 1024 * MiB;
			w.maxDownloadSize = 1024 * MiB;
			w.deviceExtra = { mobile: true, maxSinglePartUpload: 20 * MiB, chunkAbove: 4 * MiB, maxNoteSize: 20 * MiB };
			return w;
		};
		const newLocal = (w: World, path: string, size: number): PlanResult => {
			w.localFile(path, `${path}:${size}`, { size });
			return w.plan();
		};

		it("a phone uploads up to 20 MiB and from 100 MiB; in between it keeps the file and reports it", () => {
			for (const [size, up] of [
				[20 * MiB, true],
				[20 * MiB + 1, false],
				[50 * MiB, false],
				[100 * MiB - 1, false],
				[100 * MiB, true],
				[150 * MiB, true],
				[1024 * MiB, true],
			] as const) {
				const r = newLocal(chunkedPhone(), "big.bin", size);
				expect(kinds(r), String(size)).toEqual(up ? ["upload"] : []);
				expect(reasons(r), String(size)).toEqual(up ? [] : ["big.bin:too-large-upload"]);
			}
			expect(reasons(newLocal(chunkedPhone(), "big.bin", 1024 * MiB + 1))).toEqual(["big.bin:too-large"]);
		});

		it("a phone downloads a 150 MiB file; a 150 MiB note is too large either way", () => {
			const w = chunkedPhone();
			w.remoteFile("u1", "v.bin", "x", { size: 150 * MiB });
			expect(kinds(w.plan())).toEqual(["download"]);
			expect(reasons(newLocal(chunkedPhone(), "n.md", 150 * MiB))).toEqual(["n.md:too-large"]);
		});

		it("from 100 MiB, a file that does not stream is never uploaded (multipart reads it in parts)", () => {
			const w = chunkedPhone();
			w.deviceExtra = { ...w.deviceExtra, chunkAbove: undefined };
			const r = newLocal(w, "big.bin", 150 * MiB);
			expect(kinds(r)).toEqual([]);
			expect(reasons(r)).toEqual(["big.bin:too-large-upload"]);
		});

		it("a desktop with the large-file paths uploads 150 MiB; without them it stops at 100 MiB − 1", () => {
			const desk = (): World => {
				const w = new World();
				w.maxFileSize = 1024 * MiB;
				w.deviceExtra = { chunkAbove: 100 * MiB - 1, maxNoteSize: 100 * MiB - 1 };
				return w;
			};
			expect(kinds(newLocal(desk(), "big.bin", 50 * MiB))).toEqual(["upload"]);
			expect(kinds(newLocal(desk(), "big.bin", 150 * MiB))).toEqual(["upload"]);
			const plain = new World();
			plain.maxFileSize = 100 * MiB - 1;
			expect(reasons(newLocal(plain, "big.bin", 150 * MiB))).toEqual(["big.bin:too-large"]);
		});
	});

	it("u0 moved to .obsidx/ under a non-archive name is suspended", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", ".obsidx/stray.md");
		expect(reasons(w.plan())).toEqual(["a.md:suspended"]);
		w.local.delete("a.md");
		expect(w.plan().ops).toEqual([]);
	});

	it("u0 moved to .obsidx/ under a non-archive name while edited locally: re-upload at p", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", ".obsidx/stray.md");
		w.localFile("a.md", "v2");
		expect(w.plan().ops).toEqual([{ kind: "upload", path: "a.md", expectedSha: sha("v2") }]);
	});

	it("u0 renamed to a temporary name is suspended, never deleted; a local edit is re-uploaded", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", tempName(OP, null, "b.md"));
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:suspended"]);
		w.local.delete("a.md");
		expect(w.plan().ops).toEqual([]);
		w.localFile("a.md", "v2");
		expect(w.plan().ops).toEqual([{ kind: "upload", path: "a.md", expectedSha: sha("v2") }]);
	});

	it("a remote name forbidden on this platform is not downloaded", () => {
		const w = new World();
		w.platform = "windows";
		w.remoteFile("u1", "what?.md", "x");
		w.remoteFile("u2", "con.md", "y");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["con.md:forbidden-name", "what?.md:forbidden-name"]);
	});

	it("a remote name allowed on this platform is downloaded", () => {
		const w = new World();
		w.platform = "linux";
		w.remoteFile("u1", "what?.md", "x");
		expect(kinds(w.plan())).toEqual(["download"]);
	});

	it("a remote rename to a name forbidden here suspends the row; a local edit is re-uploaded", () => {
		const w = new World().synced("a.md", "u0");
		w.platform = "macos";
		w.moveRemote("u0", "a:b.md");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:forbidden-name", "a:b.md:forbidden-name"]);
		w.local.delete("a.md");
		expect(w.plan().ops).toEqual([]);
		w.localFile("a.md", "v2");
		expect(w.plan().ops).toEqual([{ kind: "upload", path: "a.md", expectedSha: sha("v2") }]);
	});
});

// ================================================================ scope

describe("scope and exclusion symmetry", () => {
	it("an excluded remote file is not downloaded, an excluded local file not uploaded", () => {
		const w = new World();
		w.remoteFile("u1", "private/r.md", "x");
		w.localFile("private/l.md", "y");
		w.localFile(".obsidian/app.json", "{}");
		w.remoteFile("u2", ".obsidian/app.json", "{}!");
		expect(w.plan().ops).toEqual([]);
	});

	it("always-excluded paths stay excluded even if inScope says yes", () => {
		const w = new World();
		w.inScope = () => true;
		w.localFile(".obsidian/workspace.json", "{}");
		w.localFile(".trash/old.md", "x");
		w.localFile("a.md.obsidx-tmp-xyz", "x");
		w.localFile(".DS_Store", "x");
		w.remoteFile("u1", ".obsidian/workspace-mobile.json", "{}");
		w.remoteFile("u2", ".obsidian/plugins/obsidx/data.json", "{}");
		expect(w.plan().ops).toEqual([]);
	});

	it(".obsidian is synced when the setting is on", () => {
		const w = new World();
		w.inScope = makeInScope({
			configDir: ".obsidian",
			config: { ...CONFIG_SYNC_NONE, settings: true },
			exclude: [],
		});
		w.localFile(".obsidian/app.json", "{}");
		expect(kinds(w.plan())).toEqual(["upload"]);
	});

	it("a base row leaving the scope is forgotten, never deleted", () => {
		const w = new World().synced("notes/a.md", "u0");
		w.inScope = makeInScope({ configDir: ".obsidian", config: CONFIG_SYNC_NONE, exclude: ["notes"] });
		w.local.delete("notes/a.md");
		expect(w.plan().ops).toEqual([{ kind: "forget", path: "notes/a.md" }]);
	});

	it("a local file excluded in another case than its base is forgotten, never retired", () => {
		const w = new World();
		w.caseSensitive = false;
		w.platform = "windows";
		w.remoteFile("u0", "Private/a.md", "v1");
		w.baseRow("Private/a.md", "u0", "v1");
		w.localFile("private/a.md", "v1");
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "forget", path: "Private/a.md" }]);
		expect(r.notices).toEqual([]);
	});

	it("a remote file excluded in another case than the local one is not downloaded over it", () => {
		const w = new World();
		w.caseSensitive = false;
		w.platform = "windows";
		w.remoteFile("u0", "Private/a.md", "remote");
		w.localFile("private/a.md", "local");
		expect(w.plan().ops).toEqual([]);
	});

	it("custom exclusions ignore case on every device", () => {
		const w = new World();
		w.inScope = makeInScope({ configDir: ".obsidian", config: CONFIG_SYNC_NONE, exclude: ["Private/**/*.LOG"] });
		w.remoteFile("u1", "PRIVATE/x/a.log", "x");
		w.localFile("private/b.Log", "y");
		expect(w.plan().ops).toEqual([]);
	});

	it("the remote .obsidx/ folder is never a user path", () => {
		const w = new World();
		w.remoteFile("vault-json", ".obsidx/vault.json", "{}");
		w.remoteFile("arch", archived("old.md", "d", "zz"), "x");
		expect(w.plan().ops).toEqual([]);
	});
});

// ================================================================ hostile remote names

describe("hostile remote names", () => {
	const devices: { platform: Platform; caseSensitive: boolean }[] = [
		{ platform: "linux", caseSensitive: true },
		{ platform: "macos", caseSensitive: false },
		{ platform: "ios", caseSensitive: false },
		{ platform: "android", caseSensitive: false },
		{ platform: "windows", caseSensitive: false },
	];

	/** A remote folder holding the raw `name` (never split on "/"), under the folder `parent`. */
	const rawFolder = (w: World, uuid: string, parent: string, name: string): string => {
		w.folders.set(uuid, { parentUuid: parent, name, status: "EXISTS", updatedAt: RMTIME, unconfirmed: false });
		return uuid;
	};
	/** A remote file with the raw `plainName` and `type` in the folder `folderUuid`. */
	const rawFile = (w: World, uuid: string, folderUuid: string, plainName: string, type = "md"): void => {
		const row = w.remoteFile(uuid, "placeholder.md", uuid);
		row.meta = { ...row.meta, plainName, type, folderUuid };
	};
	/** Paths every op of `r` would write or move to locally. */
	const localTargets = (r: PlanResult): string[] =>
		r.ops.flatMap((o) => {
			if (o.kind === "download") return [o.path];
			if (o.kind === "local-move" || (o.kind === "case-rename" && o.side === "local")) return [o.toPath];
			return [];
		});

	it.each(devices)("never downloads outside the vault ($platform)", ({ platform, caseSensitive }) => {
		const w = new World();
		w.platform = platform;
		w.caseSensitive = caseSensitive;
		rawFile(w, "f1", rawFolder(w, "d1", ROOT, ".."), "evil");
		rawFile(w, "f2", rawFolder(w, "d3", rawFolder(w, "d2", ROOT, "a"), ".."), "../escaped");
		rawFile(w, "f3", rawFolder(w, "d4", ROOT, "x/../../.."), "evil");
		rawFile(w, "f4", rawFolder(w, "d5", ROOT, "/etc"), "cron", "d");
		rawFile(w, "f5", rawFolder(w, "d6", ROOT, ""), "alias");
		rawFile(w, "f6", rawFolder(w, "d7", ROOT, "."), "dot");
		rawFile(w, "f7", ROOT, "..", "");
		rawFile(w, "f8", ROOT, "", "");
		rawFile(w, "f9", ROOT, "a\u0000b");
		rawFile(w, "f10", ROOT, "f\u202edm.exe");
		rawFile(w, "f11", ROOT, "..\\evil");
		rawFile(w, "f12", ROOT, "x".repeat(300));
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(r.notices).toHaveLength(12);
		expect(r.notices.every((n) => n.reason === "forbidden-name")).toBe(true);
	});

	it.each(devices)("a remote rename out of the vault suspends the row ($platform)", ({ platform, caseSensitive }) => {
		const w = new World().synced("a.md", "u0");
		w.platform = platform;
		w.caseSensitive = caseSensitive;
		const row = w.remote.get("u0");
		if (!row) throw new Error("u0");
		row.meta = { ...row.meta, folderUuid: rawFolder(w, "d1", ROOT, "..") };
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toContain("a.md:forbidden-name");
	});

	it.each(devices)(
		"case variants of the config, .obsidx and .trash folders stay excluded ($platform)",
		({ platform, caseSensitive }) => {
			const w = new World();
			w.platform = platform;
			w.caseSensitive = caseSensitive;
			w.remoteFile("p1", ".OBSIDIAN/plugins/evil/main.js", "code");
			w.remoteFile("p2", ".Obsidian/community-plugins.json", '["evil"]');
			w.remoteFile("p3", ".obsidian/PLUGINS/evil/main.js", "code");
			w.remoteFile("p4", ".OBSIDIAN/plugins/obsidx/data.json", "{}");
			w.remoteFile("p5", ".Obsidx/vault.json", "{}");
			w.remoteFile("p6", ".TRASH/x.md", "x");
			w.remoteFile("p7", "OBSIDI~1/plugins/evil/main.js", "code");
			const r = w.plan();
			expect(localTargets(r).filter((p) => !p.startsWith("OBSIDI~1/"))).toEqual([]);
			// The 8.3 alias of .obsidian is only one on Windows, where it is refused.
			expect(reasons(r).filter((n) => n.startsWith("OBSIDI~1/"))).toEqual(
				platform === "windows" ? ["OBSIDI~1/plugins/evil/main.js:forbidden-name"] : [],
			);
		},
	);

	it.each(devices)(
		"names that alias the config, .obsidx or .trash folders on HFS+ or by case folding stay excluded ($platform)",
		({ platform, caseSensitive }) => {
			const w = new World();
			w.platform = platform;
			w.caseSensitive = caseSensitive;
			w.remoteFile("p1", ".obs\u200cidian/plugins/evil/main.js", "code");
			w.remoteFile("p2", ".obs\u200didian/community-plugins.json", '["evil"]');
			w.remoteFile("p3", ".obs\u206aidian/plugins/evil/main.js", "code");
			w.remoteFile("p4", ".obs\u200cidx/vault.json", "{}");
			w.remoteFile("p5", ".tr\ufeffash/x.md", "x");
			w.remoteFile("p6", ".ob\u017fidian/plugins/evil/main.js", "code");
			w.remoteFile("p7", ".obs\u0131dian/plugins/evil/main.js", "code");
			// Out of scope (scopeKey, §8) before any name check: nothing planned, nothing reported.
			expect(w.plan().ops).toEqual([]);
		},
	);

	it("plugin code is downloaded only when the plugins box is checked", () => {
		const w = new World();
		w.caseSensitive = false;
		w.platform = "macos";
		w.inScope = makeInScope({
			configDir: ".obsidian",
			config: { ...CONFIG_SYNC_NONE, plugins: true },
			exclude: [],
		});
		w.remoteFile("p1", ".obsidian/plugins/dv/main.js", "code");
		w.remoteFile("p2", ".obsidian/plugins/obsidx/DATA.json", "{}");
		expect(localTargets(w.plan())).toEqual([".obsidian/plugins/dv/main.js"]);
	});
});

// ================================================================ transition

describe("in transition", () => {
	it("a live temporary aiming at a path without base blocks it", () => {
		const w = new World();
		w.localFile("a.md", "mine");
		w.remoteFile("tmp", tempName(OP, null, "a.md"), "theirs");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:transition"]);
	});

	it("a temporary in a subfolder aims at that subfolder", () => {
		const w = new World().synced("d/a.md", "u0");
		w.localFile("d/a.md", "v2");
		w.remoteFile("tmp", tempName(OP, U0LONG, "a.md"), "x"); // root, not d/
		expect(kinds(w.plan())).toEqual(["new-version"]);
		w.moveRemote("tmp", `d/${tempName(OP, U0LONG, "a.md")}`);
		expect(kinds(w.plan())).toEqual([]);
	});

	it("a started journal op blocks the paths it touches", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2");
		w.journal.push({
			opId: OP,
			op: { kind: "conflict", path: "x.md", conflictPath: "a.md", theirsUuid: "u9", oursSha: "s" },
			phase: "started",
			createdAt: NOW - 1000,
		});
		expect(reasons(w.plan())).toEqual(["a.md:transition"]);
	});

	it("planned and done journal ops do not block", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2");
		w.journal.push({
			opId: OP,
			op: { kind: "upload", path: "a.md", expectedSha: "s" },
			phase: "planned",
			createdAt: NOW - 1000,
		});
		expect(kinds(w.plan())).toEqual(["new-version"]);
	});
});

// ================================================================ quiet, unhashed

describe("local scan states", () => {
	it("a quiet path is deferred and a confirmation cycle requested", () => {
		const w = new World();
		w.localFile("a.md", "typing", { quiet: true });
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:quiet"]);
		expect(r.needsConfirmationCycle).toBe(true);
		expect(r.awaitsProof).toBe(false);
	});

	it("a changed stat without hash is reported, never guessed", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2", { sha256: undefined, mtime: 2000 });
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:unhashed"]);
	});

	it("verifyOnce forces a hash even with an equal stat", () => {
		const w = new World().synced("a.md", "u0");
		const row = w.base.get("a.md");
		if (row) row.verifyOnce = true;
		expect(reasons(w.plan())).toEqual(["a.md:unhashed"]);
	});
});

// ================================================================ engineWrites

describe("engineWrites safety net", () => {
	const ew = (): EngineWrite => ({
		prevBase: { fileId: "fid:v0", sha256: sha("v0") },
		written: { fileId: "fid:v1", sha256: sha("v1") },
		at: NOW - 5000,
	});

	it("a local change after our write merges against prevBase (.md)", () => {
		const w = new World().synced("a.md", "u0");
		w.engineWrites.set("a.md", ew());
		w.localFile("a.md", "v0");
		expect(w.plan().ops).toEqual([
			{ kind: "merge", path: "a.md", baseFileId: "fid:v0", theirsUuid: "u0", oursSha: sha("v0") },
		]);
	});

	it("a local change after our write is a conflict for a non-.md", () => {
		const w = new World().synced("a.png", "u0");
		w.engineWrites.set("a.png", ew());
		w.localFile("a.png", "v0");
		expect(w.plan().ops[0]).toMatchObject({ kind: "conflict", path: "a.png", theirsUuid: "u0" });
	});
});

// ================================================================ renames

describe("remote renames (ρ)", () => {
	it("=,ρ with a free target renames locally", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "d/b.md");
		expect(w.plan().ops).toEqual([{ kind: "local-move", path: "a.md", toPath: "d/b.md", uuid: "u0" }]);
	});

	it("M,ρ with a free target carries the edit", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2");
		w.moveRemote("u0", "b.md");
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "local-move", path: "a.md", toPath: "b.md", uuid: "u0" }]);
		expect(r.reread).toEqual([]);
	});

	it("M,ρ seen by a single read waits for a direct read; neither path moves", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2");
		w.moveRemote("u0", "b.md", { observations: 1 });
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:awaiting-rename-proof"]);
		expect(r.reread).toEqual(["u0"]);
		expect(r.needsConfirmationCycle).toBe(true);
		expect(r.awaitsProof).toBe(true);
		// The engine read u0 directly: second observation.
		w.moveRemote("u0", "b.md", { observations: 2 });
		expect(w.plan().ops).toEqual([{ kind: "local-move", path: "a.md", toPath: "b.md", uuid: "u0" }]);
	});

	it("=,ρ seen by a single read renames at once (no local edit at stake)", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "b.md", { observations: 1 });
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "local-move", path: "a.md", toPath: "b.md", uuid: "u0" }]);
		expect(r.reread).toEqual([]);
	});

	it("=,ρ onto a locally occupied target: target is N,N, old path trashed (not counted)", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "b.md");
		w.localFile("b.md", "other!");
		const r = w.plan();
		expect(kinds(r)).toEqual(["conflict", "local-trash"]);
		expect(r.ops[1]).toEqual({ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "rename" });
	});

	it("M,ρ onto an occupied target: old path re-uploaded, target N,N", () => {
		const w = new World().synced("a.md", "u0");
		w.localFile("a.md", "v2");
		w.moveRemote("u0", "b.md");
		w.localFile("b.md", "vv");
		const r = w.plan();
		expect(r.ops).toEqual([
			{ kind: "upload", path: "a.md", expectedSha: sha("v2") },
			{ kind: "download", path: "b.md", uuid: "u0", expectedSha: sha("vv"), compareOnly: true },
		]);
	});

	it("D,ρ: rename wins over delete, forget then download the new path", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.moveRemote("u0", "b.md");
		expect(w.plan().ops).toEqual([
			{ kind: "download", path: "b.md", uuid: "u0", expectedSha: null },
			{ kind: "forget", path: "a.md" },
		]);
	});

	it("ρ onto a target in transition waits", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "b.md");
		w.remoteFile("tmp", tempName(OP, null, "b.md"), "x");
		expect(w.plan().ops).toEqual([]);
	});
});

describe("local renames", () => {
	it("a rename event with R `=` moves u0 (path claim)", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("d/b.md", "v1");
		w.localRenames = [
			{ from: "a.md", to: "x.md" },
			{ from: "x.md", to: "d/b.md" },
		];
		expect(w.plan().ops).toEqual([{ kind: "remote-move", path: "a.md", toPath: "d/b.md", uuid: "u0" }]);
	});

	it("a unique hash between a vanished and a new path is a rename", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("b.md", "v1");
		expect(w.plan().ops).toEqual([{ kind: "remote-move", path: "a.md", toPath: "b.md", uuid: "u0" }]);
	});

	it("an ambiguous hash is not a rename (copy then delete)", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("b.md", "v1");
		w.localFile("c.md", "v1");
		expect(kinds(w.plan())).toEqual(["upload", "upload", "retire"]);
	});

	it("rename with R=M on the old path splits: new path uploaded, old restored", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("b.md", "v1");
		w.localRenames = [{ from: "a.md", to: "b.md" }];
		w.editRemote("u0", "v2");
		expect(w.plan().ops).toEqual([
			{ kind: "upload", path: "b.md", expectedSha: sha("v1") },
			{ kind: "download", path: "a.md", uuid: "u0", expectedSha: null },
		]);
	});

	it("rename onto a remotely occupied path splits", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("b.md", "v1");
		w.remoteFile("u1", "b.md", "zz");
		w.localRenames = [{ from: "a.md", to: "b.md" }];
		expect(kinds(w.plan())).toEqual(["download", "retire"]);
	});

	it("rename wins over a remote delete: the new path is uploaded, the old row forgotten", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("b.md", "v1");
		w.localRenames = [{ from: "a.md", to: "b.md" }];
		w.moveRemote("u0", archived("a.md", "d", "u0"));
		expect(w.plan().ops).toEqual([
			{ kind: "upload", path: "b.md", expectedSha: sha("v1") },
			{ kind: "forget", path: "a.md" },
		]);
	});

	it("a rename into an excluded folder is not a deletion: the row is forgotten", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localRenames = [{ from: "a.md", to: "private/a.md" }];
		expect(w.plan().ops).toEqual([{ kind: "forget", path: "a.md" }]);
	});

	it("a rename into an excluded folder never retires u0 on a later cycle", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localRenames = [{ from: "a.md", to: "private/a.md" }];
		expect(w.plan().ops).toEqual([{ kind: "forget", path: "a.md" }]);
		// The engine applied the forget and consumed the event.
		w.base.delete("a.md");
		w.localRenames = [];
		expect(w.plan().ops).toEqual([{ kind: "download", path: "a.md", uuid: "u0", expectedSha: null }]);
	});

	it("a quiet rename target defers the old path too", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("b.md", "v1", { quiet: true });
		w.localRenames = [{ from: "a.md", to: "b.md" }];
		expect(w.plan().ops).toEqual([]);
	});
});

// ================================================================ case

describe("case", () => {
	it("insensitive device: remote case-only rename is a local case rename", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.moveRemote("u0", "A.md");
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "local", path: "a.md", toPath: "A.md", uuid: "u0" },
		]);
	});

	it("insensitive device: local case-only rename is a direct remote rename", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.localFile("A.md", "v1");
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "remote", path: "a.md", toPath: "A.md", uuid: "u0" },
		]);
	});

	it("insensitive device: both sides renamed to the same case converge without I/O", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.localFile("A.md", "v1");
		w.moveRemote("u0", "A.md");
		expect(w.plan().ops).toEqual([
			{ kind: "adopt", path: "A.md", uuid: "u0", sha256: sha("v1") },
			{ kind: "forget", path: "a.md" },
		]);
	});

	it("insensitive device: same case rename on both sides plus a local edit uploads the edit", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.localFile("A.md", "v2-edited");
		w.moveRemote("u0", "A.md");
		expect(w.plan().ops).toEqual([
			{ kind: "new-version", path: "A.md", predecessorUuid: "u0", expectedSha: sha("v2-edited") },
			{ kind: "forget", path: "a.md" },
		]);
	});

	it("insensitive device: same case rename on both sides plus a remote edit downloads it", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.localFile("A.md", "v1");
		w.moveRemote("u0", "A.md");
		w.editRemote("u0", "remote-edit");
		expect(w.plan().ops).toEqual([
			{ kind: "download", path: "A.md", uuid: "u0", expectedSha: sha("v1") },
			{ kind: "forget", path: "a.md" },
		]);
	});

	it("insensitive device: same case rename on both sides plus edits on both merges", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.localFile("A.md", "local-edit");
		w.moveRemote("u0", "A.md");
		w.editRemote("u0", "remote-edit");
		expect(w.plan().ops).toEqual([
			{ kind: "merge", path: "A.md", baseFileId: "fid:v1", theirsUuid: "u0", oursSha: sha("local-edit") },
			{ kind: "forget", path: "a.md" },
		]);
	});

	it("insensitive device: remote folders differing by case are a reported collision", () => {
		const w = new World();
		w.caseSensitive = false;
		w.remoteFile("u1", "Notes/a.md", "x");
		w.remoteFile("u2", "notes/b.md", "y");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["Notes:case-collision", "Notes/a.md:case-collision", "notes/b.md:case-collision"]);
	});

	it("insensitive device: rows under colliding remote folders are suspended, never case-renamed", () => {
		const w = new World();
		w.caseSensitive = false;
		w.remoteFile("u1", "Notes/a.md", "x");
		w.remoteFile("u2", "notes/b.md", "y");
		w.baseRow("Notes/a.md", "u1", "x");
		w.baseRow("notes/b.md", "u2", "y");
		w.localFile("Notes/a.md", "x");
		w.localFile("Notes/b.md", "y");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toContain("Notes/b.md:case-collision");
	});

	it("insensitive device: a case difference in a folder segment alone is the same path", () => {
		const w = new World().synced("notes/b.md", "u2", "y");
		w.caseSensitive = false;
		w.local.delete("notes/b.md");
		w.localFile("Notes/b.md", "y");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(r.notices).toEqual([]);
		// Edits still flow; the executor resolves the remote folder by folded key.
		w.localFile("Notes/b.md", "y2");
		expect(w.plan().ops).toEqual([
			{ kind: "new-version", path: "Notes/b.md", predecessorUuid: "u2", expectedSha: sha("y2") },
		]);
		w.localFile("Notes/b.md", "y");
		w.editRemote("u2", "z");
		expect(w.plan().ops).toEqual([{ kind: "download", path: "Notes/b.md", uuid: "u2", expectedSha: sha("y") }]);
		w.local.delete("Notes/b.md");
		w.remoteFile("u2", "notes/b.md", "y");
		expect(w.plan().ops).toEqual([{ kind: "retire", path: "notes/b.md", uuid: "u2", reason: "d" }]);
	});

	it("insensitive device: a remote folder case rename alone is the same path", () => {
		const w = new World().synced("notes/b.md", "u2", "y");
		w.caseSensitive = false;
		w.folders.set("dir:notes", { ...(w.folders.get("dir:notes") as FolderRow), name: "Notes" });
		expect(w.plan().ops).toEqual([]);
		expect(w.plan().notices).toEqual([]);
	});

	it("insensitive device: a leaf case rename under a folder differing by case renames the remote leaf only", () => {
		const w = new World().synced("notes/b.md", "u2", "y");
		w.caseSensitive = false;
		w.local.delete("notes/b.md");
		w.localFile("Notes/B.md", "y");
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "remote", path: "notes/b.md", toPath: "Notes/B.md", uuid: "u2" },
		]);
	});

	it("insensitive device: a remote leaf case rename keeps the local folder case", () => {
		const w = new World().synced("notes/b.md", "u2", "y");
		w.caseSensitive = false;
		w.local.delete("notes/b.md");
		w.localFile("Notes/b.md", "y");
		w.moveRemote("u2", "notes/B.md");
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "local", path: "Notes/b.md", toPath: "Notes/B.md", uuid: "u2" },
		]);
	});

	it("insensitive device: local case rename while R=M renames remotely first, the edit follows", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.localFile("A.md", "v1");
		w.editRemote("u0", "remote-edit");
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "remote", path: "a.md", toPath: "A.md", uuid: "u0" },
		]);
		// Executed: u0 renamed, base row moved unchanged; the remote edit is now a plain =,M.
		w.moveRemote("u0", "A.md");
		w.base.set("A.md", w.base.get("a.md") as BaseRow);
		w.base.delete("a.md");
		expect(w.plan().ops).toEqual([{ kind: "download", path: "A.md", uuid: "u0", expectedSha: sha("v1") }]);
	});

	it("insensitive device: case renamed differently on each side, the server's name wins", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.localFile("A.md", "v2-edited");
		w.moveRemote("u0", "a.MD");
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "local", path: "A.md", toPath: "a.MD", uuid: "u0" },
		]);
		// Executed: the base row follows; the local edit is then an ordinary M,=.
		w.local.delete("A.md");
		w.localFile("a.MD", "v2-edited");
		w.base.set("a.MD", w.base.get("a.md") as BaseRow);
		w.base.delete("a.md");
		expect(w.plan().ops).toEqual([
			{ kind: "new-version", path: "a.MD", predecessorUuid: "u0", expectedSha: sha("v2-edited") },
		]);
	});

	it("sensitive device: a local rename to a folder differing by case is a move", () => {
		const w = new World().synced("notes/b.md", "u2", "y");
		w.local.delete("notes/b.md");
		w.localFile("Notes/b.md", "y");
		w.localRenames = [{ from: "notes/b.md", to: "Notes/b.md" }];
		expect(w.plan().ops).toEqual([{ kind: "remote-move", path: "notes/b.md", toPath: "Notes/b.md", uuid: "u2" }]);
	});

	it("insensitive device: local delete + remote case rename forgets (download next cycle)", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.moveRemote("u0", "A.md");
		expect(w.plan().ops).toEqual([{ kind: "forget", path: "a.md" }]);
	});

	it("sensitive device: remote case-only rename via ρ is a case rename", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", "A.md");
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "local", path: "a.md", toPath: "A.md", uuid: "u0" },
		]);
	});

	it("sensitive device: local case-only rename event is a remote case rename", () => {
		const w = new World().synced("a.md", "u0");
		w.local.delete("a.md");
		w.localFile("A.md", "v1");
		w.localRenames = [{ from: "a.md", to: "A.md" }];
		expect(w.plan().ops).toEqual([
			{ kind: "case-rename", side: "remote", path: "a.md", toPath: "A.md", uuid: "u0" },
		]);
	});

	it("insensitive device: A.md and a.md remotely is a collision, skipped and reported", () => {
		const w = new World();
		w.caseSensitive = false;
		w.remoteFile("u1", "A.md", "x");
		w.remoteFile("u2", "a.md", "y");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(r.notices.map((n) => n.reason)).toEqual(["case-collision"]);
	});

	it("insensitive device: a collision on a base row never deletes", () => {
		const w = new World().synced("a.md", "u0");
		w.caseSensitive = false;
		w.local.delete("a.md");
		w.remoteFile("u2", "A.md", "y");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["a.md:case-collision"]);
	});

	it("insensitive device: two base rows on one key, one deleted remotely and no remote collision: that one is forgotten", () => {
		// Seed 320173965: a local folder move N→d re-keyed N/e.md next to a stale D/e.md (deleted here, its
		// folder trashed remotely). The server holds one d/e.md only: the stale row is forgotten, the other waits.
		const w = new World().synced("d/e.md", "u2");
		w.caseSensitive = false;
		w.remoteFile("u1", "D/e.md", "x");
		w.baseRow("D/e.md", "u1", "x");
		const trashed = w.folders.get(w.dir("D"));
		if (!trashed) throw new Error("D");
		trashed.status = "TRASHED";
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "forget", path: "D/e.md" }]);
		expect(reasons(r)).toEqual(["d/e.md:case-collision"]);
	});

	it("insensitive device: two base rows on one key with a remote collision stay suspended", () => {
		const w = new World().synced("d/e.md", "u2");
		w.caseSensitive = false;
		w.remoteFile("u1", "D/e.md", "x");
		w.baseRow("D/e.md", "u1", "x");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toContain("D/e.md:case-collision");
	});

	it("sensitive device: A.md and a.md are two files", () => {
		const w = new World();
		w.remoteFile("u1", "A.md", "x");
		w.remoteFile("u2", "a.md", "y");
		expect(kinds(w.plan())).toEqual(["download", "download"]);
	});

	it("insensitive device: a remote rename onto a collision is suspended", () => {
		const w = new World().synced("x.md", "u0");
		w.caseSensitive = false;
		w.remoteFile("u1", "B.md", "q");
		w.moveRemote("u0", "b.md");
		const r = w.plan();
		expect(r.ops).toEqual([]);
	});
});

// ================================================================ file <-> folder

describe("file ↔ folder", () => {
	it("a local file where the remote has a folder takes a conflict name; children wait", () => {
		const w = new World();
		w.localFile("x", "file");
		w.remoteFile("u1", "x/a.md", "child");
		const r = w.plan();
		expect(r.ops).toHaveLength(1);
		expect(r.ops[0]).toMatchObject({ kind: "conflict", path: "x", theirsUuid: null, oursSha: sha("file") });
		expect(reasons(r)).toEqual(["x/a.md:transition"]);
	});

	it("a local file above the upload limit stays as it is, reported: no conflict copy this device cannot send", () => {
		const w = new World();
		w.maxUploadSize = 4;
		w.dir("x");
		w.localFile("x", "1234567");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["x:too-large-upload"]);
	});

	it("an empty remote folder also wins over a local file", () => {
		const w = new World();
		w.dir("x");
		w.localFile("x", "file");
		expect(w.plan().ops[0]).toMatchObject({ kind: "conflict", path: "x", theirsUuid: null });
	});

	it("a remote file where the device has a folder is renamed remotely", () => {
		const w = new World();
		w.remoteFile("u1", "x.md", "file");
		w.localFile("x.md/a.md", "child");
		const r = w.plan();
		expect(r.ops).toHaveLength(1);
		expect(r.ops[0]).toMatchObject({ kind: "remote-move", path: "x.md", uuid: "u1" });
		expect(r.ops[0]?.kind === "remote-move" && r.ops[0].toPath).toMatch(/^x \(conflit pc .*\)\.md$/);
	});

	it("a synced remote file replaced locally by a folder: forget first, never retire", () => {
		const w = new World().synced("x.md", "u0");
		w.local.delete("x.md");
		w.localFile("x.md/a.md", "child");
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "forget", path: "x.md" }]);
	});
});

// ================================================================ mass delete

describe("mass-delete guard", () => {
	const GUARD = { count: 20, percent: 5 };
	const manyDeleted = (n: number, dir = ""): World => {
		const w = new World();
		w.massDelete = GUARD;
		for (let i = 0; i < n; i++) {
			const path = dir === "" ? `n${i}.md` : `${dir}/n${i}.md`;
			w.synced(path, `u${i}`);
			w.local.delete(path);
		}
		return w;
	};
	const loose = (n: number): string[] => Array.from({ length: n }, (_, i) => `n${i}.md`).sort();

	it("is off by default: any number of deletions runs", () => {
		const w = manyDeleted(200);
		w.massDelete = undefined;
		const r = w.plan();
		expect(r.ops.filter((o) => o.kind === "retire")).toHaveLength(200);
		expect(r.paused).toEqual([]);
		expect(r.approvals).toEqual([]);
	});

	it("up to the threshold, deletions run", () => {
		const r = manyDeleted(20).plan();
		expect(r.ops.filter((o) => o.kind === "retire")).toHaveLength(20);
		expect(r.paused).toEqual([]);
	});

	it("over max(count, percent) the remote deletions pause, other ops run", () => {
		const w = manyDeleted(21);
		w.localFile("new.md", "x");
		const r = w.plan();
		expect(kinds(r)).toEqual(["upload"]);
		expect(r.paused).toEqual([
			{ side: "remote", recent: 0, planned: 21, threshold: 20, units: [{ kind: "files", paths: loose(21) }] },
		]);
	});

	it("each limit is optional: count only, percent only", () => {
		const w = manyDeleted(21);
		w.massDelete = { count: 30, percent: null };
		expect(w.plan().paused).toEqual([]);
		w.massDelete = { count: null, percent: 50 };
		expect(w.plan().paused).toHaveLength(1);
		w.massDelete = { count: null, percent: 100 };
		expect(w.plan().paused).toEqual([]);
	});

	it("the 24 h sliding window counts earlier deletions", () => {
		const w = manyDeleted(5);
		w.meta.deleteWindow = [
			{ at: NOW - 3600_000, count: 16, side: "remote" },
			{ at: NOW - DELETE_WINDOW_MS - 1, count: 100, side: "remote" },
			{ at: NOW - 60_000, count: 100, side: "local" },
		];
		expect(manyDeleted(4).plan().paused).toEqual([]);
		expect(w.plan().paused).toEqual([
			{ side: "remote", recent: 16, planned: 5, threshold: 20, units: [{ kind: "files", paths: loose(5) }] },
		]);
	});

	it("a deleted folder is one unit; its loose neighbours another", () => {
		const w = manyDeleted(25, "ITNotes/sub");
		w.localDirs = new Set(["other"]);
		w.synced("a.md", "ua");
		w.local.delete("a.md");
		const r = w.plan();
		expect(r.paused).toEqual([
			{
				side: "remote",
				recent: 0,
				planned: 26,
				threshold: 20,
				units: [
					{ kind: "folder", path: "ITNotes", count: 25 },
					{ kind: "files", paths: ["a.md"] },
				],
			},
		]);
	});

	it("a confirmation lets the deletions through, uncounted, and restarts the window", () => {
		const w = manyDeleted(30);
		w.meta.deleteWindow = [{ at: NOW - 60_000, count: 3, side: "remote" }];
		w.deleteConfirmed = [{ side: "remote", folders: [], files: loose(30) }];
		const r = w.plan();
		expect(r.paused).toEqual([]);
		expect(r.released).toEqual(["remote"]);
		const retired = r.ops.filter((o) => o.kind === "retire");
		expect(retired).toHaveLength(30);
		expect(retired.every((o) => o.confirmed === true)).toBe(true);
		expect(r.approvals).toEqual([{ side: "remote", folders: [], files: loose(30), at: NOW }]);
	});

	it("one confirmation covers a folder subtree in later batches too, for 24 h", () => {
		// ITNotes trashed remotely; its files' proofs arrive in two batches (first read at different cycles).
		const w = new World();
		w.massDelete = { count: 5, percent: null };
		for (let i = 0; i < 25; i++) {
			w.synced(`ITNotes/s${i % 3}/n${i}.md`, `u${i}`);
			w.moveRemote(`u${i}`, archived(`n${i}.md`, "d", `u${i}`));
			if (i < 10) w.meta.pendingDeletes[`ITNotes/s${i % 3}/n${i}.md`] = { uuid: `u${i}`, firstAt: NOW - 120_000 };
		}
		w.synced("keep.md", "ukeep");
		const first = w.plan();
		expect(first.paused).toEqual([
			{
				side: "local",
				recent: 0,
				planned: 10,
				threshold: 5,
				units: [{ kind: "folder", path: "ITNotes", count: 10 }],
			},
		]);
		w.meta.pendingDeletes = first.pendingDeletes;
		w.deleteConfirmed = [{ side: "local", folders: ["ITNotes"], files: [] }];
		const confirmed = w.plan();
		expect(confirmed.ops.filter((o) => o.kind === "local-trash")).toHaveLength(10);
		// Next cycle: the second batch matures, covered by the same confirmation.
		for (const op of confirmed.ops) if (op.kind === "local-trash") w.local.delete(op.path);
		for (const op of confirmed.ops) if (op.kind === "local-trash") w.base.delete(op.path);
		w.meta.pendingDeletes = confirmed.pendingDeletes;
		w.meta.deleteApprovals = confirmed.approvals;
		w.deleteConfirmed = [];
		w.now += w.proofDelayMs + 1000;
		const later = w.plan();
		expect(later.paused).toEqual([]);
		expect(later.ops.filter((o) => o.kind === "local-trash")).toHaveLength(15);
		expect(later.ops.filter((o) => o.kind === "local-trash").every((o) => o.confirmed === true)).toBe(true);
		// After 24 h the approval is gone: the same batch would pause again.
		w.meta.deleteApprovals = later.approvals;
		w.now += DELETE_WINDOW_MS;
		w.meta.pendingDeletes = Object.fromEntries(
			Object.entries(first.pendingDeletes).map(([p, e]) => [p, { ...e, firstAt: w.now - 120_000 }]),
		);
		expect(w.plan().paused).toHaveLength(1);
	});

	it("a confirmation never covers what it did not show: another side, folder or file", () => {
		const grown = manyDeleted(30);
		grown.deleteConfirmed = [{ side: "remote", folders: [], files: loose(25) }];
		const r = grown.plan();
		// The 25 shown run uncounted; the 5 others are checked alone, under the threshold.
		const retired = r.ops.filter((o) => o.kind === "retire");
		expect(retired.filter((o) => o.confirmed === true)).toHaveLength(25);
		expect(retired).toHaveLength(30);
		expect(r.paused).toEqual([]);

		const more = manyDeleted(60);
		more.deleteConfirmed = [{ side: "remote", folders: [], files: loose(25) }];
		const m = more.plan();
		expect(m.ops.filter((o) => o.kind === "retire")).toHaveLength(25);
		expect(m.paused).toEqual([
			{
				side: "remote",
				recent: 0,
				planned: 35,
				threshold: 20,
				units: [{ kind: "files", paths: loose(60).filter((p) => !loose(25).includes(p)) }],
			},
		]);

		const other = manyDeleted(30);
		other.deleteConfirmed = [{ side: "local", folders: [], files: loose(30) }];
		expect(other.plan().paused).toHaveLength(1);

		const sibling = manyDeleted(30, "ITNotes");
		sibling.localDirs = new Set();
		sibling.deleteConfirmed = [{ side: "remote", folders: ["ITNo"], files: [] }];
		expect(sibling.plan().paused).toHaveLength(1);
	});

	it("local D* trashes pause too, by remote folder gone, and keep their proof", () => {
		const w = new World();
		w.massDelete = GUARD;
		for (let i = 0; i < 25; i++) w.synced(`ITNotes/n${i}.md`, `u${i}`);
		const folder = w.folders.get("dir:ITNotes");
		if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW }); // a trash bumps updatedAt (V2)
		const r = planAfterProof(w);
		expect(r.ops).toEqual([]);
		expect(r.paused).toEqual([
			{
				side: "local",
				recent: 0,
				planned: 25,
				threshold: 20,
				units: [{ kind: "folder", path: "ITNotes", count: 25 }],
			},
		]);
		expect(r.pendingDeletes).toEqual({
			"ITNotes/\u0000dir:ITNotes": { uuid: "dir:ITNotes", firstAt: NOW, folder: true },
		});
	});

	it("D,D and trashes of a renamed old path are not counted", () => {
		const w = new World();
		w.massDelete = GUARD;
		for (let i = 0; i < 25; i++) {
			w.synced(`n${i}.md`, `u${i}`);
			w.local.delete(`n${i}.md`);
			w.remoteFile(`u${i}`, `n${i}.md`, "v1", { status: "TRASHED" });
		}
		expect(w.plan().paused).toEqual([]);
	});
});

// ================================================================ empty folders (§2 "Dossiers vides")

describe("empty folders", () => {
	const folderOps = (r: PlanResult): PlanOp[] => r.ops.filter((o) => o.kind === "remove-folder");

	it("a folder deleted locally: its files are retired, then the remote folders, deepest first", () => {
		const w = new World().synced("ITNotes/a.md", "u0").synced("ITNotes/sub/b.md", "u1").synced("keep/c.md", "u2");
		w.local.delete("ITNotes/a.md");
		w.local.delete("ITNotes/sub/b.md");
		w.localDirs = new Set(["keep"]);
		const r = w.plan();
		expect(kinds(r)).toEqual(["retire", "retire", "remove-folder", "remove-folder"]);
		expect(folderOps(r)).toEqual([
			{ kind: "remove-folder", side: "remote", path: "ITNotes/sub", uuid: "dir:ITNotes/sub" },
			{ kind: "remove-folder", side: "remote", path: "ITNotes", uuid: "dir:ITNotes" },
		]);
		expect(r.knownFolders).toEqual([
			{ path: "ITNotes", uuid: "dir:ITNotes" },
			{ path: "ITNotes/sub", uuid: "dir:ITNotes/sub" },
			{ path: "keep", uuid: "dir:keep" },
		]);
	});

	it("a folder emptied on both sides but kept by the user stays on both", () => {
		const w = new World().synced("notes/a.md", "u0");
		w.local.delete("notes/a.md");
		w.localDirs = new Set(["notes"]);
		const r = w.plan();
		expect(kinds(r)).toEqual(["retire"]);
		// Next cycle: empty on both sides, still known: nothing.
		w.base.clear();
		w.remote.clear();
		w.meta.knownFolders = r.knownFolders;
		const next = w.plan();
		expect(next.ops).toEqual([]);
		expect(next.knownFolders).toEqual([{ path: "notes", uuid: "dir:notes" }]);
	});

	it("an empty folder never known is never touched, on either side", () => {
		const w = new World();
		w.localDirs = new Set(["Inbox"]);
		w.dir("Web");
		expect(w.plan().ops).toEqual([]);
		expect(w.plan().knownFolders).toEqual([]);
	});

	it("a folder holding anything the plan does not delete stays", () => {
		// Out-of-scope local content.
		const w = new World().synced("d/a.md", "u0");
		w.local.delete("d/a.md");
		const folder = w.folders.get("dir:d");
		if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW }); // a trash bumps updatedAt (V2)
		w.localDirs = null;
		const input = w.input();
		const foreign = plan({ ...input, localFolders: new Map([["d", { path: "d", foreign: true }]]) });
		expect(folderOps(foreign)).toEqual([]);
		// A remote file out of the device's scope, a file awaiting its proof.
		const w2 = new World().synced("d/a.md", "u0").synced("d/b.md", "u1");
		w2.remoteFile("ux", "d/private/x.md", "x");
		w2.local.delete("d/a.md");
		w2.local.delete("d/b.md");
		w2.localDirs = new Set();
		expect(folderOps(w2.plan())).toEqual([]);
		const w3 = new World().synced("d/a.md", "u0");
		const f3 = w3.folders.get("dir:d");
		if (f3) Object.assign(f3, { status: "TRASHED", updatedAt: SERVER_NOW }); // a trash bumps updatedAt (V2)
		expect(folderOps(w3.plan())).toEqual([]);
	});

	it("a deletion withheld by the guard keeps its folder", () => {
		const w = new World();
		w.massDelete = { count: 1, percent: null };
		w.synced("d/a.md", "u0").synced("d/b.md", "u1");
		w.local.clear();
		w.localDirs = new Set();
		const r = w.plan();
		expect(r.paused).toHaveLength(1);
		expect(r.ops).toEqual([]);
	});

	it("a folder renamed remotely: the files follow, then the old local folder goes", () => {
		const w = new World().synced("old/a.md", "u0");
		w.moveRemote("u0", "new/a.md", { updatedAt: "2026-09-30T00:00:00.000Z" });
		const folder = w.folders.get("dir:old");
		if (folder) Object.assign(folder, { status: "TRASHED", updatedAt: SERVER_NOW }); // a trash bumps updatedAt (V2)
		expect(kinds(w.plan())).toEqual(["local-move"]);
		// After the move: old/ is empty locally and gone remotely.
		w.base.delete("old/a.md");
		w.baseRow("new/a.md", "u0", "v1");
		w.local.delete("old/a.md");
		w.localFile("new/a.md", "v1");
		w.localDirs = new Set(["old", "new"]);
		w.meta.knownFolders = [{ path: "new" }, { path: "old", uuid: "dir:old" }];
		expect(folderOps(w.plan())).toEqual([{ kind: "remove-folder", side: "local", path: "old" }]);
	});

	it("a remote folder created since at a known path (another device's upload in progress) is never removed", () => {
		const w = new World();
		// g held our files once (known with its uuid); it was deleted; another device just created a new g.
		w.meta.knownFolders = [{ path: "g", uuid: "dir:old-g" }];
		w.localDirs = new Set();
		w.dir("g");
		expect(folderOps(w.plan())).toEqual([]);
		// The very folder we knew is removed.
		w.meta.knownFolders = [{ path: "g", uuid: "dir:g" }];
		expect(folderOps(w.plan())).toEqual([{ kind: "remove-folder", side: "remote", path: "g", uuid: "dir:g" }]);
	});

	it("an unconfirmed remote folder is never removed", () => {
		const w = new World().synced("d/a.md", "u0");
		w.local.delete("d/a.md");
		w.localDirs = new Set();
		const folder = w.folders.get("dir:d");
		if (folder) folder.unconfirmed = true;
		expect(folderOps(w.plan())).toEqual([]);
	});
});

describe("empty folders never known (emptied under an older version)", () => {
	const folderOps = (r: PlanResult): PlanOp[] => r.ops.filter((o) => o.kind === "remove-folder");
	const folderPaths = (r: PlanResult): string[] => r.ops.flatMap((o) => (o.kind === "remove-folder" ? [o.path] : []));
	const local = (path: string): PlanOp => ({ kind: "remove-folder", side: "local", path });
	/** A remote tree trashed at `top` (V2: the subfolders stay EXISTS), still on disk here with no file, no row, no known folder. */
	function trashedTree(w: World, top: string, dirs: readonly string[], status: ItemStatus = "TRASHED"): void {
		for (const d of dirs) w.dir(d);
		const row = w.folders.get(`dir:${top}`);
		if (row) Object.assign(row, { status, updatedAt: SERVER_NOW });
		w.synced("keep.md", "uk");
		w.localDirs = new Set(dirs);
	}
	const TREE = [
		"ITNotes",
		"ITNotes/Field-Work",
		"ITNotes/Field-Work/NET",
		"ITNotes/Field-Work/NET/Plugins",
		"ITNotes/Misc ITEMS",
	];

	it("are removed, deepest first, once the folder-level proof of the trashed ancestor holds", () => {
		const w = new World();
		trashedTree(w, "ITNotes", TREE);
		const first = w.plan();
		expect(folderOps(first)).toEqual([]);
		expect(first.pendingDeletes).toEqual({
			"ITNotes/\u0000dir:ITNotes": { uuid: "dir:ITNotes", firstAt: NOW, folder: true },
		});
		expect(reasons(first)).toContain("ITNotes/Field-Work/NET/Plugins:awaiting-delete-proof");
		expect(first.needsConfirmationCycle).toBe(true);
		const r = planAfterProof(w);
		expect(first.awaitsProof).toBe(true);
		expect(folderOps(r)).toEqual([
			local("ITNotes/Field-Work/NET/Plugins"),
			local("ITNotes/Field-Work/NET"),
			local("ITNotes/Field-Work"),
			local("ITNotes/Misc ITEMS"),
			local("ITNotes"),
		]);
		expect(r.pendingDeletes).toEqual({});
		// Each removal consumed the trashed ancestor's proof (put back if it aborts before any change).
		const proof = { key: "ITNotes/\u0000dir:ITNotes", entry: { uuid: "dir:ITNotes", firstAt: NOW, folder: true } };
		expect([...r.consumedProofs.values()]).toEqual(Array(5).fill(proof));
		// Not counted by the guard, never remembered as known.
		expect(r.paused).toEqual([]);
		expect(r.knownFolders).toEqual([]);
	});

	it("a DELETED folder counts too; folded paths match on a case-insensitive device", () => {
		const w = new World();
		w.caseSensitive = false;
		trashedTree(w, "Old", ["Old", "Old/Sub"], "DELETED");
		w.localDirs = new Set(["old", "old/sub"]);
		expect(folderOps(planAfterProof(w))).toEqual([local("old/sub"), local("old")]);
	});

	it("wait for the second read: no direct read of the folder, no removal", () => {
		const w = new World();
		trashedTree(w, "ITNotes", TREE);
		w.directReads = new Set();
		expect(folderOps(planAfterProof(w))).toEqual([]);
	});

	it("a folder restored before the second read is kept", () => {
		const w = new World();
		trashedTree(w, "ITNotes", TREE);
		w.meta.pendingDeletes = w.plan().pendingDeletes;
		w.now += w.proofDelayMs + 1000;
		const row = w.folders.get("dir:ITNotes");
		if (row) row.status = "EXISTS";
		const r = w.plan();
		expect(folderOps(r)).toEqual([]);
		expect(r.pendingDeletes).toEqual({});
	});

	it("an empty folder without any remote trace (created by the user) is kept", () => {
		const w = new World();
		trashedTree(w, "ITNotes", TREE);
		w.localDirs = new Set([...TREE, "Inbox", "Web/new"]);
		w.dir("Web");
		const ops = folderPaths(planAfterProof(w));
		expect(ops).toHaveLength(TREE.length);
		expect(ops).not.toContain("Inbox");
		expect(ops).not.toContain("Web/new");
	});

	it("an empty folder whose remote counterpart EXISTS is kept, even beside a trashed folder of the same name", () => {
		const w = new World();
		trashedTree(w, "ITNotes", ["ITNotes"]);
		// Recreated since (another device's upload in progress): a live folder at the path.
		w.folders.set("dir:ITNotes-new", {
			parentUuid: ROOT,
			name: "ITNotes",
			status: "EXISTS",
			updatedAt: SERVER_NOW,
			unconfirmed: false,
		});
		const r = planAfterProof(w);
		expect(folderOps(r)).toEqual([]);
		expect(r.pendingDeletes).toEqual({});
	});

	it("a folder holding anything is kept, with its ancestors: a note gained during the proof, out-of-scope content", () => {
		const w = new World();
		trashedTree(w, "ITNotes", TREE);
		w.meta.pendingDeletes = w.plan().pendingDeletes;
		w.now += w.proofDelayMs + 1000;
		w.localFile("ITNotes/Field-Work/NET/new.md", "new");
		w.localDirs = new Set(TREE);
		expect(folderPaths(w.plan())).toEqual(["ITNotes/Field-Work/NET/Plugins", "ITNotes/Misc ITEMS"]);
		// Out-of-scope file, temporary or oversized file: the scan marks the folder foreign.
		w.local.delete("ITNotes/Field-Work/NET/new.md");
		const input = w.input();
		const localFolders = new Map(input.localFolders);
		localFolders.set("ITNotes/Misc ITEMS", { path: "ITNotes/Misc ITEMS", foreign: true });
		expect(folderPaths(plan({ ...input, localFolders }))).toEqual([
			"ITNotes/Field-Work/NET/Plugins",
			"ITNotes/Field-Work/NET",
			"ITNotes/Field-Work",
		]);
	});

	it("no trace when the chain leaves the root (moved out, former path unknown) or awaits a direct read", () => {
		const moved = new World();
		trashedTree(moved, "ITNotes", TREE);
		const top = moved.folders.get("dir:ITNotes");
		if (top) Object.assign(top, { status: "EXISTS", parentUuid: "elsewhere" });
		expect(folderOps(planAfterProof(moved))).toEqual([]);
		const unconfirmed = new World();
		trashedTree(unconfirmed, "ITNotes", TREE);
		const sub = unconfirmed.folders.get("dir:ITNotes/Field-Work");
		if (sub) sub.unconfirmed = true;
		expect(folderPaths(planAfterProof(unconfirmed))).toEqual(["ITNotes/Misc ITEMS"]);
	});

	it("a remote name unusable as a segment gives no trace", () => {
		const w = new World();
		trashedTree(w, "ITNotes", ["ITNotes"]);
		w.folders.set("dir:bad", {
			parentUuid: ROOT,
			name: "a/b",
			status: "TRASHED",
			updatedAt: SERVER_NOW,
			unconfirmed: false,
		});
		w.localDirs = new Set(["ITNotes", "a", "a/b"]);
		expect(folderOps(planAfterProof(w))).toEqual([local("ITNotes")]);
	});

	it("a trace below a live folder uses its name only if unchanged since the cut", () => {
		const LATER = "2026-10-01T12:01:00.000Z";
		// X unchanged since Y was trashed: X/Y is the former path; X itself is live and stays.
		const nested = new World();
		trashedTree(nested, "X/Y", ["X", "X/Y", "X/Y/Z"]);
		expect(folderOps(planAfterProof(nested))).toEqual([local("X/Y/Z"), local("X/Y")]);
		// X renamed W after Y was trashed: Y never was at W/Y, so a W/Y here is not evidence.
		const renamed = new World();
		trashedTree(renamed, "X/Y", ["X", "X/Y"]);
		const x = renamed.folders.get("dir:X");
		if (x) Object.assign(x, { name: "W", updatedAt: LATER });
		renamed.localDirs = new Set(["W", "W/Y"]);
		expect(folderOps(planAfterProof(renamed))).toEqual([]);
		// X renamed W then trashed itself: its own deletion covers W and all below.
		const gone = new World();
		trashedTree(gone, "X/Y", ["X", "X/Y"]);
		const g = gone.folders.get("dir:X");
		if (g) Object.assign(g, { name: "W", status: "TRASHED", updatedAt: LATER });
		gone.localDirs = new Set(["W", "W/Y"]);
		const first = gone.plan();
		expect(first.pendingDeletes).toEqual({ "W/\u0000dir:X": { uuid: "dir:X", firstAt: NOW, folder: true } });
		expect(folderOps(planAfterProof(gone))).toEqual([local("W/Y"), local("W")]);
	});
});

// ================================================================ first sync, purge

describe("first sync", () => {
	it("is a union: uploads, downloads, conflicts, zero deletions", () => {
		const w = new World();
		w.localFile("only-local.md", "a");
		w.remoteFile("u1", "only-remote.md", "b");
		w.localFile("both-same.md", "same");
		w.remoteFile("u2", "both-same.md", "same");
		w.localFile("both-diff.md", "mine!");
		w.remoteFile("u3", "both-diff.md", "theirs");
		w.remoteFile("u4", "trashed.md", "c", { status: "TRASHED" });
		const r = w.plan();
		expect(kinds(r)).toEqual(["upload", "conflict", "download", "download"]);
	});
});

describe("archive purge", () => {
	it("purges archive items past 90 days not referenced by a base row", () => {
		const w = new World();
		const old = new Date(Date.parse(SERVER_NOW) - ARCHIVE_RETENTION_MS - 1000).toISOString();
		w.remoteFile("old", archived("a.md", "d", "old"), "x", { updatedAt: old });
		w.remoteFile("recent", archived("b.md", "d", "recent"), "x", { updatedAt: SERVER_NOW });
		expect(w.plan().ops).toEqual([{ kind: "purge-archive", uuid: "old" }]);
		w.serverNow = null;
		expect(w.plan().ops).toEqual([]);
	});
});

// ================================================================ properties

/** Seeded PRNG (mulberry32). */
function rng(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const NAMES = [
	"a.md",
	"A.md",
	"b.md",
	"d/c.md",
	"d/C.md",
	"e.png",
	"private/p.md",
	"x",
	"x/y.md",
	"what?.md",
	".obsidian/app.json",
];

/** A random world mixing every scenario the table knows. */
function randomWorld(seed: number, withBase: boolean): World {
	const r = rng(seed);
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
	const w = new World();
	w.caseSensitive = r() < 0.5;
	w.serverNow = r() < 0.8 ? SERVER_NOW : null;
	w.platform = pick(["windows", "macos", "linux", "android", "ios"] as const);
	let n = 0;
	for (const name of NAMES) {
		if (r() < 0.3) continue;
		const uuid = `u${n++}`;
		const synced = withBase && r() < 0.7;
		if (synced) w.synced(name, uuid, pick(["v1", "v2"]));
		else {
			if (r() < 0.6) w.localFile(name, pick(["l1", "l22", "v1"]), { quiet: r() < 0.1 });
			if (r() < 0.6)
				w.remoteFile(uuid, name, pick(["r1", "r22", "v1"]), {
					status: pick(["EXISTS", "EXISTS", "TRASHED"] as const),
				});
			continue;
		}
		const lAction = pick(["keep", "edit", "delete", "rename"]);
		if (lAction === "edit") w.localFile(name, "edited");
		if (lAction === "delete") w.local.delete(name);
		if (lAction === "rename") {
			const entry = w.local.get(name);
			w.local.delete(name);
			if (entry) w.localFile(`ren-${n}.md`, "v1");
		}
		const rAction = pick(["keep", "edit", "trash", "retire-d", "retire-e", "rename", "replace"]);
		if (rAction === "edit") w.editRemote(uuid, "remote-edit");
		if (rAction === "trash") w.remoteFile(uuid, name, "v1", { status: "TRASHED" });
		if (rAction === "retire-d") w.moveRemote(uuid, archived(name.replace(/.*\//, ""), "d", uuid));
		if (rAction === "retire-e") {
			w.moveRemote(uuid, archived(name.replace(/.*\//, ""), "e", uuid), {
				updatedAt: pick([RMTIME, SERVER_NOW]),
				firstSeenAt: NOW - pick([60_000, TRANSITION_MS]),
			});
		}
		if (rAction === "rename") {
			const to = pick(["moved/z.md", "private/z.md", name.toUpperCase(), ".obsidx/stray.md", "what?.md"]);
			w.moveRemote(uuid, to, { observations: pick([1, 2]) });
		}
		if (rAction === "replace") {
			w.moveRemote(uuid, archived(name.replace(/.*\//, ""), "e", uuid));
			w.remoteFile(`${uuid}b`, name, "replaced");
		}
		if (r() < 0.2) w.meta.pendingDeletes[name] = { uuid, firstAt: NOW - pick([10_000, 120_000]) };
	}
	return w;
}

const ALLOWED = new Set<PlanOp["kind"]>([
	"upload",
	"new-version",
	"download",
	"merge",
	"conflict",
	"retire",
	"local-trash",
	"remote-move",
	"local-move",
	"case-rename",
	"adopt",
	"forget",
	"purge-archive",
]);

describe("properties", () => {
	it("no plan contains replace, a permanent delete, or a ~e~ retirement", () => {
		for (let seed = 1; seed <= 400; seed++) {
			const ops = randomWorld(seed, true).plan().ops;
			expect(
				ops.filter((op) => !ALLOWED.has(op.kind)),
				`seed ${seed}`,
			).toEqual([]);
			expect(
				ops.filter((op) => op.kind === "retire" && op.reason !== "d"),
				`seed ${seed}`,
			).toEqual([]);
		}
	});

	it("a plan never deletes on first sync (empty base)", () => {
		for (let seed = 1; seed <= 400; seed++) {
			const ops = randomWorld(seed, false).plan().ops;
			const destructive = ops.filter(
				(o) =>
					o.kind === "retire" ||
					o.kind === "local-trash" ||
					o.kind === "forget" ||
					o.kind === "purge-archive",
			);
			expect(destructive, `seed ${seed}`).toEqual([]);
		}
	});

	it("planning a converged state yields no ops", () => {
		for (let seed = 1; seed <= 200; seed++) {
			const r = rng(seed);
			const w = new World();
			w.caseSensitive = r() < 0.5;
			NAMES.filter((n) => !["private/p.md", ".obsidian/app.json", "x"].includes(n) && r() < 0.7).forEach(
				(name, i) => {
					if (!w.caseSensitive && [...w.base.keys()].some((p) => p.toLowerCase() === name.toLowerCase()))
						return;
					w.synced(name, `u${i}`, `c${i}`);
				},
			);
			// an excluded file on either side never breaks convergence
			w.remoteFile("ex", "private/z.md", "z");
			expect(w.plan().ops, `seed ${seed}`).toEqual([]);
		}
	});

	it("local deletions only trash the expected base content, after a matured proof", () => {
		for (let seed = 1; seed <= 400; seed++) {
			const w = randomWorld(seed, true);
			const input = w.input();
			for (const op of plan(input).ops) {
				if (op.kind !== "local-trash" || op.cause !== "delete") continue;
				const base = input.base.get(op.path);
				expect(base?.sha256, `seed ${seed}`).toBe(op.expectedSha);
				const pending = input.meta.pendingDeletes[op.path];
				expect(pending && NOW - pending.firstAt >= input.proofDelayMs, `seed ${seed}`).toBe(true);
			}
		}
	});

	it("is deterministic and touches each path at most once (except forget/adopt pairs)", () => {
		for (let seed = 1; seed <= 400; seed++) {
			const w = randomWorld(seed, true);
			const a = w.plan();
			expect(w.plan(), `seed ${seed}`).toEqual(a);
			const paths = a.ops
				.filter((o) => o.kind !== "forget" && o.kind !== "purge-archive")
				.map((o) => ("path" in o ? o.path : ""));
			expect(new Set(paths).size, `seed ${seed}`).toBe(paths.length);
		}
	});

	it("never acts on an excluded path", () => {
		const acting = (op: PlanOp): op is Exclude<PlanOp, { kind: "purge-archive" | "forget" }> =>
			op.kind !== "purge-archive" && op.kind !== "forget";
		for (let seed = 1; seed <= 400; seed++) {
			const ops = randomWorld(seed, true).plan().ops.filter(acting);
			expect(
				ops.filter((op) => op.path.startsWith("private/") || op.path.startsWith(".obsidian/")),
				`seed ${seed}`,
			).toEqual([]);
			expect(
				ops.filter((op) => "toPath" in op && op.toPath.startsWith("private/")),
				`seed ${seed}`,
			).toEqual([]);
		}
	});

	it("a ~e~ retirement younger than 24 h never yields a deletion", () => {
		const w = new World().synced("a.md", "u0");
		w.moveRemote("u0", archived("a.md", "e", "u0"), {
			updatedAt: new Date(Date.parse(SERVER_NOW) - TRANSITION_MS + 60_000).toISOString(),
		});
		w.meta.pendingDeletes = { "a.md": { uuid: "u0", firstAt: NOW - 3600_000 } };
		expect(w.plan().ops).toEqual([]);
	});
});

// ================================================================ folders as synced entities (§2 "Dossiers")

describe("folders as synced entities", () => {
	const FOLDER_KINDS = new Set(["create-folder", "adopt-folder", "forget-folder", "remove-folder", "move-folder"]);
	const folderOps = (r: PlanResult): PlanOp[] => r.ops.filter((o) => FOLDER_KINDS.has(o.kind));
	/** Steady state: folder rows passed, migration done. */
	function world(): World {
		const w = new World();
		w.folderBase = new Map();
		w.meta.folderSyncMigrated = true;
		w.localDirs = new Set();
		return w;
	}
	/** A folder agreed on both sides, with its stored row. */
	function agreed(w: World, path: string): string {
		const uuid = w.dir(path);
		w.folderBase?.set(path, { path, uuid });
		w.localDirs?.add(path);
		return uuid;
	}
	function trash(w: World, path: string): void {
		const row = w.folders.get(`dir:${path}`);
		if (row) Object.assign(row, { status: "TRASHED", updatedAt: SERVER_NOW });
	}

	it("an empty folder created on one side is created on the other; on both it is recorded", () => {
		const w = world();
		w.localDirs = new Set(["Inbox", "both"]);
		w.dir("Web");
		w.dir("both");
		expect(folderOps(w.plan())).toEqual([
			{ kind: "create-folder", side: "remote", path: "Inbox" },
			{ kind: "create-folder", side: "local", path: "Web", uuid: "dir:Web" },
			{ kind: "adopt-folder", path: "both", uuid: "dir:both" },
		]);
	});

	it("nested creations run shallowest first, after the folder moves and before the files", () => {
		const w = world();
		w.dir("a/b/c");
		w.localFile("n.md", "n");
		expect(kinds(w.plan())).toEqual(["create-folder", "create-folder", "create-folder", "upload"]);
		const paths = w.plan().ops.map((o) => ("path" in o ? o.path : ""));
		expect(paths.slice(0, 3)).toEqual(["a", "a/b", "a/b/c"]);
	});

	it("a folder a file op creates on its own is not created again (adopted later); synced folders cost no op", () => {
		const w = world();
		w.remoteFile("u1", "dl/a.md", "a");
		w.localFile("up/b.md", "b");
		w.localDirs = new Set(["up"]);
		expect(kinds(w.plan())).toEqual(["upload", "download"]);
		// Folders implied by a synced file are stored once (no I/O), then cost nothing.
		const steady = world().synced("d/e/a.md", "u0");
		steady.localDirs = new Set(["d", "d/e"]);
		const first = steady.plan();
		expect(first.ops).toEqual([
			{ kind: "adopt-folder", path: "d", uuid: steady.dir("d") },
			{ kind: "adopt-folder", path: "d/e", uuid: steady.dir("d/e") },
		]);
		for (const op of first.ops) if (op.kind === "adopt-folder") agreed(steady, op.path);
		const r = steady.plan();
		expect(r.ops).toEqual([]);
		expect(r.notices).toEqual([]);
	});

	it("a folder deleted locally: its files are retired, then the remote folder, deepest first", () => {
		const w = world().synced("d/a.md", "u0");
		agreed(w, "d/empty");
		w.local.delete("d/a.md");
		w.localDirs = new Set();
		const r = w.plan();
		expect(kinds(r)).toEqual(["retire", "remove-folder", "remove-folder"]);
		expect(folderOps(r)).toEqual([
			{ kind: "remove-folder", side: "remote", path: "d/empty", uuid: "dir:d/empty" },
			{ kind: "remove-folder", side: "remote", path: "d", uuid: "dir:d" },
		]);
	});

	it("content wins over a local folder deletion: unknown remote content comes back with its folder", () => {
		const w = world();
		agreed(w, "d");
		w.localDirs = new Set();
		w.remoteFile("ux", "d/new.md", "new");
		w.dir("d/sub");
		const r = w.plan();
		expect(r.ops).toEqual([
			{ kind: "create-folder", side: "local", path: "d/sub", uuid: "dir:d/sub" },
			{ kind: "download", path: "d/new.md", uuid: "ux", expectedSha: null },
		]);
	});

	it("a folder trashed remotely is removed locally after its two-read proof, never before", () => {
		const w = world();
		agreed(w, "d");
		agreed(w, "d/e");
		trash(w, "d");
		const first = w.plan();
		expect(folderOps(first)).toEqual([]);
		expect(first.pendingDeletes).toEqual({ "d/\u0000dir:d": { uuid: "dir:d", firstAt: NOW, folder: true } });
		expect(first.awaitsProof).toBe(true);
		const r = planAfterProof(w);
		expect(folderOps(r)).toEqual([
			{ kind: "remove-folder", side: "local", path: "d/e" },
			{ kind: "remove-folder", side: "local", path: "d" },
		]);
	});

	it("a local folder removal reports the folder proof it consumed; one kept, or a remote removal, consumes none", () => {
		const consumed = (r: PlanResult): [string, string, ConsumedProof][] =>
			[...r.consumedProofs].flatMap(([op, p]) => (op.kind === "remove-folder" ? [[op.side, op.path, p]] : []));
		const proof = { key: "d/\u0000dir:d", entry: { uuid: "dir:d", firstAt: NOW, folder: true } };
		const w = world();
		agreed(w, "d");
		agreed(w, "d/e");
		trash(w, "d");
		const r = planAfterProof(w);
		expect(consumed(r)).toEqual([
			["local", "d/e", proof],
			["local", "d", proof],
		]);
		expect(r.pendingDeletes).toEqual({});
		// Kept by content below it: no removal, the proof stays pending as before.
		const kept = world();
		agreed(kept, "d");
		trash(kept, "d");
		kept.localFile("d/new.md", "n");
		const k = planAfterProof(kept);
		expect(consumed(k)).toEqual([]);
		expect(k.pendingDeletes).toEqual({ [proof.key]: proof.entry });
		// Deleted here: the remote removal needs no proof.
		const local = world();
		agreed(local, "d");
		local.localDirs = new Set();
		const l = local.plan();
		expect(folderOps(l)).toEqual([{ kind: "remove-folder", side: "remote", path: "d", uuid: "dir:d" }]);
		expect([...l.consumedProofs]).toEqual([]);
	});

	it("two folders trashed at the same path keep their own proofs: both mature, nothing waits forever", () => {
		const w = world();
		agreed(w, "d");
		trash(w, "d");
		// A note synced in an earlier folder `d`, trashed before this one was created at the same path.
		w.synced("d/a.md", "u0");
		w.folders.set("old:d", {
			parentUuid: ROOT,
			name: "d",
			status: "TRASHED",
			updatedAt: SERVER_NOW,
			unconfirmed: false,
		});
		const file = w.remote.get("u0");
		const row = w.base.get("d/a.md");
		if (!file || !row) throw new Error("no file");
		file.meta = { ...file.meta, folderUuid: "old:d" };
		w.base.set("d/a.md", { ...row, folderUuid: "old:d" });
		const first = w.plan();
		expect(
			Object.values(first.pendingDeletes)
				.map((p) => p.uuid)
				.sort(),
		).toEqual(["dir:d", "old:d"]);
		const r = planAfterProof(w);
		expect(kinds(r)).toEqual(["local-trash", "remove-folder"]);
	});

	it("content wins over a remote folder deletion: a new local file or folder is uploaded, its parents kept", () => {
		const w = world();
		agreed(w, "d");
		trash(w, "d");
		w.localFile("d/new.md", "new");
		w.localDirs?.add("d/sub");
		const r = planAfterProof(w);
		expect(folderOps(r)).toEqual([{ kind: "create-folder", side: "remote", path: "d/sub" }]);
		expect(kinds(r)).toContain("upload");
		expect(r.pendingDeletes).toEqual({ "d/\u0000dir:d": { uuid: "dir:d", firstAt: NOW, folder: true } });
	});

	it("gone on both sides, the row is forgotten; a remote rename beats a local deletion", () => {
		const w = world();
		agreed(w, "gone");
		agreed(w, "moved");
		trash(w, "gone");
		w.localDirs = new Set();
		const moved = w.folders.get("dir:moved");
		if (moved) moved.name = "renamed";
		expect(folderOps(w.plan())).toEqual([
			{ kind: "create-folder", side: "local", path: "renamed", uuid: "dir:moved" },
			{ kind: "forget-folder", path: "gone" },
			{ kind: "forget-folder", path: "moved" },
		]);
	});

	it("a folder renamed remotely is moved locally in one op; its subtrees wait for the replan", () => {
		const w = world().synced("old/a.md", "u0");
		agreed(w, "old");
		const row = w.folders.get("dir:old");
		if (row) row.name = "new";
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "move-folder", side: "local", path: "old", toPath: "new", uuid: "dir:old" }]);
		expect(r.replan).toBe(true);
		expect(reasons(r)).toEqual(["old/a.md:transition", "new/a.md:transition"]);
	});

	/**
	 * Seed 320173965's shape on a case-insensitive device: N/e.md synced (u2), D/e.md deleted here while its
	 * folder D went to the trash remotely (its row stale), and N renamed d by another device.
	 */
	function staleUnderTarget(): World {
		const w = world().synced("N/e.md", "u2");
		w.caseSensitive = false;
		agreed(w, "N");
		w.remoteFile("u1", "D/e.md", "x");
		w.baseRow("D/e.md", "u1", "x");
		w.folderBase?.set("d", { path: "D", uuid: w.dir("D") });
		trash(w, "D");
		const n = w.folders.get("dir:N");
		if (n) n.name = "d";
		return w;
	}

	it("insensitive device: a followed folder move waits while stranger rows under its target are decided", () => {
		const w = staleUnderTarget();
		const r = w.plan();
		// Moved now, N/e.md would be re-keyed d/e.md beside the stale D/e.md (seed 320173965).
		expect(r.ops.filter((o) => o.kind === "move-folder")).toEqual([]);
		expect(r.ops).toEqual(
			expect.arrayContaining([
				{ kind: "forget", path: "D/e.md" },
				{ kind: "forget-folder", path: "D" },
			]),
		);
		expect(r.replan).toBe(true);
		expect(r.moveWaits?.get("dir:N")).toBe(1);
		// N's own files wait as in transition: never retired nor downloaded meanwhile.
		expect(kinds(r).filter((k) => k !== "forget" && k !== "forget-folder")).toEqual([]);
		// Once forgotten, the replan moves the folder.
		w.base.delete("D/e.md");
		w.folderBase?.delete("d");
		w.moveWaits = r.moveWaits;
		expect(w.plan().ops).toEqual([{ kind: "move-folder", side: "local", path: "N", toPath: "d", uuid: "dir:N" }]);
	});

	it("insensitive device: a folder renamed here waits the same way for a stranger row under its target", () => {
		const w = world().synced("N/e.md", "u2");
		w.caseSensitive = false;
		agreed(w, "N");
		w.remoteFile("u1", "D/e.md", "x");
		w.baseRow("D/e.md", "u1", "x");
		trash(w, "D");
		const entry = w.local.get("N/e.md");
		w.local.delete("N/e.md");
		if (entry) w.local.set("d/e.md", { ...entry, path: "d/e.md", diskName: "e.md" });
		w.localDirs = new Set(["d"]);
		w.localRenames = [
			{ from: "N", to: "d", kind: "folder" },
			{ from: "N/e.md", to: "d/e.md" },
		];
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "forget", path: "D/e.md" }]);
		expect(r.heldRenames).toEqual([{ from: "N", to: "d", kind: "folder", waits: 1 }]);
		// The renamed folder's d/e.md is not the stale row's: never compared with it, nothing retired.
		w.base.delete("D/e.md");
		w.localRenames = r.heldRenames ?? [];
		expect(w.plan().ops).toEqual([{ kind: "move-folder", side: "remote", path: "N", toPath: "d", uuid: "dir:N" }]);
	});

	it("a stranger row that cannot be decided yet holds the move, reported past the bound", () => {
		const w = staleUnderTarget();
		w.folderBase?.delete("d");
		// D/e.md in transition (a `~e~` retirement under 24 h): the row stays.
		w.remoteFile("u1", archived("e.md", "e", "u1"), "x", { updatedAt: SERVER_NOW });
		w.moveWaits = new Map([["dir:N", 8]]);
		const r = w.plan();
		expect(r.ops.filter((o) => o.kind === "move-folder")).toEqual([]);
		expect(r.replan).toBeUndefined();
		expect(reasons(r)).toContain("N:folder-move-blocked");
	});

	it("a row under the target on a key the moving subtree does not take: the move goes at once (seed 564887473)", () => {
		// D/f.md, stale under the target d, is no key N's rows take (N/e.md goes to d/e.md), nor is the folder
		// row its chain implies at d (not stored): moved now, no two rows share a key. Waiting on it held N for
		// good where the row is never decided (suspended, as in the seed).
		const w = world().synced("N/e.md", "u2");
		w.caseSensitive = false;
		agreed(w, "N");
		w.remoteFile("u1", "D/f.md", "x");
		w.baseRow("D/f.md", "u1", "x");
		trash(w, "D");
		const n = w.folders.get("dir:N");
		if (n) n.name = "d";
		const r = w.plan();
		expect(folderOps(r)).toEqual([{ kind: "move-folder", side: "local", path: "N", toPath: "d", uuid: "dir:N" }]);
		expect(r.moveWaits).toBeUndefined();
		expect(reasons(r)).not.toContain("N:folder-move-blocked");
	});

	it("a stranger row on the path the move takes, suspended for good: past the bound the move goes through onto it", () => {
		// The stale D/e.md's file was renamed remotely into a file/folder homonym (H.md): no plan decides it while
		// the homonym lasts. Waiting for ever would keep N apart on this device (I2): past the bound, the move
		// to D goes through as in 0.1.9, the executor told not to abort on it; its row replaces the stale one.
		const w = staleUnderTarget();
		w.folderBase?.delete("d");
		w.moveRemote("u1", "H.md/e.md");
		w.remoteFile("u3", "H.md", "h");
		const n = w.folders.get("dir:N");
		if (n) n.name = "D";
		w.moveWaits = new Map([["dir:N", 1]]);
		const waiting = w.plan();
		expect(folderOps(waiting)).toEqual([]);
		expect(waiting.replan).toBe(true);
		expect(reasons(waiting)).toContain("D/e.md:file-folder-collision");
		w.moveWaits = new Map([["dir:N", 8]]);
		const r = w.plan();
		expect(folderOps(r)).toEqual([
			{ kind: "move-folder", side: "local", path: "N", toPath: "D", uuid: "dir:N", ontoStrangers: true },
		]);
		expect(reasons(r)).not.toContain("N:folder-move-blocked");
	});

	it("a suspended stranger row on a case variant of the path the move takes: it keeps waiting past the bound", () => {
		// Moved to d beside the stale D/e.md, two rows would share one folded key; the stale one's file lives on
		// at H.md/e.md, so no plan would ever forget it: both suspended for good, edits never sent (I2).
		const w = staleUnderTarget();
		w.folderBase?.delete("d");
		w.moveRemote("u1", "H.md/e.md");
		w.remoteFile("u3", "H.md", "h");
		w.moveWaits = new Map([["dir:N", 8]]);
		const r = w.plan();
		expect(folderOps(r)).toEqual([]);
		expect(reasons(r)).toContain("N:folder-move-blocked");
		expect(r.moveWaits?.get("dir:N")).toBe(9);
	});

	it("a folder renamed remotely is moved locally even while another device's temporary is live in it", () => {
		// Seed 753472216 (dense): the files arrived one by one into a new local folder instead, which ruled
		// the move out for good (two local folders, edits under the old one held as `~e~` for 24 h).
		const w = world().synced("old/a.md", "u0").synced("old/b.md", "u1");
		agreed(w, "old");
		w.remoteFile("tmp", `old/${tempName(OP, U0LONG, "a.md")}`, "theirs");
		const row = w.folders.get("dir:old");
		if (row) row.name = "new";
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "move-folder", side: "local", path: "old", toPath: "new", uuid: "dir:old" }]);
		expect(r.replan).toBe(true);
	});

	it("a started op of this device under the target still holds a remote folder rename here", () => {
		const w = world().synced("old/a.md", "u0");
		agreed(w, "old");
		const row = w.folders.get("dir:old");
		if (row) row.name = "new";
		w.journal = [
			{
				opId: OP,
				op: { kind: "download", path: "new/x.md", uuid: "u9", expectedSha: null },
				phase: "started",
				createdAt: NOW,
				startedAt: NOW,
			},
		];
		expect(w.plan().ops.filter((o) => o.kind === "move-folder")).toEqual([]);
	});

	it("a folder renamed locally (vault event) is renamed remotely in one op", () => {
		const w = world().synced("old/sub/a.md", "u0");
		agreed(w, "old");
		w.base.delete("old/sub/a.md");
		w.local.delete("old/sub/a.md");
		w.baseRow("old/sub/a.md", "u0", "v1");
		w.localFile("new/sub/a.md", "v1");
		w.localDirs = new Set(["new", "new/sub"]);
		w.localRenames = [
			{ from: "old", to: "new", kind: "folder" },
			{ from: "old/sub", to: "new/sub", kind: "folder" },
			{ from: "old/sub/a.md", to: "new/sub/a.md" },
		];
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid: "dir:old" }]);
		expect(r.replan).toBe(true);
	});

	it("a folder renamed locally is renamed remotely even while another device's temporary is live in it", () => {
		// Mirror of seed 753472216: file moves would split the folder in two remote folders, the other
		// device's version committing in the old one by folder uuid.
		const w = world().synced("old/a.md", "u0").synced("old/b.md", "u1");
		agreed(w, "old");
		w.remoteFile("tmp", `old/${tempName(OP, U0LONG, "a.md")}`, "theirs");
		for (const name of ["a.md", "b.md"]) {
			const entry = w.local.get(`old/${name}`);
			w.local.delete(`old/${name}`);
			if (entry) w.local.set(`new/${name}`, { ...entry, path: `new/${name}` });
		}
		w.localDirs = new Set(["new"]);
		w.localRenames = [
			{ from: "old", to: "new", kind: "folder" },
			{ from: "old/a.md", to: "new/a.md" },
			{ from: "old/b.md", to: "new/b.md" },
		];
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid: "dir:old" }]);
		expect(r.replan).toBe(true);
	});

	it("a started op of this device in the source still holds a local folder rename remotely", () => {
		const w = world().synced("old/a.md", "u0");
		agreed(w, "old");
		const entry = w.local.get("old/a.md");
		w.local.delete("old/a.md");
		if (entry) w.local.set("new/a.md", { ...entry, path: "new/a.md" });
		w.localDirs = new Set(["new"]);
		w.localRenames = [
			{ from: "old", to: "new", kind: "folder" },
			{ from: "old/a.md", to: "new/a.md" },
		];
		w.journal = [
			{
				opId: OP,
				op: { kind: "download", path: "old/x.md", uuid: "u9", expectedSha: null },
				phase: "started",
				createdAt: NOW,
				startedAt: NOW,
			},
		];
		expect(w.plan().ops.filter((o) => o.kind === "move-folder")).toEqual([]);
	});

	it("a local rename onto a name taken remotely falls back to file moves; the old folder goes once empty", () => {
		const w = world().synced("old/a.md", "u0");
		agreed(w, "old");
		w.dir("new");
		w.local.delete("old/a.md");
		w.localFile("new/a.md", "v1");
		w.localDirs = new Set(["new"]);
		w.localRenames = [{ from: "old", to: "new", kind: "folder" }];
		const r = w.plan();
		expect(r.ops).toEqual([
			{ kind: "adopt-folder", path: "new", uuid: "dir:new" },
			{ kind: "remote-move", path: "old/a.md", toPath: "new/a.md", uuid: "u0" },
		]);
	});

	describe("a local folder rename the server refused (409): its files move one by one, by uuid", () => {
		/** `old` (a.md, b.md of the same content, sub/c.md, the empty sub/e) renamed to `to` here. */
		function renamed(to = "new"): World {
			const w = world().synced("old/a.md", "u0").synced("old/b.md", "u1").synced("old/sub/c.md", "u2");
			agreed(w, "old");
			agreed(w, "old/sub");
			agreed(w, "old/sub/e");
			for (const p of ["old/a.md", "old/b.md", "old/sub/c.md"]) {
				const entry = w.local.get(p);
				w.local.delete(p);
				const q = `${to}${p.slice(3)}`;
				if (entry) w.local.set(q, { ...entry, path: q, sha256: sha("v1") });
			}
			w.localDirs = new Set([to, `${to}/sub`, `${to}/sub/e`]);
			w.localRenames = [{ from: "old", to, kind: "folder" }];
			return w;
		}

		it("without a refusal, one folder move", () => {
			expect(renamed().plan().ops).toEqual([
				{ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid: "dir:old" },
			]);
		});

		it("refused onto that target: a remote move per file, empty folders created and removed, a replan", () => {
			const w = renamed();
			w.refusedMoves = new Map([["dir:old", "new"]]);
			const r = w.plan();
			expect(r.ops).toEqual([
				{ kind: "create-folder", side: "remote", path: "new/sub/e" },
				{ kind: "remote-move", path: "old/a.md", toPath: "new/a.md", uuid: "u0" },
				{ kind: "remote-move", path: "old/b.md", toPath: "new/b.md", uuid: "u1" },
				{ kind: "remote-move", path: "old/sub/c.md", toPath: "new/sub/c.md", uuid: "u2" },
				{ kind: "remove-folder", side: "remote", path: "old/sub/e", uuid: "dir:old/sub/e" },
			]);
			expect(r.replan).toBe(true);
			expect(r.heldRenames).toBeUndefined();
			expect(r.refusedMoves).toBeUndefined();
			// The replan: the files moved, the emptied folders go, deepest first.
			const v = world();
			agreed(v, "old");
			agreed(v, "old/sub");
			v.synced("new/a.md", "u0").synced("new/b.md", "u1").synced("new/sub/c.md", "u2");
			v.localDirs = new Set(["new", "new/sub", "new/sub/e"]);
			v.dir("new/sub/e");
			v.localDirs.delete("old");
			v.localDirs.delete("old/sub");
			expect(v.plan().ops.filter((o) => o.kind === "remove-folder")).toEqual([
				{ kind: "remove-folder", side: "remote", path: "old/sub", uuid: "dir:old/sub" },
				{ kind: "remove-folder", side: "remote", path: "old", uuid: "dir:old" },
			]);
		});

		it("refused onto another target, or a case-only rename: the folder move again", () => {
			const w = renamed();
			w.refusedMoves = new Map([["dir:old", "other"]]);
			expect(w.plan().ops).toEqual([
				{ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid: "dir:old" },
			]);
			const c = renamed("Old");
			c.refusedMoves = new Map([["dir:old", "Old"]]);
			expect(c.plan().ops).toEqual([
				{ kind: "move-folder", side: "remote", path: "old", toPath: "Old", uuid: "dir:old" },
			]);
		});

		it("a file being edited waits: never retired nor uploaded, the rename and its refusal go to the next plan", () => {
			const w = renamed();
			w.refusedMoves = new Map([["dir:old", "new"]]);
			const entry = w.local.get("new/b.md");
			if (entry) entry.quiet = true;
			const r = w.plan();
			expect(r.ops.filter((o) => o.kind !== "create-folder" && o.kind !== "remove-folder")).toEqual([
				{ kind: "remote-move", path: "old/a.md", toPath: "new/a.md", uuid: "u0" },
				{ kind: "remote-move", path: "old/sub/c.md", toPath: "new/sub/c.md", uuid: "u2" },
			]);
			expect(r.heldRenames).toEqual([{ from: "old", to: "new", kind: "folder" }]);
			expect(r.refusedMoves).toEqual(new Map([["dir:old", "new"]]));
		});

		it("on a case-insensitive device, by folded keys", () => {
			const w = renamed("New");
			w.caseSensitive = false;
			w.refusedMoves = new Map([["dir:old", "new"]]);
			expect(w.plan().ops.filter((o) => o.kind === "remote-move")).toEqual([
				{ kind: "remote-move", path: "old/a.md", toPath: "New/a.md", uuid: "u0" },
				{ kind: "remote-move", path: "old/b.md", toPath: "New/b.md", uuid: "u1" },
				{ kind: "remote-move", path: "old/sub/c.md", toPath: "New/sub/c.md", uuid: "u2" },
			]);
		});

		it("refused because a folder now holds the name: the files join it, the folder is adopted", () => {
			const w = renamed();
			w.dir("new");
			w.remoteFile("w", "new/w.md", "w");
			w.refusedMoves = new Map([["dir:old", "new"]]);
			const r = w.plan();
			expect(r.ops.filter((o) => o.kind === "remote-move" || o.kind === "adopt-folder")).toEqual([
				{ kind: "adopt-folder", path: "new", uuid: "dir:new" },
				{ kind: "remote-move", path: "old/a.md", toPath: "new/a.md", uuid: "u0" },
				{ kind: "remote-move", path: "old/b.md", toPath: "new/b.md", uuid: "u1" },
				{ kind: "remote-move", path: "old/sub/c.md", toPath: "new/sub/c.md", uuid: "u2" },
			]);
			expect(r.ops.some((o) => o.kind === "retire" || o.kind === "upload")).toBe(false);
		});

		it("an unconfirmed row waits: never uploaded as a new file, the rename and its refusal go to the next plan", () => {
			const w = renamed();
			w.refusedMoves = new Map([["dir:old", "new"]]);
			w.remoteFile("u0", "old/a.md", "v1", { unconfirmed: true });
			const r = w.plan();
			expect(r.ops.filter((o) => o.kind !== "create-folder" && o.kind !== "remove-folder")).toEqual([
				{ kind: "remote-move", path: "old/b.md", toPath: "new/b.md", uuid: "u1" },
				{ kind: "remote-move", path: "old/sub/c.md", toPath: "new/sub/c.md", uuid: "u2" },
			]);
			expect(r.heldRenames).toEqual([{ from: "old", to: "new", kind: "folder" }]);
			expect(r.refusedMoves).toEqual(new Map([["dir:old", "new"]]));
		});

		it("a file edited remotely moves by uuid with its edit, as the folder move would: never split in two", () => {
			const w = renamed();
			w.refusedMoves = new Map([["dir:old", "new"]]);
			w.editRemote("u0", "v2");
			const r = w.plan();
			expect(r.ops.filter((o) => o.kind !== "create-folder" && o.kind !== "remove-folder")).toEqual([
				{ kind: "remote-move", path: "old/a.md", toPath: "new/a.md", uuid: "u0" },
				{ kind: "remote-move", path: "old/b.md", toPath: "new/b.md", uuid: "u1" },
				{ kind: "remote-move", path: "old/sub/c.md", toPath: "new/sub/c.md", uuid: "u2" },
			]);
			// The next plan downloads the edit at the new path.
			const v = world().synced("new/a.md", "u0");
			v.editRemote("u0", "v2");
			expect(v.plan().ops).toEqual([expect.objectContaining({ kind: "download", path: "new/a.md", uuid: "u0" })]);
		});

		it("a file deleted remotely, unchanged here, follows the deletion on its proof, as the folder move would", () => {
			const w = renamed();
			w.refusedMoves = new Map([["dir:old", "new"]]);
			w.remoteFile("u0", "old/a.md", "v1", { status: "TRASHED" });
			const first = w.plan();
			// Waiting for the proof: never uploaded nor forgotten, the old folder kept, the rename given back.
			expect(first.ops.filter((o) => o.kind !== "create-folder")).toEqual([
				{ kind: "remote-move", path: "old/b.md", toPath: "new/b.md", uuid: "u1" },
				{ kind: "remote-move", path: "old/sub/c.md", toPath: "new/sub/c.md", uuid: "u2" },
				{ kind: "remove-folder", side: "remote", path: "old/sub/e", uuid: "dir:old/sub/e" },
			]);
			expect(first.pendingDeletes).toEqual({ "old/a.md": { uuid: "u0", firstAt: NOW } });
			expect(reasons(first)).toContain("new/a.md:awaiting-delete-proof");
			expect(first.heldRenames).toEqual([{ from: "old", to: "new", kind: "folder" }]);
			expect(first.refusedMoves).toEqual(new Map([["dir:old", "new"]]));
			// Proven: the new path goes to the local trash (expected = base); the old row is forgotten next plan.
			w.meta.pendingDeletes = first.pendingDeletes;
			w.now += w.proofDelayMs + 1000;
			const second = w.plan();
			expect(second.ops).toContainEqual({
				kind: "local-trash",
				path: "new/a.md",
				expectedSha: sha("v1"),
				cause: "delete",
			});
			expect(second.ops.some((o) => o.kind === "upload" || (o.kind === "forget" && o.path === "old/a.md"))).toBe(
				false,
			);
			expect(second.pendingDeletes).toEqual({});
		});

		it("a later plan of a held fallback: the target folders it created do not hold the remaining files", () => {
			// u1 and u2 moved in an earlier plan, `new` and `new/sub` stored; u0 waited (an edit in progress).
			const w = world().synced("old/a.md", "u0").synced("new/b.md", "u1").synced("new/sub/c.md", "u2");
			agreed(w, "old");
			agreed(w, "old/sub");
			agreed(w, "new");
			agreed(w, "new/sub");
			const entry = w.local.get("old/a.md");
			w.local.delete("old/a.md");
			if (entry) w.local.set("new/a.md", { ...entry, path: "new/a.md" });
			w.localDirs = new Set(["new", "new/sub"]);
			w.localRenames = [{ from: "old", to: "new", kind: "folder" }];
			w.refusedMoves = new Map([["dir:old", "new"]]);
			const r = w.plan();
			expect(r.ops.filter((o) => o.kind === "remote-move")).toEqual([
				{ kind: "remote-move", path: "old/a.md", toPath: "new/a.md", uuid: "u0" },
			]);
			expect(r.notices.some((n) => n.reason === "folder-move-blocked")).toBe(false);
		});

		it("a file deleted remotely and edited here is kept: sent again at the new path (content wins)", () => {
			const w = renamed();
			w.refusedMoves = new Map([["dir:old", "new"]]);
			w.remoteFile("u0", "old/a.md", "v1", { status: "TRASHED" });
			const entry = w.local.get("new/a.md");
			if (entry) entry.sha256 = sha("mine");
			const r = planAfterProof(w);
			expect(r.ops.filter((o) => "path" in o && (o.path === "new/a.md" || o.path === "old/a.md"))).toEqual([
				{ kind: "upload", path: "new/a.md", expectedSha: sha("mine") },
				{ kind: "forget", path: "old/a.md" },
			]);
			expect(r.ops.some((o) => o.kind === "local-trash")).toBe(false);
		});
	});

	it("both sides renamed: the same name only re-keys, different names let the server's win", () => {
		const same = world();
		agreed(same, "old");
		same.localDirs = new Set(["new"]);
		same.localRenames = [{ from: "old", to: "new", kind: "folder" }];
		const f = same.folders.get("dir:old");
		if (f) f.name = "new";
		expect(same.plan().ops).toEqual([
			{ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid: "dir:old" },
		]);
		const diff = world();
		agreed(diff, "old");
		diff.localDirs = new Set(["mine"]);
		diff.localRenames = [{ from: "old", to: "mine", kind: "folder" }];
		const g = diff.folders.get("dir:old");
		if (g) g.name = "theirs";
		expect(diff.plan().ops).toEqual([
			{ kind: "move-folder", side: "local", path: "mine", toPath: "theirs", uuid: "dir:old", basePath: "old" },
		]);
	});

	it("a folder created or moved into a folder trashed meanwhile is created again, never removed here", () => {
		const raced = (at: string): PlanOp[] => {
			const w = world();
			agreed(w, "g");
			agreed(w, "g/x");
			trash(w, "g");
			const x = w.folders.get("dir:g/x");
			if (x) x.updatedAt = at;
			return folderOps(planAfterProof(w));
		};
		expect(raced(SERVER_NOW)).toEqual([{ kind: "create-folder", side: "remote", path: "g/x" }]);
		expect(raced(RMTIME)).toEqual([
			{ kind: "remove-folder", side: "local", path: "g/x" },
			{ kind: "remove-folder", side: "local", path: "g" },
		]);
	});

	it("a folder move into a folder that moves in the same plan waits for the replan (no ghost of the old name)", () => {
		// Remote: g moved into d/s by another device; here d/s was renamed to t (vault event).
		const w = world();
		agreed(w, "d");
		agreed(w, "d/s");
		agreed(w, "g");
		const g = w.folders.get("dir:g");
		if (g) g.parentUuid = "dir:d/s";
		w.localDirs = new Set(["d", "t", "g"]);
		w.localRenames = [{ from: "d/s", to: "t", kind: "folder" }];
		const r = w.plan();
		expect(r.ops.filter((o) => o.kind === "move-folder")).toEqual([
			{ kind: "move-folder", side: "remote", path: "d/s", toPath: "t", uuid: "dir:d/s" },
		]);
		expect(r.replan).toBe(true);
		// The mirror: g renamed here into d/s, which another device renamed to t remotely.
		const v = world();
		agreed(v, "d");
		agreed(v, "d/s");
		agreed(v, "g");
		const s = v.folders.get("dir:d/s");
		if (s) Object.assign(s, { parentUuid: ROOT, name: "t" });
		v.localDirs = new Set(["d", "d/s", "d/s/g"]);
		v.localRenames = [{ from: "g", to: "d/s/g", kind: "folder" }];
		const m = v.plan();
		expect(m.ops.filter((o) => o.kind === "move-folder")).toEqual([
			{ kind: "move-folder", side: "local", path: "d/s", toPath: "t", uuid: "dir:d/s" },
		]);
		expect(m.ops.filter((o) => o.kind === "create-folder")).toEqual([]);
	});

	it("a folder moved remotely into a folder this plan moves here waits for the replan, never file by file", () => {
		// Seed 414269722 (dense): g/n renamed g/N and g/t moved into it in the web app. The target g/N/t lay
		// under the g/n move, the folder move was dropped and its files went one by one into a new local g/N/t:
		// two local folders for one uuid, a file held in the old one restored 24 h later level by level.
		const w = world().synced("g/t/a.md", "u0");
		agreed(w, "g");
		agreed(w, "g/n");
		agreed(w, "g/t");
		const n = w.folders.get("dir:g/n");
		if (n) n.name = "N";
		const t = w.folders.get("dir:g/t");
		if (t) t.parentUuid = "dir:g/n";
		const r = w.plan();
		expect(r.ops.filter((o) => o.kind !== "adopt-folder")).toEqual([
			{ kind: "move-folder", side: "local", path: "g/n", toPath: "g/N", uuid: "dir:g/n" },
		]);
		expect(r.replan).toBe(true);
	});

	/** Moves a local folder subtree (files and folders) from `from` to `to`, as a vault rename does. */
	function moveLocal(w: World, from: string, to: string): void {
		for (const [path, entry] of [...w.local]) {
			if (!path.startsWith(`${from}/`)) continue;
			w.local.delete(path);
			const next = to + path.slice(from.length);
			w.local.set(next, { ...entry, path: next });
		}
		const dirs = [...(w.localDirs ?? [])];
		w.localDirs = new Set(
			dirs.map((d) => (d === from || d.startsWith(`${from}/`) ? to + d.slice(from.length) : d)),
		);
	}

	it("a sub-folder renamed here inside a folder this plan moves: its event goes back for the replan", () => {
		// The row of g/t/s is skipped as under the g/t move; its rename event was dropped with the plan, and
		// the replan saw g/u/s gone and g/u/r new: the folder rebuilt file by file, the old one removed.
		const w = world().synced("g/t/s/a.md", "u0");
		agreed(w, "g");
		agreed(w, "g/t");
		agreed(w, "g/t/s");
		moveLocal(w, "g/t/s", "g/t/r");
		w.localRenames = [
			{ from: "g/t/s", to: "g/t/r", kind: "folder" },
			{ from: "g/t/s/a.md", to: "g/t/r/a.md" },
		];
		const t = w.folders.get("dir:g/t");
		if (t) t.name = "u";
		const r = w.plan();
		expect(folderOps(r)).toEqual([
			{ kind: "move-folder", side: "local", path: "g/t", toPath: "g/u", uuid: "dir:g/t" },
		]);
		expect(r.heldRenames).toEqual([{ from: "g/t/s", to: "g/t/r", kind: "folder" }]);
	});

	it("a folder moved here into a folder the server moved into it: the server wins, never a wait without end", () => {
		// a moved into b here while another device moved b into a: each move waited for the other, plan after plan.
		const w = world().synced("a/x.md", "u0").synced("b/y.md", "u1");
		agreed(w, "a");
		agreed(w, "b");
		moveLocal(w, "a", "b/a");
		w.localDirs?.add("b");
		w.localRenames = [
			{ from: "a", to: "b/a", kind: "folder" },
			{ from: "a/x.md", to: "b/a/x.md" },
		];
		const b = w.folders.get("dir:b");
		if (b) b.parentUuid = "dir:a";
		// A whole cycle of plans waits (a chain that moves settles within it), the held event counting the plans.
		for (let waits = 1; waits <= 4; waits++) {
			const r = w.plan();
			expect(folderOps(r)).toEqual([]);
			expect(r.replan).toBe(true);
			expect(r.heldRenames).toEqual([{ from: "a", to: "b/a", kind: "folder", waits }]);
			w.localRenames = r.heldRenames ?? [];
		}
		const r = w.plan();
		expect(folderOps(r)).toEqual([
			{ kind: "move-folder", side: "local", path: "b/a", toPath: "a", uuid: "dir:a", basePath: "a" },
		]);
		expect(r.replan).toBe(true);
	});

	/** Plans as the engine does, the waits of one plan given to the next; returns the last plan. */
	function planWaiting(w: World, plans: number): PlanResult {
		let r = w.plan();
		for (let i = 1; i < plans; i++) {
			w.moveWaits = r.moveWaits;
			if (r.heldRenames) w.localRenames = r.heldRenames;
			r = w.plan();
		}
		w.moveWaits = r.moveWaits;
		if (r.heldRenames) w.localRenames = r.heldRenames;
		return r;
	}

	it('a move followed from the server into a move stuck in the journal: replans bounded, then reported (§2 "Dossiers")', () => {
		// Another device moved a into p; here p's rename to r is started and stays so (a persistent local IO
		// error at each recovery). a's target p/a lies under it: no replan clears that.
		const w = world().synced("a/x.md", "u0");
		agreed(w, "a");
		agreed(w, "p");
		const a = w.folders.get("dir:a");
		if (a) a.parentUuid = "dir:p";
		w.journal = [
			{
				opId: OP,
				op: { kind: "move-folder", side: "local", path: "p", toPath: "r", uuid: "dir:p" },
				phase: "started",
				createdAt: NOW,
				startedAt: NOW,
			},
		];
		// Two cycles of plans wait and replan, the engine counting them by uuid.
		for (let waits = 1; waits <= 8; waits++) {
			const r = planWaiting(w, 1);
			expect(folderOps(r)).toEqual([]);
			expect(r.replan).toBe(true);
			expect(r.moveWaits).toEqual(new Map([["dir:a", waits]]));
			expect(reasons(r)).not.toContain("a:folder-move-blocked");
		}
		// Then the move stops asking for replans: reported, its subtree still held (nothing moves file by file).
		for (let waits = 9; waits <= 10; waits++) {
			const r = planWaiting(w, 1);
			expect(r.ops.filter((o) => o.kind !== "adopt-folder")).toEqual([]);
			expect(r.replan).toBeUndefined();
			expect(r.moveWaits).toEqual(new Map([["dir:a", waits]]));
			expect(reasons(r)).toContain("a:folder-move-blocked");
		}
		// The blocker gone, the folder follows in one move and its count is dropped.
		w.journal = [];
		const r = w.plan();
		expect(folderOps(r)).toEqual([{ kind: "move-folder", side: "local", path: "a", toPath: "p/a", uuid: "dir:a" }]);
		expect(r.moveWaits).toBeUndefined();
		expect(reasons(r)).not.toContain("a:folder-move-blocked");
	});

	/** The crossed moves above: a moved into b here, b moved into a by another device. */
	function crossed(): World {
		const w = world().synced("a/x.md", "u0").synced("b/y.md", "u1");
		agreed(w, "a");
		agreed(w, "b");
		moveLocal(w, "a", "b/a");
		w.localDirs?.add("b");
		w.localRenames = [
			{ from: "a", to: "b/a", kind: "folder" },
			{ from: "a/x.md", to: "b/a/x.md" },
		];
		const b = w.folders.get("dir:b");
		if (b) b.parentUuid = "dir:a";
		return w;
	}

	it("crossed moves whose rename cannot go to the server: the move followed from it is bounded the same way", () => {
		// The crossed moves above, with a started op under a: a's rename cannot reach the server, and b's move
		// (followed from the server into a/b) waits on that rename's chain, plan after plan. Neither the rename
		// nor its move back can run while the op holds a (the same check), so the bound below is b's. The file
		// moved here into b/a lies under b's move only: it was read as deleted and retired `~d~`.
		const w = crossed();
		w.journal = [
			{
				opId: OP,
				op: { kind: "download", path: "a/z.md", uuid: "u9", expectedSha: null },
				phase: "started",
				createdAt: NOW,
				startedAt: NOW,
			},
		];
		const last = planWaiting(w, 8);
		expect(last.ops).toEqual([]);
		expect(last.replan).toBe(true);
		expect(last.moveWaits).toEqual(new Map([["dir:b", 8]]));
		const r = planWaiting(w, 1);
		expect(r.ops).toEqual([]);
		expect(r.replan).toBeUndefined();
		expect(r.heldRenames).toEqual([
			{ from: "a", to: "b/a", kind: "folder" },
			{ from: "a/x.md", to: "b/a/x.md" },
		]);
		expect(reasons(r)).toEqual(expect.arrayContaining(["b:folder-move-blocked", "a/x.md:transition"]));
		// The started op settled: the crossed moves resolve as above, the server's places winning.
		w.journal = [];
		const moves: unknown[] = [];
		for (let i = 0; i < 8 && moves.length === 0; i++) moves.push(...folderOps(planWaiting(w, 1)));
		expect(moves).toEqual([
			{ kind: "move-folder", side: "local", path: "b/a", toPath: "a", uuid: "dir:a", basePath: "a" },
		]);
	});

	it("crossed moves, the rename's old place taken here by a file: no move back, bounded and reported", () => {
		// Past MAX_MOVE_WAITS the server would win, but a's place holds a new file here: the move back cannot run.
		const w = crossed();
		w.localFile("a", "file");
		for (let waits = 1; waits <= 8; waits++) {
			const r = planWaiting(w, 1);
			expect(r.ops).toEqual([]);
			expect(r.replan).toBe(true);
			expect(r.heldRenames).toEqual([{ from: "a", to: "b/a", kind: "folder", waits }]);
			expect(r.moveWaits).toEqual(new Map([["dir:b", waits]]));
		}
		// Then both moves stop asking for replans: reported, their subtrees and the file held, nothing retired.
		for (let waits = 9; waits <= 10; waits++) {
			const r = planWaiting(w, 1);
			expect(r.ops).toEqual([]);
			expect(r.replan).toBeUndefined();
			expect(reasons(r)).toEqual(expect.arrayContaining(["b/a:folder-move-blocked", "b:folder-move-blocked"]));
			expect(reasons(r)).toEqual(expect.arrayContaining(["a:transition", "a/x.md:transition"]));
		}
		// The file gone from a's place, the server wins at once (the count is past the bound).
		w.local.delete("a");
		const r = planWaiting(w, 1);
		expect(folderOps(r)).toEqual([
			{ kind: "move-folder", side: "local", path: "b/a", toPath: "a", uuid: "dir:a", basePath: "a" },
		]);
		expect(r.ops.filter((o) => o.kind !== "move-folder")).toEqual([]);
		expect(r.replan).toBe(true);
	});

	it("crossed moves, a new folder at the rename's old place: both wait, then past a cycle of plans the old rule", () => {
		// The rename's event proves a left its place, so the new folder there is not a (v3.31): a's move waits on
		// b's, b's on a's, and the new folder with its file waits under a's move. Past a cycle of plans the server
		// would win, but its place for a holds the new folder: the old rule ends the cycle, the folder at a's row
		// path is a, b follows the server into it taking b/a along, and the file moved into b/a keeps its uuid.
		const w = crossed();
		w.localDirs?.add("a");
		w.localFile("a/n.md", "new");
		for (let waits = 1; waits <= 4; waits++) {
			const r = planWaiting(w, 1);
			expect(r.ops).toEqual([]);
			expect(r.replan).toBe(true);
			expect(r.heldRenames).toEqual([
				{ from: "a", to: "b/a", kind: "folder", waits },
				{ from: "a/x.md", to: "b/a/x.md" },
			]);
			expect(reasons(r)).toEqual(expect.arrayContaining(["a/n.md:transition"]));
		}
		const r = planWaiting(w, 1);
		expect(r.ops).toEqual([
			{ kind: "move-folder", side: "local", path: "b", toPath: "a/b", uuid: "dir:b" },
			{ kind: "upload", path: "a/n.md", expectedSha: "sha:new" },
		]);
		expect(r.heldRenames).toEqual([{ from: "a/x.md", to: "b/a/x.md" }]);
		expect(reasons(r)).toContain("a/x.md:transition");
	});

	/** a/x.md synced in a, b agreed; here a renamed into b (with its event), a new folder a with a new file. */
	function renamedAway(caseSensitive = true, name = "a"): World {
		const w = world().synced("a/x.md", "u0");
		w.caseSensitive = caseSensitive;
		agreed(w, "a");
		agreed(w, "b");
		moveLocal(w, "a", "b/a");
		w.localDirs?.add(name);
		w.localFile(`${name}/n.md`, "new");
		w.localRenames = [
			{ from: "a", to: "b/a", kind: "folder" },
			{ from: "a/x.md", to: "b/a/x.md" },
		];
		return w;
	}

	/** The remote move of a to b/a done: rows re-keyed, the remote folder in b. */
	function movedRemotely(w: World): void {
		w.folderBase?.delete("a");
		w.folderBase?.set("b/a", { path: "b/a", uuid: "dir:a" });
		const x = w.base.get("a/x.md");
		if (x) w.base.set("b/a/x.md", x);
		w.base.delete("a/x.md");
		const a = w.folders.get("dir:a");
		if (a) a.parentUuid = "dir:b";
		w.localRenames = [];
	}

	it.each([
		["sensitive", true, "a"],
		["insensitive, same case", false, "a"],
		["insensitive, other case", false, "A"],
	] as const)(
		"%s device: a folder renamed here, a new folder at its old place: the folder moves by uuid, the new one is new",
		(_, cs, name) => {
			// The old rule: a folder at its row's path is that folder, the event dropped. The new folder took a's
			// uuid, and the renamed folder became a new folder b/a, its file moved there one by one.
			const w = renamedAway(cs, name);
			const r = w.plan();
			expect(r.ops).toEqual([{ kind: "move-folder", side: "remote", path: "a", toPath: "b/a", uuid: "dir:a" }]);
			expect(r.replan).toBe(true);
			expect(reasons(r)).toContain(`${name}/n.md:transition`);
			// The replan: the moved folder kept its row and its file; the new folder and its file are new.
			movedRemotely(w);
			const next = w.plan();
			expect(next.ops).toEqual([{ kind: "upload", path: `${name}/n.md`, expectedSha: "sha:new" }]);
		},
	);

	it("a folder renamed here, an empty new folder at its old place: created remotely as a new folder", () => {
		const w = renamedAway();
		w.local.delete("a/n.md");
		expect(w.plan().ops).toEqual([
			{ kind: "move-folder", side: "remote", path: "a", toPath: "b/a", uuid: "dir:a" },
		]);
		movedRemotely(w);
		expect(w.plan().ops).toEqual([{ kind: "create-folder", side: "remote", path: "a" }]);
	});

	it("a folder renamed here and by the server, a new folder at its old place: the server's name wins, the new one is new", () => {
		// The user renamed a to c and made a new a; another device renamed a to b/a.
		const w = world().synced("a/x.md", "u0");
		agreed(w, "a");
		agreed(w, "b");
		moveLocal(w, "a", "c");
		w.localDirs?.add("a");
		w.localRenames = [
			{ from: "a", to: "c", kind: "folder" },
			{ from: "a/x.md", to: "c/x.md" },
		];
		const a = w.folders.get("dir:a");
		if (a) a.parentUuid = "dir:b";
		w.moveRemote("u0", "b/a/x.md");
		expect(folderOps(w.plan())).toEqual([
			{ kind: "move-folder", side: "local", path: "c", toPath: "b/a", uuid: "dir:a", basePath: "a" },
		]);
	});

	it.each([
		["a new a again", true],
		["no new a", false],
	] as const)(
		"a folder renamed here, a new folder at its old place renamed away too (%s): the first event is the folder's",
		(_, again) => {
			// a → c, a new a, a → d: both events leave a. The last one used to win, the row's folder went to d.
			const w = world().synced("a/x.md", "u0");
			agreed(w, "a");
			moveLocal(w, "a", "c");
			w.localDirs?.add("d");
			w.localFile("d/n.md", "new");
			if (again) {
				w.localDirs?.add("a");
				w.localFile("a/m.md", "m");
			}
			w.localRenames = [
				{ from: "a", to: "c", kind: "folder" },
				{ from: "a/x.md", to: "c/x.md" },
				{ from: "a", to: "d", kind: "folder" },
				{ from: "a/n.md", to: "d/n.md" },
			];
			expect(folderOps(w.plan())).toEqual([
				{ kind: "move-folder", side: "remote", path: "a", toPath: "c", uuid: "dir:a" },
			]);
		},
	);

	it("a folder renamed here, a new folder at its old place, the target taken remotely: the old rule", () => {
		// No folder move can be planned (a folder of that name on the server): the new folder is a, as before,
		// and the renamed folder's file moves there one by one, by uuid.
		const w = renamedAway();
		w.local.delete("a/n.md");
		w.dir("b/a");
		const r = w.plan();
		expect(r.ops).toEqual([
			{ kind: "adopt-folder", path: "b/a", uuid: "dir:b/a" },
			{ kind: "remote-move", path: "a/x.md", toPath: "b/a/x.md", uuid: "u0" },
		]);
	});

	it("a folder renamed here, a new folder at its old place, no event (plugin off): the old rule", () => {
		const w = renamedAway();
		w.localRenames = [];
		const r = w.plan();
		expect(folderOps(r)).toEqual([{ kind: "create-folder", side: "remote", path: "b/a" }]);
	});

	it("a file moved here into a folder this plan moves: held for the replan, then moved by uuid, never retired", () => {
		const w = world().synced("c/x.md", "u0").synced("b/y.md", "u1");
		agreed(w, "c");
		agreed(w, "b");
		const entry = w.local.get("c/x.md");
		if (!entry) throw new Error("c/x.md");
		w.local.delete("c/x.md");
		w.local.set("b/x.md", { ...entry, path: "b/x.md", sha256: sha("v1") });
		w.localRenames = [{ from: "c/x.md", to: "b/x.md" }];
		const b = w.folders.get("dir:b");
		if (b) b.name = "b2";
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "move-folder", side: "local", path: "b", toPath: "b2", uuid: "dir:b" }]);
		expect(r.heldRenames).toEqual([{ from: "c/x.md", to: "b/x.md" }]);
		expect(reasons(r)).toContain("c/x.md:transition");
		// The move done (rows and vault moved, the engine following the held event), the file follows by uuid.
		moveLocal(w, "b", "b2");
		w.folderBase?.delete("b");
		w.folderBase?.set("b2", { path: "b2", uuid: "dir:b" });
		const y = w.base.get("b/y.md");
		if (y) w.base.set("b2/y.md", y);
		w.base.delete("b/y.md");
		w.localRenames = [{ from: "c/x.md", to: "b2/x.md" }];
		expect(w.plan().ops).toEqual([{ kind: "remote-move", path: "c/x.md", toPath: "b2/x.md", uuid: "u0" }]);
	});

	it("a file moved here out of a folder this plan moves: the new path waits too, never uploaded, then moved by uuid", () => {
		const w = world().synced("b/x.md", "u0").synced("b/y.md", "u1");
		agreed(w, "b");
		agreed(w, "c");
		const entry = w.local.get("b/x.md");
		if (!entry) throw new Error("b/x.md");
		w.local.delete("b/x.md");
		w.local.set("c/x.md", { ...entry, path: "c/x.md", sha256: sha("v1") });
		w.localRenames = [{ from: "b/x.md", to: "c/x.md" }];
		const b = w.folders.get("dir:b");
		if (b) b.name = "b2";
		const r = w.plan();
		expect(r.ops).toEqual([{ kind: "move-folder", side: "local", path: "b", toPath: "b2", uuid: "dir:b" }]);
		expect(r.heldRenames).toEqual([{ from: "b/x.md", to: "c/x.md" }]);
		expect(reasons(r)).toContain("c/x.md:transition");
		// The move done (rows moved, the engine following the held event), the file follows by uuid.
		moveLocal(w, "b", "b2");
		w.folderBase?.delete("b");
		w.folderBase?.set("b2", { path: "b2", uuid: "dir:b" });
		for (const name of ["x.md", "y.md"]) {
			const row = w.base.get(`b/${name}`);
			if (row) w.base.set(`b2/${name}`, row);
			w.base.delete(`b/${name}`);
		}
		w.localRenames = [{ from: "b2/x.md", to: "c/x.md" }];
		expect(w.plan().ops).toEqual([{ kind: "remote-move", path: "b2/x.md", toPath: "c/x.md", uuid: "u0" }]);
	});

	it("a local rename beats a remote deletion: the renamed folder is created remotely", () => {
		const w = world();
		agreed(w, "old");
		trash(w, "old");
		w.localDirs = new Set(["new"]);
		w.localRenames = [{ from: "old", to: "new", kind: "folder" }];
		expect(folderOps(w.plan())).toEqual([
			{ kind: "create-folder", side: "remote", path: "new" },
			{ kind: "forget-folder", path: "old" },
		]);
	});

	it("a remote rename onto a path taken here: copy semantics, the old folder goes once empty", () => {
		const w = world();
		agreed(w, "old");
		w.localDirs?.add("new");
		const row = w.folders.get("dir:old");
		if (row) row.name = "new";
		expect(folderOps(w.plan())).toEqual([
			{ kind: "adopt-folder", path: "new", uuid: "dir:old" },
			{ kind: "remove-folder", side: "local", path: "old" },
		]);
	});

	it("a local rename out of the scope forgets the rows below, never deletes", () => {
		const w = world().synced("old/a.md", "u0");
		agreed(w, "old");
		w.local.delete("old/a.md");
		w.localDirs = new Set();
		w.localRenames = [{ from: "old", to: "private", kind: "folder" }];
		expect(w.plan().ops).toEqual([
			{ kind: "forget", path: "old/a.md" },
			{ kind: "forget-folder", path: "old" },
		]);
	});

	it("forbidden names, case collisions, the config folder and excluded folders never become entities", () => {
		const w = world();
		w.platform = "windows";
		w.dir("bad:name");
		const r = w.plan();
		expect(folderOps(r)).toEqual([]);
		expect(reasons(r)).toEqual(["bad:name:forbidden-name"]);
		const ci = world();
		ci.caseSensitive = false;
		ci.dir("Same");
		ci.dir("same");
		expect(folderOps(ci.plan())).toEqual([]);
		const config = world();
		config.inScope = makeInScope({
			configDir: ".obsidian",
			config: { ...CONFIG_SYNC_NONE, plugins: true },
			exclude: ["private"],
		});
		config.dir(".obsidian/plugins/x");
		config.dir("private");
		config.localDirs = new Set([".obsidian/plugins/y", "private2"]);
		expect(folderOps(config.plan())).toEqual([{ kind: "create-folder", side: "remote", path: "private2" }]);
	});

	it("a stored row out of the scope is forgotten; an out-of-scope remote folder keeps its parent", () => {
		const w = world();
		w.folderBase?.set("private", { path: "private", uuid: w.dir("private") });
		agreed(w, "d");
		w.dir("d/.obsidx");
		w.localDirs = new Set();
		expect(folderOps(w.plan())).toEqual([{ kind: "forget-folder", path: "private" }]);
	});

	it("case-insensitive device: a remote case rename is followed locally, a local one goes to the server", () => {
		const w = world();
		w.caseSensitive = false;
		agreed(w, "Notes");
		const row = w.folders.get("dir:Notes");
		if (row) row.name = "notes";
		expect(w.plan().ops).toEqual([
			{ kind: "move-folder", side: "local", path: "Notes", toPath: "notes", uuid: "dir:Notes" },
		]);
		const mine = world();
		mine.caseSensitive = false;
		agreed(mine, "Notes");
		mine.localDirs = new Set(["NOTES"]);
		expect(mine.plan().ops).toEqual([
			{ kind: "move-folder", side: "remote", path: "Notes", toPath: "NOTES", uuid: "dir:Notes" },
		]);
	});

	it("a started folder move keeps both subtrees in transition", () => {
		const w = world().synced("old/a.md", "u0");
		agreed(w, "old");
		w.local.delete("old/a.md");
		w.localDirs = new Set(["new"]);
		w.journal = [
			{
				opId: OP,
				op: { kind: "move-folder", side: "local", path: "old", toPath: "new", uuid: "dir:old" },
				phase: "started",
				createdAt: NOW,
				startedAt: NOW,
			},
		];
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toEqual(["old/a.md:transition"]);
	});

	it("without the scan's folders, no folder is taken for deleted: the legacy rules apply", () => {
		const w = world();
		agreed(w, "d");
		const input: PlanInput = w.input();
		delete input.localFolders;
		expect(folderOps(plan(input))).toEqual([]);
	});

	it("a mass deletion withheld by the guard keeps the folder; empty folders are not counted", () => {
		const w = world();
		w.massDelete = { count: 1, percent: null };
		w.synced("d/a.md", "u0").synced("d/b.md", "u1");
		agreed(w, "d");
		agreed(w, "e");
		w.local.clear();
		w.localDirs = new Set();
		const r = w.plan();
		expect(r.paused).toEqual([
			expect.objectContaining({ side: "remote", planned: 2, units: [{ kind: "folder", path: "d", count: 2 }] }),
		]);
		expect(r.ops).toEqual([{ kind: "remove-folder", side: "remote", path: "e", uuid: "dir:e" }]);
	});
});

describe('rename wins over a folder deletion, for files already retired (§2 "Dossiers")', () => {
	/** Steady state with `d` agreed and its files synced, then deleted here with its folder. */
	function deletedHere(): World {
		const w = new World();
		w.folderBase = new Map([["d", { path: "d", uuid: "dir:d" }]]);
		w.meta.folderSyncMigrated = true;
		w.synced("d/1.md", "u1").synced("d/2.md", "u2").synced("x.md", "ux");
		w.local.delete("d/1.md");
		w.local.delete("d/2.md");
		w.localDirs = new Set();
		return w;
	}
	/** `d/1.md` already retired here, recorded with its folder. */
	function retiredOne(): World {
		const w = deletedHere();
		w.base.delete("d/1.md");
		w.moveRemote("u1", archived("1.md", "d", "u1"));
		w.meta.folderRetirements = [{ uuid: "u1", path: "d/1.md", folderUuid: "dir:d" }];
		return w;
	}
	function renameRemote(w: World, uuid: string, name: string, parentUuid?: string): void {
		const row = w.folders.get(uuid);
		if (!row) throw new Error(uuid);
		row.name = name;
		if (parentUuid !== undefined) row.parentUuid = parentUuid;
	}

	it("a file retired with its deleted folder carries the folder; one deleted alone does not", () => {
		const w = deletedHere();
		expect(w.plan().ops.filter((o) => o.kind === "retire")).toEqual([
			{ kind: "retire", path: "d/1.md", uuid: "u1", reason: "d", folderUuid: "dir:d" },
			{ kind: "retire", path: "d/2.md", uuid: "u2", reason: "d", folderUuid: "dir:d" },
		]);
		const alone = deletedHere();
		alone.localDirs = new Set(["d"]);
		expect(alone.plan().ops.filter((o) => o.kind === "retire")).toEqual([
			{ kind: "retire", path: "d/1.md", uuid: "u1", reason: "d" },
			{ kind: "retire", path: "d/2.md", uuid: "u2", reason: "d" },
		]);
		expect(w.plan().folderRetirements).toBeUndefined();
	});

	it("the folder still at its place: the record waits, nothing is restored", () => {
		const r = retiredOne().plan();
		expect(kinds(r)).not.toContain("restore-retired");
		expect(r.folderRetirements).toEqual([{ uuid: "u1", path: "d/1.md", folderUuid: "dir:d" }]);
	});

	it("the folder renamed by another device: the retired file goes back into it, the others follow (D,ρ)", () => {
		const w = retiredOne();
		renameRemote(w, "dir:d", "e");
		const r = w.plan();
		expect(r.ops).toEqual([
			{ kind: "download", path: "e/2.md", uuid: "u2", expectedSha: null },
			{ kind: "forget", path: "d/2.md" },
			{ kind: "forget-folder", path: "d" },
			{ kind: "restore-retired", path: "e/1.md", uuid: "u1", folderUuid: "dir:d" },
		]);
		expect(r.folderRetirements).toEqual([{ uuid: "u1", path: "d/1.md", folderUuid: "dir:d" }]);
	});

	it("an ancestor moved: the file goes back into its own folder, wherever it is now", () => {
		const w = new World();
		w.folderBase = new Map();
		w.meta.folderSyncMigrated = true;
		w.synced("x.md", "ux");
		w.remoteFile("u1", archived("4.md", "d", "u1"), "4");
		w.dir("d/s");
		w.dir("g");
		w.localDirs = new Set(["g"]);
		renameRemote(w, "dir:d", "d", "dir:g");
		w.meta.folderRetirements = [{ uuid: "u1", path: "d/s/4.md", folderUuid: "dir:d/s" }];
		expect(w.plan().ops).toContainEqual({
			kind: "restore-retired",
			path: "g/d/s/4.md",
			uuid: "u1",
			folderUuid: "dir:d/s",
		});
	});

	it("records are dropped once the deletion is settled", () => {
		// The folder removed remotely: the deletion won.
		const gone = retiredOne();
		const row = gone.folders.get("dir:d");
		if (row) row.status = "TRASHED";
		expect(gone.plan().folderRetirements).toEqual([]);
		// The folder present here again.
		const back = retiredOne();
		back.localDirs = new Set(["d"]);
		renameRemote(back, "dir:d", "e");
		expect(kinds(back.plan())).not.toContain("restore-retired");
		expect(back.plan().folderRetirements).toEqual([]);
		// The file already out of the archive (restored by an earlier run, or by the user).
		const out = retiredOne();
		renameRemote(out, "dir:d", "e");
		out.moveRemote("u1", "e/1.md");
		expect(out.plan().folderRetirements).toEqual([]);
		// The file gone from the snapshot.
		const purged = retiredOne();
		purged.remote.delete("u1");
		expect(purged.plan().folderRetirements).toEqual([]);
	});

	it("an unconfirmed folder or file, or a target in transition, waits with its record", () => {
		const unconfirmed = retiredOne();
		renameRemote(unconfirmed, "dir:d", "e");
		const row = unconfirmed.folders.get("dir:d");
		if (row) row.unconfirmed = true;
		let r = unconfirmed.plan();
		expect(kinds(r)).not.toContain("restore-retired");
		expect(r.folderRetirements).toHaveLength(1);
		const transition = retiredOne();
		renameRemote(transition, "dir:d", "e");
		transition.journal.push({
			opId: OP,
			op: { kind: "download", path: "e/1.md", uuid: "u9", expectedSha: null },
			phase: "started",
			createdAt: NOW,
		});
		r = transition.plan();
		expect(kinds(r)).not.toContain("restore-retired");
		expect(r.folderRetirements).toHaveLength(1);
	});
});

describe("folder migration (from known folders)", () => {
	const FOLDER_KINDS = new Set(["create-folder", "adopt-folder", "forget-folder", "remove-folder", "move-folder"]);
	const folderOps = (r: PlanResult): PlanOp[] => r.ops.filter((o) => FOLDER_KINDS.has(o.kind));

	it("CR/ and Docker/ emptied by an old version: recreated on Linux with a notice, adopted on Android", () => {
		const linux = new World().synced("keep.md", "uk");
		linux.folderBase = new Map();
		linux.localDirs = new Set();
		linux.dir("CR");
		linux.dir("Docker");
		const r = linux.plan();
		expect(folderOps(r)).toEqual([
			{ kind: "create-folder", side: "local", path: "CR", uuid: "dir:CR" },
			{ kind: "create-folder", side: "local", path: "Docker", uuid: "dir:Docker" },
		]);
		expect(reasons(r)).toEqual(["CR:folder-recreated", "Docker:folder-recreated"]);
		expect(r.folderSyncMigrated).toBe(true);
		expect(r.knownFolders).toEqual([]);
		const android = new World().synced("keep.md", "uk");
		android.folderBase = new Map();
		android.meta.knownFolders = [{ path: "CR", uuid: "dir:CR" }];
		android.localDirs = new Set(["CR", "Docker"]);
		android.dir("CR");
		android.dir("Docker");
		expect(folderOps(android.plan())).toEqual([
			{ kind: "adopt-folder", path: "CR", uuid: "dir:CR" },
			{ kind: "adopt-folder", path: "Docker", uuid: "dir:Docker" },
		]);
	});

	it("a known folder gone on one side is removed on the other, as before; the seed is stored while kept", () => {
		const w = new World().synced("keep.md", "uk");
		w.folderBase = new Map();
		w.meta.knownFolders = [
			{ path: "old", uuid: "dir:old" },
			{ path: "kept", uuid: "dir:kept" },
		];
		w.dir("old");
		w.dir("kept");
		w.remoteFile("ux", "kept/x.md", "x");
		w.localDirs = new Set();
		expect(folderOps(w.plan())).toEqual([
			{ kind: "adopt-folder", path: "kept", uuid: "dir:kept" },
			{ kind: "remove-folder", side: "remote", path: "old", uuid: "dir:old" },
		]);
	});

	it("a trace of a trashed remote folder removes the empty local folder after its proof; nothing is written meanwhile", () => {
		const w = new World().synced("keep.md", "uk");
		w.folderBase = new Map();
		w.dir("ITNotes");
		trashAt(w, "ITNotes");
		w.dir("Web");
		w.localDirs = new Set(["ITNotes", "Inbox"]);
		const first = w.plan();
		expect(folderOps(first)).toEqual([]);
		expect(first.folderSyncMigrated).toBeUndefined();
		const r = planAfterProof(w);
		expect(folderOps(r)).toEqual([
			{ kind: "create-folder", side: "remote", path: "Inbox" },
			{ kind: "create-folder", side: "local", path: "Web", uuid: "dir:Web" },
			{ kind: "remove-folder", side: "local", path: "ITNotes" },
		]);
		expect(r.folderSyncMigrated).toBe(true);
	});

	it("a trace's removal reports the proof it consumed; a trace proven under kept content stays pending", () => {
		const proof = { key: "ITNotes/\u0000dir:ITNotes", entry: { uuid: "dir:ITNotes", firstAt: NOW, folder: true } };
		const setup = (): World => {
			const w = new World().synced("keep.md", "uk");
			w.folderBase = new Map();
			w.dir("ITNotes");
			trashAt(w, "ITNotes");
			w.localDirs = new Set(["ITNotes"]);
			return w;
		};
		const r = planAfterProof(setup());
		expect([...r.consumedProofs].map(([op, p]) => [op.kind, "path" in op ? op.path : null, p])).toEqual([
			["remove-folder", "ITNotes", proof],
		]);
		expect(r.pendingDeletes).toEqual({});
		// A new note in it keeps it: the matured proof is not lost, it stays pending.
		const kept = setup();
		kept.localFile("ITNotes/new.md", "n");
		const k = planAfterProof(kept);
		expect(k.ops.filter((o) => o.kind === "remove-folder")).toEqual([]);
		expect([...k.consumedProofs]).toEqual([]);
		expect(k.pendingDeletes).toEqual({ [proof.key]: proof.entry });
	});

	it("after the migration a local folder under a trashed name is new content: created remotely", () => {
		const w = new World().synced("keep.md", "uk");
		w.folderBase = new Map();
		w.meta.folderSyncMigrated = true;
		w.dir("ITNotes");
		trashAt(w, "ITNotes");
		w.localDirs = new Set(["ITNotes"]);
		expect(folderOps(w.plan())).toEqual([{ kind: "create-folder", side: "remote", path: "ITNotes" }]);
	});

	it("a brand-new link is a plain union, not a migration", () => {
		const w = new World();
		w.folderBase = new Map();
		w.localDirs = new Set(["a"]);
		const r = w.plan();
		expect(folderOps(r)).toEqual([{ kind: "create-folder", side: "remote", path: "a" }]);
		expect(r.folderSyncMigrated).toBeUndefined();
	});
});

function trashAt(w: World, path: string): void {
	const row = w.folders.get(`dir:${path}`);
	if (row) Object.assign(row, { status: "TRASHED", updatedAt: SERVER_NOW });
}

// ================================================================ previous versions (§2 "Versions précédentes")

describe('version restores (§2 "Versions précédentes")', () => {
	/** a.md synced at v2 (u1), its v1 archived (u0) when v2 replaced it. */
	function withVersion(): World {
		const w = new World();
		w.synced("a.md", "u1", "v2");
		w.remoteFile("u0", archived("a.md", "e", "u0"), "v1");
		return w;
	}
	const restoreOp = (path: string, uuid: string, expectedSha: string | null): PlanOp => ({
		kind: "download",
		path,
		uuid,
		expectedSha,
		restore: true,
	});

	it("over a file in sync: the version is written like a user edit, expected at the base content", () => {
		const w = withVersion();
		w.restores = [{ uuid: "u0", path: "a.md" }];
		const r = w.plan();
		expect(r.ops).toEqual([restoreOp("a.md", "u0", sha("v2"))]);
		expect(reasons(r)).toEqual([]);
	});

	it("as a copy at a free path: written there, the file itself untouched", () => {
		const w = withVersion();
		w.restores = [{ uuid: "u0", path: "a.md", copyPath: "a (version du 2026-09-01 0000).md" }];
		const r = w.plan();
		expect(r.ops).toEqual([restoreOp("a (version du 2026-09-01 0000).md", "u0", null)]);
		expect(reasons(r)).toEqual([]);
	});

	it("a file not in sync is not restored over: its own op runs, the restore is reported", () => {
		// Unsynced local edit: sent as a new version, never overwritten.
		const edited = withVersion();
		edited.localFile("a.md", "typed");
		edited.restores = [{ uuid: "u0", path: "a.md" }];
		let r = edited.plan();
		expect(kinds(r)).toEqual(["new-version"]);
		expect(reasons(r)).toEqual(["a.md:restore-blocked"]);
		// Remote change not downloaded yet.
		const changed = withVersion();
		changed.editRemote("u1", "v3");
		changed.restores = [{ uuid: "u0", path: "a.md" }];
		r = changed.plan();
		expect(r.ops).toEqual([{ kind: "download", path: "a.md", uuid: "u1", expectedSha: sha("v2") }]);
		expect(reasons(r)).toEqual(["a.md:restore-blocked"]);
		// Inside the quiet delay.
		const quiet = withVersion();
		quiet.localFile("a.md", "v2", { quiet: true });
		quiet.restores = [{ uuid: "u0", path: "a.md" }];
		expect(reasons(quiet.plan())).toEqual(["a.md:quiet", "a.md:restore-blocked"]);
		// Deleted here.
		const gone = withVersion();
		gone.local.delete("a.md");
		gone.restores = [{ uuid: "u0", path: "a.md" }];
		r = gone.plan();
		expect(kinds(r)).toEqual(["retire"]);
		expect(reasons(r)).toEqual(["a.md:restore-blocked"]);
	});

	it("a copy path taken on either side, out of scope or forbidden here is reported, never written", () => {
		const taken = (setup: (w: World) => void, copyPath: string, platform: Platform = "linux"): string[] => {
			const w = withVersion();
			w.platform = platform;
			setup(w);
			w.restores = [{ uuid: "u0", path: "a.md", copyPath }];
			const r = w.plan();
			expect(r.ops.filter((o) => o.kind === "download" && o.restore === true)).toEqual([]);
			return reasons(r).filter((n) => n.endsWith(":restore-blocked"));
		};
		expect(taken((w) => w.localFile("c.md", "x"), "c.md")).toEqual(["c.md:restore-blocked"]);
		expect(taken((w) => w.remoteFile("u9", "c.md", "x"), "c.md")).toEqual(["c.md:restore-blocked"]);
		expect(taken(() => undefined, "private/c.md")).toEqual(["private/c.md:restore-blocked"]);
		expect(taken(() => undefined, "c?.md", "windows")).toEqual(["c?.md:restore-blocked"]);
	});

	it("a version no longer in the archive, unconfirmed, unknown or beyond this device's limits is reported", () => {
		const blocked = (setup: (w: World) => void, req: RestoreRequest = { uuid: "u0", path: "a.md" }): void => {
			const w = withVersion();
			setup(w);
			w.restores = [req];
			const r = w.plan();
			expect(r.ops.some((o) => o.kind === "download" && o.restore === true)).toBe(false);
			expect(reasons(r)).toContain(`${req.copyPath ?? req.path}:restore-blocked`);
		};
		blocked((w) => {
			w.moveRemote("u0", "old/a.md");
		});
		blocked((w) => {
			const row = w.remote.get("u0");
			if (row) row.unconfirmed = true;
		});
		blocked(() => undefined, { uuid: "nope", path: "a.md" });
		blocked(() => undefined, { uuid: "nope", path: "a.md", copyPath: "c.md" });
		// Too large to download here, or to send back from here (§7).
		blocked((w) => w.remoteFile("u0", archived("a.md", "e", "u0"), "v1", { size: 2000 }));
		blocked((w) => {
			w.maxUploadSize = 1;
		});
	});

	it("a request for a path the plan does not see at all is reported", () => {
		const w = withVersion();
		w.restores = [{ uuid: "u0", path: "nowhere.md" }];
		expect(reasons(w.plan())).toEqual(["nowhere.md:restore-blocked"]);
	});
});

// ================================================================ file and folder homonyms (V13, §2)

describe('file and folder homonyms (V13, §2 "Fichier et dossier homonymes")', () => {
	/** Steady state with folder rows; a folder agreed on both sides is stored and on disk. */
	function world(): World {
		const w = new World();
		w.folderBase = new Map();
		w.meta.folderSyncMigrated = true;
		w.localDirs = new Set();
		return w;
	}

	it("a remote file and a remote folder of one name are both reported, nothing downloaded or created", () => {
		const w = world();
		w.remoteFile("u1", "X.md", "file");
		w.remoteFile("u2", "X.md/in.md", "in");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect([...new Set(reasons(r))].sort()).toEqual([
			"X.md/in.md:file-folder-collision",
			"X.md:file-folder-collision",
		]);
	});

	it("a synced file edited here, its name taken by a remote folder: kept, never sent, renamed or copied", () => {
		const w = world().synced("X.md", "u1");
		w.localFile("X.md", "edited");
		w.remoteFile("u2", "X.md/in.md", "in");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toContain("X.md:file-folder-collision");
	});

	it("a synced folder whose files were deleted here, a remote file of its name: nothing retired, removed or forgotten", () => {
		const w = world();
		w.synced("X.md/in.md", "u2", "in");
		w.local.delete("X.md/in.md");
		w.folderBase?.set("X.md", { path: "X.md", uuid: w.dir("X.md") });
		w.localDirs?.add("X.md");
		w.remoteFile("u1", "X.md", "file");
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect([...new Set(reasons(r))].sort()).toEqual([
			"X.md/in.md:file-folder-collision",
			"X.md:file-folder-collision",
		]);
	});

	it("names differing by case: a homonym on a case-insensitive device only", () => {
		const w = world().synced("x.md", "u1");
		w.remoteFile("u2", "X.md/in.md", "in");
		const linux = w.plan();
		expect(linux.notices).toEqual([]);
		expect(linux.ops).toEqual([{ kind: "download", path: "X.md/in.md", uuid: "u2", expectedSha: null }]);
		w.caseSensitive = false;
		const mac = w.plan();
		expect(mac.ops).toEqual([]);
		expect([...new Set(reasons(mac))].sort()).toEqual([
			"X.md/in.md:file-folder-collision",
			"X.md:file-folder-collision",
			"x.md:file-folder-collision",
		]);
	});

	it("a synced file renamed remotely onto a folder's name is suspended at its old path; an edit is sent there", () => {
		const w = world().synced("a.md", "u1");
		w.remoteFile("u2", "N.md/in.md", "in");
		w.moveRemote("u1", "N.md");
		const r = w.plan();
		expect(r.ops.filter((o) => "path" in o && (o.path === "a.md" || o.path === "N.md"))).toEqual([]);
		expect(reasons(r)).toContain("a.md:file-folder-collision");
		w.localFile("a.md", "edited");
		expect(w.plan().ops.filter((o) => "path" in o && o.path === "a.md")).toEqual([
			{ kind: "upload", path: "a.md", expectedSha: sha("edited") },
		]);
	});

	it("a synced folder renamed remotely onto a file's name stays here with its files", () => {
		const w = world();
		w.synced("g/h.md", "u2", "h");
		w.folderBase?.set("g", { path: "g", uuid: w.dir("g") });
		w.localDirs?.add("g");
		w.remoteFile("u1", "N.md", "file");
		const g = w.folders.get("dir:g");
		if (g) g.name = "N.md";
		const r = w.plan();
		expect(r.ops).toEqual([]);
		expect(reasons(r)).toContain("g/h.md:file-folder-collision");
	});

	it("resolved by renaming the synced file in the web app: the rename is followed first, no conflict copy", () => {
		const w = world().synced("X.md", "u1");
		w.remoteFile("u2", "X.md/in.md", "in");
		w.moveRemote("u1", "Z.md");
		const r = w.plan();
		// The folder's subtree waits for the next cycle, once the file left the path.
		expect(r.ops).toEqual([{ kind: "local-move", path: "X.md", toPath: "Z.md", uuid: "u1" }]);
		expect(reasons(r)).toEqual(["X.md/in.md:transition"]);
	});

	it("resolved by trashing the synced file in the web app: unedited, the deletion is followed; edited, a copy", () => {
		const w = world().synced("X.md", "u1");
		w.remoteFile("u2", "X.md/in.md", "in");
		w.remoteFile("u1", "X.md", "v1", { status: "TRASHED" });
		const first = w.plan();
		// The deletion's proof is awaited like any other, never a conflict copy; the folder waits a cycle.
		expect(first.ops).toEqual([]);
		expect(first.pendingDeletes).toEqual({ "X.md": { uuid: "u1", firstAt: NOW } });
		expect(reasons(first)).toEqual(["X.md:awaiting-delete-proof", "X.md/in.md:transition"]);
		w.meta.pendingDeletes = first.pendingDeletes;
		w.now += w.proofDelayMs + 1000;
		expect(w.plan().ops).toEqual([{ kind: "local-trash", path: "X.md", expectedSha: sha("v1"), cause: "delete" }]);
		w.localFile("X.md", "edited");
		// Edited here: the edit is kept as a conflict copy (the folder takes the name).
		expect(w.plan().ops).toEqual([expect.objectContaining({ kind: "conflict", path: "X.md" })]);
	});

	it("resolved by trashing the synced folder in the web app: the file is never renamed, it waits for the folder to go", () => {
		const w = world();
		w.synced("X.md/in.md", "u2", "in");
		w.folderBase?.set("X.md", { path: "X.md", uuid: w.dir("X.md") });
		w.localDirs?.add("X.md");
		w.remoteFile("u1", "X.md", "file");
		const dir = w.folders.get(w.dir("X.md"));
		if (dir) dir.status = "TRASHED";
		const r = w.plan();
		expect(r.ops.filter((o) => o.kind === "remote-move")).toEqual([]);
		expect(reasons(r)).toContain("X.md:transition");
	});

	it("a synced folder trashed remotely but held here by a file that cannot leave: the remote file takes a conflict name", () => {
		const w = world();
		w.maxUploadSize = 4;
		w.folderBase?.set("X.md", { path: "X.md", uuid: w.dir("X.md") });
		w.localDirs?.add("X.md");
		// Over this device's upload limit (§7): never sent, never archived, it keeps the folder here.
		w.localFile("X.md/big.bin", "1234567");
		w.remoteFile("u1", "X.md", "file");
		const dir = w.folders.get(w.dir("X.md"));
		if (dir) dir.status = "TRASHED";
		// The folder's proof is awaited first, the file waits for it.
		const first = w.plan();
		expect(reasons(first)).toContain("X.md:transition");
		w.meta.pendingDeletes = first.pendingDeletes;
		w.now += w.proofDelayMs + 1000;
		// Proven, but the folder stays: the file no longer waits for it, it takes a conflict name.
		const r = w.plan();
		const moves = r.ops.filter((o) => o.kind === "remote-move");
		expect(moves.map((o) => [o.path, o.uuid])).toEqual([["X.md", "u1"]]);
		expect(moves[0]?.toPath).toMatch(/^X \(conflit /);
		expect(reasons(r)).not.toContain("X.md:transition");
		expect(r.needsConfirmationCycle).toBe(false);
	});

	it("a synced folder moved away remotely but kept here: a remote file of its name still takes a conflict name", () => {
		const w = world();
		w.synced("g/h.md", "u2", "h");
		w.folderBase?.set("g", { path: "g", uuid: w.dir("g") });
		w.localDirs?.add("g");
		w.remoteFile("u1", "g", "file");
		w.remoteFile("u3", "N.md", "n");
		const g = w.folders.get(w.dir("g"));
		if (g) g.name = "N.md";
		const r = w.plan();
		const moves = r.ops.filter((o) => o.kind === "remote-move");
		expect(moves.map((o) => [o.path, o.uuid])).toEqual([["g", "u1"]]);
		expect(moves[0]?.toPath).toMatch(/^g \(conflit /);
	});
});
