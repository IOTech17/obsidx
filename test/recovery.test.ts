/**
 * Crash recovery (§4): one test per row of the recovery matrices of
 * executor-plan §2. Each test runs an op on a {@link World}, kills the device
 * at a chosen interleaving point (before it resolves, or right `after` it),
 * restarts it and runs recovery, then checks the end state, I1 (no loss) and,
 * once everything is resolved, I6 (no residue).
 */

import { describe, expect, it, vi } from "vitest";

import { InternxtHttpError } from "../src/internxt/http";
import { archiveName } from "../src/sync/executor";
import { displacedPath, parseDisplaced } from "../src/sync/local-write";
import { parseArchiveName, tempName } from "../src/sync/paths";
import type { PlanOp } from "../src/sync/types";
import { enc, flush, sha, World } from "./exec-harness";

async function world(opts?: ConstructorParameters<typeof World>[0]): Promise<World> {
	const w = new World(opts);
	await flush();
	return w;
}

/** Recovery, then a check that nothing is left started and nothing was lost. */
async function recoverClean(w: World): Promise<void> {
	expect(await w.recover()).toEqual({ deferred: false });
	expect(w.violations()).toEqual([]);
}

const phases = (w: World) => w.journal().map((o) => o.phase);

// ---------------------------------------------------------------- planned ops

describe("restart", () => {
	it("drops planned ops (a plan is never resumed)", async () => {
		const w = await world();
		await w.plan({ kind: "upload", path: "a.md", expectedSha: "x" });
		await recoverClean(w);
		expect(w.journal()).toEqual([]);
	});

	it("a transient error during recovery propagates and keeps the op started", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		await w.runAndCrash({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" }, { label: /:getFile$/ });
		w.remote.getFile = () => Promise.reject(new InternxtHttpError("get", 401, "{}", undefined));
		await expect(w.recover()).rejects.toThrow();
		expect(phases(w)).toEqual(["started"]);
	});
});

// ---------------------------------------------------------------- upload

describe("upload recovery", () => {
	const op: PlanOp = { kind: "upload", path: "a.md", expectedSha: sha("x") };

	it("crash after S (nothing uploaded): drop", async () => {
		const w = await world();
		w.vault.seed("a.md", "x");
		await w.runAndCrash(op, { label: /:uploadNew$/ });
		await recoverClean(w);
		expect(w.remoteFiles().size).toBe(0);
	});

	it("crash after uploadNew (response lost): drop, the upload stays for N,N", async () => {
		const w = await world();
		w.vault.seed("a.md", "x");
		await w.runAndCrash(op, { label: /:uploadNew:res$/ });
		await recoverClean(w);
		expect(w.remoteFiles().get("a.md")).toBe("x");
		expect(w.rows("base").size).toBe(0);
	});
});

// ---------------------------------------------------------------- new version

describe("new-version recovery", () => {
	async function setup(path = "a.md") {
		const w = await world();
		const { meta } = w.synced(path, "v1");
		w.vault.seed(path, "v2");
		const op: PlanOp = { kind: "new-version", path, predecessorUuid: meta.uuid, expectedSha: sha("v2") };
		return { w, meta, op };
	}

	/** End state of a finished new version of a.md. */
	const state = (w: World) => ({
		remote: w.remoteFiles(),
		archive: [...w.archive().values()],
		base: w.rows("base").get("a.md")?.sha256,
	});
	const claimed = { remote: new Map([["a.md", "v2"]]), archive: ["v1"], base: sha("v2") };

	it("crash before the temporary landed: absent only after 60 s and two listings", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:uploadNew$/ });
		expect(await w.recover()).toEqual({ deferred: true });
		expect(w.journal()[0]?.absentListings).toBe(1);
		expect(await w.recover()).toEqual({ deferred: true });
		await w.advance(61_000);
		await recoverClean(w);
		expect(w.journal()).toEqual([]);
		expect(w.remoteFiles().get("a.md")).toBe("v1");
	});

	it("crash after the temporary landed (no result): found by listing, finished", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:uploadNew:res$/ });
		await recoverClean(w);
		expect(state(w)).toEqual(claimed);
	});

	it("crash after the temporary landed, folder renamed by another device: found by folder uuid, claimed", async () => {
		const { w, op } = await setup("d/a.md");
		await w.runAndCrash(op, { label: /:uploadNew:res$/ });
		const d = w.folder("d");
		w.server.admin.renameFolder(d, "k");
		const row = w.rows("folders").get(d);
		if (!row) throw new Error("no folder row");
		w.seedRows("folders", d, { ...row, name: "k" });
		await recoverClean(w);
		expect(phases(w)).toEqual(["done"]);
		expect(w.remoteFiles()).toEqual(new Map([["k/a.md", "v2"]]));
		expect([...w.archive().values()]).toEqual(["v1"]);
		expect(w.rows("base").get("d/a.md")?.sha256).toBe(sha("v2"));
	});

	it("crash after the temporary landed, folder moved twice and a stale base row: found by the noted uuid", async () => {
		// The base row points at the folder the file was last synced in, not the one the temporary went to:
		// neither the path's parent (moved away twice) nor base[p]'s folder holds the temporary.
		const { w, op } = await setup("d/a.md");
		await flush();
		const base = w.rows("base").get("d/a.md");
		if (!base) throw new Error("no base row");
		w.seedRows("base", "d/a.md", { ...base, folderUuid: w.folder("x") });
		await w.runAndCrash(op, { label: /:uploadNew:res$/ });
		const d = w.folder("d");
		const m = w.folder("m");
		w.server.admin.renameFolder(d, "k");
		w.server.admin.moveFolder(d, m);
		const row = w.rows("folders").get(d);
		if (!row) throw new Error("no folder row");
		w.seedRows("folders", d, { ...row, parentUuid: m, name: "k" });
		await recoverClean(w);
		expect(phases(w)).toEqual(["done"]);
		expect(w.remoteFiles()).toEqual(new Map([["m/k/a.md", "v2"]]));
		expect([...w.archive().values()]).toEqual(["v1"]);
		expect(w.rows("base").get("d/a.md")?.sha256).toBe(sha("v2"));
	});

	it("a journal row without the noted folder (older version) still finds the temporary by base[p]'s folder", async () => {
		const { w, op } = await setup("d/a.md");
		const row = await w.runAndCrash(op, { label: /:uploadNew:res$/ });
		const started = w.journal()[0];
		if (!started) throw new Error("no journal row");
		const legacy = { ...started };
		delete legacy.tempFolder;
		w.seedRows("journal", row.opId, legacy);
		const d = w.folder("d");
		w.server.admin.renameFolder(d, "k");
		const folder = w.rows("folders").get(d);
		if (!folder) throw new Error("no folder row");
		w.seedRows("folders", d, { ...folder, name: "k" });
		await recoverClean(w);
		expect(phases(w)).toEqual(["done"]);
		expect(w.remoteFiles()).toEqual(new Map([["k/a.md", "v2"]]));
	});

	it("crash after result patched: re-verify, retire, claim", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:getFile$/ });
		await recoverClean(w);
		expect(state(w)).toEqual(claimed);
	});

	it("crash after the retirement (step 5): pred archived by us → claim", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:moveFile:res$/ });
		await recoverClean(w);
		expect(state(w)).toEqual(claimed);
	});

	it("crash after the claim (step 6): temporary named `name` → C", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:renameFile:res$/ });
		await recoverClean(w);
		expect(state(w)).toEqual(claimed);
	});

	it("crash after C was lost (final commit): temporary named `name` → C", async () => {
		const { w, op } = await setup();
		// Commits: S, result, archive folder, month folder, C.
		await w.runAndCrash(op, { label: /kv:commit/, nth: 5 });
		await recoverClean(w);
		expect(state(w)).toEqual(claimed);
	});

	it("note lost race, temporary trashed then crash: TRASHED → drop", async () => {
		const { w, meta, op } = await setup();
		w.remoteNewVersion("a.md", meta, "theirs");
		await w.runAndCrash(op, { label: /:trash:res$/ });
		await recoverClean(w);
		expect(w.remoteFiles()).toEqual(new Map([["a.md", "theirs"]]));
	});

	it("note lost race, temporary given a conflict name then crash: drop", async () => {
		const { w, meta, op } = await setup();
		w.remoteNewVersion("a.md", meta, "theirs");
		w.when(/:getFile$/, () => {
			w.vault.userWrite("a.md", enc("v3"));
		});
		await w.runAndCrash(op, { label: /:renameFile:res$/ });
		await recoverClean(w);
		expect([...w.remoteFiles().values()].sort()).toEqual(["theirs", "v2"]);
	});

	it("binary lost race: crash after the temporary took c, before the local rename → finish", async () => {
		const { w, op } = await setup("x.png");
		w.when(/:renameFile$/, () => {
			w.remoteFile("x.png", "theirs", false);
		});
		await w.runAndCrash(op, { label: /:renameFile:res$/ });
		await recoverClean(w);
		const c = w.journal()[0]?.chosenPath ?? "";
		expect(c).toContain("(conflit A ");
		expect(w.vault.text(c)).toBe("v2");
		expect(w.vault.text("x.png")).toBeUndefined();
		expect(w.rows("base").has("x.png")).toBe(false);
		expect(w.rows("base").get(c)?.sha256).toBe(sha("v2"));
	});

	it("binary lost race: crash after the local rename → C", async () => {
		const { w, op } = await setup("x.png");
		w.when(/:renameFile$/, () => {
			w.remoteFile("x.png", "theirs", false);
		});
		await w.runAndCrash(op, { label: /:host:rename$/, after: true });
		await recoverClean(w);
		const c = w.journal()[0]?.chosenPath ?? "";
		expect(w.vault.text(c)).toBe("v2");
		expect(w.rows("base").get(c)?.sha256).toBe(sha("v2"));
	});

	it("temporary renamed away by someone else: drop", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:getFile$/ });
		const tmp = w.journal()[0]?.result?.uuid ?? "";
		w.server.admin.rename(tmp, "elsewhere.md");
		await recoverClean(w);
		expect(w.remoteFiles().get("a.md")).toBe("v1");
	});
});

// ---------------------------------------------------------------- merge

describe("merge recovery", () => {
	const base = "one\ntwo\nthree\n";
	const ours = "ONE\ntwo\nthree\n";
	const theirs = "one\ntwo\nTHREE\n";
	const merged = "ONE\ntwo\nTHREE\n";

	async function setup() {
		const w = await world();
		const { meta } = w.synced("m.md", base);
		w.vault.seed("m.md", ours);
		const t = w.remoteNewVersion("m.md", meta, theirs);
		const op: PlanOp = {
			kind: "merge",
			path: "m.md",
			baseFileId: meta.fileId,
			theirsUuid: t.uuid,
			oursSha: sha(ours),
		};
		return { w, op, theirsUuid: t.uuid };
	}

	/** End state of the note after recovery. */
	const state = (w: World) => ({
		local: w.vault.text("m.md"),
		remote: w.remoteFiles(),
		base: w.rows("base").get("m.md")?.sha256,
	});
	const done = { local: merged, remote: new Map([["m.md", merged]]), base: sha(merged) };

	it("crash during the base/theirs downloads: drop", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:download:res$/, nth: 2 });
		await recoverClean(w);
		expect(w.vault.text("m.md")).toBe(ours);
	});

	it("crash after ours went to the archive (not marked): drop, the extra archive entry is harmless", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:uploadNew:res$/ });
		await recoverClean(w);
		expect([...w.archive().values()]).toEqual([ours]);
		expect(w.vault.text("m.md")).toBe(ours);
	});

	it("crash after the temporary landed (no result): listed, hashed, claimed, written", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:uploadNew:res$/, nth: 2 });
		await recoverClean(w);
		expect(state(w)).toEqual(done);
	});

	it("crash after the claim: re-download the merged text, write, C", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:renameFile:res$/ });
		await recoverClean(w);
		expect(state(w)).toEqual(done);
		expect(w.rows("engineWrites").get("m.md")?.prevBase.sha256).toBe(sha(ours));
	});

	it("crash with a torn 2a write: kept as a conflict copy, base dropped", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:host:process:rest$/ });
		await recoverClean(w);
		expect(w.vault.text("m.md")).toBeUndefined();
		const copy = [...w.localFiles().keys()].find((p) => p.includes("(conflit A "));
		expect(copy).toBeDefined();
		expect(w.rows("base").has("m.md")).toBe(false);
		expect(w.remoteFiles().get("m.md")).toBe(merged);
	});

	it("crash before C with the merged text on disk: C", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:host:process:rest$/, after: true });
		await recoverClean(w);
		expect(state(w)).toEqual(done);
	});

	it("crash with the temporary claimed but nothing written yet: redo the write", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:host:process$/ });
		await recoverClean(w);
		expect(state(w)).toEqual(done);
	});

	it("still a temporary and u1 replaced meanwhile: temporary trashed, drop", async () => {
		const { w, op, theirsUuid } = await setup();
		await w.runAndCrash(op, { label: /:getFile$/ });
		const t = w.server.fileNow(theirsUuid);
		if (!t) throw new Error("theirs");
		w.remoteNewVersion("m.md", t, "newer");
		await recoverClean(w);
		expect(w.remoteFiles()).toEqual(new Map([["m.md", "newer"]]));
		expect(w.vault.text("m.md")).toBe(ours);
	});
});

// ---------------------------------------------------------------- conflict

describe("conflict recovery", () => {
	async function setup() {
		const w = await world();
		const { meta } = w.synced("x.bin", "base");
		w.vault.seed("x.bin", "ours");
		const t = w.remoteNewVersion("x.bin", meta, "theirs");
		const op: PlanOp = {
			kind: "conflict",
			path: "x.bin",
			conflictPath: "x (c).bin",
			theirsUuid: t.uuid,
			oursSha: sha("ours"),
		};
		return { w, op };
	}

	it("crash before the local rename: drop", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:host:rename$/ });
		await recoverClean(w);
		expect(w.vault.text("x.bin")).toBe("ours");
		expect(w.rows("base").has("x.bin")).toBe(true);
	});

	it("crash after the local rename (step 4): mark, upload, C", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:host:rename$/, after: true });
		await recoverClean(w);
		expect(w.remoteFiles().get("x (c).bin")).toBe("ours");
		expect(w.rows("base").has("x.bin")).toBe(false);
		expect(w.rows("base").get("x (c).bin")?.sha256).toBe(sha("ours"));
	});

	it("crash after step 5 (marked), before the upload: upload, C", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:uploadNew$/ });
		expect(w.journal()[0]?.step).toBe("renamed-local");
		await recoverClean(w);
		expect(w.remoteFiles().get("x (c).bin")).toBe("ours");
	});

	it("crash after the upload (step 6): c on the server → drop (N,N adopts)", async () => {
		const { w, op } = await setup();
		await w.runAndCrash(op, { label: /:uploadNew:res$/ });
		await recoverClean(w);
		expect(w.journal()).toEqual([]);
		expect(w.remoteFiles().get("x (c).bin")).toBe("ours");
		expect(w.rows("base").has("x (c).bin")).toBe(false);
	});
});

// ---------------------------------------------------------------- download

describe("download recovery", () => {
	async function binary() {
		const w = await world();
		const { meta } = w.synced("a.png", "v1");
		const t = w.remoteNewVersion("a.png", meta, "v2");
		const op: PlanOp = { kind: "download", path: "a.png", uuid: t.uuid, expectedSha: sha("v1") };
		return { w, op };
	}

	async function note() {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		const t = w.remoteNewVersion("a.md", meta, "v2-longer");
		const op: PlanOp = { kind: "download", path: "a.md", uuid: t.uuid, expectedSha: sha("v1") };
		return { w, op };
	}

	it("crash after S / during the download: drop", async () => {
		const { w, op } = await binary();
		await w.runAndCrash(op, { label: /:download$/ });
		await recoverClean(w);
		expect(w.vault.text("a.png")).toBe("v1");
	});

	it("2b, partial temporary: removed, drop", async () => {
		const { w, op } = await binary();
		await w.runAndCrash(op, { label: /:fs:writeNew:rest$/ });
		await recoverClean(w);
		expect([...w.vault.files().keys()]).toEqual(["a.png"]);
		expect(w.vault.text("a.png")).toBe("v1");
	});

	it("2b, complete temporary, p unchanged: temporary removed, drop", async () => {
		const { w, op } = await binary();
		await w.runAndCrash(op, { label: /:fs:rename$/ });
		await recoverClean(w);
		expect([...w.vault.files().keys()]).toEqual(["a.png"]);
	});

	it("2b, p set aside: put back, drop", async () => {
		const { w, op } = await binary();
		await w.runAndCrash(op, { label: /:fs:rename$/, nth: 2 });
		await recoverClean(w);
		expect([...w.vault.files().keys()]).toEqual(["a.png"]);
		expect(w.vault.text("a.png")).toBe("v1");
	});

	it("2b, temporary renamed onto p: displaced hashed (= expected → removed), C", async () => {
		const { w, op } = await binary();
		await w.runAndCrash(op, { label: /:fs:rename$/, nth: 2, after: true });
		await recoverClean(w);
		expect([...w.vault.files().keys()]).toEqual(["a.png"]);
		expect(w.vault.text("a.png")).toBe("v2");
		expect(w.rows("base").get("a.png")?.sha256).toBe(sha("v2"));
	});

	it("2b, set-aside file edited during the window: restored under a conflict name, C", async () => {
		const { w, op } = await binary();
		await w.runAndCrash(op, { label: /:fs:rename$/, nth: 2, after: true });
		const displaced = [...w.vault.files().keys()].find((p) => p.startsWith(".obsidx/displaced/")) ?? "";
		expect(displaced).not.toBe("");
		w.vault.userWrite(displaced, enc("typed"));
		await recoverClean(w);
		expect([...w.localFiles().values()].sort()).toEqual(["typed", "v2"]);
		expect(w.vault.text("a.png")).toBe("v2");
	});

	it("2a in place, nothing written: drop", async () => {
		const { w, op } = await note();
		await w.runAndCrash(op, { label: /:host:process$/ });
		await recoverClean(w);
		expect(w.vault.text("a.md")).toBe("v1");
	});

	it("2a in place, written: C", async () => {
		const { w, op } = await note();
		await w.runAndCrash(op, { label: /:host:process:rest$/, after: true });
		await recoverClean(w);
		expect(w.vault.text("a.md")).toBe("v2-longer");
		expect(w.rows("base").get("a.md")?.sha256).toBe(sha("v2-longer"));
	});

	it('restored version (§2 "Versions précédentes"), written: C keeps the base row for a new version', async () => {
		const w = await world();
		const { base } = w.synced("a.md", "v1");
		const old = w.remoteFile("old/a.md", "v0-older");
		const op: PlanOp = { kind: "download", path: "a.md", uuid: old.uuid, expectedSha: sha("v1"), restore: true };
		await w.runAndCrash(op, { label: /:host:process:rest$/, after: true });
		await recoverClean(w);
		expect(w.vault.text("a.md")).toBe("v0-older");
		expect(w.rows("base").get("a.md")).toEqual({ ...base, verifyOnce: true });
		expect(w.rows("engineWrites").size).toBe(0);
	});

	it("2a in place, torn: conflict copy, base dropped (the next cycle downloads)", async () => {
		const { w, op } = await note();
		await w.runAndCrash(op, { label: /:host:process:rest$/ });
		await recoverClean(w);
		expect(w.vault.text("a.md")).toBeUndefined();
		expect(w.rows("base").has("a.md")).toBe(false);
		expect([...w.localFiles().keys()][0]).toContain("(conflit A ");
	});

	it("∅,N, crash after the temporary was renamed onto p: C", async () => {
		const w = await world();
		const m = w.remoteFile("n.png", "new");
		await w.runAndCrash(
			{ kind: "download", path: "n.png", uuid: m.uuid, expectedSha: null },
			{ label: /kv:commit/, nth: 3 },
		);
		await recoverClean(w);
		expect(w.rows("base").get("n.png")?.sha256).toBe(sha("new"));
	});
});

// ---------------------------------------------------------------- retire, trash, moves

describe("retire recovery", () => {
	it("crash after the move: archived by us → C (deletion counted once)", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		await w.runAndCrash(
			{ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" },
			{ label: /:moveFile:res$/ },
		);
		await recoverClean(w);
		expect(w.rows("base").size).toBe(0);
		expect(w.rows("meta").get("meta")?.deleteWindow).toHaveLength(1);
	});

	it("crash before the move: re-run from the fresh check", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		await w.runAndCrash({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" }, { label: /:getFile$/ });
		await recoverClean(w);
		expect(w.remoteFiles().size).toBe(0);
		expect(w.archive().size).toBe(1);
	});
});

describe('restore-retired recovery (§2 "Dossiers")', () => {
	it("a retirement with its folder crashed after the move records the file at recovery", async () => {
		const w = await world();
		const { meta } = w.synced("d/a.md", "v1");
		await w.runAndCrash(
			{ kind: "retire", path: "d/a.md", uuid: meta.uuid, reason: "d", folderUuid: meta.folderUuid },
			{ label: /:moveFile:res$/ },
		);
		await recoverClean(w);
		expect(w.rows("meta").get("meta")?.folderRetirements).toEqual([
			{ uuid: meta.uuid, path: "d/a.md", folderUuid: meta.folderUuid },
		]);
	});

	it("a restore crashed before or after its move ends with the file in its folder and the record dropped", async () => {
		for (const label of [/:getFile$/, /:moveFile:res$/]) {
			const w = await world();
			const { meta } = w.synced("d/a.md", "v1");
			const retire: PlanOp = {
				kind: "retire",
				path: "d/a.md",
				uuid: meta.uuid,
				reason: "d",
				folderUuid: meta.folderUuid,
			};
			expect(await w.run(retire)).toBe("done");
			w.server.admin.renameFolder(meta.folderUuid, "e");
			w.restart();
			await w.runAndCrash(
				{ kind: "restore-retired", path: "e/a.md", uuid: meta.uuid, folderUuid: meta.folderUuid },
				{ label },
			);
			await recoverClean(w);
			expect(w.remoteFiles()).toEqual(new Map([["e/a.md", "v1"]]));
			expect(w.archive().size).toBe(0);
			expect(w.rows("meta").get("meta")?.folderRetirements).toBeUndefined();
		}
	});
});

describe("local-trash recovery", () => {
	const op: PlanOp = { kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" };

	it("crash after the trash: p absent → C", async () => {
		const w = await world();
		w.synced("a.md", "v1");
		await w.runAndCrash(op, { label: /:host:trashFile$/, after: true });
		await recoverClean(w);
		expect(w.rows("base").size).toBe(0);
		expect(w.rows("meta").get("meta")?.deleteWindow).toHaveLength(1);
	});

	it("crash before the trash: p present → drop", async () => {
		const w = await world();
		w.synced("a.md", "v1");
		await w.runAndCrash(op, { label: /:host:trashFile$/ });
		await recoverClean(w);
		expect(w.rows("base").has("a.md")).toBe(true);
	});
});

describe("remote-move recovery", () => {
	it("crash after the rename: at toPath → C; before: drop", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		const op: PlanOp = { kind: "remote-move", path: "a.md", toPath: "b.md", uuid: meta.uuid };
		await w.runAndCrash(op, { label: /:renameFile:res$/ });
		await recoverClean(w);
		expect(w.rows("base").get("b.md")?.uuid).toBe(meta.uuid);

		const { meta: c } = w.synced("c.md", "y");
		await w.runAndCrash(
			{ kind: "remote-move", path: "c.md", toPath: "d/c.md", uuid: c.uuid },
			{ label: /:moveFile$/ },
		);
		await recoverClean(w);
		expect(w.rows("base").has("c.md")).toBe(true);
	});
});

describe("local-move recovery", () => {
	it("crash after the rename: C; before: drop", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		await w.runAndCrash(
			{ kind: "local-move", path: "a.md", toPath: "b.md", uuid: meta.uuid },
			{ label: /:host:rename$/, after: true },
		);
		await recoverClean(w);
		expect(w.rows("base").get("b.md")?.uuid).toBe(meta.uuid);

		const { meta: c } = w.synced("c.md", "y");
		await w.runAndCrash(
			{ kind: "local-move", path: "c.md", toPath: "d.md", uuid: c.uuid },
			{ label: /:host:rename$/ },
		);
		await recoverClean(w);
		expect(w.rows("base").has("c.md")).toBe(true);
	});

	it("into the file's own name: a crash with the file in its temporary finishes the move", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		await w.runAndCrash(
			{ kind: "local-move", path: "a.md", toPath: "a.md/a.md", uuid: meta.uuid },
			{ label: /:fs:rename$/, after: true },
		);
		expect([...w.localFiles().keys()]).toEqual([expect.stringMatching(/^\.obsidx-tmp-/)]);
		await recoverClean(w);
		expect(w.localFiles()).toEqual(new Map([["a.md/a.md", "x"]]));
		expect(w.rows("base").get("a.md/a.md")?.uuid).toBe(meta.uuid);
		expect(phases(w)).toEqual(["done"]);
	});
});

describe("case-rename recovery", () => {
	it("remote: name taken → C; not yet → drop", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		await w.runAndCrash(
			{ kind: "case-rename", side: "remote", path: "a.md", toPath: "A.md", uuid: meta.uuid },
			{ label: /:renameFile:res$/ },
		);
		await recoverClean(w);
		expect(w.rows("base").get("A.md")?.uuid).toBe(meta.uuid);
		const { meta: b } = w.synced("b.md", "y");
		await w.runAndCrash(
			{ kind: "case-rename", side: "remote", path: "b.md", toPath: "B.md", uuid: b.uuid },
			{ label: /:renameFile$/ },
		);
		await recoverClean(w);
		expect(w.rows("base").has("b.md")).toBe(true);
	});

	async function local() {
		const w = await world({ vault: { caseSensitive: false } });
		const { meta } = w.synced("a.md", "x");
		const op: PlanOp = { kind: "case-rename", side: "local", path: "a.md", toPath: "A.md", uuid: meta.uuid };
		return { w, op, meta };
	}

	it("local: temporary present and target free → finish", async () => {
		const { w, op } = await local();
		await w.runAndCrash(op, { label: /:fs:rename$/, after: true });
		expect([...w.vault.files().keys()][0]).toContain(".obsidx-tmp-");
		await recoverClean(w);
		expect([...w.vault.files().keys()]).toEqual(["A.md"]);
		expect(w.rows("base").has("A.md")).toBe(true);
	});

	it("local: temporary present and target occupied → the temporary takes a conflict name", async () => {
		const { w, op } = await local();
		await w.runAndCrash(op, { label: /:fs:rename$/, after: true });
		w.vault.userWrite("A.md", enc("intruder"));
		await recoverClean(w);
		expect([...w.localFiles().values()].sort()).toEqual(["intruder", "x"]);
		expect(w.rows("base").has("a.md")).toBe(false);
	});

	it("local: temporary gone and target present → C; nothing done → drop", async () => {
		const { w, op } = await local();
		await w.runAndCrash(op, { label: /:fs:rename$/, nth: 2, after: true });
		await recoverClean(w);
		expect(w.rows("base").has("A.md")).toBe(true);
		const w2 = await local();
		await w2.w.runAndCrash(w2.op, { label: /:fs:rename$/ });
		await recoverClean(w2.w);
		expect(w2.w.rows("base").has("a.md")).toBe(true);
	});
});

describe("purge recovery", () => {
	it("crash after the trash: re-run sees TRASHED → C", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		await w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" });
		await w.runAndCrash({ kind: "purge-archive", uuid: meta.uuid }, { label: /:trash:res$/ });
		await recoverClean(w);
		expect(w.server.fileNow(meta.uuid)?.status).toBe("TRASHED");
	});
});

// ---------------------------------------------------------------- orphans

describe("remote orphans", () => {
	const DAY = 24 * 60 * 60 * 1000;

	async function orphan(target: string, content: string, pred: string | null) {
		const w = await world();
		const folder = w.folder("");
		const meta = w.server.admin.upload(folder, tempName("zzzzzzzzzzzz", pred, target), enc(content));
		w.seedRows("remote", meta.uuid, {
			meta,
			firstSeenAt: w.clock.now() - DAY - 1000,
			observations: 1,
			unconfirmed: false,
		});
		await flush();
		return { w, meta };
	}

	it("identical to the occupant → trashed", async () => {
		const { w } = await orphan("a.md", "same", null);
		w.synced("a.md", "same");
		await flush();
		await recoverClean(w);
		expect(w.remoteFiles()).toEqual(new Map([["a.md", "same"]]));
	});

	it("predecessor archived ~e~ under the same name, target empty → claims the target", async () => {
		const w0 = await world();
		const { meta: u0 } = w0.synced("a.md", "v1");
		await w0.run({ kind: "retire", path: "a.md", uuid: u0.uuid, reason: "e" });
		const tmp = w0.server.admin.upload(w0.folder(""), tempName("zzzzzzzzzzzz", u0.uuid, "a.md"), enc("v2"));
		w0.seedRows("remote", tmp.uuid, {
			meta: tmp,
			firstSeenAt: w0.clock.now() - DAY - 1000,
			observations: 1,
			unconfirmed: false,
		});
		const archived = w0.server.fileNow(u0.uuid);
		if (archived) w0.seedRemote(archived);
		// The connection has a server clock: the orphan's age is measured on it.
		// (refreshed by the cycle's ingest, which runs before recovery).
		await w0.advance(DAY + 1000);
		await w0.remote.getFolder(w0.rootUuid);
		await recoverClean(w0);
		expect(w0.remoteFiles()).toEqual(new Map([["a.md", "v2"]]));
	});

	it("otherwise → conflict name; young orphans are left alone", async () => {
		const { w } = await orphan("a.md", "mine", null);
		w.remoteFile("a.md", "theirs");
		const young = w.server.admin.upload(w.folder(""), tempName("yyyyyyyyyyyy", null, "b.md"), enc("young"));
		w.seedRemote(young);
		await flush();
		expect(await w.recover()).toEqual({ deferred: false });
		const files = w.remoteTree();
		expect([...files.entries()].find(([p]) => p.includes("(conflit A "))?.[1]).toBe("mine");
		expect(files.get(tempName("yyyyyyyyyyyy", null, "b.md"))).toBe("young");
	});
});

describe("local orphans", () => {
	it("a temporary equal to its target is removed; a different one gets a conflict name; a lone one takes its target", async () => {
		const w = await world();
		w.vault.seed("a.png", "same");
		w.vault.seed("a.png.obsidx-tmp-zzzzzzzzzzzz", "same");
		w.vault.seed("b.png", "mine");
		w.vault.seed("b.png.obsidx-tmp-zzzzzzzzzzzz", "other");
		w.vault.seed("c.png.obsidx-tmp-zzzzzzzzzzzz", "lone");
		await w.recover(w.localOrphans());
		expect(w.vault.text("a.png")).toBe("same");
		expect(w.vault.text("c.png")).toBe("lone");
		expect([...w.localFiles().values()].sort()).toEqual(["lone", "mine", "other", "same"]);
		expect(w.violations()).toEqual([]);
	});

	it("a set-aside file equal to a synced local file is removed, otherwise restored under a conflict name", async () => {
		const w = await world();
		w.synced("a.png", "v1");
		w.vault.seed(".obsidx/displaced/zzzzzzzzzzzz", "v1");
		w.vault.seed(".obsidx/displaced/yyyyyyyyyyyy", "unique");
		await w.recover(w.localOrphans());
		expect([...w.localFiles().values()].sort()).toEqual(["unique", "v1"]);
		expect(w.violations()).toEqual([]);
	});

	it("leftovers of a live op are left to its recovery", async () => {
		const w = await world();
		// A new version whose temporary is not found yet stays started (in transition).
		const row = await w.plan({ kind: "new-version", path: "a.png", predecessorUuid: "u", expectedSha: "x" });
		await w.kv.transact((tx) => tx.put("journal", row.opId, { ...row, phase: "started", startedAt: 0 }));
		w.vault.seed(`a.png.obsidx-tmp-${row.opId}`, "tmp");
		w.vault.seed(`.obsidx/displaced/${row.opId}`, "set aside");
		await w.recover({ localTemps: [`a.png.obsidx-tmp-${row.opId}`], displaced: [`.obsidx/displaced/${row.opId}`] });
		expect(w.vault.text(`a.png.obsidx-tmp-${row.opId}`)).toBe("tmp");
	});
});

// ---------------------------------------------------------------- edge cases

describe("recovery edge cases", () => {
	it("a journaled adopt/forget (never written by the executor) is dropped", async () => {
		const w = await world();
		await w.kv.transact((tx) =>
			tx.put("journal", "f", {
				opId: "f",
				op: { kind: "forget", path: "a" },
				phase: "started",
				createdAt: 0,
				startedAt: 0,
			}),
		);
		await recoverClean(w);
		expect(w.journal()).toEqual([]);
	});

	it("an unlinked store refuses to recover", async () => {
		const w = await world();
		await w.kv.transact((tx) => tx.delete("meta", "meta"));
		await expect(w.recover()).rejects.toThrow(/not linked/);
	});

	it("new version in a folder unknown to the tree, or gone: counted as an absent listing", async () => {
		const w = await world();
		const { meta } = w.synced("d/a.md", "v1");
		w.vault.seed("d/a.md", "v2");
		await w.runAndCrash(
			{ kind: "new-version", path: "d/a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") },
			{ label: /:uploadNew$/ },
		);
		const folder = meta.folderUuid;
		w.server.admin.deletePermanently({ uuid: folder, type: "folder" });
		expect(await w.recover()).toEqual({ deferred: true });
		await w.kv.transact((tx) => tx.delete("folders", folder));
		expect(await w.recover()).toEqual({ deferred: true });
		await w.advance(61_000);
		await recoverClean(w);
	});

	it("an auth error while reading back a temporary propagates", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		await w.runAndCrash(
			{ kind: "new-version", path: "a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") },
			{ label: /:getFile$/ },
		);
		w.remote.getFile = () => Promise.reject(new InternxtHttpError("get", 401, "{}", undefined));
		await expect(w.recover()).rejects.toThrow();
		const w2 = await world();
		w2.vault.seed("a.md", "v2");
		const m2 = w2.synced("b.md", "x").meta;
		await w2.runAndCrash(
			{ kind: "new-version", path: "a.md", predecessorUuid: m2.uuid, expectedSha: sha("v2") },
			{ label: /:uploadNew$/ },
		);
		w2.remote.list = () => Promise.reject(new InternxtHttpError("list", 401, "{}", undefined));
		await expect(w2.recover()).rejects.toThrow();
	});

	it("merge claimed, local note deleted meanwhile: base dropped, the merged version comes back", async () => {
		const w = await world();
		const { meta } = w.synced("m.md", "one\ntwo\nthree\n");
		w.vault.seed("m.md", "ONE\ntwo\nthree\n");
		const t = w.remoteNewVersion("m.md", meta, "one\ntwo\nTHREE\n");
		await w.runAndCrash(
			{
				kind: "merge",
				path: "m.md",
				baseFileId: meta.fileId,
				theirsUuid: t.uuid,
				oursSha: sha("ONE\ntwo\nthree\n"),
			},
			{ label: /:renameFile:res$/ },
		);
		w.vault.userWrite("m.md", enc(""));
		w.vault.userDelete("m.md");
		await recoverClean(w);
		expect(w.rows("base").has("m.md")).toBe(false);
		expect(w.remoteFiles().get("m.md")).toBe("ONE\ntwo\nTHREE\n");
	});

	it("merge claimed on a note outside the index: rewritten through 2b", async () => {
		const w = await world();
		const { meta } = w.synced(".n/m.md", "one\ntwo\nthree\n");
		w.vault.seed(".n/m.md", "ONE\ntwo\nthree\n");
		const t = w.remoteNewVersion(".n/m.md", meta, "one\ntwo\nTHREE\n");
		await w.runAndCrash(
			{
				kind: "merge",
				path: ".n/m.md",
				baseFileId: meta.fileId,
				theirsUuid: t.uuid,
				oursSha: sha("ONE\ntwo\nthree\n"),
			},
			{ label: /:renameFile:res$/ },
		);
		await recoverClean(w);
		expect(w.vault.text(".n/m.md")).toBe("ONE\ntwo\nTHREE\n");
	});

	it("download: our bytes on p with the remote row gone are read back; foreign bytes in 2b mode drop", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		const t = w.remoteNewVersion("a.md", meta, "v2-longer");
		await w.runAndCrash(
			{ kind: "download", path: "a.md", uuid: t.uuid, expectedSha: sha("v1") },
			{ label: /:host:process:rest$/, after: true },
		);
		await w.kv.transact((tx) => tx.delete("remote", t.uuid));
		await recoverClean(w);
		expect(w.rows("base").get("a.md")?.uuid).toBe(t.uuid);

		const w2 = await world();
		const { meta: m2 } = w2.synced("a.png", "v1");
		const t2 = w2.remoteNewVersion("a.png", m2, "v2");
		await w2.runAndCrash(
			{ kind: "download", path: "a.png", uuid: t2.uuid, expectedSha: sha("v1") },
			{ label: /:fs:rename$/ },
		);
		w2.vault.userWrite("a.png", enc("user"));
		await recoverClean(w2);
		expect(w2.vault.text("a.png")).toBe("user");
	});

	it("download, p recreated by the user after being set aside: the set-aside file is settled", async () => {
		const w = await world();
		const { meta } = w.synced("a.png", "v1");
		const t = w.remoteNewVersion("a.png", meta, "v2");
		await w.runAndCrash(
			{ kind: "download", path: "a.png", uuid: t.uuid, expectedSha: sha("v1") },
			{ label: /:fs:rename$/, nth: 2 },
		);
		w.vault.userWrite("a.png", enc("user"));
		await recoverClean(w);
		expect([...w.localFiles().values()]).toEqual(["user"]);
	});

	it("remote move: u0 moved out of the root or gone → drop", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		await w.runAndCrash(
			{ kind: "remote-move", path: "a.md", toPath: "b.md", uuid: meta.uuid },
			{ label: /:renameFile$/ },
		);
		w.server.admin.move(meta.uuid, w.server.accountRoot);
		await recoverClean(w);
		expect(w.rows("base").has("a.md")).toBe(true);
		await w.runAndCrash(
			{ kind: "remote-move", path: "a.md", toPath: "b.md", uuid: meta.uuid },
			{ label: /:renameFile$/ },
		);
		w.server.admin.deletePermanently({ uuid: meta.uuid, type: "file" });
		w.remote.getFile = () => Promise.reject(new InternxtHttpError("get", 404, "{}", undefined));
		await recoverClean(w);
	});

	it("case rename recovery with the base row already gone commits nothing more", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		await w.runAndCrash(
			{ kind: "case-rename", side: "remote", path: "a.md", toPath: "A.md", uuid: meta.uuid },
			{ label: /:renameFile:res$/ },
		);
		await w.kv.transact((tx) => tx.delete("base", "a.md"));
		await recoverClean(w);
		expect(w.rows("base").size).toBe(0);
	});
});

describe("orphan edge cases", () => {
	const DAY = 24 * 60 * 60 * 1000;

	it("remote orphan: occupant differs → conflict name; a 404 on it is skipped; auth errors propagate", async () => {
		const w = await world();
		w.synced("a.md", "theirs");
		const meta = w.server.admin.upload(w.folder(""), tempName("zzzzzzzzzzzz", "00000000", "a.md"), enc("mine"));
		w.seedRows("remote", meta.uuid, {
			meta,
			firstSeenAt: w.clock.now() - DAY - 1,
			observations: 1,
			unconfirmed: false,
		});
		const gone = w.server.admin.upload(w.folder(""), tempName("xxxxxxxxxxxx", null, "g.md"), enc("g"));
		w.seedRows("remote", gone.uuid, {
			meta: gone,
			firstSeenAt: w.clock.now() - DAY - 1,
			observations: 1,
			unconfirmed: false,
		});
		w.server.admin.deletePermanently({ uuid: gone.uuid, type: "file" });
		await flush();
		expect(await w.recover()).toEqual({ deferred: false });
		expect([...w.remoteFiles().values()].sort()).toEqual(["mine", "theirs"]);

		const w2 = await world();
		const m2 = w2.server.admin.upload(w2.folder(""), tempName("zzzzzzzzzzzz", null, "a.md"), enc("x"));
		w2.seedRows("remote", m2.uuid, {
			meta: m2,
			firstSeenAt: w2.clock.now() - DAY - 1,
			observations: 1,
			unconfirmed: false,
		});
		await flush();
		w2.remote.download = () => Promise.reject(new InternxtHttpError("dl", 401, "{}", undefined));
		await expect(w2.recover()).rejects.toThrow();
	});

	it("remote orphan: target claimed by someone else meanwhile (409) → conflict name", async () => {
		const w0 = await world();
		const { meta: u0 } = w0.synced("a.md", "v1");
		await w0.run({ kind: "retire", path: "a.md", uuid: u0.uuid, reason: "e" });
		const archived = w0.server.fileNow(u0.uuid);
		if (archived) w0.seedRemote(archived);
		const tmp = w0.server.admin.upload(w0.folder(""), tempName("zzzzzzzzzzzz", u0.uuid, "a.md"), enc("v2"));
		w0.seedRows("remote", tmp.uuid, {
			meta: tmp,
			firstSeenAt: w0.clock.now() - DAY - 1,
			observations: 1,
			unconfirmed: false,
		});
		await flush();
		w0.remote.lastServerDate = () => null;
		w0.when(/:renameFile$/, () => {
			w0.remoteFile("a.md", "intruder", false);
		});
		expect(await w0.recover()).toEqual({ deferred: false });
		expect([...w0.remoteFiles().values()].sort()).toEqual(["intruder", "v2"]);
	});

	it("local orphans without a parsable opId or a readable file are handled safely", async () => {
		const w = await world();
		w.vault.seed("x.obsidx-tmp", "odd");
		w.vault.seed(".obsidx-tmp-zzzzzzzzzzzz-00000000-k.md", "case tmp");
		await w.recover({
			localTemps: ["x.obsidx-tmp", ".obsidx-tmp-zzzzzzzzzzzz-00000000-k.md", "missing.obsidx-tmp-zzzzzzzzzzzz"],
			displaced: [".obsidx/displaced/none"],
		});
		expect(w.vault.text("x")).toBe("odd");
		expect(w.vault.text("k.md")).toBe("case tmp");
	});

	it("a displaced file matching a base hash whose local file changed is restored, not removed", async () => {
		const w = await world();
		w.synced("a.png", "v1");
		w.vault.seed("a.png", "v2");
		w.vault.seed(".obsidx/displaced/zzzzzzzzzzzz", "v1");
		await w.recover(w.localOrphans());
		expect([...w.localFiles().values()].sort()).toEqual(["v1", "v2"]);
	});
});

// ---------------------------------------------------------------- review regressions

describe("review regressions", () => {
	async function newVersion() {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		const op: PlanOp = { kind: "new-version", path: "a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") };
		return { w, meta, op };
	}

	/** Renames the archived predecessor as a late second retirement by another op would. */
	function reArchive(w: World, uuid: string): void {
		const archived = [...w.server.tree(w.rootUuid)].find(([, f]) => f.uuid === uuid);
		const parsed = parseArchiveName(archived?.[0].split("/").pop() ?? "");
		if (!parsed) throw new Error("predecessor not archived");
		w.server.admin.rename(uuid, archiveName(parsed.original, "e", "zzzzzzzzzzzz", parsed.uuid8, parsed.sha8));
	}

	it("claimed, then the archived predecessor re-archived by another op: C without a second claim", async () => {
		const { w, meta, op } = await newVersion();
		const row = await w.runAndCrash(op, { label: /:renameFile:res$/ });
		reArchive(w, meta.uuid);
		const temp = w.journal().find((o) => o.opId === row.opId)?.result?.uuid;
		const rename = vi.spyOn(w.remote, "renameFile");
		const trash = vi.spyOn(w.remote, "trash");
		await recoverClean(w);
		expect(rename).not.toHaveBeenCalled();
		expect(trash).not.toHaveBeenCalled();
		expect(w.remoteFiles()).toEqual(new Map([["a.md", "v2"]]));
		expect(w.rows("base").get("a.md")).toMatchObject({ uuid: temp, sha256: sha("v2") });
		expect(phases(w)).toEqual(["done"]);
	});

	it("still a temporary, predecessor archived ~e~ under another opId: linked by uuid, claimed", async () => {
		const { w, meta, op } = await newVersion();
		await w.runAndCrash(op, { label: /:moveFile:res$/ });
		reArchive(w, meta.uuid);
		await recoverClean(w);
		expect(w.remoteFiles()).toEqual(new Map([["a.md", "v2"]]));
		expect(w.rows("base").get("a.md")?.sha256).toBe(sha("v2"));
	});

	it("2b sets p aside under a name that carries its path", async () => {
		const w = await world();
		const { meta } = w.synced("sub/a.png", "v1");
		const t = w.remoteNewVersion("sub/a.png", meta, "v2");
		const op: PlanOp = { kind: "download", path: "sub/a.png", uuid: t.uuid, expectedSha: sha("v1") };
		const row = await w.runAndCrash(op, { label: /:fs:rename$/, nth: 2, after: true });
		const displaced = [...w.vault.files().keys()].filter((p) => p.startsWith(".obsidx/displaced/"));
		expect(displaced).toEqual([`.obsidx/displaced/${row.opId}-sub%2Fa.png`]);
		expect(displacedPath(row.opId, "sub/a.png")).toBe(displaced[0]);
		await recoverClean(w);
	});

	it("an orphan set-aside file is restored next to its original path, under the device's conflict name", async () => {
		const w = await world();
		w.vault.seed(".obsidx/displaced/zzzzzzzzzzzz-sub%2Fx.png", "unique");
		await w.recover(w.localOrphans());
		const restored = [...w.localFiles()];
		expect(restored).toHaveLength(1);
		expect(restored[0]?.[0]).toMatch(/^sub\/x \(conflit A \d{4}-\d{2}-\d{2} \d{4}\)\.png$/);
		expect(restored[0]?.[1]).toBe("unique");
		expect(w.violations()).toEqual([]);
	});

	it("displaced names: escaped path, then base name, then opId alone; unsafe or legacy names carry no path", () => {
		const id = "abcdefghijkl";
		expect(displacedPath(id, "a%b/c.md")).toBe(`.obsidx/displaced/${id}-a%25b%2Fc.md`);
		expect(parseDisplaced(displacedPath(id, "a%b/c.md"))).toEqual({ opId: id, path: "a%b/c.md" });
		const deep = `${"d/".repeat(130)}x.png`;
		expect(displacedPath(id, deep)).toBe(`.obsidx/displaced/${id}-x.png`);
		expect(displacedPath(id, `${"n".repeat(250)}.png`)).toBe(`.obsidx/displaced/${id}`);
		expect(parseDisplaced(`.obsidx/displaced/${id}`)).toEqual({ opId: id, path: null });
		expect(parseDisplaced(`.obsidx/displaced/${id}-..%2Fx.md`)).toEqual({ opId: id, path: null });
		expect(parseDisplaced(`.obsidx/displaced/${id}-%E0%A4%A`)).toEqual({ opId: id, path: null });
		expect(parseDisplaced(".obsidx/displaced/none")).toEqual({ opId: "", path: null });
	});
});

describe('folder ops (§4, §2 "Dossiers")', () => {
	it("move-folder remote: a crash after the rename is committed by recovery; before it, dropped", async () => {
		const w = await world();
		w.synced("old/a.md", "a");
		const uuid = w.folder("old");
		const op: PlanOp = { kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid };
		await w.runAndCrash(op, { label: /renameFolder/, after: true });
		expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
		await w.recover();
		expect(w.journal().map((o) => o.phase)).toEqual(["done"]);
		expect([...w.rows("base").keys()]).toEqual(["new/a.md"]);
		const v = await world();
		const u2 = v.folder("p");
		await v.runAndCrash(
			{ kind: "move-folder", side: "remote", path: "p", toPath: "q", uuid: u2 },
			{ label: /renameFolder/ },
		);
		await v.recover();
		expect(v.journal()).toEqual([]);
		expect(v.server.folderNow(u2)?.plainName).toBe("p");
	});

	it("move-folder local: moved → committed; both present → dropped, never merged", async () => {
		const w = await world();
		w.synced("old/a.md", "a");
		const uuid = w.folder("old");
		await w.runAndCrash(
			{ kind: "move-folder", side: "local", path: "old", toPath: "new", uuid },
			{
				label: /fs:rename/,
				after: true,
			},
		);
		await w.recover();
		expect(w.journal().map((o) => o.phase)).toEqual(["done"]);
		expect([...w.rows("base").keys()]).toEqual(["new/a.md"]);
		const v = await world();
		await v.vault.mkdir("p");
		await v.runAndCrash(
			{ kind: "move-folder", side: "local", path: "p", toPath: "q", uuid },
			{ label: /fs:rename/ },
		);
		await v.vault.mkdir("q");
		await v.recover();
		expect(v.journal()).toEqual([]);
		expect(v.vault.folders()).toEqual(expect.arrayContaining(["p", "q"]));
	});

	it("case-only local folder rename: a crash between the two renames is finished from the temporary", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		w.synced("Notes/a.md", "a");
		const uuid = w.folder("Notes");
		await w.runAndCrash(
			{ kind: "move-folder", side: "local", path: "Notes", toPath: "notes", uuid },
			{
				label: /fs:rename/,
				after: true,
			},
		);
		expect(w.vault.folders().some((p) => p.includes(".obsidx-tmp"))).toBe(true);
		await w.recover();
		expect(w.vault.folders()).toContain("notes");
		expect(w.vault.text("notes/a.md")).toBe("a");
		expect([...w.rows("base").keys()]).toEqual(["notes/a.md"]);
	});

	it("case-only local folder rename: a folder written at the target meanwhile is never merged, the old one takes a conflict name", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		w.synced("Notes/a.md", "a");
		const uuid = w.folder("Notes");
		await w.runAndCrash(
			{ kind: "move-folder", side: "local", path: "Notes", toPath: "notes", uuid },
			{ label: /fs:rename/, after: true },
		);
		// While the app was closed, another program writes a note at the target.
		w.vault.userWrite("notes/b.md", new TextEncoder().encode("b"));
		await w.recover();
		expect(w.journal()).toEqual([]);
		expect(w.vault.folders().some((p) => p.includes(".obsidx-tmp"))).toBe(false);
		const kept = w.vault.folders().find((p) => p.startsWith("notes (conflit A "));
		expect(kept).toBeDefined();
		expect(w.vault.text(`${kept}/a.md`)).toBe("a");
		expect(w.vault.text("notes/b.md")).toBe("b");
		expect([...w.rows("base").keys()]).toEqual(["Notes/a.md"]);
	});

	it("create-folder local under a local file (still on its way out): dropped, never left started", async () => {
		const w = await world();
		w.vault.seed("a.md", "x");
		const row = await w.plan({ kind: "create-folder", side: "local", path: "a.md/d", uuid: w.folder("e") });
		await w.kv.transact((tx) => tx.put("journal", row.opId, { ...row, phase: "started", startedAt: 0 }));
		await recoverClean(w);
		expect(w.journal()).toEqual([]);
		expect(w.vault.text("a.md")).toBe("x");
	});

	it("create-folder: recovery runs it again (idempotent)", async () => {
		const w = await world();
		await w.vault.mkdir("Inbox");
		await w.runAndCrash(
			{ kind: "create-folder", side: "remote", path: "Inbox" },
			{ label: /createFolder/, after: true },
		);
		await w.recover();
		const inbox = w.server.allFolders().filter((f) => f.plainName === "Inbox");
		expect(inbox).toHaveLength(1);
		expect(w.rows("folderBase").get("Inbox")).toEqual({ path: "Inbox", uuid: inbox[0]?.uuid });
	});
});
