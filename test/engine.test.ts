/**
 * Unit tests of the engine's own logic (src/sync/engine.ts) and of the
 * modules it adds (link, mirror, root guard): single flight, status and
 * errors, scope change, rename events, adopt/forget, linking rules, the
 * mirror file and each stop reason of the root guard. End-to-end behaviour
 * is in scenarios.test.ts and sim/random.test.ts.
 */

import { describe, expect, it, vi } from "vitest";

import { NameConflictError } from "../src/internxt/api";
import { InvalidResponseError } from "../src/internxt/dto";
import { InternxtHttpError } from "../src/internxt/http";
import { POSTPONE_AFTER, POSTPONE_AFTER_HIDDEN, POSTPONE_FIRST_MS } from "../src/sync/backoff";
import { type CycleReport, SyncEngine } from "../src/sync/engine";
import { FULL_LISTING_PERIOD_MS } from "../src/sync/ingest";
import { MTIME_GRANULARITY_MS, reliableStat } from "../src/sync/kv-rows";
import { inspectRoot, openVault, recreateMarker, VAULT_ID_PATH } from "../src/sync/link";
import { MIRROR_PATH, readMirror, serializeMirror, writeMirror } from "../src/sync/mirror";
import { DEFAULT_PROOF_DELAY_MS } from "../src/sync/planner";
import { checkRoot } from "../src/sync/root-guard";
import type { BaseRow, KvStore, Meta } from "../src/sync/types";
import { type ArchivedVersion, listVersions } from "../src/sync/versions";
import { sha256hex } from "./sim/ledger";
import { Kit } from "./sim/scenario-kit";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const NOTE = "l1\nl2\n";
const violations = (...lists: string[][]): string[] => lists.flat();

async function linked(files: Record<string, string> = { "n.md": NOTE }, proofDelayMs?: number): Promise<Kit> {
	const k = new Kit({
		devices: [{ name: "A" }, { name: "B" }],
		...(proofDelayMs === undefined ? {} : { engine: { proofDelayMs } }),
	});
	for (const [p, t] of Object.entries(files)) k.dev("A").vault.seed(p, t, k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(2);
	return k;
}

function engineOf(k: Kit, name: string): SyncEngine {
	const e = k.handle(name).engine;
	if (!e) throw new Error("not linked");
	return e;
}

/** The device's committed meta row. */
function metaOf(k: Kit, name: string): Meta {
	const d = k.dev(name);
	const db = d.origin.db(d.origin.names()[0] ?? "");
	const meta = db?.dump("meta")[0]?.[1];
	if (!meta) throw new Error("no meta");
	return meta;
}

/** The previous versions of `path` on a device (§2 "Versions précédentes"), read as the plugin does. */
async function versionsOf(k: Kit, name: string, path: string): Promise<ArchivedVersion[]> {
	const d = k.dev(name);
	const db = d.origin.db(d.origin.names()[0] ?? "");
	if (!db) throw new Error("no db");
	const out: ArchivedVersion[] = [];
	k.world.spawn("versions", async (me) => {
		out.push(
			...(await listVersions(
				db.as(() => me),
				path,
			)),
		);
	});
	await k.world.run();
	return out;
}

describe("SyncEngine", () => {
	it("is single-flight: calls during a run share one queued rerun, which keeps a delete confirmation", async () => {
		const k = await linked();
		const e = engineOf(k, "A");
		const results: unknown[] = [];
		k.world.spawn("caller", async () => {
			const first = e.cycle();
			expect(e.status()).toMatchObject({ state: "syncing" });
			const second = e.cycle();
			const third = e.cycle({ deleteConfirmed: [{ side: "remote", folders: [], files: ["x.md"] }] });
			expect(third).toBe(second);
			results.push(await first, await second, await third);
		});
		await k.world.run();
		expect(results).toHaveLength(3);
		expect(results[1]).toBe(results[2]);
		expect(e.status()).toEqual({ state: "idle" });
	});

	it('restores an archived version once, queued requests merged, and sends it as a new version (§2 "Versions précédentes")', async () => {
		const k = await linked({ "n.md": NOTE, "m.md": "m1\n" });
		await k.act("edit", () => k.user("A").write("n.md", "l1\nl2\nl3\n"));
		await k.wait(10_000);
		await k.cycle("A");
		const [v1] = await versionsOf(k, "A", "n.md");
		expect(v1).toMatchObject({ match: "exact", reason: "e", device: "A", size: NOTE.length });
		const uuid = v1?.uuid ?? "";
		const e = engineOf(k, "A");
		const reports: CycleReport[] = [];
		k.world.spawn("caller", async () => {
			const first = e.cycle();
			const second = e.cycle({ restores: [{ uuid, path: "n.md" }] });
			const third = e.cycle({ restores: [{ uuid, path: "m.md", copyPath: "n (old).md" }] });
			expect(third).toBe(second);
			reports.push(await first, await second);
		});
		await k.world.run();
		expect(reports[1]?.restored.sort()).toEqual(["n (old).md", "n.md"]);
		expect(k.dev("A").vault.text("n.md")).toBe(NOTE);
		// The next cycle sends both; the other device follows.
		await k.wait(10_000);
		const next = await k.cycle("A");
		expect(next?.restored).toEqual([]);
		await k.cycle("B");
		expect(k.dev("B").vault.text("n.md")).toBe(NOTE);
		expect(k.dev("B").vault.text("n (old).md")).toBe(NOTE);
		// The replaced version is in the archive: two versions of n.md now.
		expect((await versionsOf(k, "A", "n.md")).map((v) => v.size).sort()).toEqual([NOTE.length, 9].sort());
	});

	it("schedules the confirmation cycle after the configured proof delay", async () => {
		for (const delay of [15_000, 60_000, 5_000]) {
			const k = await linked({ "n.md": NOTE, "x.md": "x\n" }, delay);
			const uuid = k.world.server.tree(k.rootUuid() ?? "").get("x.md")?.uuid ?? "";
			await k.act("web", () => k.world.webClient().trash([{ uuid, type: "file" }]));
			const first = await k.cycle("B");
			expect(
				first?.notices.map((n) => `${n.path}:${n.reason}`),
				String(delay),
			).toEqual(["x.md:awaiting-delete-proof"]);
			expect(first?.nextCycleInMs, String(delay)).toBe(delay + 1_000);
			// Not mature a second early; the confirmation cycle, run when scheduled, finds it mature.
			await k.wait(delay - 1_000);
			await k.cycle("B");
			expect(k.dev("B").vault.files().has("x.md"), String(delay)).toBe(true);
			await k.wait(2_000);
			await k.cycle("B");
			expect(k.dev("B").vault.files().has("x.md"), String(delay)).toBe(false);
		}
	});

	it("polls a waiting that is not a proof at the fixed delay; a waiting proof brings the cycle forward", async () => {
		const k = await linked({ "n.md": NOTE, "x.md": "x\n" });
		await k.act("edit", () => k.user("B").write("q.md", "q\n"));
		const quiet = await k.cycle("B");
		expect(quiet?.notices.map((n) => `${n.path}:${n.reason}`)).toEqual(["q.md:quiet"]);
		expect(quiet?.nextCycleInMs).toBe(61_000);
		const uuid = k.world.server.tree(k.rootUuid() ?? "").get("x.md")?.uuid ?? "";
		await k.act("web", () => k.world.webClient().trash([{ uuid, type: "file" }]));
		await k.act("edit", () => k.user("B").write("q.md", "q2\n"));
		const both = await k.cycle("B");
		expect(both?.notices.map((n) => `${n.path}:${n.reason}`).sort()).toEqual([
			"q.md:quiet",
			"x.md:awaiting-delete-proof",
		]);
		expect(both?.nextCycleInMs).toBe(DEFAULT_PROOF_DELAY_MS + 1_000);
	});

	it("stops with status auth on a 401 and asks for a confirmation cycle on a transient error", async () => {
		const k = await linked();
		const conn = k.dev("A").remote;
		if (!conn) throw new Error("A not running");
		const original = conn.foldersDelta.bind(conn);
		conn.foldersDelta = () => Promise.reject(new InternxtHttpError("delta", 401, "{}", undefined));
		expect((await k.cycle("A"))?.stopped).toBe("auth");
		expect(engineOf(k, "A").status()).toEqual({ state: "auth" });
		conn.foldersDelta = () => Promise.reject(new InternxtHttpError("delta", 503, "{}", undefined));
		const r = await k.cycle("A");
		// A transient error is retried at the fixed confirmation delay, not the (shorter) proof delay.
		expect(r?.nextCycleInMs).toBe(61_000);
		// Nothing was planned: its empty notices say nothing about the vault.
		expect(r?.planned).toBe(false);
		expect(engineOf(k, "A").status()).toEqual({ state: "idle" });
		conn.foldersDelta = original;
		const getFolder = conn.getFolder.bind(conn);
		conn.getFolder = () => Promise.reject(new Error("bug"));
		await expect(k.cycle("A")).rejects.toThrow("bug");
		expect(engineOf(k, "A").status()).toEqual({ state: "idle" });
		conn.getFolder = getFolder;
		const ok = await k.cycle("A");
		expect(ok?.stopped).toBeUndefined();
		expect(ok?.planned).toBe(true);
	});

	it("a known file the server starts sending malformed is skipped: the cycle goes on, nothing deleted", async () => {
		const k = await linked({ "n.md": NOTE, "a.md": "a\n" });
		const root = k.rootUuid() ?? "";
		const uuid = k.world.server.tree(root).get("a.md")?.uuid ?? "";
		const conn = k.dev("A").remote;
		if (!conn) throw new Error("A not running");
		// Listings and deltas drop it (dto.ts keepValid), its getFile is refused.
		const list = conn.list.bind(conn);
		conn.list = async (u) => {
			const l = await list(u);
			const files = l.files.filter((f) => f.uuid !== uuid);
			return { ...l, files, dropped: l.files.length - files.length };
		};
		const getFile = conn.getFile.bind(conn);
		conn.getFile = (u) =>
			u === uuid ? Promise.reject(new InvalidResponseError("get file meta", "status")) : getFile(u);
		// The next full listing marks it unconfirmed; its direct read is refused.
		await k.wait(FULL_LISTING_PERIOD_MS + 1_000);
		await k.act("edit", () => k.user("B").write("n.md", "l1\nl2\nl3\n"));
		await k.wait(10_000);
		await k.cycle("B");
		for (let i = 0; i < 2; i++) {
			const r = await k.cycle("A");
			expect(r?.stopped).toBeUndefined();
			expect(r?.notices.map((n) => `${n.path}:${n.reason}`)).toContain("a.md:unconfirmed");
		}
		expect(k.dev("A").vault.text("n.md")).toBe("l1\nl2\nl3\n");
		expect(k.dev("A").vault.text("a.md")).toBe("a\n");
		expect(k.world.server.tree(root).get("a.md")?.uuid).toBe(uuid);
	});

	it('a requested full listing (§9 "Suspension", v3.36) finds an item a delta dropped behind its high-water', async () => {
		const k = await linked();
		const conn = k.dev("A").remote;
		if (!conn) throw new Error("A not running");
		// While the server sends x.md malformed, the delta drops it and its high-water moves past it.
		const filesDelta = conn.filesDelta.bind(conn);
		conn.filesDelta = async (q) => {
			const page = await filesDelta(q);
			const items = page.items.filter((f) => f.plainName !== "x");
			return { ...page, items, dropped: page.items.length - items.length };
		};
		await k.act("create", () => k.user("B").write("x.md", "x\n"));
		await k.wait(10_000);
		await k.cycle("B");
		// A later change moves the high-water past x.md.
		await k.wait(5 * 60_000);
		await k.act("create", () => k.user("B").write("y.md", "y\n"));
		await k.wait(10_000);
		await k.cycle("B");
		await k.wait(10_000);
		expect((await k.cycle("A"))?.fullListing).toBeUndefined();
		expect(k.dev("A").vault.text("y.md")).toBe("y\n");
		conn.filesDelta = filesDelta;
		// Past the 2-minute overlap, the delta no longer sees it.
		await k.wait(5 * 60_000);
		expect((await k.cycle("A"))?.fullListing).toBeUndefined();
		expect(k.dev("A").vault.text("x.md")).toBeUndefined();
		k.handle("A").nextOptions = { fullListing: 1 };
		expect((await k.cycle("A"))?.fullListing).toBe(true);
		expect(k.dev("A").vault.text("x.md")).toBe("x\n");
		expect(metaOf(k, "A").listing).toBeUndefined();
	});

	it('stops between two ops when asked (§9 "Suspension"): no op left started, the next cycle finishes', async () => {
		const k = await linked();
		const names = ["a.md", "b.md", "c.md", "d.md"];
		for (const p of names) await k.act("edit", () => k.user("A").write(p, `${p}\n`));
		await k.wait(10_000);
		// Safe points: after the snapshot, before the plan, then before each op: the 4th ends it after one op.
		let asked = 0;
		k.handle("A").nextOptions = { shouldStop: () => ++asked > 3 };
		const r = await k.cycle("A");
		expect(r?.interrupted).toBe(true);
		expect(r?.planned).toBe(true);
		const root = k.rootUuid() ?? "";
		const sent = names.filter((p) => k.world.server.tree(root).get(p) !== undefined);
		expect(sent).toHaveLength(1);
		// Nothing left for recovery: the unrun ops were dropped like skipped ones.
		expect(k.journal(k.dev("A"))).toEqual([]);
		const next = await k.cycle("A");
		expect(next?.interrupted).toBeUndefined();
		for (const p of names) expect(k.world.server.tree(root).get(p), p).toBeDefined();
		await k.cycle("B");
		expect(k.dev("B").vault.text("d.md")).toBe("d.md\n");
		expect(k.baseline()).toEqual([]);
	});

	it("stops before planning when asked at once: local renames and edits wait for the next cycle", async () => {
		const k = await linked({ "n.md": NOTE, "x.md": "x\n" });
		const root = k.rootUuid() ?? "";
		const uuid = k.world.server.tree(root).get("n.md")?.uuid ?? "";
		await k.act("rename", () => k.user("A").rename("n.md", "m.md"));
		await k.act("edit", () => k.user("A").write("x.md", "x2\n"));
		await k.wait(10_000);
		const writes = k.dev("A").remote?.writes ?? 0;
		k.handle("A").nextOptions = { shouldStop: () => true };
		const r = await k.cycle("A");
		expect(r).toMatchObject({ interrupted: true, planned: false, executed: 0 });
		expect(k.dev("A").remote?.writes ?? 0).toBe(writes);
		expect(k.journal(k.dev("A"))).toEqual([]);
		await k.cycle("A");
		// Still a rename (same uuid), not a deletion and a new upload.
		expect(k.world.server.tree(root).get("m.md")?.uuid).toBe(uuid);
		expect(k.world.server.tree(root).get("n.md")).toBeUndefined();
		await k.cycle("B");
		expect(k.dev("B").vault.text("x.md")).toBe("x2\n");
		expect(k.dev("B").vault.text("m.md")).toBe(NOTE);
		expect(k.baseline()).toEqual([]);
	});

	it("forgets the base rows that leave the scope when the scope settings change, without deleting", async () => {
		const scope = { exclude: [] as string[] };
		const k = new Kit({
			devices: [{ name: "A" }],
			engine: { scope: () => ({ configDir: ".obsidian", config: CONFIG, exclude: scope.exclude }) },
		});
		k.dev("A").vault.seed("private/p.md", "p", k.world.sched.now - 60_000);
		k.dev("A").vault.seed("n.md", NOTE, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(2);
		scope.exclude = ["private"];
		k.dev("A").close();
		k.dev("A").start();
		await k.rounds(2);
		const base = k.base(k.dev("A")).map(([p]) => p);
		expect(base).toEqual(["n.md"]);
		expect(k.remote().has("private/p.md")).toBe(true);
		expect(k.dev("A").vault.text("private/p.md")).toBe("p");
	});

	it("records user renames for the planner and ignores the engine's own", async () => {
		const k = await linked({ "n.md": NOTE, "o.md": "o" });
		await k.act("rename", () => k.user("A").rename("n.md", "m.md"));
		await k.wait(10_000);
		await k.rounds(2);
		const moves = k.world.server.events.filter((e) => e.op === "rename" || e.op === "move");
		expect(moves.map((e) => e.name)).toEqual(["m.md"]);
		expect(k.dev("B").vault.text("m.md")).toBe(NOTE);
	});

	describe("an op that aborts the same way every cycle (§2 étape 6)", () => {
		/** A renamed n.md → m.md whose server rename is refused (409) while `blocked`; counts the calls. */
		async function refusedRename() {
			const k = await linked({ "n.md": NOTE, "o.md": "o" });
			const conn = k.dev("A").remote;
			if (!conn) throw new Error("A not running");
			const rename = conn.renameFile.bind(conn);
			const state = { blocked: true, calls: 0 };
			conn.renameFile = (uuid, name) => {
				state.calls++;
				if (!state.blocked) return rename(uuid, name);
				return Promise.reject(new NameConflictError(new InternxtHttpError("rename", 409, "{}", undefined)));
			};
			await k.act("rename", () => k.user("A").rename("n.md", "m.md"));
			await k.wait(10_000);
			for (let i = 0; i < POSTPONE_AFTER; i++) {
				const r = await k.cycle("A");
				expect(r?.aborted).toBe(1);
				expect(r?.notices.some((n) => n.reason === "postponed")).toBe(false);
			}
			expect(state.calls).toBe(POSTPONE_AFTER);
			// Postponed: no call, reported, and the next cycle comes with the delay, not the 61 s confirmation.
			const r = await k.cycle("A");
			expect(r?.aborted).toBe(0);
			expect(r?.notices).toContainEqual({ path: "n.md", reason: "postponed" });
			expect(r?.nextCycleInMs).toBeGreaterThan(POSTPONE_FIRST_MS - 60_000);
			expect(r?.nextCycleInMs).toBeLessThanOrEqual(POSTPONE_FIRST_MS + 1_000);
			expect(state.calls).toBe(POSTPONE_AFTER);
			return { k, state };
		}

		it("is postponed, then runs at its delay once the blocker clears", async () => {
			const { k, state } = await refusedRename();
			state.blocked = false;
			// Same inputs: still postponed within the delay.
			await k.wait(POSTPONE_FIRST_MS / 2);
			expect((await k.cycle("A"))?.notices).toContainEqual({ path: "n.md", reason: "postponed" });
			expect(state.calls).toBe(POSTPONE_AFTER);
			await k.wait(POSTPONE_FIRST_MS / 2);
			const r = await k.cycle("A");
			expect(r?.notices.some((n) => n.reason === "postponed")).toBe(false);
			expect(state.calls).toBe(POSTPONE_AFTER + 1);
			await k.cycle("B");
			expect(k.dev("B").vault.text("m.md")).toBe(NOTE);
			expect(k.dev("B").vault.text("n.md")).toBeUndefined();
		});

		it("is never postponed on a blocker no input shows: the editor's text, every cycle", async () => {
			const k = await linked({ "n.md": NOTE, "o.md": "o" });
			await k.act("write", () => k.user("A").write("e.md", "e"));
			await k.wait(10_000);
			// The editor holds other text than the disk, whatever the plan saw (§2 étape 6, v3.25).
			const vault = k.dev("A").vault;
			const readNote = vi.spyOn(vault, "readNote").mockResolvedValue("other");
			for (let i = 0; i < POSTPONE_AFTER + 2; i++) {
				const r = await k.cycle("A");
				expect(r?.aborted).toBe(1);
				expect(r?.notices.some((n) => n.reason === "postponed")).toBe(false);
			}
			readNote.mockRestore();
			await k.cycle("A");
			expect(k.remote().has("e.md")).toBe(true);
		});

		it("is postponed on a lasting local IO error after POSTPONE_AFTER_HIDDEN cycles, run at once when the file changes (v3.33)", async () => {
			const k = await linked({ "n.md": NOTE, "o.md": "o" });
			await k.act("write", () => k.user("A").write("e.md", "e"));
			await k.wait(10_000);
			// A read the OS refuses before anything changed (locked, read-only): no input of the plan shows it.
			const vault = k.dev("A").vault;
			const locked = Object.assign(new Error("EACCES"), { code: "EACCES" });
			const readNote = vi.spyOn(vault, "readNote").mockRejectedValue(locked);
			for (let i = 0; i < POSTPONE_AFTER_HIDDEN; i++) {
				const r = await k.cycle("A");
				expect(r?.aborted).toBe(1);
				expect(r?.notices.some((n) => n.reason === "postponed")).toBe(false);
			}
			const calls = readNote.mock.calls.length;
			const r = await k.cycle("A");
			expect(r?.aborted).toBe(0);
			expect(r?.notices).toContainEqual({ path: "e.md", reason: "postponed" });
			expect(r?.nextCycleInMs).toBeGreaterThan(POSTPONE_FIRST_MS - 60_000);
			expect(r?.nextCycleInMs).toBeLessThanOrEqual(POSTPONE_FIRST_MS + 1_000);
			expect(readNote.mock.calls.length).toBe(calls);
			// The file changes (the lock went with an edit): run at once.
			readNote.mockRestore();
			await k.act("write", () => k.user("A").write("e.md", "e2"));
			await k.wait(10_000);
			const after = await k.cycle("A");
			expect(after?.notices.some((n) => n.reason === "postponed")).toBe(false);
			await k.cycle("B");
			expect(k.dev("B").vault.text("e.md")).toBe("e2");
		});

		it("is postponed on a repeated 404 after POSTPONE_AFTER_HIDDEN cycles; a real deletion runs at once (v3.33)", async () => {
			/** B edits then deletes o.md; with `lag`, A first meets POSTPONE_AFTER_HIDDEN + 1 cycles of 404s. */
			async function deletion(lag: boolean): Promise<{ lagged: string[]; seen: (string | undefined)[] }> {
				const k = await linked({ "n.md": NOTE, "o.md": "o" });
				await k.act("edit", () => k.user("B").write("o.md", "o2"));
				await k.wait(10_000);
				await k.cycle("B");
				const conn = k.dev("A").remote;
				if (!conn) throw new Error("A not running");
				// A lagging replica that keeps answering 404 to the download; getFile still finds the file.
				const download = vi
					.spyOn(conn, "download")
					.mockRejectedValue(new InternxtHttpError("download", 404, "{}", undefined));
				// Per cycle of A before the deletion: aborts, postponed notices, download calls, A's text.
				const lagged: string[] = [];
				for (let i = 0; lag && i <= POSTPONE_AFTER_HIDDEN; i++) {
					const r = await k.cycle("A");
					const postponed = r?.notices.filter((n) => n.reason === "postponed").map((n) => n.path) ?? [];
					lagged.push(
						`${r?.aborted}:${postponed.join()}:${download.mock.calls.length}:${k.dev("A").vault.text("o.md")}`,
					);
				}
				// The 404 was a deletion after all: B deletes o.md.
				await k.act("delete", () => k.user("B").delete("o.md"));
				await k.wait(10_000);
				await k.cycle("B");
				expect(k.remote().has("o.md")).toBe(false);
				const calls = download.mock.calls.length;
				const seen: (string | undefined)[] = [];
				// B's edit archived A's base version (~e~): 24 h in transition (§2), then the deletion proofs.
				for (let i = 0; i < 6; i++) {
					const r = await k.cycle("A");
					expect(r?.notices.some((n) => n.reason === "postponed")).toBe(false);
					seen.push(k.dev("A").vault.text("o.md"));
					await k.wait(i === 1 ? 24 * 3_600_000 : DEFAULT_PROOF_DELAY_MS);
				}
				expect(download.mock.calls.length).toBe(calls);
				download.mockRestore();
				return { lagged, seen };
			}
			const control = await deletion(false);
			const lagged = await deletion(true);
			// Each 404 aborts (one download call) up to the threshold; the next cycle postpones: no call.
			const n = POSTPONE_AFTER_HIDDEN;
			expect(lagged.lagged).toEqual([...Array.from({ length: n }, (_, i) => `1::${i + 1}:o`), `0:o.md:${n}:o`]);
			// The postponement changes nothing to how the deletion is handled: the same rules, the same cycles.
			expect(lagged.seen).toEqual(control.seen);
			expect(control.seen[control.seen.length - 1]).toBeUndefined();
		});

		it("runs on the next cycle when another op of its pass committed, not at its delay", async () => {
			const { k, state } = await refusedRename();
			state.blocked = false;
			// An unrelated upload commits in the pass that postpones the move: the server changes under it.
			await k.act("write", () => k.user("A").write("x.md", "x"));
			await k.wait(10_000);
			const r = await k.cycle("A");
			expect(r?.executed).toBeGreaterThan(0);
			expect(r?.notices).toContainEqual({ path: "n.md", reason: "postponed" });
			expect(r?.nextCycleInMs).toBeLessThanOrEqual(62_000);
			expect(state.calls).toBe(POSTPONE_AFTER);
			await k.cycle("A");
			expect(state.calls).toBe(POSTPONE_AFTER + 1);
			await k.cycle("B");
			expect(k.dev("B").vault.text("m.md")).toBe(NOTE);
		});

		it("runs at once when its inputs change", async () => {
			const { k, state } = await refusedRename();
			state.blocked = false;
			// Another device's change: the remote snapshot moved, the move is tried again right away.
			await k.act("edit", () => k.user("B").write("o.md", "o2"));
			await k.wait(10_000);
			await k.cycle("B");
			await k.cycle("A");
			expect(state.calls).toBe(POSTPONE_AFTER + 1);
			await k.cycle("B");
			expect(k.dev("B").vault.text("m.md")).toBe(NOTE);
		});

		it("moves the files of a folder rename the server refuses one by one, by uuid, never postponed", async () => {
			// Same content twice (no hash pairing can match them) and an empty subfolder.
			const k = await linked({ "dir/n.md": NOTE, "dir/s/m.md": NOTE, "dir/o.md": "o" });
			await k.act("mkdir", () => k.user("A").mkdir("dir/e"));
			await k.wait(10_000);
			await k.rounds(2);
			const s = k.world.server;
			const root = k.rootUuid() ?? "";
			const uuids = (prefix: string): Map<string, string> =>
				new Map(
					[...s.tree(root)]
						.filter(([p]) => p.startsWith(prefix))
						.map(([p, f]) => [p.slice(prefix.length), f.uuid]),
				);
			const before = uuids("dir/");
			const conn = k.dev("A").remote;
			if (!conn) throw new Error("A not running");
			const state = { calls: 0 };
			const refuse = (): Promise<never> => {
				state.calls++;
				return Promise.reject(new NameConflictError(new InternxtHttpError("rename", 409, "{}", undefined)));
			};
			conn.renameFolder = refuse;
			conn.moveFolder = refuse;
			await k.act("rename", () => k.user("A").rename("dir", "dir2"));
			await k.wait(10_000);
			const r = await k.cycle("A");
			// One refusal: the replan moves the files instead, and removes the emptied folders in the same cycle.
			expect(state.calls).toBe(1);
			expect(r?.aborted).toBe(1);
			expect(r?.notices.some((n) => n.reason === "postponed")).toBe(false);
			expect(uuids("dir2/")).toEqual(before);
			expect(k.remoteFolders()).toEqual(new Set(["dir2", "dir2/e", "dir2/s"]));
			await k.rounds(3);
			expect(state.calls).toBe(1);
			// Nothing archived, nothing uploaded again: the same uuids, B follows with the same tree.
			expect([...s.tree(root).keys()].filter((p) => p.startsWith(".obsidx/archive"))).toEqual([]);
			expect(uuids("dir2/")).toEqual(before);
			expect(uuids("dir/")).toEqual(new Map());
			expect(k.dev("B").vault.text("dir2/n.md")).toBe(NOTE);
			expect(k.dev("B").vault.text("dir2/s/m.md")).toBe(NOTE);
			expect(k.dev("B").vault.text("dir2/o.md")).toBe("o");
			expect(
				k
					.dev("B")
					.vault.folders()
					.filter((f) => f.startsWith("dir"))
					.sort(),
			).toEqual(["dir2", "dir2/e", "dir2/s"]);
			expect(
				k
					.dev("A")
					.vault.folders()
					.filter((f) => f.startsWith("dir"))
					.sort(),
			).toEqual(["dir2", "dir2/e", "dir2/s"]);
			expect([...k.folderRows(k.dev("B"))].sort()).toEqual(["dir2", "dir2/e", "dir2/s"]);
			expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
		});
	});
});

describe('SyncEngine: folders (§2 "Dossiers")', () => {
	it("follows a remote folder rename in one cycle (replan), and never reads its own move back as a user rename", async () => {
		const k = await linked({ "d/a.md": "a", "d/s/b.md": "b" });
		const uuid = k.world.server.allFolders().find((f) => f.plainName === "d" && f.status === "EXISTS")?.uuid ?? "";
		await k.act("web", () => k.world.webClient("web").renameFolder(uuid, "r"));
		const before = k.world.server.events.length;
		const report = await k.cycle("B");
		// The move, then the replan of the moved subtree, in the same cycle.
		expect(k.dev("B").vault.text("r/s/b.md")).toBe("b");
		expect(report?.executed).toBeGreaterThan(0);
		await k.rounds(2);
		expect(k.world.server.events.slice(before).filter((e) => e.engine)).toEqual([]);
		expect([...k.folderRows(k.dev("B"))].sort()).toEqual(["r", "r/s"]);
		expect(k.dev("A").vault.folders()).toContain("r/s");
	});

	it("keeps the folder rows in the mirror: a wiped IndexedDB restores them, an older mirror migrates", async () => {
		const k = await linked({ "d/a.md": "a" });
		await k.act("user", () => k.user("A").mkdir("e"));
		await k.wait(10_000);
		await k.rounds(2);
		const b = k.dev("B");
		expect(k.folderRows(b)).toEqual(new Set(["d", "e"]));
		const mirror = JSON.parse(b.vault.text(MIRROR_PATH) ?? "{}") as { folderBase?: Record<string, unknown> };
		expect(Object.keys(mirror.folderBase ?? {})).toEqual(["d", "e"]);
		b.close();
		b.wipeIndexedDb();
		b.start();
		await k.rounds(1);
		expect(k.folderRows(b)).toEqual(new Set(["d", "e"]));
		expect(metaOf(k, "B").folderSyncMigrated).toBe(true);
		// A mirror written before folders were synced: the restored device runs the one-time migration.
		b.close();
		const older = { ...mirror };
		delete older.folderBase;
		await k.act("older mirror", async () => {
			await k.user(b).delete(MIRROR_PATH);
			await k.user(b).write(MIRROR_PATH, JSON.stringify(older));
		});
		b.wipeIndexedDb();
		b.start();
		await k.cycle(b);
		expect(metaOf(k, "B").folderSyncMigrated).toBe(true);
		expect(k.folderRows(b)).toEqual(new Set(["d", "e"]));
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	describe("a folder move committed onto a stranger row: reported in the cycle (ontoStrangers)", () => {
		/**
		 * A renames N to d; while the server renames it, a base row of another uuid lands on d/e.md (the key
		 * N/e.md takes), past the executor's check: the commit finds it. With `crash`, A dies after the server's
		 * rename and the next cycle's recovery commits the move.
		 */
		async function strangerAtCommit(crash: boolean): Promise<CycleReport | null> {
			const k = await linked({ "N/e.md": NOTE });
			const a = k.dev("A");
			const conn = a.remote;
			if (!conn?.renameFolder) throw new Error("A not running");
			const rename = conn.renameFolder.bind(conn);
			const state = { renamed: false };
			conn.renameFolder = async (uuid, name) => {
				await rename(uuid, name);
				const db = a.origin.db(a.origin.names()[0] ?? "");
				const row = db?.dump("base").find(([p]) => p === "N/e.md")?.[1];
				if (!db || !row) throw new Error("no base row");
				await db.transact((tx) => tx.put("base", "d/e.md", { ...row, uuid: "stranger" }));
				state.renamed = true;
				if (crash) await a.clock.sleep(3_600_000);
			};
			await k.act("rename", () => k.user("A").rename("N", "d"));
			await k.wait(10_000);
			if (!crash) return k.cycle("A");
			const task = a.cycle();
			for (let i = 0; i < 100_000 && !state.renamed; i++)
				await k.world.run({ maxSteps: 1 }).catch(() => undefined);
			expect(task.done).toBe(false);
			a.crash();
			await k.world.run();
			a.start();
			return k.cycle("A");
		}

		it("in the cycle that runs the move", async () => {
			expect((await strangerAtCommit(false))?.ontoStrangers).toEqual([{ folder: "d", key: "d/e.md" }]);
		});

		it("in the cycle whose recovery commits it", async () => {
			expect((await strangerAtCommit(true))?.ontoStrangers).toEqual([{ folder: "d", key: "d/e.md" }]);
		});
	});

	it('caches a local stat only once its mtime is a granularity in the past (§2 "mtime")', () => {
		const stat = { kind: "file" as const, mtime: 10_000, size: 1 };
		expect(reliableStat(stat, 10_000 + MTIME_GRANULARITY_MS)).toBe(stat);
		expect(reliableStat(stat, 10_000 + MTIME_GRANULARITY_MS - 1)).toBeUndefined();
		expect(reliableStat(stat, 5_000)).toBeUndefined();
		expect(reliableStat(null, 99_999)).toBeUndefined();
	});
});

const CONFIG = {
	settings: false,
	appearance: false,
	hotkeys: false,
	themes: false,
	plugins: false,
	pluginData: false,
};

describe("link", () => {
	it("refuses to relink a vault whose remote root is gone, and adopts another vault id found remotely", async () => {
		const k = await linked();
		const a = k.dev("A");
		const s = k.world.server;
		a.close();
		a.wipeIndexedDb();
		// Started but not cycling: the vault's calls run on the live app actor.
		a.start();
		const probe = k.world.sched.actor("probe");
		const deps = {
			remote: s.connect("probe", () => probe),
			fs: a.vault,
			instance: a.instance,
			openKv: (name: string): KvStore => a.origin.open(name, () => probe),
			clock: a.clock,
			randomBytes: (n: number) => new Uint8Array(n).fill(7),
			accountRootUuid: s.accountRoot,
			vaultName: "Other",
			scopeHash: "",
		};
		const run = async <T>(fn: () => Promise<T>): Promise<T> => {
			let out: T | undefined;
			k.world.sched.spawn(probe, async () => {
				out = await fn();
			});
			await k.world.run();
			return out as T;
		};
		// A linked vault (local vault-id) whose root is not found is never recreated.
		expect(await run(() => openVault(deps))).toEqual({ ok: false, reason: "marker-missing" });
		// A local vault-id that differs from the remote marker: the remote one is adopted.
		a.vault.userWrite(VAULT_ID_PATH, enc("stale-id"));
		const r = await run(() => openVault({ ...deps, vaultName: "V" }));
		expect(r.ok).toBe(true);
		expect(a.vault.text(VAULT_ID_PATH)).not.toBe("stale-id");
		expect(k.world.sched.errors).toEqual([]);
	});

	it("draws a new instance when the database holds another one, and adopts a marker created concurrently", async () => {
		const k = new Kit({ devices: [{ name: "A" }] });
		const a = k.dev("A");
		a.start();
		const s = k.world.server;
		const conn = a.remote;
		if (!conn) throw new Error("A not running");
		// Another device creates the marker between our listing and our upload: 409, adopt it.
		const root = s.admin.mkdirp("Obsidian/V");
		const obsidx = s.admin.mkdir(root, ".obsidx");
		const original = conn.uploadNew.bind(conn);
		conn.uploadNew = async () => {
			s.admin.upload(obsidx.uuid, "vault.json", enc(JSON.stringify({ vaultId: "theirs" })));
			conn.uploadNew = original;
			return Promise.reject(new NameConflictError(new InternxtHttpError("upload", 409, "{}", undefined)));
		};
		await k.cycle("A");
		expect(a.vault.text(VAULT_ID_PATH)).toBe("theirs");
		const meta = metaOf(k, "A");
		// A database holding another instanceId is never shared (§1).
		a.close();
		a.instance.save("other");
		const fake = a.origin.open(`obsidx/theirs/other`, () => k.world.sched.actor("seed"));
		k.world.spawn("seed", () =>
			fake.transact(async (tx) => tx.put("meta", "meta", { ...meta, instanceId: "someone" })),
		);
		await k.world.run();
		a.start();
		await k.cycle("A");
		expect(a.instance.load()).not.toBe("other");
		expect(k.handle("A").engine).not.toBeNull();
	});
});

describe("link: chosen root, inspection and marker recreation", () => {
	/** Runs `fn` as actor "probe" (the device is started, so its vault calls run). */
	function prober(k: Kit) {
		const s = k.world.server;
		const probe = k.world.sched.actor("probe");
		const remote = s.connect("probe", () => probe);
		const run = async <T>(fn: () => Promise<T>): Promise<T> => {
			let out: T | undefined;
			k.world.sched.spawn(probe, async () => {
				out = await fn();
			});
			await k.world.run();
			return out as T;
		};
		return { s, probe, remote, run };
	}

	it("tells absent, empty, foreign and linked roots apart, and links under a chosen root", async () => {
		const k = new Kit({ devices: [{ name: "A" }] });
		const a = k.dev("A");
		a.start();
		const { s, probe, remote, run } = prober(k);
		const d = { remote, clock: a.clock, accountRootUuid: s.accountRoot };
		const root = ["Sync", "Mine"];
		expect(await run(() => inspectRoot(d, root))).toBe("absent");
		const mine = s.admin.mkdirp("Sync/Mine");
		expect(await run(() => inspectRoot(d, root))).toBe("empty");
		// Only items refused by the shape checks (legacy, no plain name): someone's content, not empty.
		const list = remote.list.bind(remote);
		remote.list = async (u) => ({ ...(await list(u)), dropped: u === mine ? 1 : 0 });
		expect(await run(() => inspectRoot(d, root))).toBe("foreign");
		remote.list = list;
		s.admin.upload(mine, "x.md", enc("x"));
		expect(await run(() => inspectRoot(d, root))).toBe("foreign");
		const r = await run(() =>
			openVault({
				remote,
				fs: a.vault,
				instance: a.instance,
				openKv: (name: string): KvStore => a.origin.open(name, () => probe),
				clock: a.clock,
				randomBytes: (n: number) => new Uint8Array(n).fill(3),
				accountRootUuid: s.accountRoot,
				vaultName: "Ignored",
				rootPath: root,
				scopeHash: "",
			}),
		);
		expect(r.ok && r.meta.rootUuid).toBe(mine);
		expect(await run(() => inspectRoot(d, root))).toBe("linked");
		expect(s.tree(mine).has(".obsidx/vault.json")).toBe(true);
		expect(s.allFolders().some((f) => f.plainName === "Ignored")).toBe(false);

		// Two vaults never overlap: inside a linked vault, or above one, is refused.
		expect(await run(() => inspectRoot(d, ["Sync", "Mine", "Sub"]))).toBe("nested");
		s.admin.mkdirp("Sync/Mine/Sub");
		expect(await run(() => inspectRoot(d, ["Sync", "Mine", "Sub"]))).toBe("nested");
		expect(await run(() => inspectRoot(d, ["Sync"]))).toBe("contains-vault");
		s.admin.mkdirp("Other/Deep/Er");
		s.admin.upload(s.admin.mkdirp("Other/Deep/.obsidx"), "vault.json", enc("{}"));
		expect(await run(() => inspectRoot(d, ["Other"]))).toBe("contains-vault");
		// An `.obsidx` folder without a marker is no vault.
		s.admin.mkdirp("Plain/Deep/.obsidx");
		expect(await run(() => inspectRoot(d, ["Plain"]))).toBe("foreign");
	});

	it("recreates a lost marker with the same vault id, adopts its own, refuses a foreign one or a lost root", async () => {
		const k = await linked();
		const a = k.dev("A");
		const meta = metaOf(k, "A");
		const dbName = a.origin.names()[0] ?? "";
		a.close();
		a.start();
		const { s, probe, remote, run } = prober(k);
		const kv = a.origin.open(dbName, () => probe);
		const d = { remote, fs: a.vault, clock: a.clock };
		const markerOf = () => s.tree(meta.rootUuid).get(".obsidx/vault.json");
		const idOf = () => {
			const m = markerOf();
			const bytes = m?.fileId ? s.blob(m.fileId) : undefined;
			return bytes && (JSON.parse(new TextDecoder().decode(bytes)) as { vaultId: string }).vaultId;
		};

		expect(
			await run(() =>
				recreateMarker(
					d,
					a.origin.open("obsidx/none/none", () => probe),
				),
			),
		).toBe("not-linked");
		s.admin.trash([{ type: "folder", uuid: meta.obsidxUuid }]);
		expect(await run(() => recreateMarker(d, kv))).toBe("recreated");
		expect(idOf()).toBe(meta.linkedVaultId);
		const after = metaOf(k, "A");
		expect(after.vaultJsonUuid).toBe(markerOf()?.uuid);
		expect(after.obsidxUuid).not.toBe(meta.obsidxUuid);
		const files = s.allFiles().length;
		expect(await run(() => recreateMarker(d, kv))).toBe("recreated");
		expect(s.allFiles().length).toBe(files);

		const own = markerOf();
		if (!own) throw new Error("no marker");
		s.admin.trash([{ type: "file", uuid: own.uuid }]);
		s.admin.upload(own.folderUuid, "vault.json", enc(JSON.stringify({ vaultId: "someone-else" })));
		expect(await run(() => recreateMarker(d, kv))).toBe("foreign");
		s.admin.trash([{ type: "folder", uuid: meta.rootUuid }]);
		expect(await run(() => recreateMarker(d, kv))).toBe("root-missing");
		expect(k.world.sched.errors).toEqual([]);
	});
});

describe("mirror", () => {
	const row: BaseRow = {
		uuid: "u",
		folderUuid: "f",
		fileId: "id",
		size: 1,
		rMtime: "t",
		updatedAt: "t",
		sha256: "s",
		lMtime: 5,
		lSize: 1,
		verifyOnce: false,
	};

	it("serializes sorted rows without the stat cache, keeps __proto__ as a key, and falls back to a temporary", async () => {
		const text = serializeMirror({ linkedVaultId: "v", instanceId: "i" }, [
			["z.md", row],
			["__proto__", row],
		]);
		const parsed = JSON.parse(text) as { base: Record<string, BaseRow> };
		expect(Object.keys(parsed.base)).toEqual(["__proto__", "z.md"]);
		expect(parsed.base["z.md"]).toEqual({ ...row, lMtime: undefined, lSize: undefined, verifyOnce: true });
		const k = new Kit({ devices: [{ name: "A" }] });
		const fs = k.dev("A").vault;
		k.dev("A").start();
		let got: Awaited<ReturnType<typeof readMirror>> = null;
		k.world.spawn("t", async () => {
			expect(await readMirror(fs)).toBeNull();
			await writeMirror(fs, text, "op1");
			await writeMirror(fs, text, "op2");
			// Crash between the removal and the rename: only the temporary is left.
			await fs.rename(MIRROR_PATH, ".obsidx/base.json.obsidx-tmp-op3");
			got = await readMirror(fs);
			await fs.remove(".obsidx/base.json.obsidx-tmp-op3");
			await fs.writeNew(MIRROR_PATH, enc("[1]"));
			expect(await readMirror(fs)).toBeNull();
		});
		await k.world.run();
		expect(got).toMatchObject({ text: "", mirror: { linkedVaultId: "v", instanceId: "i" } });
		expect(k.world.sched.errors).toEqual([]);
	});
});

describe("root guard", () => {
	async function guard(k: Kit): Promise<unknown> {
		const a = k.dev("A");
		const conn = a.remote;
		if (!conn) throw new Error("A not running");
		const d = a.origin.names()[0] ?? "";
		const kv = a.origin.open(d, () => k.world.sched.actor("guard"));
		let out: unknown;
		k.world.spawn("guard", async () => {
			out = await checkRoot(conn, kv, a.clock);
		});
		await k.world.run();
		return out;
	}

	it("passes on a healthy vault and stops when the root moves, .obsidx is renamed or vault.json leaves", async () => {
		const k = await linked();
		const s = k.world.server;
		expect(await guard(k)).toEqual({ ok: true });
		const meta = metaOf(k, "A");
		s.admin.renameFolder(meta.obsidxUuid, "obsidx-renamed");
		expect(await guard(k)).toEqual({ ok: false, reason: "obsidx-missing" });
		s.admin.renameFolder(meta.obsidxUuid, ".obsidx");
		s.admin.move(meta.vaultJsonUuid, meta.rootUuid);
		expect((await k.cycle("A"))?.stopped).toBe("marker-missing");
		s.admin.move(meta.vaultJsonUuid, meta.obsidxUuid);
		const elsewhere = s.admin.mkdirp("Elsewhere");
		s.admin.moveFolder(meta.rootUuid, elsewhere);
		expect(await guard(k)).toEqual({ ok: false, reason: "root-missing" });
	});

	it("stops when the root was emptied by someone else, not when the engine retired the last file", async () => {
		const k = await linked({ "a.md": "a", "b.md": "b" });
		const s = k.world.server;
		for (const f of s.allFiles().filter((x) => x.plainName === "a" || x.plainName === "b"))
			s.admin.trash([{ uuid: f.uuid, type: "file" }]);
		const r = await k.cycle("A");
		expect(r?.stopped).toBe("root-emptied");
	});
});

describe("kv-rows reorder exception", () => {
	it("accepts an older-stamped, different state once the stored one is 10 s old; ignores a stale replica", async () => {
		const k = new Kit({ devices: [{ name: "A" }] });
		const kv = k.dev("A").origin.open("t", () => k.world.sched.actor("t"));
		const { observeFile, observeFolder } = await import("../src/sync/kv-rows");
		const file = {
			uuid: "f",
			fileId: "id",
			plainName: "x",
			type: "md",
			size: 1,
			bucket: "b",
			folderUuid: "d",
			creationTime: "2026-10-01T00:00:00.000Z",
			modificationTime: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:10.000Z",
			status: "EXISTS" as const,
		};
		const folder = {
			uuid: "d",
			plainName: "dir",
			parentUuid: "r",
			creationTime: file.creationTime,
			modificationTime: file.creationTime,
			updatedAt: "2026-10-01T00:00:10.000Z",
			status: "EXISTS" as const,
		};
		const trashedFile = { ...file, status: "TRASHED" as const, updatedAt: "2026-10-01T00:00:08.000Z" };
		const trashedFolder = { ...folder, status: "TRASHED" as const, updatedAt: "2026-10-01T00:00:08.000Z" };
		let t = 1000;
		const ctx = { observed: new Set<string>(), now: () => t };
		const rows: unknown[] = [];
		k.world.spawn("t", async () => {
			await kv.transact(async (tx) => {
				await observeFile(tx, file, t, ctx);
				await observeFolder(tx, folder, ctx);
			});
			t += 2000;
			await kv.transact(async (tx) => {
				await observeFile(tx, trashedFile, t, ctx);
				await observeFolder(tx, trashedFolder, ctx);
			});
			rows.push(
				await kv.read(async (tx) => [
					(await tx.get("remote", "f"))?.meta.status,
					(await tx.get("folders", "d"))?.status,
				]),
			);
			t += 10_000;
			await kv.transact(async (tx) => {
				await observeFile(tx, trashedFile, t, ctx);
				await observeFolder(tx, trashedFolder, ctx);
			});
			rows.push(
				await kv.read(async (tx) => [
					(await tx.get("remote", "f"))?.meta.status,
					(await tx.get("folders", "d"))?.status,
				]),
			);
		});
		await k.world.run();
		expect(k.world.sched.errors).toEqual([]);
		expect(rows).toEqual([
			["EXISTS", "EXISTS"],
			["TRASHED", "TRASHED"],
		]);
	});

	it("an equal stamp with another state (same-second write, V2 2026-10-06) is a new state, observed once", async () => {
		const k = new Kit({ devices: [{ name: "A" }] });
		const kv = k.dev("A").origin.open("t", () => k.world.sched.actor("t"));
		const { observeFile, observeFolder } = await import("../src/sync/kv-rows");
		const at = "2026-10-01T00:00:10.000Z";
		const file = {
			uuid: "f",
			fileId: "id",
			plainName: "x",
			type: "md",
			size: 1,
			bucket: "b",
			folderUuid: "d",
			creationTime: at,
			modificationTime: at,
			updatedAt: at,
			status: "EXISTS" as const,
		};
		const folder = {
			uuid: "d",
			plainName: "dir",
			parentUuid: "r",
			creationTime: at,
			modificationTime: at,
			updatedAt: at,
			status: "EXISTS" as const,
		};
		let t = 1000;
		const rows: unknown[] = [];
		k.world.spawn("t", async () => {
			const read = async () =>
				kv.read(async (tx) => {
					const f = await tx.get("remote", "f");
					const d = await tx.get("folders", "d");
					return [f?.meta.plainName, f?.observations, f?.firstSeenAt, d?.name, d?.seenAt];
				});
			await kv.transact(async (tx) => {
				await observeFile(tx, file, t, { observed: new Set(), now: () => t });
				await observeFolder(tx, folder, { observed: new Set(), now: () => t });
			});
			// Same state again in a later cycle: one more observation.
			t += 2000;
			await kv.transact(async (tx) => {
				await observeFile(tx, file, t, { observed: new Set(), now: () => t });
				await observeFolder(tx, folder, { observed: new Set(), now: () => t });
			});
			rows.push(await read());
			// Renamed in the same second: same stamp, new state, its first read.
			t += 2000;
			await kv.transact(async (tx) => {
				await observeFile(tx, { ...file, plainName: "y" }, t, { observed: new Set(), now: () => t });
				await observeFolder(tx, { ...folder, plainName: "dir2" }, { observed: new Set(), now: () => t });
			});
			rows.push(await read());
		});
		await k.world.run();
		expect(k.world.sched.errors).toEqual([]);
		expect(rows).toEqual([
			["x", 2, 1000, "dir", 1000],
			["y", 1, 5000, "dir2", 5000],
		]);
	});

	it("an older stamp of the stored state (clock skew, v3.34) is a further observation; an older other state is not", async () => {
		const k = new Kit({ devices: [{ name: "A" }] });
		const kv = k.dev("A").origin.open("t", () => k.world.sched.actor("t"));
		const { observeFile } = await import("../src/sync/kv-rows");
		const file = {
			uuid: "f",
			fileId: "id",
			plainName: "x",
			type: "md",
			size: 1,
			bucket: "b",
			folderUuid: "d",
			creationTime: "2026-10-01T00:00:00.000Z",
			modificationTime: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:06.000Z",
			status: "EXISTS" as const,
		};
		// Every re-read is stamped 4 s earlier by an instance whose clock is behind the one that wrote the row.
		const reread = { ...file, updatedAt: "2026-10-01T00:00:02.000Z" };
		let t = 1000;
		const rows: unknown[] = [];
		k.world.spawn("t", async () => {
			const read = async () =>
				kv.read(async (tx) => {
					const f = await tx.get("remote", "f");
					return [f?.meta.plainName, f?.meta.updatedAt, f?.observations, f?.firstSeenAt, f?.unconfirmed];
				});
			await kv.transact(async (tx) => {
				await tx.put("remote", "f", { meta: file, firstSeenAt: t, observations: 1, unconfirmed: true });
			});
			t += 2000;
			const cycle = { observed: new Set<string>(), now: () => t };
			await kv.transact(async (tx) => {
				await observeFile(tx, reread, t, cycle);
				await observeFile(tx, reread, t, cycle); // counted once per cycle
			});
			rows.push(await read());
			// A lagging replica showing another, older state (within the 10 s trust delay) changes nothing.
			t += 2000;
			await kv.transact(async (tx) => {
				await observeFile(tx, { ...reread, plainName: "old" }, t, { observed: new Set(), now: () => t });
			});
			rows.push(await read());
		});
		await k.world.run();
		expect(k.world.sched.errors).toEqual([]);
		expect(rows).toEqual([
			["x", file.updatedAt, 2, 1000, false],
			["x", file.updatedAt, 2, 1000, false],
		]);
	});

	it("a folder row of our own createFolder (no first read) accepts an earlier-stamped trash after 10 s", async () => {
		const k = new Kit({ devices: [{ name: "A" }] });
		const kv = k.dev("A").origin.open("t", () => k.world.sched.actor("t"));
		const { observeFolder } = await import("../src/sync/kv-rows");
		const created = {
			parentUuid: "r",
			name: "g",
			status: "EXISTS" as const,
			updatedAt: "2026-10-01T00:01:18.000Z",
		};
		const trashed = {
			uuid: "g",
			plainName: "g",
			parentUuid: "r",
			creationTime: created.updatedAt,
			modificationTime: created.updatedAt,
			updatedAt: "2026-10-01T00:01:16.000Z",
			status: "TRASHED" as const,
		};
		let t = 1000;
		const ctx = { observed: new Set<string>(), now: () => t };
		const seen: unknown[] = [];
		k.world.spawn("t", async () => {
			await kv.transact((tx) => tx.put("folders", "g", { ...created, unconfirmed: true }));
			const read = async (): Promise<void> => {
				await kv.transact((tx) => observeFolder(tx, trashed, ctx));
				const row = await kv.read((tx) => tx.get("folders", "g"));
				seen.push([row?.status, row?.unconfirmed]);
			};
			await read();
			t += 10_000;
			await read();
			// The same state stamped earlier only confirms the row.
			await kv.transact((tx) => tx.put("folders", "g", { ...created, status: "TRASHED", unconfirmed: true }));
			await read();
		});
		await k.world.run();
		expect(k.world.sched.errors).toEqual([]);
		expect(seen).toEqual([
			["EXISTS", true],
			["TRASHED", false],
			["TRASHED", false],
		]);
	});
});

describe("clock skew between API instances (v3.34, dense seed 39619891)", () => {
	it("a local edit follows a web rename of its folder although every re-read is stamped before our row", async () => {
		const k = await linked({ "d/e.md": "v1\n", "D/f.md": "f\n" });
		k.dev("B").close();
		const s = k.world.server;
		const file = s.allFiles().find((f) => f.plainName === "e" && f.status === "EXISTS");
		const folder = s.allFolders().find((f) => f.plainName === "d" && f.status === "EXISTS");
		const other = s.allFolders().find((f) => f.plainName === "D" && f.status === "EXISTS");
		if (!file || !folder || !other) throw new Error("not synced");
		// A's row carries the stamp of its own upload, made by an instance whose clock was 4 s ahead of the
		// ones that answer every later read of the same state.
		const ahead = new Date(Date.parse(file.updatedAt) + 4000).toISOString();
		const d = k.dev("A");
		const db = d.origin.db(d.origin.names()[0] ?? "");
		if (!db) throw new Error("no db");
		k.world.spawn("skewed upload", (me) =>
			db
				.as(() => me)
				.transact(async (tx) => {
					const row = await tx.get("remote", file.uuid);
					const base = await tx.get("base", "d/e.md");
					if (!row || !base) throw new Error("no rows");
					await tx.put("remote", file.uuid, {
						...row,
						meta: { ...row.meta, updatedAt: ahead },
						observations: 1,
					});
					await tx.put("base", "d/e.md", { ...base, updatedAt: ahead });
				}),
		);
		await k.world.run();
		// A edits e.md (past the quiet delay) before it sees the web app's rename of d.
		await k.act("user", () => k.user("A").write("d/e.md", "v2\n"));
		await k.wait(30_000);
		// The web app swaps the two folders: d → N, D → d, N → D.
		s.admin.renameFolder(folder.uuid, "N");
		s.admin.renameFolder(other.uuid, "d");
		s.admin.renameFolder(folder.uuid, "D");
		// Without the fix every cycle ended with awaiting-rename-proof: the re-read never counted.
		await k.rounds(4, ["A"]);
		expect(k.remote().get("D/e.md")).toBe(sha256hex(enc("v2\n")));
		expect(k.remote().has("d/e.md")).toBe(false);
		expect(d.vault.text("D/e.md")).toBe("v2\n");
		expect(d.vault.text("d/e.md")).toBeUndefined();
		expect(d.vault.text("d/f.md")).toBe("f\n");
		expect(k.remote().get("d/f.md")).toBe(sha256hex(enc("f\n")));
	}, 120_000);
});
