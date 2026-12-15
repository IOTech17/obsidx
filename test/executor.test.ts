/** Journal and executor protocols (executor-plan §2), run against the sim fakes. */

import { describe, expect, it, vi } from "vitest";

import { NameConflictError } from "../src/internxt/api";
import { InternxtHttpError } from "../src/internxt/http";
import { archiveName, execute, newRun, putBackProofs, save } from "../src/sync/executor";
import {
	drop,
	dropPlanned,
	finish,
	isJournaled,
	markStarted,
	newOpId,
	patch,
	purgeDone,
	recordPlan,
	startedOps,
} from "../src/sync/journal";
import { conflictPath, isOpId, parseArchiveName } from "../src/sync/paths";
import { DEFAULT_PROOF_DELAY_MS, plan } from "../src/sync/planner";
import { ensureFolder, FreshFolders, retryInPlace } from "../src/sync/remote-folders";
import type { BaseRow, LocalEntry, PlanOp } from "../src/sync/types";
import { enc, flush, sha, World } from "./exec-harness";
import { FsError } from "./sim/fake-vault";

const http = (status: number) => new InternxtHttpError("op", status, JSON.stringify({ message: "x" }), undefined);
const conflict409 = () => new NameConflictError(http(409));

async function world(opts?: ConstructorParameters<typeof World>[0]): Promise<World> {
	const w = new World(opts);
	await flush();
	return w;
}

/** Runs `p` while advancing virtual time (retry back-offs sleep on the clock). */
async function withTime<T>(w: World, p: Promise<T>): Promise<T> {
	const state = { done: false };
	void p.finally(() => (state.done = true)).catch(() => undefined);
	for (let i = 0; i < 50 && !state.done; i++) await w.advance(20_000);
	return p;
}

/** This month's archive, known before the op: the op creates no folder. */
function knownArchive(w: World): string {
	const d = new Date(w.sched.now);
	return w.folder(`.obsidx/archive/${String(d.getUTCFullYear())}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
}

/**
 * From the first call matching `label`, reads and write checks see the server as of just before `since` (what
 * another device wrote since is missing from a lagging replica) for 1.5 s of virtual time, then the present.
 */
function lagFrom(w: World, label: RegExp, since: number): void {
	let until = -Infinity;
	vi.spyOn(w.server, "viewTime").mockImplementation(() => (w.sched.now < until ? since - 1 : w.sched.now));
	w.when(label, () => {
		until = w.sched.now + 1500;
	});
}

// ---------------------------------------------------------------- journal

describe("journal", () => {
	it("newOpId: 12 characters of [0-9a-z], biased bytes rejected", () => {
		expect(isOpId(newOpId())).toBe(true);
		let call = 0;
		const id = newOpId((n) => new Uint8Array(n).fill(call++ === 0 ? 255 : 1));
		expect(id).toBe("111111111111");
		expect(newOpId((n) => Uint8Array.from({ length: n }, (_, i) => i * 20))).toMatch(/^[0-9a-z]{12}$/);
	});

	it("recordPlan journals every op but adopt and forget, as planned, in one transaction", async () => {
		const w = await world();
		const commits = w.kv.commits;
		const rows = await recordPlan(
			w.kv,
			[
				{ kind: "upload", path: "a.md", expectedSha: "s" },
				{ kind: "adopt", path: "b.md", uuid: "u", sha256: "s" },
				{ kind: "forget", path: "c.md" },
				{ kind: "purge-archive", uuid: "u" },
			],
			5,
		);
		expect(rows.map((r) => [r.op.kind, r.phase, r.createdAt])).toEqual([
			["upload", "planned", 5],
			["purge-archive", "planned", 5],
		]);
		expect(w.kv.commits).toBe(commits + 1);
		expect(await recordPlan(w.kv, [{ kind: "forget", path: "x" }], 5)).toEqual([]);
		expect(w.kv.commits).toBe(commits + 1);
		expect(isJournaled({ kind: "adopt", path: "b", uuid: "u", sha256: "s" })).toBe(false);
	});

	it("phases: started with prevBase and pred, patch, done, purge; planned dropped on restart", async () => {
		const w = await world();
		const [a, b, c] = await recordPlan(
			w.kv,
			[
				{ kind: "upload", path: "a", expectedSha: "s" },
				{ kind: "upload", path: "b", expectedSha: "s" },
				{ kind: "upload", path: "c", expectedSha: "s" },
			],
			1,
			w.randomBytes,
		);
		if (!a || !b || !c) throw new Error("rows");
		await w.kv.transact(async (tx) => {
			const sb = await markStarted(
				tx,
				b,
				20,
				{ uuid: "u", fileId: "f", sha256: "h" },
				{ uuid: "p", fileId: null },
			);
			expect(sb).toMatchObject({ phase: "started", startedAt: 20, prevBase: { uuid: "u" }, pred: { uuid: "p" } });
			await markStarted(tx, a, 30);
			expect(await patch(tx, a.opId, { chosenPath: "x" })).toMatchObject({ chosenPath: "x" });
			expect(await patch(tx, "missing", { step: "renamed-local" })).toBeUndefined();
			expect((await startedOps(tx)).map((o) => o.opId)).toEqual([b.opId, a.opId]);
			await finish(tx, b.opId);
			await finish(tx, "missing");
			expect(await dropPlanned(tx)).toBe(1);
			expect(await purgeDone(tx)).toBe(1);
			await drop(tx, a.opId);
		});
		expect(w.journal()).toEqual([]);
	});
});

// ---------------------------------------------------------------- upload

describe("upload", () => {
	it("claims the path directly and records base + remote rows", async () => {
		const w = await world();
		// Written past the quiet delay, as the scan only plans such a file.
		w.vault.seed("dir/sub/a.md", "hello", w.sched.now - 10_000);
		expect(await w.run({ kind: "upload", path: "dir/sub/a.md", expectedSha: sha("hello") })).toBe("done");
		expect(w.remoteFiles().get("dir/sub/a.md")).toBe("hello");
		const base = w.rows("base").get("dir/sub/a.md");
		expect(base).toMatchObject({ sha256: sha("hello"), lSize: 5 });
		// A stat within the mtime granularity of now could be a later same-size write's: not cached (§2 "mtime").
		w.vault.seed("b.md", "fresh");
		expect(await w.run({ kind: "upload", path: "b.md", expectedSha: sha("fresh") })).toBe("done");
		expect(w.rows("base").get("b.md")?.lMtime).toBeUndefined();
		expect(w.rows("remote").get(base?.uuid ?? "")?.meta.plainName).toBe("a");
		expect(w.journal().map((o) => o.phase)).toEqual(["done", "done"]);
		expect(w.violations()).toEqual([]);
	});

	it("a folder deleted for good (no delta, V4) aborts on its 404 and marks the stored chain unconfirmed", async () => {
		const w = await world();
		const d = w.folder("d");
		const e = w.folder("d/e");
		w.server.admin.trash([{ uuid: d, type: "folder" }]);
		w.server.admin.deletePermanently({ uuid: d, type: "folder" });
		w.vault.seed("d/e/a.md", "a", w.sched.now - 10_000);
		expect(await w.run({ kind: "upload", path: "d/e/a.md", expectedSha: sha("a") })).toBe("aborted");
		expect(w.rows("folders").get(d)?.unconfirmed).toBe(true);
		expect(w.rows("folders").get(e)?.unconfirmed).toBe(true);
	});

	it("§11 lag: a 3-level chain and the upload into it in one op, each 404 on a level it just created retried", async () => {
		const w = await world({ server: { maxLagMs: 2000 } });
		await w.advance(5000);
		// Every request is served by a replica 1.5 s behind: each new level answers 404 at first.
		vi.spyOn(w.server, "viewTime").mockImplementation(() => w.sched.now - 1500);
		const sleep = vi.spyOn(w.clock, "sleep");
		w.vault.seed("a/b/c/n.md", "n", w.sched.now - 10_000);
		const row = await w.plan({ kind: "upload", path: "a/b/c/n.md", expectedSha: sha("n") });
		expect(await withTime(w, execute(row, await w.ctx()))).toBe("done");
		expect(w.remoteFiles().get("a/b/c/n.md")).toBe("n");
		expect(w.server.allFolders().filter((f) => ["a", "b", "c"].includes(f.plainName))).toHaveLength(3);
		// b, c and the upload each waited 0.5 s then 1 s; nothing else slept.
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000, 500, 1000, 500, 1000]);
		expect(w.violations()).toEqual([]);
	});

	it("§11 lag: a 404 on a folder this op did not create aborts at once, also below a level it creates", async () => {
		const w = await world();
		const d = w.folder("d");
		w.server.admin.trash([{ uuid: d, type: "folder" }]);
		w.server.admin.deletePermanently({ uuid: d, type: "folder" });
		const sleep = vi.spyOn(w.clock, "sleep");
		w.vault.seed("d/a.md", "a", w.sched.now - 10_000);
		expect(await w.run({ kind: "upload", path: "d/a.md", expectedSha: sha("a") })).toBe("aborted");
		w.vault.seed("d/new/b.md", "b", w.sched.now - 10_000);
		expect(await w.run({ kind: "upload", path: "d/new/b.md", expectedSha: sha("b") })).toBe("aborted");
		expect(sleep).not.toHaveBeenCalled();
		expect(w.rows("folders").get(d)?.unconfirmed).toBe(true);
		expect(w.server.allFolders().some((f) => f.plainName === "new")).toBe(false);
	});

	it("FreshFolders: only a 404 on a folder written this cycle, while fresh, is retried (0.5 s, 1 s, 2 s)", async () => {
		let now = 0;
		const waits: number[] = [];
		const clock = {
			now: () => now,
			sleep: (ms: number) => {
				waits.push(ms);
				now += ms;
				return Promise.resolve();
			},
		};
		const fresh = new FreshFolders(clock);
		const notFound = http(404);
		fresh.add("f");
		const always = vi.fn(() => Promise.reject(notFound));
		await expect(fresh.retry("f", always)).rejects.toBe(notFound);
		expect(always).toHaveBeenCalledTimes(4);
		expect(waits).toEqual([500, 1000, 2000]);
		// Caught up on the second try.
		waits.length = 0;
		fresh.add("g");
		const second = vi.fn().mockRejectedValueOnce(notFound).mockResolvedValueOnce("ok");
		await expect(fresh.retry("g", second)).resolves.toBe("ok");
		expect(waits).toEqual([500]);
		// A folder this op did not write, another error, a folder written too long ago: thrown at once.
		waits.length = 0;
		await expect(fresh.retry("other", always)).rejects.toBe(notFound);
		const failed = http(500);
		await expect(fresh.retry("g", () => Promise.reject(failed))).rejects.toBe(failed);
		now += 4001;
		await expect(fresh.retry("g", always)).rejects.toBe(notFound);
		expect(waits).toEqual([]);
	});

	it("FreshFolders: one per cycle, a view per op", async () => {
		let now = 0;
		const waits: number[] = [];
		const clock = {
			now: () => now,
			sleep: (ms: number) => {
				waits.push(ms);
				now += ms;
				return Promise.resolve();
			},
		};
		const cycle = new FreshFolders(clock);
		const first = cycle.forOp();
		first.add("f");
		const second = cycle.forOp();
		// The second op sees the folder the first one created, but did not create any itself.
		expect([first.added, second.added]).toEqual([1, 0]);
		const once = vi.fn().mockRejectedValueOnce(http(404)).mockResolvedValueOnce("ok");
		await expect(second.retry("f", once)).resolves.toBe("ok");
		expect(waits).toEqual([500]);
	});

	it("retryInPlace: a move or rename is retried on 404 only while its direct re-read holds, any folder", async () => {
		let now = 0;
		const waits: number[] = [];
		const clock = {
			now: () => now,
			sleep: (ms: number) => {
				waits.push(ms);
				now += ms;
				return Promise.resolve();
			},
		};
		const notFound = http(404);
		const once = () => vi.fn().mockRejectedValueOnce(notFound).mockResolvedValueOnce("ok");
		const still = vi.fn(() => Promise.resolve(true));
		await expect(retryInPlace(clock, once(), still)).resolves.toBe("ok");
		// Read before the wait and again right before the retry.
		expect(still).toHaveBeenCalledTimes(2);
		expect(waits).toEqual([500]);
		// Persistent 404 with the item in place: 3.5 s at most, then the 404.
		waits.length = 0;
		const always = vi.fn(() => Promise.reject(notFound));
		await expect(retryInPlace(clock, always, still)).rejects.toBe(notFound);
		expect(always).toHaveBeenCalledTimes(4);
		expect(waits).toEqual([500, 1000, 2000]);
		// Seen changed (renamed, edited, moved, trashed): no wait, no retry.
		waits.length = 0;
		const move = vi.fn(() => Promise.reject(notFound));
		await expect(retryInPlace(clock, move, () => Promise.resolve(false))).rejects.toBe(notFound);
		expect(move).toHaveBeenCalledTimes(1);
		expect(waits).toEqual([]);
		// Unreadable (the re-read may lag too): read again after each wait until it answers, then it must hold.
		const lagging = vi.fn().mockRejectedValueOnce(notFound).mockRejectedValueOnce(notFound).mockResolvedValue(true);
		await expect(retryInPlace(clock, once(), lagging)).resolves.toBe("ok");
		expect(waits).toEqual([500, 1000]);
		waits.length = 0;
		move.mockClear();
		await expect(retryInPlace(clock, move, () => Promise.reject(notFound))).rejects.toBe(notFound);
		expect(move).toHaveBeenCalledTimes(1);
		expect(waits).toEqual([500, 1000, 2000]);
		// Changed during the wait: no retry.
		waits.length = 0;
		move.mockClear();
		const goneMeanwhile = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		await expect(retryInPlace(clock, move, goneMeanwhile)).rejects.toBe(notFound);
		expect(move).toHaveBeenCalledTimes(1);
		expect(waits).toEqual([500]);
		// Another error never reads the item.
		const unread = vi.fn(() => Promise.resolve(true));
		await expect(retryInPlace(clock, () => Promise.reject(http(500)), unread)).rejects.toThrow();
		expect(unread).not.toHaveBeenCalled();
	});

	it("§11 lag: a folder an earlier op of the cycle created is fresh for the next op; outside the cycle it is not", async () => {
		const w = await world({ server: { maxLagMs: 2000 } });
		await w.advance(5000);
		vi.spyOn(w.server, "viewTime").mockImplementation(() => w.sched.now - 1500);
		const sleep = vi.spyOn(w.clock, "sleep");
		const cycle = new FreshFolders(w.clock);
		const run = async (op: PlanOp, fresh?: FreshFolders) =>
			execute(await w.plan(op), { ...(await w.ctx()), ...(fresh ? { fresh } : {}) });
		/** `create-folder` of `dir` in the cycle, then the upload of `dir/n.md` right after it. */
		const pair = async (dir: string, shared: boolean) => {
			await w.vault.mkdir(dir);
			w.vault.seed(`${dir}/n.md`, "n", w.sched.now - 10_000);
			expect(await run({ kind: "create-folder", side: "remote", path: dir }, cycle)).toBe("done");
			return run({ kind: "upload", path: `${dir}/n.md`, expectedSha: sha("n") }, shared ? cycle : undefined);
		};
		// Without the cycle's folders (a recovered op): the 404 aborts at once.
		expect(await withTime(w, pair("b", false))).toBe("aborted");
		expect(sleep).not.toHaveBeenCalled();
		expect(await withTime(w, pair("a", true))).toBe("done");
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
		expect(w.remoteFiles().get("a/n.md")).toBe("n");
		expect(w.violations()).toEqual([]);
	});

	it("§11 lag: a file moved into a folder created moments ago is retried while it is still in place", async () => {
		const w = await world({ server: { maxLagMs: 2000 } });
		const { meta } = w.synced("a.md", "a");
		const { meta: gone } = w.synced("b.md", "b");
		await w.advance(5000);
		vi.spyOn(w.server, "viewTime").mockImplementation(() => w.sched.now - 1500);
		const sleep = vi.spyOn(w.clock, "sleep");
		const move = await w.plan({ kind: "remote-move", path: "a.md", toPath: "new/a.md", uuid: meta.uuid });
		expect(await withTime(w, execute(move, await w.ctx()))).toBe("done");
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
		expect(w.remoteFiles().get("new/a.md")).toBe("a");
		expect(w.violations()).toEqual([]);
		// Deleted for good meanwhile: the 404 is the file's, it keeps its meaning at once (no wait).
		sleep.mockClear();
		w.server.admin.trash([{ uuid: gone.uuid, type: "file" }]);
		w.server.admin.deletePermanently({ uuid: gone.uuid, type: "file" });
		const moveFile = vi.spyOn(w.remote, "moveFile");
		const lost = await w.plan({ kind: "remote-move", path: "b.md", toPath: "other/b.md", uuid: gone.uuid });
		expect(await withTime(w, execute(lost, await w.ctx()))).toBe("deferred");
		expect(moveFile).toHaveBeenCalledTimes(1);
		expect(sleep).not.toHaveBeenCalled();
	});

	it("§11 lag: a retirement into a month archive created moments ago is retried while the file is in place", async () => {
		const w = await world({ server: { maxLagMs: 2000 } });
		const { meta } = w.synced("a.md", "v1");
		await w.advance(5000);
		vi.spyOn(w.server, "viewTime").mockImplementation(() => w.sched.now - 1500);
		const sleep = vi.spyOn(w.clock, "sleep");
		const row = await w.plan({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" });
		expect(await withTime(w, execute(row, await w.ctx()))).toBe("done");
		// `archive`, then its month, then the move each waited out the lag.
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000, 500, 1000]);
		expect([...w.archive().values()]).toEqual(["v1"]);
		expect(w.violations()).toEqual([]);
	});

	it("§11 lag: a folder moved into a parent created moments ago is retried while it is still in place", async () => {
		const w = await world({ server: { maxLagMs: 2000 } });
		const d = w.folder("d");
		const e = w.folder("e");
		await w.advance(5000);
		vi.spyOn(w.server, "viewTime").mockImplementation(() => w.sched.now - 1500);
		const sleep = vi.spyOn(w.clock, "sleep");
		const row = await w.plan({ kind: "move-folder", side: "remote", path: "d", toPath: "p/d", uuid: d });
		expect(await withTime(w, execute(row, await w.ctx()))).toBe("done");
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
		expect(w.server.allFolders().find((f) => f.uuid === d)?.plainName).toBe("d");
		// Trashed by another device as the move is sent (the 404 is `q`'s lag): retried only while the re-read,
		// from a replica 1.5 s behind, still shows it in place; never moved (a move would restore it, V15), left
		// to recovery.
		sleep.mockClear();
		w.when(/:moveFolder$/, () => {
			w.server.admin.trash([{ uuid: e, type: "folder" }]);
		});
		const moveFolder = vi.spyOn(w.remote, "moveFolder");
		const lost = await w.plan({ kind: "move-folder", side: "remote", path: "e", toPath: "q/e", uuid: e });
		expect(await withTime(w, execute(lost, await w.ctx()))).toBe("deferred");
		// `q`, created moments ago, is unreadable from the lagging replica until 1.5 s: by then `e` reads trashed.
		expect(moveFolder).toHaveBeenCalledTimes(1);
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
		expect(w.server.allFolders().find((f) => f.uuid === e)).toMatchObject({ status: "TRASHED", plainName: "e" });
		expect(w.server.forbidden).toEqual([]);
	});

	it("a folder move the server refuses (409) aborts and is reported; another abort is not", async () => {
		const w = await world();
		const d = w.folder("d");
		w.folder("e");
		const g = w.folder("g");
		w.folder("p/g");
		const rename = await w.plan({ kind: "move-folder", side: "remote", path: "d", toPath: "e", uuid: d });
		expect(await execute(rename, await w.ctx())).toBe("aborted");
		const move = await w.plan({ kind: "move-folder", side: "remote", path: "g", toPath: "p/g", uuid: g });
		expect(await execute(move, await w.ctx())).toBe("aborted");
		expect(w.refused).toEqual([
			{ uuid: d, toPath: "e" },
			{ uuid: g, toPath: "p/g" },
		]);
		// Moved elsewhere since the plan: an abort of its own, nothing refused.
		w.server.admin.renameFolder(d, "k");
		const stale = await w.plan({ kind: "move-folder", side: "remote", path: "d", toPath: "f", uuid: d });
		expect(await execute(stale, await w.ctx())).toBe("aborted");
		expect(w.refused).toHaveLength(2);
		expect(w.server.allFolders().find((f) => f.uuid === d)?.plainName).toBe("k");
		expect(w.server.forbidden).toEqual([]);
	});

	it("§2 Courses: a folder trashed while its move creates the target parent is read again and never moved (V15)", async () => {
		const w = await world();
		const e = w.folder("e");
		w.when(/:createFolder$/, () => {
			w.server.admin.trash([{ uuid: e, type: "folder" }]);
		});
		const moveFolder = vi.spyOn(w.remote, "moveFolder");
		const row = await w.plan({ kind: "move-folder", side: "remote", path: "e", toPath: "q/e", uuid: e });
		expect(await withTime(w, execute(row, await w.ctx()))).toBe("aborted");
		// A move would have restored it from the trash (V15): the re-read right before it saw the trash.
		expect(moveFolder).not.toHaveBeenCalled();
		expect(w.server.allFolders().find((f) => f.uuid === e)).toMatchObject({ status: "TRASHED", plainName: "e" });
		expect(w.server.trashedFolderMoves).toBe(0);
	});

	it("§2 Courses: a folder trashed moments ago, still in place on a lagging replica, is restored by its move (V15)", async () => {
		const w = await world({ server: { maxLagMs: 2000 } });
		const e = w.folder("e");
		const q = w.folder("q");
		await w.advance(5000);
		const trashedAt = w.sched.now;
		w.server.admin.trash([{ uuid: e, type: "folder" }]);
		// Every read lags behind the trash (the move is sent within the lag window, as the fake allows).
		vi.spyOn(w.server, "viewTime").mockImplementation(() => trashedAt - 1);
		const row = await w.plan({ kind: "move-folder", side: "remote", path: "e", toPath: "q/e", uuid: e });
		expect(await execute(row, await w.ctx())).toBe("done");
		// The remaining window (§2 "Courses"): the rename wins, the folder is back, never duplicated.
		expect(w.server.allFolders().filter((f) => f.plainName === "e")).toEqual([
			expect.objectContaining({ uuid: e, status: "EXISTS", parentUuid: q }),
		]);
		expect(w.server.trashedFolderMoves).toBe(1);
		expect(w.server.forbidden).toEqual([]);
	});

	it("§11 lag: a move into a folder another device created moments ago (known, not fresh here) is retried", async () => {
		const w = await world({ server: { maxLagMs: 2000 } });
		const { meta } = w.synced("a.md", "a");
		await w.advance(5000);
		lagFrom(w, /:moveFile$/, w.sched.now);
		w.folder("other");
		const sleep = vi.spyOn(w.clock, "sleep");
		const createFolder = vi.spyOn(w.remote, "createFolder");
		const moveFile = vi.spyOn(w.remote, "moveFile");
		const move = await w.plan({ kind: "remote-move", path: "a.md", toPath: "other/a.md", uuid: meta.uuid });
		expect(await withTime(w, execute(move, await w.ctx()))).toBe("done");
		expect(createFolder).not.toHaveBeenCalled();
		// The destination reads absent until the lag ends (1.5 s): no retry before it reads EXISTS.
		expect(moveFile).toHaveBeenCalledTimes(2);
		expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
		expect(w.remoteFiles().get("other/a.md")).toBe("a");
		expect(w.violations()).toEqual([]);
	});

	it("§11 lag: a file another device uploaded moments ago is renamed, or moved into a known folder, after the lag", async () => {
		for (const to of ["c.md", "d/c.md"]) {
			const w = await world({ server: { maxLagMs: 2000 } });
			w.folder("d");
			await w.advance(5000);
			lagFrom(w, to === "c.md" ? /:renameFile$/ : /:moveFile$/, w.sched.now);
			const { meta } = w.synced("a.md", "a");
			const sleep = vi.spyOn(w.clock, "sleep");
			const write = vi.spyOn(w.remote, to === "c.md" ? "renameFile" : "moveFile");
			const row = await w.plan({ kind: "remote-move", path: "a.md", toPath: to, uuid: meta.uuid });
			expect(await withTime(w, execute(row, await w.ctx()))).toBe("done");
			expect(write).toHaveBeenCalledTimes(2);
			expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
			expect(w.remoteFiles()).toEqual(new Map([[to, "a"]]));
			expect(w.violations()).toEqual([]);
		}
	});

	it("§11 lag: a folder another device created moments ago is renamed, or moved into a known folder, after the lag", async () => {
		for (const to of ["e", "p/e"]) {
			const w = await world({ server: { maxLagMs: 2000 } });
			w.folder("p");
			await w.advance(5000);
			lagFrom(w, to === "e" ? /:renameFolder$/ : /:moveFolder$/, w.sched.now);
			const d = w.folder("d");
			const sleep = vi.spyOn(w.clock, "sleep");
			const write = vi.spyOn(w.remote, to === "e" ? "renameFolder" : "moveFolder");
			const row = await w.plan({ kind: "move-folder", side: "remote", path: "d", toPath: to, uuid: d });
			expect(await withTime(w, execute(row, await w.ctx()))).toBe("done");
			expect(write).toHaveBeenCalledTimes(2);
			expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
			expect(w.server.allFolders().find((f) => f.uuid === d)).toMatchObject({ status: "EXISTS", plainName: "e" });
			expect(w.server.forbidden).toEqual([]);
		}
	});

	describe("§11 lag: an item renamed in place by another device during the wait is never moved by the retry", () => {
		/**
		 * A world whose replica is 1.5 s behind: `act` (another device) runs as the move is sent, which then
		 * answers 404 from the lag. The re-read before the wait still shows the item in place; during the
		 * wait the lag ends, so the re-read right before the retry sees what `act` did.
		 */
		async function lagging(w: World, label: RegExp, act: () => void): Promise<void> {
			await w.advance(5000);
			const view = vi.spyOn(w.server, "viewTime").mockImplementation(() => w.sched.now - 1500);
			let acted = false;
			w.when(label, () => {
				act();
				acted = true;
			});
			const real = w.clock.sleep.bind(w.clock);
			vi.spyOn(w.clock, "sleep").mockImplementation((ms) => {
				if (acted) view.mockImplementation(() => w.sched.now);
				return real(ms);
			});
		}

		it("retire: the renamed file keeps its new name, nothing archived", async () => {
			const w = await world({ server: { maxLagMs: 2000 } });
			const { meta } = w.synced("a.md", "v1");
			const row = await w.plan({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" });
			await lagging(w, /:moveFile$/, () => {
				w.server.admin.rename(meta.uuid, "b.md");
			});
			const moveFile = vi.spyOn(w.remote, "moveFile");
			expect(await withTime(w, execute(row, await w.ctx()))).not.toBe("done");
			expect(moveFile).toHaveBeenCalledTimes(1);
			expect(w.remoteFiles()).toEqual(new Map([["b.md", "v1"]]));
			expect(w.archive().size).toBe(0);
		});

		it("retire: a file edited in place meanwhile is not archived (an edit wins over a deletion)", async () => {
			const w = await world({ server: { maxLagMs: 2000 } });
			const { meta } = w.synced("a.md", "v1");
			const row = await w.plan({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" });
			await lagging(w, /:moveFile$/, () => w.server.admin.replace(meta.uuid, new TextEncoder().encode("v2")));
			const moveFile = vi.spyOn(w.remote, "moveFile");
			expect(await withTime(w, execute(row, await w.ctx()))).not.toBe("done");
			expect(moveFile).toHaveBeenCalledTimes(1);
			expect(w.remoteFiles()).toEqual(new Map([["a.md", "v2"]]));
			expect(w.archive().size).toBe(0);
		});

		it("new version: the renamed predecessor is not archived and keeps its name", async () => {
			const w = await world({ server: { maxLagMs: 2000 } });
			const { meta } = w.synced("a.md", "v1");
			w.vault.seed("a.md", "v2");
			await lagging(w, /:moveFile$/, () => {
				w.server.admin.rename(meta.uuid, "b.md");
			});
			const moveFile = vi.spyOn(w.remote, "moveFile");
			const op = {
				kind: "new-version",
				path: "a.md",
				predecessorUuid: meta.uuid,
				expectedSha: sha("v2"),
			} as const;
			expect(await withTime(w, execute(await w.plan(op), await w.ctx()))).not.toBe("done");
			expect(moveFile).toHaveBeenCalledTimes(1);
			expect(w.remoteFiles().get("b.md")).toBe("v1");
			expect([...w.archive().values()]).not.toContain("v1");
		});

		it("remote-move: the concurrent rename is not overwritten", async () => {
			const w = await world({ server: { maxLagMs: 2000 } });
			const { meta } = w.synced("a.md", "a");
			const row = await w.plan({ kind: "remote-move", path: "a.md", toPath: "new/c.md", uuid: meta.uuid });
			await lagging(w, /:moveFile$/, () => {
				w.server.admin.rename(meta.uuid, "b.md");
			});
			const moveFile = vi.spyOn(w.remote, "moveFile");
			expect(await withTime(w, execute(row, await w.ctx()))).not.toBe("done");
			expect(moveFile).toHaveBeenCalledTimes(1);
			expect(w.remoteFiles()).toEqual(new Map([["b.md", "a"]]));
		});

		it("move-folder: the folder renamed in place stays where it is under its new name", async () => {
			const w = await world({ server: { maxLagMs: 2000 } });
			const d = w.folder("d");
			const row = await w.plan({ kind: "move-folder", side: "remote", path: "d", toPath: "p/d", uuid: d });
			await lagging(w, /:moveFolder$/, () => {
				w.server.admin.renameFolder(d, "e");
			});
			const moveFolder = vi.spyOn(w.remote, "moveFolder");
			expect(await withTime(w, execute(row, await w.ctx()))).not.toBe("done");
			expect(moveFolder).toHaveBeenCalledTimes(1);
			const now = w.server.allFolders().find((f) => f.uuid === d);
			expect(now).toMatchObject({ status: "EXISTS", plainName: "e", parentUuid: w.rootUuid });
		});

		it("remote-move into a folder another device created moments ago: a file edited meanwhile is not moved", async () => {
			const w = await world({ server: { maxLagMs: 2000 } });
			const { meta } = w.synced("a.md", "a");
			await w.advance(5000);
			lagFrom(w, /:moveFile$/, w.sched.now);
			w.folder("d");
			w.when(/:moveFile$/, () => w.server.admin.replace(meta.uuid, enc("a2")));
			const moveFile = vi.spyOn(w.remote, "moveFile");
			const row = await w.plan({ kind: "remote-move", path: "a.md", toPath: "d/a.md", uuid: meta.uuid });
			expect(await withTime(w, execute(row, await w.ctx()))).not.toBe("done");
			expect(moveFile).toHaveBeenCalledTimes(1);
			expect(w.remoteFiles()).toEqual(new Map([["a.md", "a2"]]));
		});

		it("rename of a file another device uploaded moments ago: renamed again meanwhile, its new name stays", async () => {
			const w = await world({ server: { maxLagMs: 2000 } });
			await w.advance(5000);
			lagFrom(w, /:renameFile$/, w.sched.now);
			const { meta } = w.synced("a.md", "a");
			w.when(/:renameFile$/, () => {
				w.server.admin.rename(meta.uuid, "z.md");
			});
			const renameFile = vi.spyOn(w.remote, "renameFile");
			const row = await w.plan({ kind: "remote-move", path: "a.md", toPath: "c.md", uuid: meta.uuid });
			expect(await withTime(w, execute(row, await w.ctx()))).not.toBe("done");
			expect(renameFile).toHaveBeenCalledTimes(1);
			expect(w.remoteFiles()).toEqual(new Map([["z.md", "a"]]));
		});
	});

	it("aborts on a hash mismatch, a missing file, or a 409 (N,N next cycle)", async () => {
		const w = await world();
		w.vault.seed("a.md", "edited");
		expect(await w.run({ kind: "upload", path: "a.md", expectedSha: sha("planned") })).toBe("aborted");
		expect(await w.run({ kind: "upload", path: "gone.md", expectedSha: sha("x") })).toBe("aborted");
		w.remoteFile("a.md", "theirs", false);
		expect(await w.run({ kind: "upload", path: "a.md", expectedSha: sha("edited") })).toBe("aborted");
		expect(w.remoteFiles().get("a.md")).toBe("theirs");
		expect(w.journal()).toEqual([]);
		expect(w.rows("base").size).toBe(0);
	});

	it("a transient write error propagates and leaves the op started", async () => {
		const w = await world();
		w.vault.seed("a.md", "x");
		vi.spyOn(w.remote, "uploadNew").mockRejectedValueOnce(http(503));
		await expect(w.run({ kind: "upload", path: "a.md", expectedSha: sha("x") })).rejects.toThrow();
		expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
	});

	it("a 401 propagates; a local IO error before any change aborts, on the longer threshold (v3.33)", async () => {
		const w = await world();
		w.vault.seed("a.md", "x");
		vi.spyOn(w.remote, "uploadNew").mockRejectedValueOnce(http(401));
		await expect(w.run({ kind: "upload", path: "a.md", expectedSha: sha("x") })).rejects.toThrow();
		const w2 = await world();
		w2.vault.seed("a.md", "x");
		vi.spyOn(w2.vault, "read").mockRejectedValueOnce(new FsError("EIO", "a.md"));
		expect(await w2.run({ kind: "upload", path: "a.md", expectedSha: sha("x") })).toBe("aborted");
		expect(w2.journal()).toEqual([]);
		expect(w2.uncounted).toBe(0);
		expect(w2.hidden).toBe(1);
	});
});

// ---------------------------------------------------------------- new version

describe("new-version", () => {
	it("uploads a temporary, retires u0 ~e~ into the archive, claims the path", async () => {
		const w = await world();
		const { meta } = w.synced("n/a.md", "v1");
		w.vault.seed("n/a.md", "v2");
		const op = { kind: "new-version", path: "n/a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") } as const;
		expect(await w.run(op)).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["n/a.md", "v2"]]));
		const [archived] = [...w.archive()];
		expect(archived?.[1]).toBe("v1");
		const parsed = parseArchiveName(archived?.[0] ?? "");
		expect(parsed).toMatchObject({
			reason: "e",
			original: "a.md",
			uuid8: meta.uuid.slice(0, 8),
			sha8: sha("v1").slice(0, 8),
		});
		const base = w.rows("base").get("n/a.md");
		expect(base?.sha256).toBe(sha("v2"));
		expect(base?.uuid).not.toBe(meta.uuid);
		expect(w.rows("remote").get(meta.uuid)?.meta.folderUuid).not.toBe(meta.folderUuid);
		expect(w.violations()).toEqual([]);
	});

	it("lost race on a note (u0 replaced elsewhere): the temporary is trashed, nothing retired", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		w.remoteNewVersion("a.md", meta, "theirs");
		const op = { kind: "new-version", path: "a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") } as const;
		expect(await w.run(op)).toBe("aborted");
		expect(w.remoteFiles().get("a.md")).toBe("theirs");
		expect([...w.remoteTree().keys()].some((p) => p.includes(".obsidx-tmp"))).toBe(false);
		expect(w.archive().size).toBe(0);
		expect(w.vault.text("a.md")).toBe("v2");
		expect(w.violations()).toEqual([]);
	});

	it("lost race on a note edited meanwhile: the temporary keeps its bytes under a conflict name", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		w.remoteNewVersion("a.md", meta, "theirs");
		w.when(/:getFile$/, () => {
			w.vault.userWrite("a.md", enc("v3"));
		});
		const op = { kind: "new-version", path: "a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") } as const;
		expect(await w.run(op)).toBe("aborted");
		const files = w.remoteFiles();
		expect([...files.values()].sort()).toEqual(["theirs", "v2"]);
		expect([...files.keys()].find((p) => p.includes("(conflit A "))).toBeDefined();
		expect(w.violations()).toEqual([]);
	});

	it("lost race on a binary (409 at the claim): temporary and local file take the same conflict name", async () => {
		const w = await world();
		const { meta } = w.synced("img.png", "v1");
		w.vault.seed("img.png", "v2");
		w.when(/:renameFile$/, () => {
			w.remoteFile("img.png", "theirs", false);
		});
		const op = {
			kind: "new-version",
			path: "img.png",
			predecessorUuid: meta.uuid,
			expectedSha: sha("v2"),
		} as const;
		expect(await w.run(op)).toBe("done");
		const c = [...w.localFiles().keys()].find((p) => p.includes("(conflit A "));
		expect(c).toMatch(/^img \(conflit A \d{4}-\d{2}-\d{2} \d{4}\)\.png$/);
		expect(w.remoteFiles().get(c ?? "")).toBe("v2");
		expect(w.remoteFiles().get("img.png")).toBe("theirs");
		expect(w.vault.text("img.png")).toBeUndefined();
		expect(w.rows("base").has("img.png")).toBe(false);
		expect(w.rows("base").get(c ?? "")?.sha256).toBe(sha("v2"));
		expect(
			w.archive().get(archiveName("img.png", "e", w.journal()[0]?.opId ?? "", meta.uuid.slice(0, 8), sha("v1"))),
		).toBe("v1");
		expect(w.violations()).toEqual([]);
	});

	it("a 409 on our own temporary name adopts the earlier upload", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		const real = w.remote.uploadNew.bind(w.remote);
		vi.spyOn(w.remote, "uploadNew").mockImplementationOnce(async (folder, name, bytes, mtime) => {
			await real(folder, name, bytes, mtime);
			throw conflict409();
		});
		const op = { kind: "new-version", path: "a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") } as const;
		expect(await w.run(op)).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["a.md", "v2"]]));
	});

	it("u0 deleted before the retirement is a lost race", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		w.server.admin.deletePermanently({ uuid: meta.uuid, type: "file" });
		const op = { kind: "new-version", path: "a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") } as const;
		expect(await w.run(op)).toBe("aborted");
		expect(w.remoteFiles().size).toBe(0);
	});
});

// ---------------------------------------------------------------- merge

describe("merge", () => {
	const base = "one\ntwo\nthree\n";

	async function mergeWorld(ours: string, theirs: string) {
		const w = await world();
		const { meta } = w.synced("m.md", base);
		w.vault.seed("m.md", ours);
		const t = w.remoteNewVersion("m.md", meta, theirs);
		const op = {
			kind: "merge",
			path: "m.md",
			baseFileId: meta.fileId,
			theirsUuid: t.uuid,
			oursSha: sha(ours),
		} as const;
		return { w, meta, t, op };
	}

	it("clean merge: new version over theirs, ours archived, 2a write, engineWrites", async () => {
		const { w, t, op } = await mergeWorld("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
		expect(await w.run(op)).toBe("done");
		const merged = "ONE\ntwo\nTHREE\n";
		expect(w.vault.text("m.md")).toBe(merged);
		expect(w.remoteFiles().get("m.md")).toBe(merged);
		const archived = [...w.archive()];
		expect(archived.map(([, text]) => text).sort()).toEqual(["ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n"]);
		expect(archived.some(([name]) => parseArchiveName(name)?.uuid8 === "new")).toBe(true);
		const ew = w.rows("engineWrites").get("m.md");
		expect(ew?.prevBase.sha256).toBe(sha("ONE\ntwo\nthree\n"));
		expect(ew?.written.sha256).toBe(sha(merged));
		expect(w.rows("base").get("m.md")).toMatchObject({ sha256: sha(merged), verifyOnce: true });
		expect(w.rows("remote").get(t.uuid)?.meta.folderUuid).not.toBe(t.folderUuid);
		expect(w.violations()).toEqual([]);
	});

	it("overlap: converted to a conflict under the same opId", async () => {
		const { w, t, op } = await mergeWorld("ONE\ntwo\nthree\n", "uno\ntwo\nthree\n");
		expect(await w.run(op)).toBe("done");
		const [row] = w.journal();
		expect(row?.op.kind).toBe("conflict");
		const c = row?.chosenPath ?? "";
		expect(w.vault.text(c)).toBe("ONE\ntwo\nthree\n");
		expect(w.remoteFiles().get(c)).toBe("ONE\ntwo\nthree\n");
		expect(w.queued).toEqual([{ kind: "download", path: "m.md", uuid: t.uuid, expectedSha: null }]);
		expect(w.violations()).toEqual([]);
	});

	it("base unknown or gone (definitive): classic conflict; null base fileId merges from empty", async () => {
		const { w, op } = await mergeWorld("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
		expect(await w.run({ ...op, baseFileId: "unknown" })).toBe("done");
		expect(w.journal()[0]?.op.kind).toBe("conflict");

		const m2 = await mergeWorld("a\n", "a\n\nb\n");
		expect(await m2.w.run({ ...m2.op, baseFileId: null })).toBe("done");
		expect(m2.w.journal()[0]?.op.kind).toBe("conflict");

		const m3 = await mergeWorld("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
		vi.spyOn(m3.w.remote, "download").mockRejectedValueOnce(http(404));
		expect(await m3.w.run(m3.op)).toBe("done");
		expect(m3.w.journal()[0]?.op.kind).toBe("conflict");
	});

	it("base transient (5xx): deferred, no copy, nothing written", async () => {
		const { w, op } = await mergeWorld("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
		vi.spyOn(w.remote, "download").mockRejectedValue(http(503));
		expect(await withTime(w, w.run(op))).toBe("deferred");
		expect(w.journal()).toEqual([]);
		expect(w.localFiles()).toEqual(new Map([["m.md", "ONE\ntwo\nthree\n"]]));
	});

	it("merge equal to theirs becomes a download of theirs", async () => {
		const { w, op } = await mergeWorld("ONE\ntwo\nthree\n", "ONE\ntwo\nTHREE\n");
		w.vault.seed("m.md", "ONE\ntwo\nthree\n");
		expect(await w.run(op)).toBe("done");
		expect(w.journal()[0]?.op.kind).toBe("download");
		expect(w.vault.text("m.md")).toBe("ONE\ntwo\nTHREE\n");
		expect(w.archive().size).toBe(0);
	});

	it("lost race while claiming: temporary trashed, no copy, aborted", async () => {
		const { w, t, op } = await mergeWorld("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
		w.when(/:getFile$/, () => {
			w.remoteNewVersion("m.md", t, "newer");
		});
		expect(await w.run(op)).toBe("aborted");
		expect(w.remoteFiles()).toEqual(new Map([["m.md", "newer"]]));
		expect(w.vault.text("m.md")).toBe("ONE\ntwo\nthree\n");
		expect(w.violations()).toEqual([]);
	});

	it("a keystroke during the 2a write: base still committed, engineWrites kept for the re-merge", async () => {
		const { w, op } = await mergeWorld("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
		w.when(/:host:process$/, () => {
			w.vault.userWrite("m.md", enc("ONE\ntwo\nthree\nfour\n"));
		});
		expect(await w.run(op)).toBe("done");
		expect(w.vault.text("m.md")).toBe("ONE\ntwo\nthree\nfour\n");
		expect(w.rows("engineWrites").has("m.md")).toBe(true);
		expect(w.violations()).toEqual([]);
	});

	it("a changed local file aborts before any remote write", async () => {
		const { w, op } = await mergeWorld("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
		w.vault.seed("m.md", "other");
		const writes = w.remote.writes;
		expect(await w.run(op)).toBe("aborted");
		expect(w.remote.writes).toBe(writes);
	});
});

// ---------------------------------------------------------------- conflict

describe("conflict", () => {
	it("renames local, uploads the copy, queues the download of theirs", async () => {
		const w = await world();
		const { meta } = w.synced("d/x.bin", "base");
		w.vault.seed("d/x.bin", "ours");
		const t = w.remoteNewVersion("d/x.bin", meta, "theirs");
		const op = {
			kind: "conflict",
			path: "d/x.bin",
			conflictPath: "d/x (c).bin",
			theirsUuid: t.uuid,
			oursSha: sha("ours"),
		} as const;
		expect(await w.run(op)).toBe("done");
		expect(w.vault.text("d/x (c).bin")).toBe("ours");
		expect(w.vault.text("d/x.bin")).toBeUndefined();
		expect(w.remoteFiles().get("d/x (c).bin")).toBe("ours");
		expect(w.rows("base").has("d/x.bin")).toBe(false);
		expect(w.rows("base").get("d/x (c).bin")?.sha256).toBe(sha("ours"));
		expect(w.queued).toEqual([{ kind: "download", path: "d/x.bin", uuid: t.uuid, expectedSha: null }]);
	});

	it("a taken hint gets a fresh name; a remote folder at path queues nothing", async () => {
		const w = await world();
		w.vault.seed("x.md", "ours");
		w.vault.seed("x (c).md", "other");
		const op = {
			kind: "conflict",
			path: "x.md",
			conflictPath: "x (c).md",
			theirsUuid: null,
			oursSha: sha("ours"),
		} as const;
		expect(await w.run(op)).toBe("done");
		const c = w.journal()[0]?.chosenPath ?? "";
		expect(c).toMatch(/^x \(conflit A .*\)\.md$/);
		expect(w.vault.text(c)).toBe("ours");
		expect(w.queued).toEqual([]);
	});

	it("a 409 on the copy's upload aborts (N,N at c next cycle)", async () => {
		const w = await world();
		w.vault.seed("x.md", "ours");
		w.when(/:uploadNew$/, () => {
			w.remoteFile("x (c).md", "someone", false);
		});
		const op = {
			kind: "conflict",
			path: "x.md",
			conflictPath: "x (c).md",
			theirsUuid: null,
			oursSha: sha("ours"),
		} as const;
		expect(await w.run(op)).toBe("aborted");
		expect(w.vault.text("x (c).md")).toBe("ours");
		expect(w.violations()).toEqual([]);
	});
});

// ---------------------------------------------------------------- download

describe("download", () => {
	it("∅,N: written through a temporary, base recorded, no engineWrites", async () => {
		const w = await world();
		const m = w.remoteFile("new/a.png", "bytes");
		expect(await w.run({ kind: "download", path: "new/a.png", uuid: m.uuid, expectedSha: null })).toBe("done");
		expect(w.vault.text("new/a.png")).toBe("bytes");
		expect(w.rows("base").get("new/a.png")?.sha256).toBe(sha("bytes"));
		expect(w.rows("engineWrites").size).toBe(0);
		expect(w.violations()).toEqual([]);
	});

	it("=,M on a note: vault.process write, verifyOnce, engineWrites", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		const t = w.remoteNewVersion("a.md", meta, "v2");
		expect(await w.run({ kind: "download", path: "a.md", uuid: t.uuid, expectedSha: sha("v1") })).toBe("done");
		expect(w.vault.text("a.md")).toBe("v2");
		expect(w.rows("base").get("a.md")).toMatchObject({ uuid: t.uuid, verifyOnce: true });
		expect(w.rows("engineWrites").get("a.md")).toMatchObject({
			prevBase: { fileId: meta.fileId, sha256: sha("v1") },
			written: { sha256: sha("v2") },
		});
		expect(w.violations()).toEqual([]);
	});

	it("=,M on a binary: set aside then verified (2b), nothing left behind", async () => {
		const w = await world();
		const { meta } = w.synced("a.png", "v1");
		const t = w.remoteNewVersion("a.png", meta, "v2");
		expect(await w.run({ kind: "download", path: "a.png", uuid: t.uuid, expectedSha: sha("v1") })).toBe("done");
		expect(w.vault.text("a.png")).toBe("v2");
		expect([...w.vault.files().keys()]).toEqual(["a.png"]);
		expect(w.violations()).toEqual([]);
	});

	it("an unsaved buffer is flushed first: the op aborts and the keystrokes stay", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		const t = w.remoteNewVersion("a.md", meta, "v2");
		w.vault.userEdit("a.md", "typed");
		expect(await w.run({ kind: "download", path: "a.md", uuid: t.uuid, expectedSha: sha("v1") })).toBe("aborted");
		expect(w.vault.text("a.md")).toBe("typed");
		// Flushed to disk: the next scan sees the edit, the abort counts (v3.25).
		expect(w.uncounted).toBe(0);
		expect(w.violations()).toEqual([]);
	});

	it("aborts when an absent target exists, and on a 404 (row marked unconfirmed)", async () => {
		const w = await world();
		const m = w.remoteFile("a.md", "theirs");
		w.vault.seed("a.md", "mine");
		expect(await w.run({ kind: "download", path: "a.md", uuid: m.uuid, expectedSha: null })).toBe("aborted");
		expect(w.vault.text("a.md")).toBe("mine");
		vi.spyOn(w.remote, "download").mockRejectedValueOnce(http(404));
		expect(await w.run({ kind: "download", path: "b.md", uuid: m.uuid, expectedSha: null })).toBe("aborted");
		expect(w.rows("remote").get(m.uuid)?.unconfirmed).toBe(true);
		expect(w.hidden).toBe(1);
	});

	it("compareOnly: identical → adopt; different → conflict", async () => {
		const w = await world();
		const m = w.remoteFile("a.md", "same");
		w.vault.seed("a.md", "same");
		expect(
			await w.run({ kind: "download", path: "a.md", uuid: m.uuid, expectedSha: null, compareOnly: true }),
		).toBe("done");
		expect(w.rows("base").get("a.md")?.uuid).toBe(m.uuid);
		const m2 = w.remoteFile("b.md", "four");
		w.vault.seed("b.md", "FOUR");
		expect(
			await w.run({ kind: "download", path: "b.md", uuid: m2.uuid, expectedSha: null, compareOnly: true }),
		).toBe("done");
		const row = w.journal().find((o) => o.op.kind === "conflict");
		expect(w.vault.text(row?.chosenPath ?? "")).toBe("FOUR");
		expect(w.queued).toEqual([{ kind: "download", path: "b.md", uuid: m2.uuid, expectedSha: null }]);
	});
});

// ---------------------------------------------------------------- retire, trash, moves

describe("retire", () => {
	it("~d~: archived after a fresh check, base dropped, deletion counted", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		expect(await w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" })).toBe("done");
		expect(w.remoteFiles().size).toBe(0);
		expect([...w.archive().keys()][0]).toMatch(/^a~d~[0-9a-z]{12}~[0-9a-f]{8}~[0-9a-f]{8}\.md$/);
		expect(w.rows("base").size).toBe(0);
		expect(w.rows("meta").get("meta")?.deleteWindow).toMatchObject([{ count: 1, side: "remote" }]);
	});

	it("~e~ is not counted; a changed or vanished u0 aborts, a 404 on the longer threshold (v3.33)", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		expect(await w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "e" })).toBe("done");
		expect(w.rows("meta").get("meta")?.deleteWindow).toEqual([]);
		const { meta: b } = w.synced("b.md", "v1");
		w.server.admin.rename(b.uuid, "c.md");
		expect(await w.run({ kind: "retire", path: "b.md", uuid: b.uuid, reason: "d" })).toBe("aborted");
		expect(w.remoteFiles().get("c.md")).toBe("v1");
		// Moved since the plan: the remote snapshot shows it, the abort counts.
		expect(w.uncounted).toBe(0);
		expect(w.hidden).toBe(0);
		const { meta: d } = w.synced("d.md", "v1");
		vi.spyOn(w.remote, "getFile").mockRejectedValueOnce(http(404));
		expect(await w.run({ kind: "retire", path: "d.md", uuid: d.uuid, reason: "d" })).toBe("aborted");
		expect(w.rows("remote").get(d.uuid)?.unconfirmed).toBe(true);
		// A 404 the next cycle checks again (a lagging replica, or gone): counted toward the longer threshold.
		expect(w.uncounted).toBe(0);
		expect(w.hidden).toBe(1);
	});
});

describe('retire: folder renamed elsewhere (§2 "Dossiers", rename wins over deletion)', () => {
	it("u0 whose folder, or an ancestor of it, was renamed or moved since the plan is not retired", async () => {
		const w = await world();
		const { meta } = w.synced("d/a.md", "v1");
		w.server.admin.renameFolder(meta.folderUuid, "e");
		expect(await w.run({ kind: "retire", path: "d/a.md", uuid: meta.uuid, reason: "d" })).toBe("aborted");
		expect(w.remoteFiles().get("e/a.md")).toBe("v1");
		expect(w.archive().size).toBe(0);
		const { meta: deep } = w.synced("p/q/b.md", "v1");
		w.server.admin.renameFolder(w.folder("p"), "r");
		expect(await w.run({ kind: "retire", path: "p/q/b.md", uuid: deep.uuid, reason: "d" })).toBe("aborted");
		const { meta: moved } = w.synced("s/c.md", "v1");
		w.server.admin.moveFolder(moved.folderUuid, w.folder("t"));
		expect(await w.run({ kind: "retire", path: "s/c.md", uuid: moved.uuid, reason: "d" })).toBe("aborted");
		expect(w.archive().size).toBe(0);
		// Still at its path (same folder, same chain): retired.
		const { meta: still } = w.synced("u/v/x.md", "v1");
		expect(await w.run({ kind: "retire", path: "u/v/x.md", uuid: still.uuid, reason: "d" })).toBe("done");
		expect(w.archive().size).toBe(1);
	});
});

describe('restore-retired (§2 "Dossiers": rename wins over a folder deletion, for files already retired)', () => {
	/** `d/a.md` retired with its deleted folder, then `d` renamed `e` by another device. */
	async function retiredThenRenamed(): Promise<{ w: World; uuid: string; folderUuid: string }> {
		const w = await world();
		const { meta } = w.synced("d/a.md", "v1");
		const op = {
			kind: "retire",
			path: "d/a.md",
			uuid: meta.uuid,
			reason: "d",
			folderUuid: meta.folderUuid,
		} as const;
		expect(await w.run(op)).toBe("done");
		expect(w.rows("meta").get("meta")?.folderRetirements).toEqual([
			{ uuid: meta.uuid, path: "d/a.md", folderUuid: meta.folderUuid },
		]);
		w.server.admin.renameFolder(meta.folderUuid, "e");
		return { w, uuid: meta.uuid, folderUuid: meta.folderUuid };
	}

	it("a retirement without folder records nothing", async () => {
		const w = await world();
		const { meta } = w.synced("d/a.md", "v1");
		expect(await w.run({ kind: "retire", path: "d/a.md", uuid: meta.uuid, reason: "d" })).toBe("done");
		expect(w.rows("meta").get("meta")?.folderRetirements).toBeUndefined();
	});

	it("the file goes back from the archive into its renamed folder, under its own name; the record is dropped", async () => {
		const { w, uuid, folderUuid } = await retiredThenRenamed();
		expect(await w.run({ kind: "restore-retired", path: "e/a.md", uuid, folderUuid })).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["e/a.md", "v1"]]));
		expect(w.archive().size).toBe(0);
		expect(w.rows("meta").get("meta")?.folderRetirements).toBeUndefined();
		expect(w.rows("remote").get(uuid)?.meta.folderUuid).toBe(folderUuid);
	});

	it("never over an occupant: a 409 leaves it archived, recoverable", async () => {
		const { w, uuid, folderUuid } = await retiredThenRenamed();
		w.remoteFile("e/a.md", "other");
		expect(await w.run({ kind: "restore-retired", path: "e/a.md", uuid, folderUuid })).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["e/a.md", "other"]]));
		expect([...w.archive().values()]).toEqual(["v1"]);
		expect(w.rows("meta").get("meta")?.folderRetirements).toBeUndefined();
	});

	it("a file no longer archived, or a folder gone since the plan, is left as it is", async () => {
		const out = await retiredThenRenamed();
		out.w.server.admin.move(out.uuid, out.folderUuid, "a.md");
		expect(
			await out.w.run({ kind: "restore-retired", path: "e/a.md", uuid: out.uuid, folderUuid: out.folderUuid }),
		).toBe("done");
		expect(out.w.remoteFiles()).toEqual(new Map([["e/a.md", "v1"]]));
		expect(out.w.rows("meta").get("meta")?.folderRetirements).toBeUndefined();
		const gone = await retiredThenRenamed();
		gone.w.server.admin.trash([{ uuid: gone.folderUuid, type: "folder" }]);
		expect(
			await gone.w.run({ kind: "restore-retired", path: "e/a.md", uuid: gone.uuid, folderUuid: gone.folderUuid }),
		).toBe("done");
		expect([...gone.w.archive().values()]).toEqual(["v1"]);
		expect(gone.w.rows("meta").get("meta")?.folderRetirements).toBeUndefined();
	});

	it("only a `~d~` archive name of this very uuid is taken back", async () => {
		for (const name of ["a~e~op0000000000~00000000~00000000.md", "a~d~op0000000000~ffffffff~00000000.md"]) {
			const { w, uuid, folderUuid } = await retiredThenRenamed();
			const own = name.replace("00000000~00000000", `${uuid.slice(0, 8)}~00000000`);
			w.server.admin.rename(uuid, name.includes("~e~") ? own : name);
			expect(await w.run({ kind: "restore-retired", path: "e/a.md", uuid, folderUuid })).toBe("done");
			expect([...w.archive().values()]).toEqual(["v1"]);
			expect(w.remoteFiles().size).toBe(0);
		}
	});
});

describe("retire: folders differing by case", () => {
	it("on a case-insensitive device, u0 moved into a folder differing only by case is still at its path", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		const { meta } = w.synced("d/a.md", "v1");
		const other = w.folder("D");
		w.server.admin.move(meta.uuid, other);
		expect(await w.run({ kind: "retire", path: "d/a.md", uuid: meta.uuid, reason: "d" })).toBe("done");
		expect(w.remoteFiles().size).toBe(0);
		// On a case-sensitive device it is another path: the retirement aborts.
		const v = await world();
		const { meta: m } = v.synced("d/a.md", "v1");
		v.server.admin.move(m.uuid, v.folder("D"));
		expect(await v.run({ kind: "retire", path: "d/a.md", uuid: m.uuid, reason: "d" })).toBe("aborted");
	});
});

describe("local-trash", () => {
	it("D*: trashed while the hash is the base one; rows and pending delete dropped; counted", async () => {
		const w = await world();
		w.synced("a.md", "v1");
		const meta = w.rows("meta").get("meta");
		if (!meta) throw new Error("meta");
		w.seedRows("meta", "meta", {
			...meta,
			pendingDeletes: { "a.md": { uuid: "u", firstAt: 0 }, "b.md": { uuid: "v", firstAt: 0 } },
		});
		await flush();
		expect(await w.run({ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" })).toBe(
			"done",
		);
		expect(w.vault.text("a.md")).toBeUndefined();
		const after = w.rows("meta").get("meta");
		expect(Object.keys(after?.pendingDeletes ?? {})).toEqual(["b.md"]);
		expect(after?.deleteWindow).toMatchObject([{ side: "local", count: 1 }]);
		expect(w.violations()).toEqual([]);
	});

	it("rename cause is not counted; a changed file aborts", async () => {
		const w = await world();
		w.synced("a.md", "v1");
		expect(await w.run({ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "rename" })).toBe(
			"done",
		);
		expect(w.rows("meta").get("meta")?.deleteWindow).toEqual([]);
		w.synced("b.md", "v1");
		w.vault.seed("b.md", "v2");
		expect(await w.run({ kind: "local-trash", path: "b.md", expectedSha: sha("v1"), cause: "delete" })).toBe(
			"aborted",
		);
		expect(w.vault.text("b.md")).toBe("v2");
	});

	it("case guard: the on-disk name must be the planned one", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		w.vault.seed("A.md", "v1");
		expect(await w.run({ kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" })).toBe(
			"aborted",
		);
		expect(w.vault.text("A.md")).toBe("v1");
	});
});

describe('consumed deletion proof (§2 "D*")', () => {
	const proof = { key: "a.md", entry: { uuid: "u0", firstAt: 1000 } };
	const pending = (w: World) => w.rows("meta").get("meta")?.pendingDeletes;

	it("an abort before any change puts the proof back: changed or missing file, case guard, upload hash or 409", async () => {
		const w = await world();
		w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		const trash = { kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" } as const;
		expect(await w.run(trash, proof)).toBe("aborted");
		expect(pending(w)).toEqual({ "a.md": proof.entry });
		// A key the plan recorded again (here: another uuid) is left as it is.
		const meta = w.rows("meta").get("meta");
		if (!meta) throw new Error("meta");
		w.seedRows("meta", "meta", { ...meta, pendingDeletes: { "a.md": { uuid: "other", firstAt: 5 } } });
		await flush();
		expect(await w.run(trash, proof)).toBe("aborted");
		expect(pending(w)).toEqual({ "a.md": { uuid: "other", firstAt: 5 } });
		// Missing file; folder-level key; a "__proto__" key stays an own key.
		w.seedRows("meta", "meta", { ...meta, pendingDeletes: {} });
		await flush();
		const folder = { key: "d/\u0000f1", entry: { uuid: "f1", firstAt: 1000, folder: true as const } };
		expect(await w.run({ ...trash, path: "gone.md" }, folder)).toBe("aborted");
		expect(await w.run({ ...trash, path: "__proto__" }, { key: "__proto__", entry: proof.entry })).toBe("aborted");
		expect(Object.keys(pending(w) ?? {}).sort()).toEqual(["__proto__", "d/\u0000f1"]);
		// Case guard (case-insensitive disk), upload hash mismatch, upload 409 at the root.
		const v = await world({ vault: { caseSensitive: false } });
		v.vault.seed("A.md", "v1");
		expect(await v.run(trash, proof)).toBe("aborted");
		expect(pending(v)).toEqual({ "a.md": proof.entry });
		const u = await world();
		u.vault.seed("a.md", "edited", u.sched.now - 10_000);
		expect(await u.run({ kind: "upload", path: "a.md", expectedSha: sha("planned") }, proof)).toBe("aborted");
		expect(pending(u)).toEqual({ "a.md": proof.entry });
		const c = await world();
		c.vault.seed("a.md", "mine", c.sched.now - 10_000);
		c.remoteFile("a.md", "theirs", false);
		expect(await c.run({ kind: "upload", path: "a.md", expectedSha: sha("mine") }, proof)).toBe("aborted");
		expect(pending(c)).toEqual({ "a.md": proof.entry });
		expect(c.remoteFiles().get("a.md")).toBe("theirs");
	});

	it("never after a change or an unknown outcome: trashed, folder created, lost response, local IO mid-trash", async () => {
		// Done: the proof is spent, the file trashed.
		const w = await world();
		w.synced("a.md", "v1");
		const trash = { kind: "local-trash", path: "a.md", expectedSha: sha("v1"), cause: "delete" } as const;
		expect(await w.run(trash, proof)).toBe("done");
		expect(pending(w)).toEqual({});
		// A folder created by the op, then a 409 on the upload into it.
		const f = await world();
		f.vault.seed("new/a.md", "mine", f.sched.now - 10_000);
		vi.spyOn(f.remote, "uploadNew").mockRejectedValueOnce(conflict409());
		expect(await f.run({ kind: "upload", path: "new/a.md", expectedSha: sha("mine") }, proof)).toBe("aborted");
		expect(f.server.allFolders().some((d) => d.plainName === "new")).toBe(true);
		expect(pending(f)).toEqual({});
		// A transient error on the upload: outcome unknown, the op stays started.
		const t = await world();
		t.vault.seed("a.md", "x", t.sched.now - 10_000);
		vi.spyOn(t.remote, "uploadNew").mockRejectedValueOnce(http(503));
		await expect(t.run({ kind: "upload", path: "a.md", expectedSha: sha("x") }, proof)).rejects.toThrow();
		expect(pending(t)).toEqual({});
		// A local IO error while trashing: deferred, nothing put back.
		const io = await world();
		io.synced("a.md", "v1");
		vi.spyOn(io.vault, "trashFile").mockRejectedValueOnce(new FsError("EIO", "a.md"));
		vi.spyOn(io.vault, "trash").mockRejectedValueOnce(new FsError("EIO", "a.md"));
		expect(await io.run(trash, proof)).toBe("deferred");
		expect(pending(io)).toEqual({});
		// No proof given (a recovered op, or an op that consumed none): nothing written.
		const n = await world();
		n.synced("a.md", "v1");
		n.vault.seed("a.md", "v2");
		expect(await n.run(trash)).toBe("aborted");
		expect(pending(n)).toEqual({});
	});
});

describe('consumed folder proof of a local remove-folder (§2 "D*")', () => {
	const folder = { key: "d/\u0000f1", entry: { uuid: "f1", firstAt: 1000, folder: true as const } };
	const remove = { kind: "remove-folder", side: "local", path: "d" } as const;
	const pending = (w: World) => w.rows("meta").get("meta")?.pendingDeletes;
	const emptyDir = async (): Promise<World> => {
		const w = await world();
		w.vault.seed("d/x.md", "x", w.sched.now);
		await w.vault.remove("d/x.md");
		return w;
	};

	it("an abort before any change (the listing fails) puts the folder proof back", async () => {
		const w = await emptyDir();
		vi.spyOn(w.vault, "list").mockRejectedValueOnce(new FsError("EIO", "d"));
		expect(await w.run(remove, folder)).toBe("aborted");
		expect(w.vault.folders()).toContain("d");
		expect(pending(w)).toEqual({ [folder.key]: folder.entry });
	});

	it("never once done: removed, kept by new content, gone already, or rmdir refused", async () => {
		const removed = await emptyDir();
		expect(await removed.run(remove, folder)).toBe("done");
		expect(removed.vault.folders()).not.toContain("d");
		expect(pending(removed)).toEqual({});
		const kept = await emptyDir();
		kept.vault.seed("d/new.md", "new", kept.sched.now);
		expect(await kept.run(remove, folder)).toBe("done");
		expect(pending(kept)).toEqual({});
		const gone = await world();
		expect(await gone.run(remove, folder)).toBe("done");
		expect(pending(gone)).toEqual({});
		const refused = await emptyDir();
		vi.spyOn(refused.vault, "rmdir").mockRejectedValueOnce(new FsError("ENOTEMPTY", "d"));
		expect(await refused.run(remove, folder)).toBe("done");
		expect(pending(refused)).toEqual({});
	});
});

describe("putBackProofs", () => {
	it("adds only the keys absent from pendingDeletes, the first proof of a key winning", async () => {
		const w = await world();
		const meta = w.rows("meta").get("meta");
		if (!meta) throw new Error("meta");
		w.seedRows("meta", "meta", { ...meta, pendingDeletes: { "a.md": { uuid: "plan", firstAt: 5 } } });
		await flush();
		await w.kv.transact((tx) =>
			putBackProofs(tx, [
				{ key: "a.md", entry: { uuid: "u0", firstAt: 1 } },
				{ key: "__proto__", entry: { uuid: "u1", firstAt: 1 } },
				{ key: "__proto__", entry: { uuid: "u2", firstAt: 2 } },
			]),
		);
		const after = w.rows("meta").get("meta")?.pendingDeletes ?? {};
		expect(Object.keys(after).sort()).toEqual(["__proto__", "a.md"]);
		expect(after["a.md"]).toEqual({ uuid: "plan", firstAt: 5 });
		expect(Object.getOwnPropertyDescriptor(after, "__proto__")?.value).toEqual({ uuid: "u1", firstAt: 1 });
	});
});

describe("remote-move", () => {
	it("same folder → renameFile; other folder → moveFile; base row follows", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		w.vault.userRename("a.md", "b.md");
		expect(await w.run({ kind: "remote-move", path: "a.md", toPath: "b.md", uuid: meta.uuid })).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["b.md", "x"]]));
		expect(w.rows("base").get("b.md")?.uuid).toBe(meta.uuid);
		await w.vault.mkdir("sub");
		w.vault.userRename("b.md", "sub/c.md");
		expect(await w.run({ kind: "remote-move", path: "b.md", toPath: "sub/c.md", uuid: meta.uuid })).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["sub/c.md", "x"]]));
		expect(w.rows("base").get("sub/c.md")?.folderUuid).toBe(w.folder("sub"));
		w.vault.userRename("sub/c.md", "c.md");
		expect(await w.run({ kind: "remote-move", path: "sub/c.md", toPath: "c.md", uuid: meta.uuid })).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["c.md", "x"]]));
	});

	it("409 on the target aborts; the occupant is never moved", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		w.remoteFile("b.md", "other", false);
		expect(await w.run({ kind: "remote-move", path: "a.md", toPath: "b.md", uuid: meta.uuid })).toBe("aborted");
		expect(w.uncounted).toBe(0);
		expect(w.hidden).toBe(0);
		expect(w.remoteFiles()).toEqual(
			new Map([
				["a.md", "x"],
				["b.md", "other"],
			]),
		);
	});
});

describe("local-move", () => {
	it("renames the local file; base and engineWrites keys follow", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		w.seedRows("engineWrites", "a.md", {
			prevBase: { fileId: null, sha256: "p" },
			written: { fileId: null, sha256: "w" },
			at: 0,
		});
		w.server.admin.rename(meta.uuid, "z.md");
		w.seedRemote(w.server.fileNow(meta.uuid) ?? meta);
		await flush();
		expect(await w.run({ kind: "local-move", path: "a.md", toPath: "dir/z.md", uuid: meta.uuid })).toBe("done");
		expect(w.vault.text("dir/z.md")).toBe("x");
		expect(w.rows("base").has("a.md")).toBe(false);
		expect(w.rows("base").get("dir/z.md")?.uuid).toBe(meta.uuid);
		expect(w.rows("engineWrites").has("dir/z.md")).toBe(true);
	});

	it("an occupied target aborts", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		w.vault.seed("b.md", "y");
		expect(await w.run({ kind: "local-move", path: "a.md", toPath: "b.md", uuid: meta.uuid })).toBe("aborted");
		expect(w.localFiles()).toEqual(
			new Map([
				["a.md", "x"],
				["b.md", "y"],
			]),
		);
	});

	it("a file in place of the target's folder aborts before any change, never left started", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		w.vault.seed("b.md", "y");
		expect(await w.run({ kind: "local-move", path: "a.md", toPath: "b.md/a.md", uuid: meta.uuid })).toBe("aborted");
		expect(w.journal()).toEqual([]);
		expect(w.localFiles()).toEqual(
			new Map([
				["a.md", "x"],
				["b.md", "y"],
			]),
		);
		expect(w.rows("base").has("a.md")).toBe(true);
	});

	it("into a folder taking the file's own name: through a temporary, the folder created in its place", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		const { meta } = w.synced("D/i.md", "i");
		expect(await w.run({ kind: "local-move", path: "D/i.md", toPath: "d/I.md/i.md", uuid: meta.uuid })).toBe(
			"done",
		);
		expect(w.localFiles()).toEqual(new Map([["D/I.md/i.md", "i"]]));
		expect([...w.rows("base").keys()]).toEqual(["d/I.md/i.md"]);
		expect(w.journal().map((o) => o.phase)).toEqual(["done"]);
	});

	it("into its own name, a file created at the old path meanwhile: the moved file takes a conflict name", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		// Written between the move to the temporary and the folder's creation: mkdir fails, the op waits.
		w.when(/:fs:mkdir$/, () => {
			w.vault.seed("a.md", "new");
		});
		expect(await w.run({ kind: "local-move", path: "a.md", toPath: "a.md/a.md", uuid: meta.uuid })).toBe(
			"deferred",
		);
		await w.recover();
		const files = w.localFiles();
		expect(files.get("a.md")).toBe("new");
		expect([...files].filter(([p]) => p !== "a.md")).toEqual([[expect.stringMatching(/^a \(conflit /), "x"]]);
		expect(w.rows("base").size).toBe(0);
		expect(w.journal().filter((o) => o.phase === "started")).toEqual([]);
	});
});

describe("case-rename", () => {
	it("remote: renameFile in place; 409 aborts", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		expect(
			await w.run({ kind: "case-rename", side: "remote", path: "a.md", toPath: "A.md", uuid: meta.uuid }),
		).toBe("done");
		expect([...w.remoteFiles().keys()]).toEqual(["A.md"]);
		expect(w.rows("base").get("A.md")?.uuid).toBe(meta.uuid);
		w.remoteFile("B.md", "o", false);
		const { meta: b } = w.synced("b.md", "y");
		expect(await w.run({ kind: "case-rename", side: "remote", path: "b.md", toPath: "B.md", uuid: b.uuid })).toBe(
			"aborted",
		);
	});

	it("local, case-sensitive disk: plain rename", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		expect(await w.run({ kind: "case-rename", side: "local", path: "a.md", toPath: "A.md", uuid: meta.uuid })).toBe(
			"done",
		);
		expect([...w.vault.files().keys()]).toEqual(["A.md"]);
	});

	it("local, case-insensitive disk: through a temporary; an occupied target gets the temporary a conflict name", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		const { meta } = w.synced("a.md", "x");
		expect(await w.run({ kind: "case-rename", side: "local", path: "a.md", toPath: "A.md", uuid: meta.uuid })).toBe(
			"done",
		);
		expect([...w.vault.files().keys()]).toEqual(["A.md"]);
		expect(w.rows("base").get("A.md")?.uuid).toBe(meta.uuid);

		const { meta: b } = w.synced("b.png", "y");
		w.when(/:fs:rename$/, () => {
			w.when(/:fs:exists$/, () => {
				w.vault.userWrite("B.png", enc("intruder"));
			});
		});
		expect(await w.run({ kind: "case-rename", side: "local", path: "b.png", toPath: "B.png", uuid: b.uuid })).toBe(
			"done",
		);
		expect(w.vault.text("B.png")).toBe("intruder");
		expect([...w.localFiles().values()].sort()).toContain("y");
		expect(w.rows("base").has("b.png")).toBe(false);
		expect(w.violations()).toEqual([]);
	});
});

describe('remove-folder (§2 "Dossiers vides")', () => {
	it("local: an empty folder is removed; one that gained content, or is gone, is left as is", async () => {
		const w = await world();
		w.vault.seed("d/e/x.md", "x", w.sched.now);
		await w.vault.remove("d/e/x.md");
		expect(await w.run({ kind: "remove-folder", side: "local", path: "d/e" })).toBe("done");
		expect(w.vault.folders()).not.toContain("d/e");
		// d gained a note since the plan: kept, nothing lost.
		w.vault.seed("d/new.md", "new", w.sched.now);
		expect(await w.run({ kind: "remove-folder", side: "local", path: "d" })).toBe("done");
		expect(w.vault.text("d/new.md")).toBe("new");
		expect(await w.run({ kind: "remove-folder", side: "local", path: "gone" })).toBe("done");
	});

	it("local: a note created between the listing and rmdir makes rmdir fail, never carried away", async () => {
		const w = await world();
		w.vault.seed("d/x.md", "x", w.sched.now);
		await w.vault.remove("d/x.md");
		vi.spyOn(w.vault, "rmdir").mockRejectedValueOnce(new FsError("ENOTEMPTY", "d"));
		expect(await w.run({ kind: "remove-folder", side: "local", path: "d" })).toBe("done");
		expect(w.vault.folders()).toContain("d");
	});

	it("remote: an empty folder goes to the Internxt trash after a fresh listing; content keeps it", async () => {
		const w = await world();
		const empty = w.folder("empty");
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "empty", uuid: empty })).toBe("done");
		expect(w.server.folderNow(empty)?.status).toBe("TRASHED");
		expect(w.rows("folders").get(empty)?.status).toBe("TRASHED");
		// Already trashed or deleted: a 404 ends it.
		vi.spyOn(w.remote, "list").mockRejectedValueOnce(http(404));
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "empty", uuid: empty })).toBe("done");
		// Another device uploaded into it meanwhile: kept.
		w.remoteFile("full/a.md", "a");
		const full = w.folder("full");
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "full", uuid: full })).toBe("done");
		expect(w.server.folderNow(full)?.status).toBe("EXISTS");
		const parent = w.folder("p/child");
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "p", uuid: w.folder("p") })).toBe("done");
		expect(w.server.folderNow(parent)?.status).toBe("EXISTS");
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "p" })).toBe("aborted");
		expect(w.server.forbidden).toEqual([]);
	});

	it("remote: a folder renamed or moved by another device since the plan is not trashed", async () => {
		const w = await world();
		const e = w.folder("e");
		w.server.admin.renameFolder(e, "f");
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "e", uuid: e })).toBe("aborted");
		expect(w.server.folderNow(e)?.status).toBe("EXISTS");
		const g = w.folder("p/g");
		w.server.admin.renameFolder(w.folder("p"), "q");
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "p/g", uuid: g })).toBe("aborted");
		expect(w.server.folderNow(g)?.status).toBe("EXISTS");
		// Moved out of the root: gone from the vault, the row goes.
		const h = w.folder("h");
		w.server.admin.moveFolder(h, w.obsidxUuid);
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "h", uuid: h })).toBe("done");
		expect(w.server.folderNow(h)?.status).toBe("EXISTS");
	});

	it("remote: a folder listed with only items refused by the shape checks is not empty, never trashed", async () => {
		const w = await world();
		// "Old/" holds a legacy file (plainName null) the client drops from its listing (dto.ts).
		const old = w.folder("Old");
		vi.spyOn(w.remote, "list").mockResolvedValueOnce({ files: [], folders: [], dropped: 1 });
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "Old", uuid: old })).toBe("done");
		expect(w.server.folderNow(old)?.status).toBe("EXISTS");
		expect(w.rows("folders").get(old)?.status).not.toBe("TRASHED");
	});

	it("remote: a crash after the trash is finished by recovery", async () => {
		const w = await world();
		const empty = w.folder("empty");
		await w.runAndCrash(
			{ kind: "remove-folder", side: "remote", path: "empty", uuid: empty },
			{ label: /trash/, after: true },
		);
		expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
		await w.recover();
		expect(w.server.folderNow(empty)?.status).toBe("TRASHED");
		expect(w.journal().map((o) => o.phase)).toEqual(["done"]);
	});

	it("deletions a confirmation covered are not counted in the guard's window", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		const { meta: b } = w.synced("b.md", "v1");
		w.server.admin.trash([{ type: "file", uuid: b.uuid }]);
		expect(await w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d", confirmed: true })).toBe(
			"done",
		);
		expect(
			await w.run({
				kind: "local-trash",
				path: "b.md",
				expectedSha: sha("v1"),
				cause: "delete",
				confirmed: true,
			}),
		).toBe("done");
		expect(w.rows("meta").get("meta")?.deleteWindow).toEqual([]);
	});
});

describe("purge-archive", () => {
	it("trashes an archived item the plan saw; already trashed → done; moved out → aborted", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		await w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" });
		const archived = w.server.fileNow(meta.uuid);
		if (!archived) throw new Error("archived");
		w.seedRemote(archived);
		await flush();
		expect(await w.run({ kind: "purge-archive", uuid: meta.uuid })).toBe("done");
		expect(w.server.fileNow(meta.uuid)?.status).toBe("TRASHED");
		expect(await w.run({ kind: "purge-archive", uuid: meta.uuid })).toBe("done");
		const { meta: b } = w.synced("b.md", "v1");
		expect(await w.run({ kind: "purge-archive", uuid: b.uuid })).toBe("aborted");
		expect(w.server.fileNow(b.uuid)?.status).toBe("EXISTS");
	});

	it("an unchanged archive whose stored stamp is ahead of the server's (clock skew, v3.34) is still purged", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		await w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" });
		const archived = w.server.fileNow(meta.uuid);
		if (!archived) throw new Error("archived");
		w.seedRemote({ ...archived, updatedAt: new Date(Date.parse(archived.updatedAt) + 4000).toISOString() });
		await flush();
		expect(await w.run({ kind: "purge-archive", uuid: meta.uuid })).toBe("done");
		expect(w.server.fileNow(meta.uuid)?.status).toBe("TRASHED");
	});
});

describe("errors", () => {
	it("a local IO error after a local change leaves the op started (deferred)", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		vi.spyOn(w.vault, "renameIndexed").mockRejectedValueOnce(new FsError("EIO", "a.md"));
		expect(await w.run({ kind: "local-move", path: "a.md", toPath: "b.md", uuid: meta.uuid })).toBe("deferred");
		expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
	});

	it("adopt and forget are not journaled", async () => {
		const w = await world();
		const row = {
			opId: "aaaaaaaaaaaa",
			op: { kind: "forget", path: "a" },
			phase: "planned",
			createdAt: 0,
		} as const;
		await expect(execute(row, await w.ctx())).rejects.toThrow(/not journaled/);
	});
});

// ---------------------------------------------------------------- edge cases (branch coverage of §3 errors)

describe("edge cases", () => {
	const nv = (meta: { uuid: string }, path = "a.md", text = "v2") =>
		({ kind: "new-version", path, predecessorUuid: meta.uuid, expectedSha: sha(text) }) as const;

	it("an editor text that does not decode the disk bytes aborts (the read raced a write), uncounted", async () => {
		const w = await world();
		w.vault.seed("a.md", "x");
		vi.spyOn(w.vault, "readNote").mockResolvedValueOnce("y");
		expect(await w.run({ kind: "upload", path: "a.md", expectedSha: sha("x") })).toBe("aborted");
		expect(w.uncounted).toBe(1);
		expect(w.hidden).toBe(0);
	});

	it("a stat that changes across the read is not cached", async () => {
		const w = await world();
		w.vault.seed("a.md", "x");
		const real = w.vault.stat.bind(w.vault);
		vi.spyOn(w.vault, "stat")
			.mockImplementationOnce(real)
			.mockImplementationOnce(async (p) => {
				const st = await real(p);
				return st && { ...st, mtime: st.mtime + 1 };
			});
		expect(await w.run({ kind: "upload", path: "a.md", expectedSha: sha("x") })).toBe("done");
		expect(w.rows("base").get("a.md")?.lMtime).toBeUndefined();
	});

	it("new version: a 404 on the claim after the upload keeps the op started", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		// A 404 that outlasts the lag waits (3.5 s) while the temporary is still in place keeps its meaning.
		const rename = vi.spyOn(w.remote, "renameFile").mockRejectedValue(http(404));
		expect(await withTime(w, w.run(nv(meta)))).toBe("deferred");
		expect(rename).toHaveBeenCalledTimes(4);
		expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
	});

	it("new version: transient errors on the temporary, the claim or the retirement propagate; recovery finishes", async () => {
		for (const method of ["uploadNew", "renameFile", "moveFile"] as const) {
			const w = await world();
			const { meta } = w.synced("a.md", "v1");
			w.vault.seed("a.md", "v2");
			vi.spyOn(w.remote, method).mockRejectedValueOnce(http(503));
			await expect(w.run(nv(meta))).rejects.toMatchObject({ status: 503 });
			expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
			// The temporary is found by listing (uploadNew) or by its result; absence needs 60 s.
			await w.advance(61_000);
			let report = await w.recover();
			if (report.deferred) report = await w.recover();
			expect(report).toEqual({ deferred: false });
			expect(w.remoteFiles()).toEqual(new Map([["a.md", method === "uploadNew" ? "v1" : "v2"]]));
			expect(w.violations()).toEqual([]);
		}
	});

	it("new version: a 401 on the temporary, the claim or the retirement propagates as auth", async () => {
		for (const method of ["uploadNew", "renameFile", "moveFile"] as const) {
			const w = await world();
			const { meta } = w.synced("a.md", "v1");
			w.vault.seed("a.md", "v2");
			vi.spyOn(w.remote, method).mockRejectedValueOnce(http(401));
			await expect(w.run(nv(meta))).rejects.toMatchObject({ status: 401 });
			expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
		}
	});

	it("new version: a 409 on the temporary that is not ours keeps the op started", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		vi.spyOn(w.remote, "uploadNew").mockRejectedValueOnce(conflict409());
		expect(await w.run(nv(meta))).toBe("deferred");
	});

	it("new version: u0 404 on the re-check, or 404 on the retirement → stale, aborted", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		vi.spyOn(w.remote, "getFile").mockRejectedValueOnce(http(404));
		expect(await w.run(nv(meta))).toBe("aborted");
		const w2 = await world();
		const { meta: m2 } = w2.synced("a.md", "v1");
		w2.vault.seed("a.md", "v2");
		knownArchive(w2);
		vi.spyOn(w2.remote, "moveFile").mockRejectedValue(http(404));
		expect(await withTime(w2, w2.run(nv(m2)))).toBe("aborted");
		expect(w2.remoteFiles()).toEqual(new Map([["a.md", "v1"]]));
		const w3 = await world();
		const { meta: m3 } = w3.synced("a.md", "v1");
		w3.vault.seed("a.md", "v2");
		vi.spyOn(w3.remote, "getFile").mockRejectedValueOnce(http(401));
		await expect(w3.run(nv(m3))).rejects.toThrow();
	});

	it("binary lost race: a taken conflict name is retried with the next suffix, up to 5 times", async () => {
		const w = await world();
		const { meta } = w.synced("x.png", "v1");
		w.vault.seed("x.png", "v2");
		w.remoteNewVersion("x.png", meta, "theirs");
		const real = w.remote.renameFile.bind(w.remote);
		vi.spyOn(w.remote, "renameFile")
			.mockRejectedValueOnce(conflict409())
			.mockImplementation((uuid, name) => real(uuid, name));
		expect(await w.run(nv(meta, "x.png"))).toBe("done");
		expect(w.journal()[0]?.chosenPath).toMatch(/ 2\)\.png$/);
		expect(w.violations()).toEqual([]);

		const w2 = await world();
		const { meta: m2 } = w2.synced("x.png", "v1");
		w2.vault.seed("x.png", "v2");
		w2.remoteNewVersion("x.png", m2, "theirs");
		vi.spyOn(w2.remote, "renameFile").mockRejectedValue(conflict409());
		expect(await w2.run(nv(m2, "x.png"))).toBe("deferred");
		expect(w2.vault.text("x.png")).toBe("v2");
	});

	it("binary lost race with the local file gone: no base row for the copy (∅,N next cycle)", async () => {
		const w = await world();
		const { meta } = w.synced("x.png", "v1");
		w.vault.seed("x.png", "v2");
		w.remoteNewVersion("x.png", meta, "theirs");
		w.when(/:getFile$/, () => {
			w.vault.userDelete("x.png");
		});
		expect(await w.run(nv(meta, "x.png"))).toBe("done");
		expect([...w.rows("base").keys()]).toEqual([]);
		expect([...w.remoteFiles().values()].sort()).toEqual(["theirs", "v2"]);
	});

	it("merge of a note outside the index (2b write) and with the base known only from the base row", async () => {
		const w = await world();
		const { meta } = w.synced(".notes/m.md", "one\ntwo\nthree\n");
		w.vault.seed(".notes/m.md", "ONE\ntwo\nthree\n");
		const t = w.remoteNewVersion(".notes/m.md", meta, "one\ntwo\nTHREE\n");
		await w.kv.transact((tx) => tx.delete("remote", meta.uuid));
		const op = {
			kind: "merge",
			path: ".notes/m.md",
			baseFileId: meta.fileId,
			theirsUuid: t.uuid,
			oursSha: sha("ONE\ntwo\nthree\n"),
		} as const;
		expect(await w.run(op)).toBe("done");
		expect(w.vault.text(".notes/m.md")).toBe("ONE\ntwo\nTHREE\n");
		expect(w.violations()).toEqual([]);
	});

	it("merge: an auth error on the base propagates; a 409 on ours in the archive adopts it", async () => {
		const w = await world();
		const { meta } = w.synced("m.md", "a\nb\nc\n");
		w.vault.seed("m.md", "A\nb\nc\n");
		const t = w.remoteNewVersion("m.md", meta, "a\nb\nC\n");
		const op = {
			kind: "merge",
			path: "m.md",
			baseFileId: meta.fileId,
			theirsUuid: t.uuid,
			oursSha: sha("A\nb\nc\n"),
		} as const;
		vi.spyOn(w.remote, "download").mockRejectedValueOnce(http(401));
		await expect(w.run(op)).rejects.toThrow();

		const w2 = await world();
		const { meta: m2 } = w2.synced("m.md", "a\nb\nc\n");
		w2.vault.seed("m.md", "A\nb\nc\n");
		const t2 = w2.remoteNewVersion("m.md", m2, "a\nb\nC\n");
		const real = w2.remote.uploadNew.bind(w2.remote);
		vi.spyOn(w2.remote, "uploadNew").mockImplementationOnce(async (f, n, b, d) => {
			await real(f, n, b, d);
			throw conflict409();
		});
		expect(await w2.run({ ...op, baseFileId: m2.fileId, theirsUuid: t2.uuid })).toBe("done");
		expect(w2.vault.text("m.md")).toBe("A\nb\nC\n");

		const w3 = await world();
		const { meta: m3 } = w3.synced("m.md", "a\nb\nc\n");
		w3.vault.seed("m.md", "A\nb\nc\n");
		const t3 = w3.remoteNewVersion("m.md", m3, "a\nb\nC\n");
		vi.spyOn(w3.remote, "uploadNew").mockRejectedValueOnce(conflict409());
		expect(await w3.run({ ...op, baseFileId: m3.fileId, theirsUuid: t3.uuid })).toBe("deferred");
	});

	it("conflict: copy gone before its upload → aborted; a transient upload error propagates", async () => {
		const w = await world();
		w.vault.seed("x.md", "ours");
		const real = w.vault.stat.bind(w.vault);
		vi.spyOn(w.vault, "stat").mockImplementation(async (p) => (p === "x (c).md" ? null : real(p)));
		const op = {
			kind: "conflict",
			path: "x.md",
			conflictPath: "x (c).md",
			theirsUuid: null,
			oursSha: sha("ours"),
		} as const;
		expect(await w.run(op)).toBe("aborted");
		const w2 = await world();
		w2.vault.seed("x.md", "ours");
		vi.spyOn(w2.remote, "uploadNew").mockRejectedValueOnce(http(503));
		await expect(w2.run(op)).rejects.toThrow();
		expect(w2.vault.text("x (c).md")).toBe("ours");
	});

	it("download: a meta missing from the snapshot is read; a target appearing mid-write aborts", async () => {
		const w = await world();
		const m = w.remoteFile("a.png", "bytes", false);
		w.when(/:fs:writeNew:rest$/, () => {
			w.vault.userWrite("a.png", enc("user"));
		});
		expect(await w.run({ kind: "download", path: "a.png", uuid: m.uuid, expectedSha: null })).toBe("aborted");
		expect(w.vault.text("a.png")).toBe("user");
		expect(w.violations()).toEqual([]);
	});

	it("download: an editor write that aborts, and a 2b write whose target reappears, abort", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		const t = w.remoteNewVersion("a.md", meta, "v2");
		w.when(/:host:process$/, () => {
			w.vault.userWrite("a.md", enc("typed"));
		});
		expect(await w.run({ kind: "download", path: "a.md", uuid: t.uuid, expectedSha: sha("v1") })).toBe("aborted");
		expect(w.vault.text("a.md")).toBe("typed");
		// The editor's text is no input of the plan: not counted toward the backoff (v3.25).
		expect(w.uncounted).toBe(1);
		expect(w.hidden).toBe(0);

		const w2 = await world();
		const { meta: m2 } = w2.synced("a.png", "v1");
		const t2 = w2.remoteNewVersion("a.png", m2, "v2");
		w2.when(
			/:fs:exists$/,
			() => {
				w2.vault.userWrite("a.png", enc("again"));
			},
			3,
		);
		expect(await w2.run({ kind: "download", path: "a.png", uuid: t2.uuid, expectedSha: sha("v1") })).toBe(
			"aborted",
		);
		expect(w2.vault.text("a.png")).toBe("again");
		expect(w2.uncounted).toBe(0);
		expect(w2.violations()).toEqual([]);
	});

	it("compareOnly with the local file gone aborts; a non-UTF-8 note is written through 2b", async () => {
		const w = await world();
		const m = w.remoteFile("a.md", "x");
		expect(
			await w.run({ kind: "download", path: "a.md", uuid: m.uuid, expectedSha: null, compareOnly: true }),
		).toBe("aborted");
		const w2 = await world();
		const { meta } = w2.synced("b.md", "v1");
		const t = w2.remoteNewVersion("b.md", meta, "");
		w2.server.admin.trash([{ uuid: t.uuid, type: "file" }]);
		const bin = w2.remoteFile("b.md", new Uint8Array([0xff, 0xfe, 0x41]));
		expect(await w2.run({ kind: "download", path: "b.md", uuid: bin.uuid, expectedSha: sha("v1") })).toBe("done");
		expect(w2.rows("base").get("b.md")?.sha256).toBe(sha(new Uint8Array([0xff, 0xfe, 0x41])));
	});

	it("retire: a 404 on the move aborts and marks the row; a row-less uuid is fine", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		knownArchive(w);
		vi.spyOn(w.remote, "moveFile").mockRejectedValue(http(404));
		expect(await withTime(w, w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" }))).toBe(
			"aborted",
		);
		expect(w.rows("remote").get(meta.uuid)?.unconfirmed).toBe(true);
		vi.spyOn(w.remote, "getFile").mockRejectedValueOnce(http(404));
		expect(await w.run({ kind: "retire", path: "z.md", uuid: "unknown", reason: "d" })).toBe("aborted");
		expect(await w.run({ kind: "retire", path: "none.md", uuid: meta.uuid, reason: "d" })).toBe("aborted");
	});

	it("remote-move without a base row (a file moved out of a local folder's way); errors propagate", async () => {
		const w = await world();
		const m = w.remoteFile("a.md", "x");
		expect(await w.run({ kind: "remote-move", path: "a.md", toPath: "a (c).md", uuid: m.uuid })).toBe("done");
		expect(w.remoteFiles()).toEqual(new Map([["a (c).md", "x"]]));
		expect(w.rows("base").size).toBe(0);
		vi.spyOn(w.remote, "renameFile").mockRejectedValueOnce(http(503));
		await expect(w.run({ kind: "remote-move", path: "a (c).md", toPath: "b.md", uuid: m.uuid })).rejects.toThrow();
	});

	it("local-move of a non-indexed file, and of a uuid the snapshot does not know", async () => {
		const w = await world();
		const { meta } = w.synced(".obsidian/app.json", "{}");
		expect(
			await w.run({
				kind: "local-move",
				path: ".obsidian/app.json",
				toPath: ".obsidian/b.json",
				uuid: meta.uuid,
			}),
		).toBe("done");
		expect(w.vault.text(".obsidian/b.json")).toBe("{}");
		w.synced("c.md", "c");
		expect(await w.run({ kind: "local-move", path: "c.md", toPath: "d.md", uuid: "unknown" })).toBe("done");
		expect(w.rows("base").get("d.md")?.sha256).toBe(sha("c"));
	});

	it("case-rename: a transient remote error propagates; purge: a 409 aborts", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "x");
		vi.spyOn(w.remote, "renameFile").mockRejectedValueOnce(http(503));
		await expect(
			w.run({ kind: "case-rename", side: "remote", path: "a.md", toPath: "A.md", uuid: meta.uuid }),
		).rejects.toThrow();
		await w.run({ kind: "retire", path: "a.md", uuid: meta.uuid, reason: "d" });
		const archived = w.server.fileNow(meta.uuid);
		if (archived) w.seedRemote(archived);
		await flush();
		vi.spyOn(w.remote, "trash").mockRejectedValueOnce(conflict409());
		expect(await w.run({ kind: "purge-archive", uuid: meta.uuid })).toBe("aborted");
	});

	it("adopt is not journaled either", async () => {
		const w = await world();
		const row = {
			opId: "aaaaaaaaaaaa",
			op: { kind: "adopt", path: "a", uuid: "u", sha256: "s" },
			phase: "planned",
			createdAt: 0,
		} as const;
		await expect(execute(row, await w.ctx())).rejects.toThrow(/not journaled/);
	});

	it("startedOps orders by start time, falling back to creation time", async () => {
		const w = await world();
		await w.kv.transact(async (tx) => {
			await tx.put("journal", "b", {
				opId: "b",
				op: { kind: "forget", path: "b" },
				phase: "started",
				createdAt: 5,
			});
			await tx.put("journal", "a", {
				opId: "a",
				op: { kind: "forget", path: "a" },
				phase: "started",
				createdAt: 9,
				startedAt: 1,
			});
		});
		expect((await w.kv.read((tx) => startedOps(tx))).map((o) => o.opId)).toEqual(["a", "b"]);
	});
});

// ---------------------------------------------------------------- review regressions

describe("review regressions", () => {
	const nv = (meta: { uuid: string }, path = "a.md", text = "v2") =>
		({ kind: "new-version", path, predecessorUuid: meta.uuid, expectedSha: sha(text) }) as const;

	it("an editor race on the lost-race re-read keeps the op started; recovery names the temporary, the path is not frozen", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		w.remoteNewVersion("a.md", meta, "theirs");
		// The user types while lostRace re-reads the note (second readNote of the op).
		w.when(
			/:host:readNote$/,
			() => {
				w.vault.userWrite("a.md", enc("v3"));
			},
			2,
		);
		expect(await w.run(nv(meta))).toBe("deferred");
		expect(w.journal().map((o) => o.phase)).toEqual(["started"]);
		expect(await w.recover()).toEqual({ deferred: false });
		expect(w.journal()).toEqual([]);
		expect([...w.remoteTree().keys()].some((p) => p.includes(".obsidx-tmp"))).toBe(false);
		expect([...w.remoteFiles().values()].sort()).toEqual(["theirs", "v2"]);
		// Next cycle: a.md (now v3) is planned, not held "in transition".
		for (const f of w.server.tree(w.rootUuid).values()) w.seedRemote(f);
		const u0 = w.server.fileNow(meta.uuid);
		if (u0) w.seedRemote(u0);
		await flush();
		const snap = await w.snapshot();
		const entry = { path: "a.md", diskName: "a.md", mtime: 999, size: 2, quiet: false, sha256: sha("v3") };
		const r = plan({ ...snap, local: new Map([["a.md", entry]]), proofDelayMs: DEFAULT_PROOF_DELAY_MS });
		expect(r.notices.filter((n) => n.path === "a.md")).toEqual([]);
		expect(r.ops.some((op) => "path" in op && op.path === "a.md")).toBe(true);
		expect(w.violations()).toEqual([]);
	});

	it("a 404 on u0's re-check or retirement is stale: no conflict copy, temporary trashed, row unconfirmed", async () => {
		for (const method of ["getFile", "moveFile"] as const) {
			const w = await world();
			const { meta } = w.synced("x.png", "v1");
			w.vault.seed("x.png", "v2");
			knownArchive(w);
			const spy = vi.spyOn(w.remote, method);
			// The retirement's 404 outlasts the lag waits with u0 still in place.
			if (method === "moveFile") spy.mockRejectedValue(http(404));
			else spy.mockRejectedValueOnce(http(404));
			expect(await withTime(w, w.run(nv(meta, "x.png")))).toBe("aborted");
			expect([...w.localFiles()]).toEqual([["x.png", "v2"]]);
			expect(w.remoteFiles()).toEqual(new Map([["x.png", "v1"]]));
			expect([...w.remoteTree().keys()].some((p) => p.includes(".obsidx-tmp"))).toBe(false);
			expect(w.rows("remote").get(meta.uuid)?.unconfirmed).toBe(true);
			expect(w.journal()).toEqual([]);
			expect(w.violations()).toEqual([]);
		}
	});

	it("a stale u0 while the note changed keeps the temporary's bytes under a conflict name", async () => {
		const w = await world();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		vi.spyOn(w.remote, "getFile").mockImplementationOnce(() => {
			w.vault.userWrite("a.md", enc("v3"));
			return Promise.reject(http(404));
		});
		expect(await w.run(nv(meta))).toBe("aborted");
		expect([...w.remoteFiles().values()].sort()).toEqual(["v1", "v2"]);
		expect(w.rows("remote").get(meta.uuid)?.unconfirmed).toBe(true);
		expect(w.violations()).toEqual([]);
	});

	it("merge: a 404 on theirs at the claim trashes the temporary and marks the row unconfirmed", async () => {
		const w = await world();
		const { meta } = w.synced("m.md", "one\ntwo\nthree\n");
		w.vault.seed("m.md", "ONE\ntwo\nthree\n");
		const t = w.remoteNewVersion("m.md", meta, "one\ntwo\nTHREE\n");
		const real = w.remote.getFile.bind(w.remote);
		// The first getFile is the claim's re-check (theirs is in the snapshot).
		vi.spyOn(w.remote, "getFile").mockImplementation((uuid) =>
			uuid === t.uuid ? Promise.reject(http(404)) : real(uuid),
		);
		const op = {
			kind: "merge",
			path: "m.md",
			baseFileId: meta.fileId,
			theirsUuid: t.uuid,
			oursSha: sha("ONE\ntwo\nthree\n"),
		};
		expect(await w.run({ ...op, kind: "merge" })).toBe("aborted");
		expect([...w.remoteTree().keys()].some((p) => p.includes(".obsidx-tmp"))).toBe(false);
		expect(w.rows("remote").get(t.uuid)?.unconfirmed).toBe(true);
		expect(w.vault.text("m.md")).toBe("ONE\ntwo\nthree\n");
		expect(w.violations()).toEqual([]);
	});

	it("download: a changed local file aborts before downloading; the check reads the disk before the download", async () => {
		const w = await world();
		const { meta } = w.synced("x.png", "v1");
		const t = w.remoteNewVersion("x.png", meta, "v2");
		w.vault.seed("x.png", "v9");
		const download = vi.spyOn(w.remote, "download");
		expect(await w.run({ kind: "download", path: "x.png", uuid: t.uuid, expectedSha: sha("v1") })).toBe("aborted");
		expect(download).not.toHaveBeenCalled();
		w.vault.seed("x.png", "v1");
		w.labels.length = 0;
		expect(await w.run({ kind: "download", path: "x.png", uuid: t.uuid, expectedSha: sha("v1") })).toBe("done");
		const firstRead = w.labels.findIndex((l) => l.endsWith("fs:read"));
		const fetched = w.labels.findIndex((l) => l.endsWith(":download"));
		expect(firstRead).toBeGreaterThanOrEqual(0);
		expect(firstRead).toBeLessThan(fetched);
		expect(w.vault.text("x.png")).toBe("v2");
	});

	it("2b: a write during the download is set aside under the device's conflict name, stamped by the op", async () => {
		const w = await world();
		const { meta } = w.synced("sub/x.png", "v1");
		const t = w.remoteNewVersion("sub/x.png", meta, "v2");
		w.when(/:download$/, () => {
			w.vault.userWrite("sub/x.png", enc("typed"));
		});
		const op = { kind: "download", path: "sub/x.png", uuid: t.uuid, expectedSha: sha("v1") } as const;
		const row = await w.plan(op);
		expect(await execute(row, await w.ctx())).toBe("done");
		const stamp = conflictPath("sub/x.png", "A", row.createdAt, () => false);
		expect(w.localFiles()).toEqual(
			new Map([
				["sub/x.png", "v2"],
				[stamp, "typed"],
			]),
		);
		expect(stamp).toMatch(/^sub\/x \(conflit A \d{4}-\d{2}-\d{2} \d{4}\)\.png$/);
		expect(w.violations()).toEqual([]);
	});

	it("the deletion window keeps only the last 24 h when a deletion is counted", async () => {
		const w = await world();
		const now = w.clock.now();
		const meta = w.rows("meta").get("meta");
		if (!meta) throw new Error("no meta");
		const recent = { at: now - 3_600_000, count: 2, side: "local" } as const;
		w.seedRows("meta", "meta", {
			...meta,
			deleteWindow: [{ at: now - 25 * 3_600_000, count: 7, side: "remote" }, recent],
		});
		await flush();
		const { meta: u0 } = w.synced("a.md", "v1");
		expect(await w.run({ kind: "retire", path: "a.md", uuid: u0.uuid, reason: "d" })).toBe("done");
		expect(w.rows("meta").get("meta")?.deleteWindow).toEqual([
			recent,
			{ at: w.clock.now(), count: 1, side: "remote" },
		]);
	});

	it("case guard: the scan's folded keys are indexed once per plan input, not per op", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		w.synced("a.md", "v1");
		w.synced("b.md", "v1");
		w.vault.seed("c.md", "c");
		const x = await w.ctx();
		const keys = vi.spyOn(x.snapshot.local as Map<string, LocalEntry>, "keys");
		for (const path of ["a.md", "b.md"]) {
			const row = await w.plan({ kind: "local-trash", path, expectedSha: sha("v1"), cause: "delete" });
			expect(await execute(row, x)).toBe("done");
		}
		expect(keys).toHaveBeenCalledTimes(1);
		expect([...w.localFiles().keys()]).toEqual(["c.md"]);
	});

	it("folders resolve from the plan's rows; only a miss reads the store, and a created folder is reused", async () => {
		const w = await world();
		const b = w.folder("a/b");
		const known = (await w.snapshot()).folders;
		const read = vi.spyOn(w.kv, "read");
		const create = vi.spyOn(w.remote, "createFolder");
		const fresh = new FreshFolders(w.clock);
		expect(await ensureFolder(w.remote, w.kv, known, w.rootUuid, "a/b", true, fresh)).toBe(b);
		expect(read).not.toHaveBeenCalled();
		const c = await ensureFolder(w.remote, w.kv, known, w.rootUuid, "a/b/c", true, fresh);
		expect(read).toHaveBeenCalledTimes(1);
		expect(create).toHaveBeenCalledTimes(1);
		expect(await ensureFolder(w.remote, w.kv, known, w.rootUuid, "a/b/c", true, fresh)).toBe(c);
		expect(read).toHaveBeenCalledTimes(1);
		expect(create).toHaveBeenCalledTimes(1);
	});

	it("a patch of a run whose journal row vanished throws instead of resurrecting the row", async () => {
		const w = await world();
		const r = newRun(await w.ctx(), {
			opId: "zzzzzzzzzzzz",
			op: { kind: "upload", path: "a.md", expectedSha: "x" },
			phase: "started",
			createdAt: 0,
		});
		await expect(save(r, { chosenPath: "c.md" })).rejects.toThrow(/vanished/);
		expect(w.journal()).toEqual([]);
	});
});

// ---------------------------------------------------------------- folders (§2 "Dossiers")

describe('folder ops (§2 "Dossiers")', () => {
	it("create-folder remote: ensureFolder, a 409 adopts the existing folder, the row is committed", async () => {
		const w = await world();
		await w.vault.mkdir("a/b");
		expect(await w.run({ kind: "create-folder", side: "remote", path: "a/b" })).toBe("done");
		const b = w.server.allFolders().find((f) => f.plainName === "b" && f.status === "EXISTS");
		expect(w.rows("folderBase").get("a/b")).toEqual({ path: "a/b", uuid: b?.uuid });
		// Created meanwhile by another device, unknown to the snapshot: adopted, never duplicated.
		const other = w.server.admin.mkdir(w.rootUuid, "c");
		await w.vault.mkdir("c");
		expect(await w.run({ kind: "create-folder", side: "remote", path: "c" })).toBe("done");
		expect(w.rows("folderBase").get("c")).toEqual({ path: "c", uuid: other.uuid });
		expect(w.server.allFolders().filter((f) => f.plainName === "c")).toHaveLength(1);
		// Deleted locally since the plan: nothing created.
		expect(await w.run({ kind: "create-folder", side: "remote", path: "gone" })).toBe("aborted");
		expect(w.server.allFolders().some((f) => f.plainName === "gone")).toBe(false);
	});

	it("create-folder local: mkdir, idempotent; a file at the path aborts", async () => {
		const w = await world();
		const uuid = w.folder("Web/x");
		expect(await w.run({ kind: "create-folder", side: "local", path: "Web/x", uuid })).toBe("done");
		expect(w.vault.folders()).toContain("Web/x");
		expect(w.rows("folderBase").get("Web/x")).toEqual({ path: "Web/x", uuid });
		expect(await w.run({ kind: "create-folder", side: "local", path: "Web/x", uuid })).toBe("done");
		w.vault.seed("f", "file", w.sched.now);
		expect(await w.run({ kind: "create-folder", side: "local", path: "f", uuid })).toBe("aborted");
		expect(w.vault.text("f")).toBe("file");
		// A file above it (one still on its way out): nothing created, the op ends, never left started.
		expect(await w.run({ kind: "create-folder", side: "local", path: "f/g/h", uuid })).toBe("aborted");
		expect(w.vault.text("f")).toBe("file");
		expect(w.journal().filter((o) => o.phase === "started")).toEqual([]);
	});

	it("adopt-folder and forget-folder write the row only; remove-folder drops it once gone", async () => {
		const w = await world();
		const uuid = w.folder("d");
		expect(await w.run({ kind: "adopt-folder", path: "d", uuid })).toBe("done");
		expect(w.rows("folderBase").get("d")).toEqual({ path: "d", uuid });
		w.remoteFile("d/x.md", "x");
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "d", uuid })).toBe("done");
		expect(w.rows("folderBase").has("d")).toBe(true);
		expect(await w.run({ kind: "forget-folder", path: "d" })).toBe("done");
		expect(w.rows("folderBase").has("d")).toBe(false);
		const e = w.folder("e");
		await w.run({ kind: "adopt-folder", path: "e", uuid: e });
		expect(await w.run({ kind: "remove-folder", side: "remote", path: "e", uuid: e })).toBe("done");
		expect(w.rows("folderBase").has("e")).toBe(false);
		await w.vault.mkdir("l");
		await w.run({ kind: "adopt-folder", path: "l", uuid: e });
		expect(await w.run({ kind: "remove-folder", side: "local", path: "l" })).toBe("done");
		expect(w.rows("folderBase").has("l")).toBe(false);
		expect(w.server.forbidden).toEqual([]);
	});

	it("move-folder local: one rename, the rows of the subtree follow", async () => {
		const w = await world();
		const { base } = w.synced("old/sub/a.md", "a");
		const uuid = w.folder("old");
		await w.run({ kind: "adopt-folder", path: "old", uuid });
		await w.run({ kind: "adopt-folder", path: "old/sub", uuid: w.folder("old/sub") });
		w.server.admin.renameFolder(uuid, "new");
		const op: PlanOp = { kind: "move-folder", side: "local", path: "old", toPath: "x/new", uuid };
		expect(await w.run(op)).toBe("done");
		expect(w.vault.text("x/new/sub/a.md")).toBe("a");
		expect(w.vault.folders()).not.toContain("old");
		expect([...w.rows("base")]).toEqual([["x/new/sub/a.md", base]]);
		expect([...w.rows("folderBase").keys()].sort()).toEqual(["x/new", "x/new/sub"]);
		expect(w.ontoStrangers).toEqual([]);
		// Already there (a re-key, or recovery): commits without I/O.
		expect(await w.run(op)).toBe("done");
		// Target taken here since the plan: never merged.
		await w.vault.mkdir("p");
		await w.vault.mkdir("q");
		expect(await w.run({ kind: "move-folder", side: "local", path: "p", toPath: "q", uuid })).toBe("aborted");
		expect(w.vault.folders()).toEqual(expect.arrayContaining(["p", "q"]));
	});

	it("move-folder local, case only, on a case-insensitive disk: through a temporary", async () => {
		const w = await world({ vault: { caseSensitive: false } });
		w.synced("Notes/a.md", "a");
		const uuid = w.folder("Notes");
		const op: PlanOp = { kind: "move-folder", side: "local", path: "Notes", toPath: "notes", uuid };
		expect(await w.run(op)).toBe("done");
		expect(w.vault.folders()).toContain("notes");
		expect(w.vault.folders()).not.toContain("Notes");
		expect([...w.rows("base").keys()]).toEqual(["notes/a.md"]);
	});

	describe('move-folder onto a stranger row on a folded key (§2 "Casse", seed 320173965)', () => {
		/** N/e.md synced, a stale row D/e.md of another uuid (folded key d/e.md) on a case-insensitive disk. */
		async function stale(): Promise<{ w: World; uuid: string; base: BaseRow; stranger: BaseRow }> {
			const w = await world({ vault: { caseSensitive: false } });
			const { base } = w.synced("N/e.md", "n");
			const uuid = w.folder("N");
			const stranger: BaseRow = { ...base, uuid: "stale-u1", fileId: "stale-f1" };
			w.seedRows("base", "D/e.md", stranger);
			await flush();
			return { w, uuid, base, stranger };
		}

		it("local: aborts before the rename, nothing moved, no row written", async () => {
			const { w, uuid, base, stranger } = await stale();
			w.server.admin.renameFolder(uuid, "d");
			expect(await w.run({ kind: "move-folder", side: "local", path: "N", toPath: "d", uuid })).toBe("aborted");
			expect(w.vault.text("N/e.md")).toBe("n");
			expect(new Map(w.rows("base"))).toEqual(
				new Map([
					["N/e.md", base],
					["D/e.md", stranger],
				]),
			);
			expect(w.journal()).toEqual([]);
		});

		it("local: a folder row of another uuid on the target key aborts the same way", async () => {
			const w = await world({ vault: { caseSensitive: false } });
			w.synced("N/e.md", "n");
			const uuid = w.folder("N");
			w.seedRows("folderBase", "d", { path: "D", uuid: "stale-dir" });
			await flush();
			expect(await w.run({ kind: "move-folder", side: "local", path: "N", toPath: "d", uuid })).toBe("aborted");
			expect(w.vault.text("N/e.md")).toBe("n");
			expect(w.rows("folderBase").get("d")).toEqual({ path: "D", uuid: "stale-dir" });
		});

		it("planned past its bound on suspended strangers (ontoStrangers): moved, the stranger row left beside it", async () => {
			const { w, uuid, base, stranger } = await stale();
			w.server.admin.renameFolder(uuid, "d");
			const op: PlanOp = {
				kind: "move-folder",
				side: "local",
				path: "N",
				toPath: "d",
				uuid,
				ontoStrangers: true,
			};
			expect(await w.run(op)).toBe("done");
			expect(w.vault.text("d/e.md")).toBe("n");
			expect(w.ontoStrangers).toEqual([{ folder: "d", key: "d/e.md" }]);
			expect(new Map(w.rows("base"))).toEqual(
				new Map([
					["d/e.md", base],
					["D/e.md", stranger],
				]),
			);
		});

		it("remote: aborts before any call", async () => {
			const { w, uuid } = await stale();
			const renamed = vi.spyOn(w.remote, "renameFolder");
			expect(await w.run({ kind: "move-folder", side: "remote", path: "N", toPath: "d", uuid })).toBe("aborted");
			expect(renamed).not.toHaveBeenCalled();
			expect(w.server.folderNow(uuid)?.plainName).toBe("N");
			expect([...w.rows("base").keys()].sort()).toEqual(["D/e.md", "N/e.md"]);
		});

		it("found only at commit (the folder already there): the move is kept, the stranger row left beside it", async () => {
			const { w, uuid, base, stranger } = await stale();
			await w.vault.rename("N", "d");
			expect(await w.run({ kind: "move-folder", side: "local", path: "N", toPath: "d", uuid })).toBe("done");
			expect(w.vault.text("d/e.md")).toBe("n");
			// Reported for the sync log: the moved folder and the contested key.
			expect(w.ontoStrangers).toEqual([{ folder: "d", key: "d/e.md" }]);
			// Left for the next plan (staleVariants), never overwritten nor dropped here.
			expect(new Map(w.rows("base"))).toEqual(
				new Map([
					["d/e.md", base],
					["D/e.md", stranger],
				]),
			);
		});

		it("found only at commit: a folder row of another uuid on the target key is kept, the next plan decides it", async () => {
			const w = await world({ vault: { caseSensitive: false } });
			const { base } = w.synced("N/e.md", "n");
			const uuid = w.folder("N");
			const stranger = { path: "D", uuid: "stale-dir" };
			w.seedRows("folderBase", "n", { path: "N", uuid });
			w.seedRows("folderBase", "d", stranger);
			await flush();
			w.server.admin.renameFolder(uuid, "d");
			const known = w.rows("folders").get(uuid);
			if (!known) throw new Error("no folder row");
			w.seedRows("folders", uuid, { ...known, name: "d" });
			await w.vault.rename("N", "d");
			expect(await w.run({ kind: "move-folder", side: "local", path: "N", toPath: "d", uuid })).toBe("done");
			expect(w.ontoStrangers).toEqual([{ folder: "d", key: "d" }]);
			// Never written over: the moved folder's row is left out, its old key cleared.
			expect(new Map(w.rows("folderBase"))).toEqual(new Map([["d", stranger]]));
			expect(new Map(w.rows("base"))).toEqual(new Map([["d/e.md", base]]));
			// The next plan decides the key from both sides: the folder the server has there takes the row.
			const snapshot = await w.snapshot();
			const result = plan({
				...snapshot,
				localFolders: new Map([["d", { path: "d", foreign: false }]]),
				folderBase: new Map(w.rows("folderBase")),
				meta: { ...snapshot.meta, folderSyncMigrated: true },
				proofDelayMs: DEFAULT_PROOF_DELAY_MS,
			});
			expect(result.ops).toContainEqual({ kind: "adopt-folder", path: "d", uuid });
		});

		it("found only at commit, below the target (remote): only the subfolder's row is withheld", async () => {
			const w = await world({ vault: { caseSensitive: false } });
			w.synced("N/s/e.md", "n");
			const uuid = w.folder("N");
			const sub = w.folder("N/s");
			const stranger = { path: "D/S", uuid: "stale-dir" };
			w.seedRows("folderBase", "n", { path: "N", uuid });
			w.seedRows("folderBase", "n/s", { path: "N/s", uuid: sub });
			w.seedRows("folderBase", "d/s", stranger);
			await flush();
			w.server.admin.renameFolder(uuid, "d");
			expect(await w.run({ kind: "move-folder", side: "remote", path: "N", toPath: "d", uuid })).toBe("done");
			expect(w.ontoStrangers).toEqual([{ folder: "d", key: "d/s" }]);
			expect(new Map(w.rows("folderBase"))).toEqual(
				new Map([
					["d", { path: "d", uuid }],
					["d/s", stranger],
				]),
			);
			expect(w.rows("folders").get(uuid)?.name).toBe("d");
		});
	});

	it("move-folder remote: renameFolder in place, moveFolder into another parent, both within the root", async () => {
		const w = await world();
		w.synced("old/a.md", "a");
		const uuid = w.folder("old");
		expect(await w.run({ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid })).toBe("done");
		expect(w.server.folderNow(uuid)?.plainName).toBe("new");
		expect(w.rows("folders").get(uuid)?.name).toBe("new");
		expect(w.rows("folderBase").get("new")).toEqual({ path: "new", uuid });
		const moved = vi.spyOn(w.remote, "moveFolder").mockResolvedValue(undefined);
		expect(await w.run({ kind: "move-folder", side: "remote", path: "new", toPath: "p/q", uuid })).toBe("done");
		const parent = w.server.allFolders().find((f) => f.plainName === "p");
		expect(moved).toHaveBeenCalledWith(uuid, parent?.uuid, "q");
		expect(w.rows("folders").get(uuid)).toMatchObject({ parentUuid: parent?.uuid, name: "q" });
		expect([...w.rows("base").keys()]).toEqual(["p/q/a.md"]);
	});

	it("move-folder remote: a taken name aborts; already there commits without a call; moved elsewhere aborts", async () => {
		const w = await world();
		const uuid = w.folder("old");
		w.folder("taken");
		expect(await w.run({ kind: "move-folder", side: "remote", path: "old", toPath: "taken", uuid })).toBe(
			"aborted",
		);
		w.server.admin.renameFolder(uuid, "new");
		const rename = vi.spyOn(w.remote, "renameFolder");
		expect(await w.run({ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid })).toBe("done");
		expect(rename).not.toHaveBeenCalled();
		expect(await w.run({ kind: "move-folder", side: "remote", path: "old", toPath: "other", uuid })).toBe(
			"aborted",
		);
		expect(w.server.folderNow(uuid)?.plainName).toBe("new");
	});

	it("move-folder remote without the folder calls (V11) aborts: the files then move one by one", async () => {
		const w = await world();
		const uuid = w.folder("old");
		Object.defineProperty(w.remote, "renameFolder", { value: undefined });
		expect(await w.run({ kind: "move-folder", side: "remote", path: "old", toPath: "new", uuid })).toBe("aborted");
		expect(w.server.folderNow(uuid)?.plainName).toBe("old");
	});

	it("a plan with folder rows runs end to end: created on both sides, then removed", async () => {
		const w = await world();
		await w.vault.mkdir("Inbox");
		w.folder("Web");
		const snapshot = await w.snapshot();
		const input = {
			...snapshot,
			localFolders: new Map([["Inbox", { path: "Inbox", foreign: false }]]),
			folderBase: new Map(),
			meta: { ...snapshot.meta, folderSyncMigrated: true },
			proofDelayMs: DEFAULT_PROOF_DELAY_MS,
		};
		const result = plan(input);
		for (const op of result.ops) expect(await w.run(op)).toBe("done");
		expect(w.vault.folders()).toEqual(expect.arrayContaining(["Inbox", "Web"]));
		expect(w.server.allFolders().some((f) => f.plainName === "Inbox" && f.status === "EXISTS")).toBe(true);
		expect([...w.rows("folderBase").keys()].sort()).toEqual(["Inbox", "Web"]);
	});
});

// ---------------------------------------------------------------- previous versions (§2 "Versions précédentes")

describe('previous versions: index of retirements and restores (§2 "Versions précédentes")', () => {
	/** a.md synced at v1, then sent as v2: v1 is archived `~e~` by this device. */
	async function versioned(path = "a.md") {
		const w = await world();
		const { meta } = w.synced(path, "v1");
		w.vault.seed(path, "v2");
		await w.run({ kind: "new-version", path, predecessorUuid: meta.uuid, expectedSha: sha("v2") });
		const archived = w.server.fileNow(meta.uuid);
		if (!archived) throw new Error("archived");
		w.seedRemote(archived);
		await flush();
		return { w, v1: meta };
	}

	it("every version this device archives is indexed with its path, reason and device; the purge drops it", async () => {
		const { w, v1 } = await versioned();
		expect(w.rows("retirements").get(v1.uuid)).toEqual({
			path: "a.md",
			at: w.clock.now(),
			reason: "e",
			device: "A",
		});
		const { meta: b } = w.synced("b.md", "x");
		await w.run({ kind: "retire", path: "b.md", uuid: b.uuid, reason: "d" });
		expect(w.rows("retirements").get(b.uuid)).toMatchObject({ path: "b.md", reason: "d" });
		expect(await w.run({ kind: "purge-archive", uuid: v1.uuid })).toBe("done");
		expect(w.rows("retirements").has(v1.uuid)).toBe(false);
	});

	it("a clean merge indexes theirs and the pre-merge local version", async () => {
		const w = await world();
		const { meta } = w.synced("m.md", "one\ntwo\nthree\n");
		w.vault.seed("m.md", "ONE\ntwo\nthree\n");
		const t = w.remoteNewVersion("m.md", meta, "one\ntwo\nTHREE\n");
		const op = {
			kind: "merge",
			path: "m.md",
			baseFileId: meta.fileId,
			theirsUuid: t.uuid,
			oursSha: sha("ONE\ntwo\nthree\n"),
		} as const;
		expect(await w.run(op)).toBe("done");
		const ours = w.journal()[0]?.ours?.uuid ?? "";
		expect([...w.rows("retirements").keys()].sort()).toEqual([ours, t.uuid].sort());
		expect([...w.rows("retirements").values()].map((x) => x.path)).toEqual(["m.md", "m.md"]);
	});

	it("over a note in sync: the version is written through the editor, the base row kept for a new version", async () => {
		const { w, v1 } = await versioned();
		const before = w.rows("base").get("a.md");
		const op = { kind: "download", path: "a.md", uuid: v1.uuid, expectedSha: sha("v2"), restore: true } as const;
		expect(await w.run(op)).toBe("done");
		expect(w.vault.text("a.md")).toBe("v1");
		expect(w.vault.mtimeOf("a.md")).toBe(w.clock.now());
		expect(w.rows("base").get("a.md")).toEqual({ ...before, verifyOnce: true });
		expect(w.rows("engineWrites").size).toBe(0);
		// Nothing remote changed: v2 at its path, v1 still in the archive.
		expect(w.remoteFiles().get("a.md")).toBe("v2");
		expect([...w.archive().values()]).toEqual(["v1"]);
		expect(w.violations()).toEqual([]);
	});

	it("over a binary in sync: set aside and replaced (2b)", async () => {
		const { w, v1 } = await versioned("a.png");
		const op = { kind: "download", path: "a.png", uuid: v1.uuid, expectedSha: sha("v2"), restore: true } as const;
		expect(await w.run(op)).toBe("done");
		expect(w.vault.text("a.png")).toBe("v1");
		expect(w.rows("base").get("a.png")?.verifyOnce).toBe(true);
		expect(w.violations()).toEqual([]);
	});

	it("as a copy: a new file without base row, sent by the next cycle", async () => {
		const { w, v1 } = await versioned();
		const op = { kind: "download", path: "a (v).md", uuid: v1.uuid, expectedSha: null, restore: true } as const;
		expect(await w.run(op)).toBe("done");
		expect(w.vault.text("a (v).md")).toBe("v1");
		expect(w.vault.text("a.md")).toBe("v2");
		expect(w.rows("base").has("a (v).md")).toBe(false);
	});

	it("a file edited since the plan, or a copy path taken meanwhile, aborts: nothing overwritten", async () => {
		const { w, v1 } = await versioned();
		w.vault.seed("a.md", "typed");
		expect(
			await w.run({ kind: "download", path: "a.md", uuid: v1.uuid, expectedSha: sha("v2"), restore: true }),
		).toBe("aborted");
		expect(w.vault.text("a.md")).toBe("typed");
		w.vault.seed("c.md", "mine");
		expect(await w.run({ kind: "download", path: "c.md", uuid: v1.uuid, expectedSha: null, restore: true })).toBe(
			"aborted",
		);
		expect(w.vault.text("c.md")).toBe("mine");
	});

	it("the next plan sends the restored version as a new version, the current one archived", async () => {
		const { w, v1 } = await versioned();
		await w.run({ kind: "download", path: "a.md", uuid: v1.uuid, expectedSha: sha("v2"), restore: true });
		const snap = await w.snapshot();
		const local = new Map<string, LocalEntry>([
			["a.md", { path: "a.md", diskName: "a.md", mtime: 1, size: 2, sha256: sha("v1"), quiet: false }],
		]);
		const r = plan({ ...snap, local, proofDelayMs: DEFAULT_PROOF_DELAY_MS });
		const current = w.rows("base").get("a.md")?.uuid ?? "";
		expect(r.ops).toEqual([
			{ kind: "new-version", path: "a.md", predecessorUuid: current, expectedSha: sha("v1") },
		]);
		const [op] = r.ops;
		if (!op) throw new Error("op");
		expect(await w.run(op)).toBe("done");
		expect(w.remoteFiles().get("a.md")).toBe("v1");
		expect([...w.archive().values()].sort()).toEqual(["v1", "v2"]);
		expect(w.violations()).toEqual([]);
	});
});
