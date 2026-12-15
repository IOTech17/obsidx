/**
 * Named scenarios of docs/SYNC_DESIGN.md §10, one deterministic test each,
 * on 2–3 simulated devices running the real engine (test/sim/engine-runner.ts)
 * against FakeInternxt and FakeVault. Each test checks the invariants that
 * matter for it (I1 no loss, I2 convergence, I3 idempotence, I4 bounded
 * conflicts, I5 intent, I6 no residue, I7 guards) and the forbidden calls.
 */

import { describe, expect, it, vi } from "vitest";

import { InternxtHttpError } from "../src/internxt/http";
import { ABSENCE_DELAY_MS } from "../src/sync/executor";
import { CONFIG_SYNC_NONE } from "../src/sync/scope";
import type { DeleteConfirmation, MassDeletePause } from "../src/sync/types";
import { FsError } from "./sim/fake-vault";
import { checkConflictBound, checkMarkersNotRecreated, type Violations } from "./sim/invariants";
import { randomScenario } from "./sim/random-scenario";
import { Kit, type KitOptions } from "./sim/scenario-kit";
import { runSim } from "./sim/shrink";

/** Every violation of the given checks, flattened (empty = all hold). */
const violations = (...lists: Violations[]): string[] => lists.flat();

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A kit whose devices are linked and hold `files` (seeded on the first device, then synced). */
async function synced(files: Record<string, string>, opts: Partial<KitOptions> = {}): Promise<Kit> {
	const k = new Kit({ devices: [{ name: "A" }, { name: "B" }], ...opts });
	const first = k.devices[0];
	if (!first) throw new Error("no device");
	for (const [p, text] of Object.entries(files)) first.vault.seed(p, text, k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(3);
	expect(k.remote().size).toBe(Object.keys(files).length);
	return k;
}

/** Every path a user could see: remote vault and every device disk. */
function allPaths(k: Kit): string[] {
	return [...k.remote().keys(), ...k.devices.flatMap((d) => [...d.vault.files().keys()])];
}

const NOTE = "l1\nl2\nl3\nl4\nl5\nl6\nl7\n";

describe("§10 concurrent edits", () => {
	it("concurrent-edit-clean-merge: two devices edit different lines of a note, the claim races, diff3 merges", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("users", async () => {
			await k.user("A").write("n.md", NOTE.replace("l1", "A1"));
			await k.user("B").write("n.md", NOTE.replace("l7", "B7"));
		});
		await k.wait(10_000);
		await k.concurrent(["A", "B"]);
		await k.wait(61_000);
		await k.rounds(3);
		const want = NOTE.replace("l1", "A1").replace("l7", "B7");
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(want);
		// The cycle that merged reports the note (one device merges, the other downloads the result).
		expect(k.devices.flatMap((d) => k.handle(d).reports.flatMap((r) => r.merged))).toEqual(["n.md"]);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("concurrent-edit-overlap-409: both devices change the same line, one keeps the path, the other gets a conflict copy", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("users", async () => {
			await k.user("A").write("n.md", NOTE.replace("l4", "from A"));
			await k.user("B").write("n.md", NOTE.replace("l4", "from B"));
		});
		await k.wait(10_000);
		await k.concurrent(["A", "B"]);
		await k.wait(61_000);
		await k.rounds(3);
		const texts = new Set(k.devices.map((d) => d.vault.text("n.md")));
		expect(texts.size).toBe(1);
		const copies = [...k.remote().keys()].filter((p) => p.includes("(conflit "));
		expect(copies).toHaveLength(1);
		// An overlapping merge falls back to a conflict copy: not reported as merged.
		expect(k.devices.flatMap((d) => k.handle(d).reports.flatMap((r) => r.merged))).toEqual([]);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 1), await k.idempotence())).toEqual([]);
	});

	it("concurrent-edit-binary: a binary edited on both sides keeps both versions, one as a conflict copy", async () => {
		const k = await synced({ "img.png": "v0" });
		await k.act("users", async () => {
			await k.user("A").write("img.png", enc("vA"));
			await k.user("B").write("img.png", enc("vB-longer"));
		});
		await k.wait(10_000);
		await k.rounds(4);
		const copies = [...k.remote().keys()].filter((p) => p.includes("(conflit "));
		expect(copies).toHaveLength(1);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 1), await k.idempotence())).toEqual([]);
	});
});

describe("§10 edit against delete", () => {
	it("edit-vs-delete: A deletes while B edits, the edit wins on every device", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("users", async () => {
			await k.user("A").delete("n.md");
			await k.user("B").write("n.md", `${NOTE}more\n`);
		});
		await k.wait(10_000);
		await k.rounds(5);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(`${NOTE}more\n`);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("delete-vs-edit: B deletes after A's edit reached the server, the edit is restored on B", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("edit", () => k.user("A").write("n.md", `${NOTE}more\n`));
		await k.wait(10_000);
		await k.cycle("A");
		await k.act("delete", () => k.user("B").delete("n.md"));
		await k.wait(10_000);
		await k.rounds(5);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(`${NOTE}more\n`);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("delete-without-edit: a plain delete ends absent everywhere (I5)", async () => {
		const k = await synced({ "n.md": NOTE, "keep.md": "k" });
		await k.act("delete", () => k.user("A").delete("n.md"));
		await k.wait(10_000);
		await k.rounds(5);
		expect(violations(k.baseline(), k.intents([{ kind: "deleted", path: "n.md" }]), await k.idempotence())).toEqual(
			[],
		);
	});
});

describe("§10 renames", () => {
	it("rename-vs-edit: A renames a note while B edits it, the edit follows the rename", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("users", async () => {
			await k.user("A").rename("n.md", "renamed.md");
			await k.user("B").write("n.md", `${NOTE}edited\n`);
		});
		await k.wait(10_000);
		await k.rounds(6);
		for (const d of k.devices) expect(d.vault.text("renamed.md")).toBe(`${NOTE}edited\n`);
		expect(
			violations(k.baseline(), k.intents([{ kind: "renamed", to: "renamed.md" }]), await k.idempotence()),
		).toEqual([]);
	});

	it("rename-vs-delete-both-ways: a rename always wins over a concurrent delete", async () => {
		const k = await synced({ "x.md": "X", "y.md": "Y" });
		await k.act("users", async () => {
			await k.user("A").rename("x.md", "x2.md");
			await k.user("B").delete("x.md");
			await k.user("B").rename("y.md", "y2.md");
			await k.user("A").delete("y.md");
		});
		await k.wait(10_000);
		await k.rounds(6);
		expect(
			violations(
				k.baseline(),
				k.intents([
					{ kind: "renamed", to: "x2.md" },
					{ kind: "renamed", to: "y2.md" },
				]),
				await k.idempotence(),
			),
		).toEqual([]);
	});
});

/** Runs `d`'s next cycle and kills the device after `steps` scheduler steps (or lets it finish). */
async function cycleCrashingAfter(k: Kit, name: string, steps: number): Promise<boolean> {
	const d = k.dev(name);
	d.cycle();
	try {
		await k.world.run({ maxSteps: steps });
		return false;
	} catch (e) {
		if (!(e instanceof Error) || !e.message.includes("step cap")) throw e;
		d.crash();
		await k.world.run();
		return true;
	}
}

describe("§10 crashes and lost responses", () => {
	it("crash-after-every-step: a new version killed at each step of its cycle recovers without loss or residue", async () => {
		const edited = `${NOTE}edited\n`;
		let crashed = 0;
		for (let step = 1; ; step++) {
			const k = await synced({ "n.md": NOTE });
			await k.act("edit", () => k.user("A").write("n.md", edited));
			await k.wait(10_000);
			if (!(await cycleCrashingAfter(k, "A", step))) break;
			crashed++;
			k.dev("A").start();
			// Recovery concludes a temporary absent only after ABSENCE_DELAY_MS (§4), longer than a round.
			await k.rounds(1);
			await k.wait(ABSENCE_DELAY_MS);
			await k.rounds(4);
			for (const d of k.devices) expect(d.vault.text("n.md"), `crash after step ${step}`).toBe(edited);
			expect(violations(k.baseline(), await k.idempotence()), `crash after step ${step}`).toEqual([]);
		}
		expect(crashed).toBeGreaterThan(50);
		// ~3 s on Linux, close to the 5 s default: slower CI runners (Windows, macOS) need the headroom.
	}, 30_000);

	it("deferred-recovery-one-cycle: a recovery waiting out ABSENCE_DELAY_MS is scheduled once, at the fixed delay", async () => {
		const edited = `${NOTE}edited\n`;
		let deferred = 0;
		for (let step = 1; ; step++) {
			const k = await synced({ "n.md": NOTE });
			await k.act("edit", () => k.user("A").write("n.md", edited));
			await k.wait(10_000);
			if (!(await cycleCrashingAfter(k, "A", step))) break;
			k.dev("A").start();
			const r = await k.cycle("A");
			const started = (): number => k.journal(k.dev("A")).filter((op) => op.phase === "started").length;
			if (started() === 0) continue;
			deferred++;
			// Not the (shorter) proof delay: one confirmation cycle covers the absence delay (§4, §9).
			expect(r?.nextCycleInMs, `crash after step ${step}`).toBe(61_000);
			expect(r?.nextCycleInMs ?? 0, `crash after step ${step}`).toBeGreaterThan(ABSENCE_DELAY_MS);
			await k.wait(r?.nextCycleInMs ?? 0);
			await k.cycle("A");
			expect(started(), `crash after step ${step}`).toBe(0);
		}
		expect(deferred).toBeGreaterThan(0);
	});

	it("killed-between-retire-and-claim: a device dies for good after archiving u0, the other device converges after 24 h", async () => {
		const edited = `${NOTE}edited\n`;
		const k = await synced({ "n.md": NOTE, "other.md": "o" });
		await k.act("edit", () => k.user("A").write("n.md", edited));
		await k.wait(10_000);
		const a = k.dev("A");
		const conn = (): string[] => a.remote?.callLog ?? [];
		a.cycle();
		for (let i = 0; i < 100_000 && !conn().includes("moveFile"); i++)
			await k.world.run({ maxSteps: 1 }).catch(() => undefined);
		a.crash();
		k.world.gone.add("A");
		await k.world.run();
		await k.rounds(3, ["B"]);
		expect(k.dev("B").vault.text("n.md")).toBe(NOTE);
		await k.wait(25 * 3600_000);
		await k.rounds(3, ["B"]);
		expect(k.dev("B").vault.text("n.md")).toBe(edited);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("lost-upload-response: createFileEntry applied but its response lost, the retry adopts our own bytes", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("create", () => k.user("A").write("new.md", "fresh"));
		await k.wait(10_000);
		const faults = k.world.server.opts.faults;
		faults.lostResponse = 1;
		const report = await k.cycle("A");
		faults.lostResponse = 0;
		expect(report?.nextCycleInMs).toBe(61_000);
		expect(k.journal(k.dev("A")).some((op) => op.phase === "started")).toBe(true);
		await k.wait(61_000);
		await k.rounds(3);
		expect([...k.remote().keys()].sort()).toEqual(["n.md", "new.md"]);
		expect(k.dev("B").vault.text("new.md")).toBe("fresh");
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});
});

describe("§10 remote folders and markers", () => {
	it("new-folder-chain-lag (§11, V13): a note three new folders deep reaches the server in one cycle on a lagging replica", async () => {
		const k = await synced({ "n.md": NOTE });
		const { sched, server } = k.world;
		await k.act("create", () => k.user("A").write("a/b/c/new.md", "deep"));
		await k.wait(10_000);
		// Every request served by a replica 1.5 s behind: each new level answers 404 to the write that follows it.
		server.opts.maxLagMs = 2000;
		const lag = vi.spyOn(server, "viewTime").mockImplementation(() => sched.now - 1500);
		const report = await k.cycle("A");
		lag.mockRestore();
		server.opts.maxLagMs = 0;
		expect(report?.aborted).toBe(0);
		expect(k.remote().get("a/b/c/new.md")).toBeDefined();
		expect(k.dev("A").vault.folders()).toContain("a/b/c");
		await k.rounds(3);
		expect(k.dev("B").vault.text("a/b/c/new.md")).toBe("deep");
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("moves-into-new-folder-lag (§11, v3.15): a note moved into the folder an earlier move of the cycle created waits out its replica", async () => {
		const k = await synced({ "n.md": NOTE, "m.md": "m" });
		const { sched, server } = k.world;
		await k.act("move", async () => {
			await k.user("A").mkdir("dir");
			await k.user("A").rename("n.md", "dir/n.md");
			await k.user("A").rename("m.md", "dir/m.md");
		});
		await k.wait(10_000);
		// Replicas differ per request (§11): the first move, which creates `dir`, is served up to date; every
		// request after it by a replica 1.5 s behind, which does not know `dir` yet.
		const a = k.dev("A").remote;
		if (!a) throw new Error("A is not running");
		let behind = 0;
		server.opts.maxLagMs = 2000;
		const lag = vi.spyOn(server, "viewTime").mockImplementation(() => sched.now - behind);
		const move = a.moveFile.bind(a);
		const moves = vi.spyOn(a, "moveFile").mockImplementation(async (...args) => {
			await move(...args);
			behind = 1500;
		});
		const report = await k.cycle("A");
		const calls = moves.mock.calls.length;
		moves.mockRestore();
		lag.mockRestore();
		server.opts.maxLagMs = 0;
		expect(report?.aborted).toBe(0);
		// The second move answered 404 once; `dir` read absent until the lag ended (0.5 s, 1 s), then EXISTS with
		// the note still in place: retried once, it went through (v3.18).
		expect(calls).toBe(3);
		expect([...k.remote().keys()].filter((p) => p.endsWith(".md")).sort()).toEqual(["dir/m.md", "dir/n.md"]);
		await k.rounds(3);
		expect(k.dev("B").vault.text("dir/n.md")).toBe(NOTE);
		expect(k.dev("B").vault.text("dir/m.md")).toBe("m");
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("delta-trashed-ancestor: a folder trashed in the web app removes its files on every device (children stay EXISTS)", async () => {
		const k = await synced({ "dir/a.md": "a", "keep.md": "k" });
		const s = k.world.server;
		const dir = s.allFolders().find((f) => f.plainName === "dir");
		if (!dir) throw new Error("no dir");
		s.admin.trash([{ uuid: dir.uuid, type: "folder" }]);
		await k.rounds(5);
		expect(
			violations(k.baseline(), k.intents([{ kind: "deleted", path: "dir/a.md" }]), await k.idempotence()),
		).toEqual([]);
		for (const d of k.devices) expect(d.vault.text("keep.md")).toBe("k");
	});

	it("obsidx-trashed-web: .obsidx trashed in the web app stops sync on every device, nothing recreated, resumes once restored", async () => {
		const k = await synced({ "n.md": NOTE });
		const s = k.world.server;
		const obsidx = s.allFolders().find((f) => f.plainName === ".obsidx");
		const root = k.rootUuid();
		const marker = s.allFiles().find((f) => f.plainName === "vault" && f.type === "json");
		if (!obsidx || !root || !marker) throw new Error("no markers");
		s.admin.trash([{ uuid: obsidx.uuid, type: "folder" }]);
		await k.act("edit", () => k.user("A").write("n.md", `${NOTE}offline\n`));
		await k.wait(10_000);
		const writes = s.events.length;
		for (const d of k.devices) {
			const r = await k.cycle(d);
			expect(r?.stopped).toBe("obsidx-missing");
			expect(k.handle(d).engine?.status()).toEqual({ state: "stopped", reason: "obsidx-missing" });
		}
		expect(s.events.length).toBe(writes);
		k.dev("B").close();
		k.dev("B").wipeIndexedDb();
		k.dev("B").start();
		await k.cycle("B");
		expect(k.handle("B").linkStop).toBe("marker-missing");
		expect(s.events.length).toBe(writes);
		expect(
			checkMarkersNotRecreated(s.events, { rootUuid: root, obsidxUuid: obsidx.uuid, vaultJsonUuid: marker.uuid }),
		).toEqual([]);
		s.admin.restore({ uuid: obsidx.uuid, type: "folder" });
		await k.rounds(4);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(`${NOTE}offline\n`);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("root-trashed: the vault root trashed in the web app stops sync without writing anything", async () => {
		const k = await synced({ "n.md": NOTE });
		const s = k.world.server;
		const root = k.rootUuid();
		if (!root) throw new Error("no root");
		s.admin.trash([{ uuid: root, type: "folder" }]);
		const writes = s.events.length;
		for (const d of k.devices) expect((await k.cycle(d))?.stopped).toBe("root-missing");
		expect(s.events.length).toBe(writes);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(NOTE);
	});
});

describe("§10 local state lost", () => {
	it("idb-wiped-mirror: IndexedDB wiped, the base comes back from the mirror, no copy, no deletion", async () => {
		const k = await synced({ "n.md": NOTE, "b.bin": "bytes" });
		const a = k.dev("A");
		a.close();
		a.wipeIndexedDb();
		await k.act("edit", () => k.user("A").write("n.md", `${NOTE}while closed\n`));
		a.start();
		await k.wait(10_000);
		await k.rounds(4);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(`${NOTE}while closed\n`);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("idb-wiped-mirror-stale: IndexedDB wiped with an old mirror, a remote delete since then is not undone into a loss", async () => {
		const k = await synced({ "n.md": NOTE, "gone.md": "g" });
		const a = k.dev("A");
		const oldMirror = a.vault.text(".obsidx/base.json") ?? "";
		await k.act("delete", () => k.user("B").delete("gone.md"));
		await k.wait(10_000);
		await k.rounds(4);
		a.close();
		a.wipeIndexedDb();
		await k.act("restore old mirror", () => k.user("A").write(".obsidx/base.json", oldMirror));
		a.start();
		await k.rounds(4);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("idb-wiped-no-mirror: IndexedDB and mirror lost, first-sync semantics: union, identical files adopted, zero deletions", async () => {
		const k = await synced({ "n.md": NOTE, "m.md": "m" });
		const a = k.dev("A");
		a.close();
		a.wipeIndexedDb();
		await k.act("drop mirror", async () => {
			a.vault.userWrite(".obsidx/base.json", enc("not json"));
			await Promise.resolve();
		});
		a.start();
		await k.rounds(4);
		expect(k.remote().size).toBe(2);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("new-device-divergent-copy: a third device joins with a different copy of a note and an extra file", async () => {
		const k = new Kit({ devices: [{ name: "A" }, { name: "B" }, { name: "C" }] });
		k.dev("A").vault.seed("n.md", NOTE, k.world.sched.now - 60_000);
		k.dev("C").vault.seed("n.md", "C's own copy\n", k.world.sched.now - 60_000);
		k.dev("C").vault.seed("extra.md", "only on C", k.world.sched.now - 60_000);
		k.dev("A").start();
		k.dev("B").start();
		await k.rounds(3);
		k.dev("C").start();
		await k.rounds(4);
		const copies = [...k.remote().keys()].filter((p) => p.includes("(conflit "));
		expect(copies).toHaveLength(1);
		for (const d of k.devices) expect(d.vault.text("extra.md")).toBe("only on C");
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 1), await k.idempotence())).toEqual([]);
	});
});

describe("§10 case", () => {
	it("case-rename-insensitive: case-only renames between a Linux and a case-insensitive device, both directions", async () => {
		const k = await synced(
			{ "a.md": "a", "b.md": "b" },
			{ devices: [{ name: "A" }, { name: "B", vault: { caseSensitive: false } }] },
		);
		await k.act("renames", async () => {
			await k.user("A").rename("a.md", "A.md");
			await k.user("B").rename("b.md", "B.md");
		});
		await k.wait(10_000);
		await k.rounds(5);
		expect([...k.remote().keys()].sort()).toEqual(["A.md", "B.md"]);
		for (const d of k.devices)
			expect([...d.vault.files().keys()].filter((p) => p.endsWith(".md")).sort()).toEqual(["A.md", "B.md"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	// Hunt round 1, seed 500073: the download landed on the new local case, the old row stayed beside
	// it, and the two rows on one folded key read as a case collision forever (later edits never synced).
	it("case-rename-local-vs-new-version: a local case rename racing a remote new version keeps one base row", async () => {
		const k = await synced(
			{ "b.md": NOTE },
			{
				devices: [
					{ name: "A" },
					{ name: "B", vault: { caseSensitive: false }, profile: { platform: "macos" } },
				],
			},
		);
		await k.act("edit", () => k.user("A").write("b.md", NOTE.replace("l1", "A1")));
		await k.wait(10_000);
		await k.cycle("A");
		await k.act("rename", () => k.user("B").rename("b.md", "B.md"));
		await k.wait(10_000);
		await k.rounds(4);
		await k.act("edit", () => k.user("A").write("b.md", NOTE.replace("l1", "A2")));
		await k.wait(10_000);
		await k.rounds(3);
		expect(k.dev("B").vault.text("b.md")).toBe(NOTE.replace("l1", "A2"));
		expect(k.base(k.dev("B")).filter(([p]) => p.toLowerCase() === "b.md")).toHaveLength(1);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	// Hunt round 1, seed 500678: the claim re-checked the predecessor by exact name, so a merge
	// against `B.md` for the local `b.md` lost its race on every cycle (archive upload each time).
	it("merge-pred-other-case: on a case-insensitive device a merge claims a path held under another case", async () => {
		const k = await synced(
			{ "b.md": NOTE },
			{
				devices: [
					{ name: "A" },
					{ name: "B", vault: { caseSensitive: false }, profile: { platform: "macos" } },
				],
			},
		);
		await k.act("edit", () => k.user("A").write("b.md", NOTE.replace("l1", "A1")));
		await k.wait(10_000);
		await k.cycle("A");
		const u1 = k.world.server.tree(k.rootUuid() ?? "").get("b.md")?.uuid ?? "";
		await k.act("web", () => k.world.webClient().renameFile(u1, "B.md"));
		await k.act("edit", () => k.user("B").write("b.md", NOTE.replace("l7", "B7")));
		await k.wait(10_000);
		await k.rounds(4);
		const want = NOTE.replace("l1", "A1").replace("l7", "B7");
		expect([...k.remote().keys()]).toEqual(["B.md"]);
		for (const d of k.devices) expect(d.vault.text("B.md")).toBe(want);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});
});

describe("§10 editor", () => {
	it("keystroke-after-download-engineWrites: a stale mobile buffer saved over the engine's write is merged back", async () => {
		const k = await synced({ "n.md": NOTE }, { devices: [{ name: "A" }, { name: "B", vault: { mobile: true } }] });
		await k.act("open", () => k.user("B").open("n.md"));
		await k.act("edit", () => k.user("A").write("n.md", NOTE.replace("l1", "A1")));
		await k.wait(10_000);
		await k.rounds(1);
		expect(k.dev("B").vault.text("n.md")).toBe(NOTE.replace("l1", "A1"));
		// The mobile view never reloaded: typing saves the old text plus the keystroke.
		await k.act("type", () => k.user("B").edit("n.md", NOTE.replace("l7", "B7")));
		await k.wait(10_000);
		await k.rounds(4);
		const want = NOTE.replace("l1", "A1").replace("l7", "B7");
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(want);
		// The cycle that merged reports the note (one device merges, the other downloads the result).
		expect(k.devices.flatMap((d) => k.handle(d).reports.flatMap((r) => r.merged))).toEqual(["n.md"]);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("note-open-deleted-elsewhere-trashFile: a note open on B and deleted on A is trashed through trashFile, its view closed", async () => {
		const k = await synced({ "n.md": NOTE, "keep.md": "k" });
		await k.act("open", () => k.user("B").open("n.md"));
		await k.act("delete", () => k.user("A").delete("n.md"));
		await k.wait(10_000);
		await k.rounds(5);
		expect(k.dev("B").vault.openViewData("n.md")).toEqual([]);
		expect(k.dev("B").vault.systemTrashBin.map((t) => t.path)).toContain("n.md");
		expect(violations(k.baseline(), k.intents([{ kind: "deleted", path: "n.md" }]), await k.idempotence())).toEqual(
			[],
		);
	});

	it("unsaved-keystrokes-during-trash: typing in a note deleted elsewhere is flushed, aborts the trash and restores the note", async () => {
		const k = await synced({ "n.md": NOTE, "keep.md": "k" });
		await k.act("delete", () => k.user("A").delete("n.md"));
		await k.wait(10_000);
		await k.cycle("A");
		await k.wait(61_000);
		await k.cycle("B");
		await k.wait(61_000);
		// B types after the first proof; the confirming cycle flushes the buffer before trashing.
		await k.act("type", () => k.user("B").edit("n.md", `${NOTE}typed\n`));
		await k.rounds(5);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(`${NOTE}typed\n`);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("proof-kept-after-abort: a trash aborted by keystrokes flushed just before it keeps its proof, the note goes back at once", async () => {
		const k = await synced({ "n.md": NOTE, "keep.md": "k" });
		await k.act("delete", () => k.user("A").delete("n.md"));
		await k.wait(10_000);
		await k.cycle("A");
		const first = await k.cycle("B");
		expect(first?.notices.map((n) => `${n.path}:${n.reason}`)).toEqual(["n.md:awaiting-delete-proof"]);
		const pending = () => {
			const d = k.dev("B");
			return d.origin.db(d.origin.names()[0] ?? "")?.dump("meta")[0]?.[1].pendingDeletes;
		};
		const proof = pending()?.["n.md"];
		expect(proof).toBeDefined();
		await k.wait(16_000);
		// Keystrokes saved on the flush that precedes the trash (after the plan): the trash aborts, nothing changed.
		const vault = k.dev("B").vault;
		vi.spyOn(vault, "flushOpenViews").mockImplementationOnce((p) => {
			vault.userWrite(p, enc(`${NOTE}typed\n`));
			return Promise.resolve();
		});
		const aborted = await k.cycle("B");
		expect(aborted?.aborted).toBe(1);
		expect(k.dev("B").vault.text("n.md")).toBe(`${NOTE}typed\n`);
		// Nothing changed: the proof is back as it was, not restarted.
		expect(pending()?.["n.md"]).toEqual(proof);
		await k.wait(6_000);
		const next = await k.cycle("B");
		expect(next?.notices.map((n) => n.reason)).not.toContain("awaiting-delete-proof");
		expect(next?.executed).toBe(1);
		expect(k.remote().has("n.md")).toBe(true);
		await k.rounds(3);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(`${NOTE}typed\n`);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("proof-kept-after-failed-cycle: ops a failing cycle never ran keep their proofs; the failing op's is left to recovery", async () => {
		const k = await synced({ "n.md": NOTE, "m.md": "m", "keep.md": "k" });
		await k.act("users", async () => {
			await k.user("A").delete("n.md");
			await k.user("A").delete("m.md");
			await k.user("B").write("m.md", "B's m");
		});
		await k.wait(10_000);
		await k.cycle("A");
		await k.cycle("B");
		const pending = () => {
			const d = k.dev("B");
			return d.origin.db(d.origin.names()[0] ?? "")?.dump("meta")[0]?.[1].pendingDeletes;
		};
		const proof = pending()?.["n.md"];
		expect(proof).toBeDefined();
		expect(pending()?.["m.md"]).toBeDefined();
		await k.wait(16_000);
		// The upload of m.md (edited here, deleted there) fails with a 503 before the trash of n.md runs.
		const b = k.dev("B").remote;
		if (!b) throw new Error("B is not running");
		vi.spyOn(b, "uploadNew").mockRejectedValueOnce(new InternxtHttpError("upload", 503, "{}", undefined));
		const failed = await k.cycle("B");
		expect(failed?.nextCycleInMs).not.toBeNull();
		expect(k.dev("B").vault.text("n.md")).toBe(NOTE);
		// n.md's trash never ran: its proof is back as it was. m.md's upload is started: recovery decides.
		expect(pending()?.["n.md"]).toEqual(proof);
		expect(pending()?.["m.md"]).toBeUndefined();
		await k.wait(6_000);
		const next = await k.cycle("B");
		// n.md is trashed at once; m.md, whose upload failed mid-op, waits a new proof after its recovery.
		expect(next?.notices.map((n) => `${n.path}:${n.reason}`)).toEqual(["m.md:awaiting-delete-proof"]);
		expect(k.dev("B").vault.text("n.md")).toBeUndefined();
		await k.rounds(3);
		for (const d of k.devices) {
			expect(d.vault.text("n.md")).toBeUndefined();
			expect(d.vault.text("m.md")).toBe("B's m");
		}
		expect(violations(k.baseline(), k.intents([{ kind: "deleted", path: "n.md" }]), await k.idempotence())).toEqual(
			[],
		);
	});

	it("folder-proof-kept-after-abort: a folder removal aborted before any change keeps its folder proof", async () => {
		const k = await synced({ "dir/a.md": "a", "keep.md": "k" });
		const s = k.world.server;
		const dir = s.allFolders().find((f) => f.plainName === "dir");
		if (!dir) throw new Error("no dir");
		s.admin.trash([{ uuid: dir.uuid, type: "folder" }]);
		await k.wait(10_000);
		const first = await k.cycle("B");
		expect(first?.notices.map((n) => `${n.path}:${n.reason}`)).toContain("dir/a.md:awaiting-delete-proof");
		await k.wait(16_000);
		// The listing of dir before its removal fails (after the trash of its note): nothing changed.
		const vault = k.dev("B").vault;
		const list = vault.list.bind(vault);
		const listing = vi
			.spyOn(vault, "list")
			.mockImplementation((p) =>
				p === "dir" && vault.text("dir/a.md") === undefined ? Promise.reject(new FsError("EIO", p)) : list(p),
			);
		const aborted = await k.cycle("B");
		listing.mockRestore();
		expect(aborted?.aborted).toBe(1);
		expect(vault.text("dir/a.md")).toBeUndefined();
		expect(vault.folders()).toContain("dir");
		await k.wait(6_000);
		const next = await k.cycle("B");
		expect(next?.notices.map((n) => n.reason)).not.toContain("awaiting-delete-proof");
		expect(vault.folders()).not.toContain("dir");
		await k.rounds(3);
		for (const d of k.devices) expect(d.vault.folders()).not.toContain("dir");
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});
});

/** The pauses an engine status shows, confirmed as the modal shows them: their subtrees and loose files. */
function pausesOf(status: { state: string; pauses?: MassDeletePause[] } | undefined): DeleteConfirmation[] {
	return (status?.pauses ?? []).map((p) => ({
		side: p.side,
		folders: p.units.flatMap((u) => (u.kind === "folder" ? [u.path] : [])),
		files: p.units.flatMap((u) => (u.kind === "files" ? u.paths : [])),
	}));
}

describe("§10 guards", () => {
	it("mass-delete-paused-until-confirmed: 25 deletions of 30 files pause on each device until the user confirms", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 30; i++) files[`f${String(i).padStart(2, "0")}.md`] = `file ${i}`;
		const k = await synced(files, { engine: { massDelete: () => ({ count: 20, percent: 5 }) } });
		await k.act("delete", async () => {
			for (let i = 0; i < 25; i++) await k.user("A").delete(`f${String(i).padStart(2, "0")}.md`);
		});
		await k.wait(10_000);
		await k.rounds(3);
		expect(k.remote().size).toBe(30);
		expect(k.handle("A").engine?.status()).toMatchObject({ state: "paused" });
		k.handle("A").nextOptions = { deleteConfirmed: pausesOf(k.handle("A").engine?.status()) };
		await k.rounds(3);
		expect(k.remote().size).toBe(5);
		expect(k.dev("B").vault.files().size).toBeGreaterThan(25);
		expect(k.handle("B").engine?.status()).toMatchObject({ state: "paused" });
		k.handle("B").nextOptions = { deleteConfirmed: pausesOf(k.handle("B").engine?.status()) };
		await k.rounds(3);
		const deleted = Object.keys(files).slice(0, 25);
		expect(
			violations(
				k.baseline(),
				k.intents(deleted.map((path) => ({ kind: "deleted" as const, path }))),
				await k.idempotence(),
			),
		).toEqual([]);
	});
});

describe("§10 merge base", () => {
	/** A and B edit different lines; A's version lands first and archives u0. */
	async function divergent(): Promise<Kit> {
		const k = await synced({ "n.md": NOTE });
		await k.act("users", async () => {
			await k.user("A").write("n.md", NOTE.replace("l1", "A1"));
			await k.user("B").write("n.md", NOTE.replace("l7", "B7"));
		});
		await k.wait(10_000);
		await k.cycle("A");
		return k;
	}

	it("base-404-conflict: the archived base was purged by the user, the merge falls back to a conflict copy", async () => {
		const k = await divergent();
		const s = k.world.server;
		const archived = s.allFiles().find((f) => f.plainName.startsWith("n~e~"));
		if (!archived) throw new Error("no archived base");
		s.admin.deletePermanently({ uuid: archived.uuid, type: "file" });
		await k.rounds(4);
		const copies = [...k.remote().keys()].filter((p) => p.includes("(conflit "));
		expect(copies).toHaveLength(1);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 1), await k.idempotence())).toEqual([]);
	});

	it("base-5xx-deferred: a transient error fetching the base defers the merge without any conflict copy", async () => {
		const k = await divergent();
		const b = k.dev("B");
		const conn = b.remote;
		if (!conn) throw new Error("B not running");
		const original = conn.download.bind(conn);
		conn.download = () => Promise.reject(new InternxtHttpError("download", 503, "{}", undefined));
		const report = await k.cycle("B");
		expect(report?.nextCycleInMs).toBe(61_000);
		expect(allPaths(k).filter((p) => p.includes("(conflit "))).toEqual([]);
		conn.download = original;
		await k.wait(61_000);
		await k.rounds(4);
		const want = NOTE.replace("l1", "A1").replace("l7", "B7");
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(want);
		// The cycle that merged reports the note (one device merges, the other downloads the result).
		expect(k.devices.flatMap((d) => k.handle(d).reports.flatMap((r) => r.merged))).toEqual(["n.md"]);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});
});

describe("§10 more renames", () => {
	it("remote-rename-to-occupied-target: a remote rename onto a path B created meanwhile keeps both", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("users", async () => {
			await k.user("A").rename("n.md", "m.md");
			await k.user("B").write("m.md", "B's own m");
		});
		await k.wait(10_000);
		await k.rounds(6);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 1), await k.idempotence())).toEqual([]);
	});

	it("same-second-remote-rename: renamed within the second B read it, updatedAt unchanged (V2), B still follows", async () => {
		const k = new Kit({ devices: [{ name: "A" }, { name: "B" }], server: { maxLagMs: 0 } });
		k.dev("A").vault.seed("keep.md", "keep\n", k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(2);
		const root = k.rootUuid() ?? "";
		const s = k.world.server;
		// At the start of a second: created, read by B's delta, renamed in the web app within that same second.
		await k.wait(1000 - (k.world.sched.now % 1000) + 5);
		const second = Math.floor(k.world.sched.now / 1000);
		const f = s.admin.upload(root, "x.md", enc("x\n"));
		const b = k.dev("B");
		const log = (): string[] => b.connections.flatMap((c) => c.callLog);
		const deltas = log().filter((c) => c === "filesDelta").length;
		const task = b.cycle();
		for (let i = 0; i < 10_000 && !task.done && log().filter((c) => c === "filesDelta").length === deltas; i++)
			await k.world.run({ maxSteps: 1 }).catch(() => undefined);
		expect(Math.floor(k.world.sched.now / 1000)).toBe(second);
		s.admin.rename(f.uuid, "y.md");
		expect(s.allFiles().find((x) => x.uuid === f.uuid)).toMatchObject({ plainName: "y", updatedAt: f.updatedAt });
		await k.world.run();
		// B's cycle planned with what its delta read: x.md, downloaded.
		expect(task.error).toBeUndefined();
		expect(b.vault.text("x.md")).toBe("x\n");
		await k.rounds(3);
		for (const d of k.devices) {
			expect(d.vault.text("y.md"), d.name).toBe("x\n");
			expect(d.vault.files().has("x.md"), d.name).toBe(false);
		}
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("two-renames-same-target: two devices rename different notes to the same name, one claim wins, nothing is lost", async () => {
		const k = await synced({ "x.md": "X", "y.md": "Y" });
		await k.act("users", async () => {
			await k.user("A").rename("x.md", "t.md");
			await k.user("B").rename("y.md", "t.md");
		});
		await k.wait(10_000);
		await k.concurrent(["A", "B"]);
		await k.wait(61_000);
		await k.rounds(6);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 1), await k.idempotence())).toEqual([]);
	});

	it("folder-rename-vs-create-inside: a folder renamed on A while B creates a note in it", async () => {
		const k = await synced({ "d/a.md": "a" });
		await k.act("users", async () => {
			await k.user("A").rename("d", "e");
			await k.user("B").write("d/new.md", "new");
		});
		await k.wait(10_000);
		await k.rounds(6);
		expect(k.remote().get("e/a.md")).toBeDefined();
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("file-vs-folder: a file and a folder of the same name, the folder wins and the file takes a conflict name", async () => {
		const k = await synced({ "keep.md": "k" });
		await k.act("users", async () => {
			await k.user("A").write("x/inner.md", "inner");
			await k.user("B").write("x", "a file named x");
		});
		await k.wait(10_000);
		await k.rounds(6);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});
});

describe('§10 folders as synced entities (§2 "Dossiers")', () => {
	/** User folders of a disk or of the remote (engine and trash folders left out), sorted. */
	const userFolders = (names: Iterable<string>): string[] =>
		[...names].filter((p) => !/^\.(obsidx|trash|obsidian)(\/|$)/.test(p)).sort();

	/** The same user folders on the remote and on every device. */
	function expectTree(k: Kit, folders: readonly string[]): void {
		const want = [...folders].sort();
		expect(userFolders(k.remoteFolders()), "remote").toEqual(want);
		for (const d of k.devices) expect(userFolders(d.vault.folders()), d.name).toEqual(want);
	}

	/**
	 * Makes a device's databases look as an older version left them: no folder rows, no migration flag, no known
	 * folders (versions before the known folders kept none), base rows below `forget` dropped.
	 */
	async function asOlderVersion(k: Kit, name: string, forget: readonly string[]): Promise<void> {
		const d = k.dev(name);
		for (const db of d.origin.names().map((n) => d.origin.db(n))) {
			if (!db) continue;
			k.world.spawn(`${name}:older version`, (me) =>
				db
					.as(() => me)
					.transact(async (tx) => {
						for (const [p] of await tx.getAll("base"))
							if (forget.some((f) => p.startsWith(`${f}/`))) await tx.delete("base", p);
						for (const [key] of await tx.getAll("folderBase")) await tx.delete("folderBase", key);
						const meta = await tx.get("meta", "meta");
						if (!meta) return;
						const older = { ...meta, pendingDeletes: {} };
						delete older.knownFolders;
						delete older.folderSyncMigrated;
						await tx.put("meta", "meta", older);
					}),
			);
			await k.world.run();
		}
	}

	it("legacy CR/ and Docker/: empty remote folders the old version left are recreated on Linux, then deleted once everywhere", async () => {
		const k = new Kit({
			devices: [
				{ name: "L", profile: { platform: "linux" } },
				{ name: "P", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
			],
		});
		for (const [p, text] of Object.entries({ "keep.md": "k\n", "CR/cr.md": "cr\n", "Docker/d.md": "d\n" }))
			k.dev("L").vault.seed(p, text, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expectTree(k, ["CR", "Docker"]);
		// The old version: their notes were deleted on Linux with their folders, the remote kept the folders (its
		// files retired), Android kept them empty; neither device tracked folders.
		for (const d of k.devices) d.close();
		const files = k.world.server.tree(k.rootUuid() ?? "");
		const retired = ["CR/cr.md", "Docker/d.md"].map((p) => ({
			uuid: files.get(p)?.uuid ?? "",
			type: "file" as const,
		}));
		await k.act("old version", () => k.world.webClient("web").trash(retired));
		expect([...k.remote().keys()]).toEqual(["keep.md"]);
		await k.act("old version", async () => {
			const linux = k.user("L");
			await linux.delete("CR");
			await linux.delete("Docker");
			const phone = k.user("P");
			await phone.delete("CR/cr.md");
			await phone.delete("Docker/d.md");
		});
		await asOlderVersion(k, "L", ["CR", "Docker"]);
		await asOlderVersion(k, "P", ["CR", "Docker"]);
		expect(userFolders(k.dev("L").vault.folders())).toEqual([]);
		// The new version: union, nothing deleted on a guess; Linux reports the recreated folders once.
		k.startAll();
		await k.rounds(3);
		expectTree(k, ["CR", "Docker"]);
		const notices = k.handle("L").reports.flatMap((r) => r.notices.filter((n) => n.reason === "folder-recreated"));
		expect(notices.map((n) => n.path).sort()).toEqual(["CR", "Docker"]);
		expect(k.handle("P").reports.flatMap((r) => r.notices.filter((n) => n.reason === "folder-recreated"))).toEqual(
			[],
		);
		for (const d of k.devices) expect(k.folderRows(d), d.name).toEqual(new Set(["CR", "Docker"]));
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
		// The user deletes them once on Linux: trashed remotely, removed on Android after its proof.
		await k.act("user", async () => {
			await k.user("L").delete("CR");
			await k.user("L").delete("Docker");
		});
		await k.wait(10_000);
		await k.rounds(3);
		expectTree(k, []);
		expect(k.world.server.forbidden).toEqual([]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("first-sync-union: empty folders of both sides, nested ones included, end on every device", async () => {
		const k = new Kit({ devices: [{ name: "A" }, { name: "B", vault: { caseSensitive: false } }] });
		k.dev("A").vault.seed("x.md", "x\n", k.world.sched.now - 60_000);
		k.dev("B").vault.seed("y.md", "y\n", k.world.sched.now - 60_000);
		k.startAll();
		await k.act("users", async () => {
			await k.user("A").mkdir("Ea/inner");
			await k.user("B").mkdir("Eb");
			await k.user("B").mkdir("Shared");
			await k.user("A").mkdir("Shared");
		});
		await k.wait(10_000);
		await k.rounds(3);
		expectTree(k, ["Ea", "Ea/inner", "Eb", "Shared"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-rename-propagation: a renamed then moved folder is one server call each, its subtree follows everywhere", async () => {
		const k = await synced({ "d/a.md": "a", "d/sub/b.md": "b", "g/c.md": "c" });
		await k.act("user", () => k.user("A").mkdir("d/empty"));
		await k.wait(10_000);
		await k.rounds(2);
		expectTree(k, ["d", "d/empty", "d/sub", "g"]);
		const before = k.world.server.events.length;
		await k.act("user", () => k.user("A").rename("d", "r"));
		await k.wait(10_000);
		await k.rounds(3);
		expectTree(k, ["g", "r", "r/empty", "r/sub"]);
		expect([...k.remote().keys()].sort()).toEqual(["g/c.md", "r/a.md", "r/sub/b.md"]);
		const writes = k.world.server.events.slice(before).filter((e) => e.engine);
		expect(writes.map((e) => `${e.op} ${e.name}`)).toEqual(["rename r"]);
		// Moved into another folder: one moveFolder.
		const moved = k.world.server.events.length;
		await k.act("user", () => k.user("B").rename("r", "g/r"));
		await k.wait(10_000);
		await k.rounds(3);
		expectTree(k, ["g", "g/r", "g/r/empty", "g/r/sub"]);
		const moves = k.world.server.events.slice(moved).filter((e) => e.engine);
		expect(moves.map((e) => `${e.op} ${e.name}`)).toEqual(["moveFolder r"]);
		expect(k.intents([{ kind: "renamed", to: "g/r/sub/b.md" }])).toEqual([]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-renamed-remotely: a folder renamed in the web app is renamed on every device, case-only included", async () => {
		const k = new Kit({
			devices: [{ name: "A" }, { name: "M", vault: { caseSensitive: false }, profile: { platform: "macos" } }],
		});
		k.dev("A").vault.seed("notes/n.md", "n\n", k.world.sched.now - 60_000);
		k.startAll();
		await k.act("user", () => k.user("A").mkdir("notes/empty"));
		await k.wait(10_000);
		await k.rounds(3);
		const uuid = k.world.server.allFolders().find((f) => f.plainName === "notes" && f.status === "EXISTS")?.uuid;
		if (!uuid) throw new Error("no folder");
		await k.act("web", () => k.world.webClient("web").renameFolder(uuid, "Notes"));
		await k.rounds(3);
		expectTree(k, ["Notes", "Notes/empty"]);
		await k.act("web", () => k.world.webClient("web").renameFolder(uuid, "Journal"));
		await k.rounds(3);
		expectTree(k, ["Journal", "Journal/empty"]);
		for (const d of k.devices) expect(d.vault.text("Journal/n.md"), d.name).toBe("n\n");
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-delete-vs-add-file: a folder deleted on A while B adds a note in it is kept with the note (content wins)", async () => {
		const k = await synced({ "d/a.md": "a", "d/sub/b.md": "b", "keep.md": "k" });
		await k.act("users", async () => {
			await k.user("A").delete("d");
			await k.user("B").write("d/new.md", "new\n");
		});
		await k.wait(10_000);
		await k.rounds(6);
		expectTree(k, ["d"]);
		expect([...k.remote().keys()].sort()).toEqual(["d/new.md", "keep.md"]);
		for (const d of k.devices) expect(d.vault.text("d/new.md"), d.name).toBe("new\n");
		expect(
			k.intents([
				{ kind: "deleted", path: "d/a.md" },
				{ kind: "deleted", path: "d/sub/b.md" },
			]),
		).toEqual([]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("empty-folder-delete-vs-create-inside: an empty folder deleted on A while B creates an empty folder in it stays", async () => {
		const k = await synced({ "keep.md": "k" });
		await k.act("user", () => k.user("A").mkdir("e"));
		await k.wait(10_000);
		await k.rounds(3);
		expectTree(k, ["e"]);
		await k.act("users", async () => {
			await k.user("A").delete("e");
			await k.user("B").mkdir("e/inner");
		});
		await k.wait(10_000);
		await k.rounds(6);
		expectTree(k, ["e", "e/inner"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-rename-vs-rename: two devices rename the same folder at once; one name wins everywhere, no skeleton", async () => {
		const mac = { name: "B", vault: { caseSensitive: false }, profile: { platform: "macos" as const } };
		const k = await synced(
			{ "d/a.md": "a\n", "d/s/x.md": "x\n", "keep.md": "k\n" },
			{ devices: [{ name: "A" }, mac] },
		);
		await k.rounds(2);
		await k.act("users", async () => {
			await k.user("A").rename("d", "p");
			await k.user("B").rename("d", "q");
		});
		await k.wait(10_000);
		await k.concurrent(["A", "B"]);
		await k.rounds(6);
		const top = userFolders(k.remoteFolders()).filter((f) => !f.includes("/"));
		expect(top).toHaveLength(1);
		const name = top[0] ?? "";
		expectTree(k, [name, `${name}/s`]);
		expect([...k.remote().keys()].sort()).toEqual(["keep.md", `${name}/a.md`, `${name}/s/x.md`]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-move-into-renamed: a folder moved into a folder renamed elsewhere follows it, no ghost of the old name", async () => {
		const mac = { name: "B", vault: { caseSensitive: false }, profile: { platform: "macos" as const } };
		const files = { "d/a.md": "a\n", "d/s/x.md": "x\n", "g/c.md": "c\n", "keep.md": "k\n" };
		const k = await synced(files, { devices: [{ name: "A" }, mac] });
		await k.rounds(2);
		await k.act("users", async () => {
			await k.user("A").rename("g", "d/s/g");
			await k.user("B").rename("d/s", "t");
		});
		await k.wait(10_000);
		await k.rounds(6);
		expectTree(k, ["d", "t", "t/g"]);
		expect([...k.remote().keys()].sort()).toEqual(["d/a.md", "keep.md", "t/g/c.md", "t/x.md"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-rename-after-adopt: a folder whose row was stored in the previous cycle is renamed in one call", async () => {
		const k = await synced({ "d/a.md": "a\n", "d/e/x.md": "x\n" });
		const before = k.world.server.events.length;
		await k.act("user", () => k.user("A").rename("d", "p"));
		await k.wait(10_000);
		await k.rounds(3);
		expectTree(k, ["p", "p/e"]);
		const writes = k.world.server.events.slice(before).filter((e) => e.engine);
		expect(writes.map((e) => `${e.op} ${e.name}`)).toEqual(["rename p"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-move-into-trashed: a folder moved into a folder another device trashes meanwhile keeps its notes", async () => {
		const k = await synced({ "d/a.md": "a\n", "d/b.md": "b\n", "keep.md": "k\n" });
		await k.act("user", () => k.user("A").mkdir("g"));
		await k.wait(20_000);
		await k.rounds(5);
		const web = k.world.webClient("web");
		const g = k.world.server.allFolders().find((f) => f.plainName === "g" && f.status === "EXISTS")?.uuid ?? "";
		const a = k.dev("A").remote;
		if (!a) throw new Error("no connection");
		let raced = false;
		// B's trash of the empty g lands between A's plan and A's moveFolder; the server accepts a move into a
		// trashed folder (modelled with the unrestricted web connection).
		a.moveFolder = async (uuid: string, dest: string, name?: string) => {
			raced = true;
			await web.trash([{ uuid: g, type: "folder" }]);
			await web.moveFolder(uuid, dest);
			if (name !== undefined) await web.renameFolder(uuid, name);
		};
		await k.act("user", () => k.user("A").rename("d", "g/d"));
		await k.wait(20_000);
		await k.rounds(6);
		expect(raced).toBe(true);
		expect([...k.remote().keys()].sort()).toEqual(["g/d/a.md", "g/d/b.md", "keep.md"]);
		for (const d of k.devices) expect(d.vault.text("g/d/a.md"), d.name).toBe("a\n");
		expectTree(k, ["g", "g/d"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("folder-case-collision: remote folders differing only by case are skipped on a Mac, never merged or deleted", async () => {
		const k = new Kit({
			devices: [{ name: "L" }, { name: "M", vault: { caseSensitive: false }, profile: { platform: "macos" } }],
		});
		k.dev("L").vault.seed("keep.md", "k\n", k.world.sched.now - 60_000);
		k.startAll();
		await k.act("user", async () => {
			await k.user("L").mkdir("X");
			await k.user("L").mkdir("x/inner");
			await k.user("L").write("X/a.md", "a\n");
		});
		await k.wait(10_000);
		await k.rounds(4);
		expect(userFolders(k.remoteFolders())).toEqual(["X", "x", "x/inner"]);
		expect(userFolders(k.dev("L").vault.folders())).toEqual(["X", "x", "x/inner"]);
		expect(userFolders(k.dev("M").vault.folders())).toEqual([]);
		const notices = k.handle("M").reports.flatMap((r) => r.notices.filter((n) => n.reason === "case-collision"));
		expect(notices.length).toBeGreaterThan(0);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("excluded-folders: excluded, config and engine folders are never synced, even empty", async () => {
		const settings = { configDir: ".obsidian", config: CONFIG_SYNC_NONE, exclude: ["private"] };
		const k = new Kit({ devices: [{ name: "A" }, { name: "B" }], engine: { scope: () => settings } });
		k.dev("A").vault.seed("keep.md", "k\n", k.world.sched.now - 60_000);
		k.dev("A").vault.seed("private/p.md", "p\n", k.world.sched.now - 60_000);
		k.startAll();
		await k.act("user", async () => {
			const a = k.user("A");
			await a.mkdir("private/empty");
			await a.mkdir(".obsidian/plugins/foo");
			await a.mkdir("public");
		});
		await k.wait(10_000);
		await k.rounds(3);
		expect(userFolders(k.remoteFolders())).toEqual(["public"]);
		expect(userFolders(k.dev("B").vault.folders())).toEqual(["public"]);
		expect(k.dev("B").vault.folders()).not.toContain(".obsidian/plugins/foo");
		expect(k.dev("A").vault.text("private/p.md")).toBe("p\n");
		const ignore = (p: string): boolean => p === "private" || p.startsWith("private/");
		expect(violations(k.baseline({ ignore }), await k.idempotence())).toEqual([]);
	});
});

describe("§10 scope, time and scale", () => {
	it("scope-unchecked-then-rechecked: leaving the scope forgets rows (never deletes), coming back adopts", async () => {
		const scope = { b: true };
		const settings = (on: boolean) => ({
			configDir: ".obsidian",
			config: { ...CONFIG_SYNC_NONE, settings: on },
			exclude: [],
		});
		const k = await synced(
			{ ".obsidian/app.json": "{}", "n.md": NOTE },
			{ engine: { scope: (name) => settings(name === "A" || scope.b) } },
		);
		scope.b = false;
		k.dev("B").close();
		k.dev("B").start();
		await k.rounds(3);
		expect(k.intents([{ kind: "scope-exit", device: "B", path: ".obsidian/app.json" }])).toEqual([]);
		scope.b = true;
		k.dev("B").close();
		k.dev("B").start();
		await k.rounds(3);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("mtime-reset: every local mtime reset rehashes once and changes nothing", async () => {
		const k = await synced({ "n.md": NOTE, "b.bin": "b" });
		await k.act("touch", () => k.user("A").touchAll(k.world.sched.now - 30_000));
		const writes = k.world.server.events.length;
		await k.rounds(2);
		expect(k.world.server.events.length).toBe(writes);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	// Hunt round 1, seed 400307 (stress): on a coarse-mtime disk a same-size edit right after our
	// download kept the cached stat; only the vault's modify event tells it apart (§7).
	it("same-stat-edit-after-download: an edit that keeps mtime and size is still synced (modify event)", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("edit", () => k.user("A").write("n.md", NOTE.replace("l1", "A1")));
		await k.wait(10_000);
		await k.rounds(2);
		const mtime = k.dev("B").vault.mtimeOf("n.md");
		await k.act("tool", () => k.user("B").write("n.md", NOTE.replace("l1", "B1"), mtime));
		await k.wait(10_000);
		await k.rounds(3);
		for (const d of k.devices) expect(d.vault.text("n.md")).toBe(NOTE.replace("l1", "B1"));
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	it("clock-skew-1h: devices an hour apart still prove deletions and merge edits", async () => {
		const k = await synced(
			{ "n.md": NOTE, "d.md": "d" },
			{
				devices: [
					{ name: "A", skewMs: 3600_000 },
					{ name: "B", skewMs: -3600_000 },
				],
			},
		);
		await k.act("users", async () => {
			await k.user("A").write("n.md", NOTE.replace("l1", "A1"));
			await k.user("B").write("n.md", NOTE.replace("l7", "B7"));
			await k.user("B").delete("d.md");
		});
		await k.wait(10_000);
		await k.rounds(5);
		expect(violations(k.baseline(), k.intents([{ kind: "deleted", path: "d.md" }]), await k.idempotence())).toEqual(
			[],
		);
	});

	it("long-offline-device: a device closed for three days catches up through a full listing", async () => {
		const k = await synced({ "n.md": NOTE, "d.md": "d" });
		k.dev("B").close();
		await k.act("users", async () => {
			await k.user("A").write("n.md", `${NOTE}while B was away\n`);
			await k.user("A").delete("d.md");
			await k.user("A").write("new.md", "new");
		});
		await k.wait(10_000);
		await k.rounds(3, ["A"]);
		await k.wait(3 * 24 * 3600_000);
		k.dev("B").start();
		await k.rounds(4);
		expect(violations(k.baseline(), k.intents([{ kind: "deleted", path: "d.md" }]), await k.idempotence())).toEqual(
			[],
		);
	});

	it("mass-rewrite-100-notes: rewriting many notes at once syncs without conflicts", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 100; i++) files[`n${i}.md`] = `note ${i}\n`;
		const k = await synced(files);
		await k.act("rewrite", async () => {
			for (let i = 0; i < 100; i++) await k.user("A").write(`n${i}.md`, `note ${i}\nrewritten\n`);
		});
		await k.wait(10_000);
		await k.rounds(3);
		expect(k.dev("B").vault.text("n42.md")).toBe("note 42\nrewritten\n");
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("budget-incremental-12-calls: one edited note in a 1000-file vault costs at most 12 remote calls", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 1000; i++) files[`d${i % 20}/n${i}.md`] = `note ${i}\n`;
		const k = await synced(files, { devices: [{ name: "A" }] });
		await k.act("edit", () => k.user("A").write("d3/n3.md", "edited\n"));
		await k.wait(10_000);
		await k.cycle("A");
		const conn = k.dev("A").remote;
		if (!conn) throw new Error("A not running");
		const before = conn.calls;
		await k.act("edit", () => k.user("A").write("d4/n4.md", "edited too\n"));
		await k.wait(10_000);
		await k.cycle("A");
		expect(conn.calls - before).toBeLessThanOrEqual(12);
		expect(violations(k.baseline())).toEqual([]);
	});
});

describe("§10 identical edits and local leftovers", () => {
	it("same-edit-both-sides: identical edits on two devices are adopted, no new version, no copy", async () => {
		const k = await synced({ "n.md": NOTE });
		await k.act("users", async () => {
			await k.user("A").write("n.md", `${NOTE}same\n`);
			await k.user("B").write("n.md", `${NOTE}same\n`);
		});
		await k.wait(10_000);
		await k.cycle("A");
		await k.cycle("B");
		await k.wait(61_000);
		await k.rounds(3);
		expect(violations(k.baseline(), checkConflictBound(allPaths(k), 0), await k.idempotence())).toEqual([]);
	});

	it("local-orphans: a temporary and a set-aside file unknown to the journal are restored, never deleted unhashed", async () => {
		const k = await synced({ "n.md": NOTE });
		const a = k.dev("A");
		a.vault.seed("lost.md.obsidx-tmp-aaaaaaaaaaaa", "orphan bytes");
		a.vault.seed("n.md.obsidx-tmp-bbbbbbbbbbbb", NOTE);
		a.vault.seed(".obsidx/displaced/cccccccccccc", "set aside");
		await k.rounds(4);
		expect(a.vault.text("lost.md")).toBe("orphan bytes");
		expect(k.remote().has("lost.md")).toBe(true);
		const restored = [...k.remote().keys()].filter((p) => p.includes("(conflit "));
		expect(restored).toHaveLength(1);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});
});

describe("randomized-simulation regressions (hunt round 1)", () => {
	// Failing seeds of the randomized simulation, replayed whole: each one is deterministic.
	it.each([
		{
			seed: 500073,
			stress: false,
			cause: "base row left on the old case after a download (case collision forever)",
		},
		{
			seed: 400307,
			stress: true,
			cause: "same-size edit within the coarse mtime of our download, modify event ignored",
		},
		{
			seed: 500678,
			stress: false,
			cause: "claim re-checked the predecessor by exact name on a case-insensitive device",
		},
	])("seed $seed: $cause", async ({ seed, stress }) => {
		await expect(runSim(randomScenario(undefined, { stress }), { seed })).resolves.toMatchObject({ ok: true });
	});
});

describe("randomized-simulation regressions (hunt round 2)", () => {
	// Seed 920367 (dense): a device's own claim stores the temporary's upload stamp, and another API
	// instance may stamp the rename earlier. A 404 from a lagging replica then marked the row
	// unconfirmed, and every read of the unchanged file, "older" than the stored stamp, was ignored:
	// the row stayed unconfirmed forever and the user's delete never ran.
	it("unconfirmed-row-stamped-ahead: a direct read of the unchanged file resolves a row stamped ahead of the server", async () => {
		const k = await synced({ "img.png": "v0", "keep.md": NOTE });
		const b = k.dev("B");
		const uuid = k.world.server.tree(k.rootUuid() ?? "").get("img.png")?.uuid ?? "";
		const kv = b.origin.open(b.origin.names()[0] ?? "", () => k.world.sched.actor("setup"));
		await k.act("setup", () =>
			kv.transact(async (tx) => {
				const row = await tx.get("remote", uuid);
				if (!row) throw new Error("no remote row");
				const ahead = new Date(Date.parse(row.meta.updatedAt) + 2000).toISOString();
				await tx.put("remote", uuid, { ...row, meta: { ...row.meta, updatedAt: ahead }, unconfirmed: true });
			}),
		);
		await k.act("delete", () => k.user("B").delete("img.png"));
		await k.wait(10_000);
		await k.rounds(4);
		expect(
			violations(k.baseline(), k.intents([{ kind: "deleted", path: "img.png" }]), await k.idempotence()),
		).toEqual([]);
	});

	// Seed 930416 (dense, stress): the web app, from a stale listing, renamed a note A had just retired
	// `~d~` to a plain name inside the archive. Per §2 "Devenir de u0" (1) that is a rename to a name
	// excluded everywhere: B's row is suspended and keeps its copy, never deleted (§6). I2 counted it.
	it("archived-item-renamed-in-web-app: a ~d~ archive item renamed to a plain name suspends the row elsewhere", async () => {
		const k = await synced({ "n.md": NOTE, "keep.md": NOTE });
		const uuid = k.world.server.tree(k.rootUuid() ?? "").get("n.md")?.uuid ?? "";
		await k.act("delete", () => k.user("A").delete("n.md"));
		await k.wait(10_000);
		await k.cycle("A");
		await k.act("web", () => k.world.webClient().renameFile(uuid, "e.md"));
		await k.wait(10_000);
		await k.rounds(3);
		const report = await k.cycle("B");
		expect(report?.notices).toContainEqual({ path: "n.md", reason: "suspended" });
		expect(k.dev("B").vault.text("n.md")).toBe(NOTE);
		expect(k.remote().has("n.md")).toBe(false);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	});

	// Failing seeds of this round, replayed whole.
	it.each([
		{ seed: 920367, stress: false, cause: "row unconfirmed forever after a claim stamped earlier than its upload" },
		{ seed: 930416, stress: true, cause: "archive item renamed in the web app: suspended row counted by I2" },
	])("seed $seed (dense): $cause", async ({ seed, stress }) => {
		await expect(runSim(randomScenario(undefined, { dense: true, stress }), { seed })).resolves.toMatchObject({
			ok: true,
		});
	});
});
