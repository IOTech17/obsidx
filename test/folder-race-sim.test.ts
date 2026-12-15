/**
 * Rename against delete of one folder on two devices (docs/SYNC_DESIGN.md §2 "Dossiers", "Courses avec un
 * autre appareil"): the desktop A renames or moves `d` while the phone B deletes it. The rename wins
 * whatever the order in which the two reach the server: the end state is the renamed folder with every
 * file, identical on the server and both devices, and nothing is lost. Real engine, FakeInternxt, FakeVault.
 */
import { describe, expect, it, vi } from "vitest";

import { NameConflictError } from "../src/internxt/api";
import { InternxtHttpError } from "../src/internxt/http";
import type { SyncRemote } from "../src/sync/types";
import { FsError } from "./sim/fake-vault";
import type { Violations } from "./sim/invariants";
import { Kit } from "./sim/scenario-kit";

const FILES = ["d/1.md", "d/2.md", "d/3.md", "d/s/4.md", "x.md"];
/** Content by file name, so a file keeps it wherever its folder goes. */
const text = (path: string): string => `${path.split("/").pop() ?? ""} content\n`;

/** Every scenario runs with the default deletion proof delay (15 s) and with 60 s (the setting). */
const PROOF_DELAYS = [15_000, 60_000] as const;

/** Desktop A (Linux) and phone B (Android), synced on {@link FILES}. */
async function pair(proofDelayMs: number): Promise<Kit> {
	const k = new Kit({
		engine: { proofDelayMs },
		devices: [
			{ name: "A", profile: { platform: "linux" } },
			{ name: "B", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
		],
	});
	for (const p of FILES) k.dev("A").vault.seed(p, text(p), k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(3);
	expect(k.dev("B").vault.text("d/s/4.md")).toBe(text("d/s/4.md"));
	return k;
}

/** Concurrent user actions: B deletes `d`, A renames or moves it to `to`. */
async function race(k: Kit, to: string): Promise<void> {
	await k.act("users", async () => {
		await k.user("B").delete("d");
		await k.user("A").rename("d", to);
	});
	await k.wait(10_000);
}

/** B's remote, for hooks. */
function remoteOf(k: Kit, name: string): SyncRemote {
	const remote = k.dev(name).remote;
	if (!remote) throw new Error(`${name} is not running`);
	return remote;
}

/** Runs one whole cycle of `name` from inside another device's call (that call waits for it). */
async function cycleInside(k: Kit, name: string, waiter: string): Promise<void> {
	const t = k.dev(name).cycle();
	while (!t.done) await k.dev(waiter).clock.sleep(500);
	if (t.error !== undefined) throw t.error instanceof Error ? t.error : new Error(JSON.stringify(t.error));
}

/** The renamed tree everywhere: every file under `to` with its content, the same folders, nothing else. */
function expectRenamed(k: Kit, to: string): void {
	const want = FILES.map((p) => (p.startsWith("d/") ? `${to}/${p.slice(2)}` : p)).sort();
	const folders = [...new Set(want.flatMap((p) => ancestors(p)))].sort();
	expect([...k.remote().keys()].sort()).toEqual(want);
	expect([...k.remoteFolders()].sort()).toEqual(folders);
	for (const d of k.devices) {
		expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(want);
		expect([...d.vault.folders()].filter((p) => !/^\.(obsidx|trash)(\/|$)/.test(p)).sort(), d.name).toEqual(
			folders,
		);
		for (const p of want) expect(d.vault.text(p), `${d.name} ${p}`).toBe(text(p));
	}
}

function ancestors(path: string): string[] {
	const parts = path.split("/").slice(0, -1);
	return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** No loss, no forbidden call, convergence, then two idle cycles without a write; no record left behind. */
async function settled(k: Kit): Promise<Violations> {
	const out = [...k.baseline(), ...(await k.idempotence())];
	for (const d of k.devices) {
		for (const name of d.origin.names()) {
			const meta = d.origin.db(name)?.dump("meta")[0]?.[1];
			if (meta?.folderRetirements !== undefined) out.push(`${d.name}: folder retirements left`);
		}
	}
	return out;
}

describe.each(PROOF_DELAYS)("rename wins over a concurrent folder deletion, proof delay %i ms", (proofDelayMs) => {
	it("deletion first: the rename lands after the phone retired one file, which comes back into the renamed folder", async () => {
		const k = await pair(proofDelayMs);
		await race(k, "e");
		const b = remoteOf(k, "B");
		const move = b.moveFile.bind(b);
		let moves = 0;
		b.moveFile = async (uuid, dest, name) => {
			await move(uuid, dest, name);
			if (++moves === 1) await cycleInside(k, "A", "B");
		};
		await k.cycle("B");
		b.moveFile = move;
		// One file reached the archive before the rename; the others stayed, their retirements abandoned.
		expect(moves).toBe(1);
		await k.rounds(5);
		expectRenamed(k, "e");
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("deletion first: every file retired, the rename lands before the emptied folder is removed", async () => {
		const k = await pair(proofDelayMs);
		await race(k, "e");
		const b = remoteOf(k, "B");
		const move = b.moveFile.bind(b);
		const getFolder = b.getFolder.bind(b);
		let moves = 0;
		let renamed = false;
		b.moveFile = async (uuid, dest, name) => {
			await move(uuid, dest, name);
			moves++;
		};
		// The first folder read after the last retirement is the location check of the folder removal.
		b.getFolder = async (uuid) => {
			if (moves === 4 && !renamed) {
				renamed = true;
				await cycleInside(k, "A", "B");
			}
			return getFolder(uuid);
		};
		await k.cycle("B");
		b.moveFile = move;
		b.getFolder = getFolder;
		expect(renamed).toBe(true);
		await k.rounds(5);
		expectRenamed(k, "e");
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("deletion first: a folder moved into another one mid-retirement takes every file along", async () => {
		const k = await pair(proofDelayMs);
		await k.act("user", () => k.user("A").mkdir("g"));
		await k.wait(10_000);
		await k.rounds(2);
		await race(k, "g/d");
		const b = remoteOf(k, "B");
		const move = b.moveFile.bind(b);
		let moves = 0;
		b.moveFile = async (uuid, dest, name) => {
			await move(uuid, dest, name);
			if (++moves === 2) await cycleInside(k, "A", "B");
		};
		await k.cycle("B");
		b.moveFile = move;
		await k.rounds(5);
		expectRenamed(k, "g/d");
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("deletion done first, folder removed too: the desktop's rename sends every file again", async () => {
		const k = await pair(proofDelayMs);
		await race(k, "e");
		await k.cycle("B");
		expect([...k.remoteFolders()]).not.toContain("d");
		await k.rounds(5);
		expectRenamed(k, "e");
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("rename first: the phone sees it before planning, nothing is retired", async () => {
		const k = await pair(proofDelayMs);
		await race(k, "e");
		await k.cycle("A");
		const b = remoteOf(k, "B");
		const move = b.moveFile.bind(b);
		let moves = 0;
		b.moveFile = async (uuid, dest, name) => {
			moves++;
			await move(uuid, dest, name);
		};
		await k.rounds(5);
		b.moveFile = move;
		expect(moves).toBe(0);
		expectRenamed(k, "e");
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("rename first: it lands after the phone planned, before its first retirement, which is abandoned", async () => {
		const k = await pair(proofDelayMs);
		await race(k, "e");
		const b = remoteOf(k, "B");
		const getFile = b.getFile.bind(b);
		const move = b.moveFile.bind(b);
		let renamed = false;
		let moves = 0;
		b.getFile = async (uuid) => {
			if (!renamed) {
				renamed = true;
				await cycleInside(k, "A", "B");
			}
			return getFile(uuid);
		};
		b.moveFile = async (uuid, dest, name) => {
			moves++;
			await move(uuid, dest, name);
		};
		await k.cycle("B");
		b.getFile = getFile;
		b.moveFile = move;
		expect(renamed).toBe(true);
		expect(moves).toBe(0);
		await k.rounds(5);
		expectRenamed(k, "e");
		expect(await settled(k)).toEqual([]);
	}, 120_000);
});

describe("folder deletion without a rename", () => {
	it("the phone's records are dropped once its folder removal wins; nothing comes back", async () => {
		const k = await pair(15_000);
		await k.act("user", () => k.user("B").delete("d"));
		await k.wait(10_000);
		await k.rounds(5);
		expect([...k.remote().keys()]).toEqual(["x.md"]);
		for (const d of k.devices)
			expect(
				[...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")),
				d.name,
			).toEqual(["x.md"]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);
});

describe("folder moved under a folder renamed in the same plan, against a rename of it on the other device", () => {
	const NESTED = ["g/n/x.md", "g/t/a.md", "g/t/b.md"];

	async function nested(): Promise<Kit> {
		const k = new Kit({
			devices: [
				{ name: "A", profile: { platform: "linux" } },
				{ name: "B", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
			],
		});
		for (const p of NESTED) k.dev("A").vault.seed(p, text(p), k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(k.dev("B").vault.text("g/t/b.md")).toBe(text("g/t/b.md"));
		return k;
	}

	const folderOf = (k: Kit, name: string): string => {
		const f = k.world.server.allFolders().find((x) => x.plainName === name && x.status === "EXISTS");
		if (!f) throw new Error(`no folder ${name}`);
		return f.uuid;
	};

	/** One `g/N/t` everywhere with every file, no `g/z`, nothing duplicated. */
	function expectNested(k: Kit): void {
		const want = ["g/N/t/a.md", "g/N/t/b.md", "g/N/x.md"];
		expect([...k.remote().keys()].sort()).toEqual(want);
		expect([...k.remoteFolders()].sort()).toEqual(["g", "g/N", "g/N/t"]);
		for (const d of k.devices) {
			expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(want);
			for (const p of want) expect(d.vault.text(p), `${d.name} ${p}`).toBe(text(p));
		}
	}

	it("web app renames g/n and nests g/t in it while A renames g/t: A follows the server, one folder", async () => {
		// The deferred move's vault rename event was dropped after the first pass: the replan moved nothing
		// and g/z stayed beside g/N/t with a copy of every file.
		const k = await nested();
		const s = k.world.server;
		const n = folderOf(k, "n");
		s.admin.renameFolder(n, "N");
		s.admin.moveFolder(folderOf(k, "t"), n);
		await k.act("user", () => k.user("A").rename("g/t", "g/z"));
		await k.wait(10_000);
		await k.rounds(8);
		expectNested(k);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("B renames g/n and nests g/t in it while A renames g/t: one folder moved by uuid, never file by file", async () => {
		const k = await nested();
		await k.act("users", async () => {
			await k.user("B").rename("g/n", "g/N");
			await k.user("B").rename("g/t", "g/N/t");
			await k.user("A").rename("g/t", "g/z");
		});
		await k.wait(10_000);
		const t = folderOf(k, "t");
		await k.cycle("B");
		await k.rounds(8);
		expectNested(k);
		expect(folderOf(k, "t")).toBe(t);
		expect(await settled(k)).toEqual([]);
	}, 120_000);
});

describe("folder moves held across plans", () => {
	async function synced(files: readonly string[]): Promise<Kit> {
		const k = new Kit({
			devices: [
				{ name: "A", profile: { platform: "linux" } },
				{ name: "B", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
			],
		});
		for (const p of files) k.dev("A").vault.seed(p, text(p), k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		for (const p of files) expect(k.dev("B").vault.text(p), p).toBe(text(p));
		return k;
	}

	const folderOf = (k: Kit, name: string): string => {
		const f = k.world.server.allFolders().find((x) => x.plainName === name && x.status === "EXISTS");
		if (!f) throw new Error(`no folder ${name}`);
		return f.uuid;
	};

	/** Exactly `want` and `folders` on the server and on every device, with their contents. */
	function expectTree(k: Kit, want: readonly string[], folders: readonly string[]): void {
		expect([...k.remote().keys()].sort()).toEqual(want);
		expect([...k.remoteFolders()].sort()).toEqual(folders);
		for (const d of k.devices) {
			expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(want);
			expect([...d.vault.folders()].filter((p) => !/^\.(obsidx|trash)(\/|$)/.test(p)).sort(), d.name).toEqual(
				folders,
			);
			for (const p of want) expect(d.vault.text(p), `${d.name} ${p}`).toBe(text(p));
		}
	}

	it("A renames g/t/s to g/t/r while the web app renames g/t: one folder r, moved by uuid", async () => {
		// The g/t/s row is skipped under the g/t move and its vault rename event was dropped with the plan: the
		// replan saw g/u/s gone and g/u/r new, so r was created and filled file by file and s removed.
		const k = await synced(["g/t/s/a.md", "g/t/s/b.md", "g/x.md"]);
		const s = folderOf(k, "s");
		k.world.server.admin.renameFolder(folderOf(k, "t"), "u");
		await k.act("user", () => k.user("A").rename("g/t/s", "g/t/r"));
		await k.wait(10_000);
		await k.cycle("A");
		await k.rounds(6);
		expectTree(k, ["g/u/r/a.md", "g/u/r/b.md", "g/x.md"], ["g", "g/u", "g/u/r"]);
		expect(folderOf(k, "r")).toBe(s);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("A renames g/t to g/v then g/v/s to g/v/r while the web app renames g/t: A follows u, r keeps s's uuid", async () => {
		// A's g/v → g/u move follows the server's name (base path g/t): the held event g/v/s → g/v/r was only
		// rewritten through the base path, so it matched no row and r was created and filled file by file.
		const k = await synced(["g/t/s/a.md", "g/t/s/b.md", "g/x.md"]);
		const s = folderOf(k, "s");
		k.world.server.admin.renameFolder(folderOf(k, "t"), "u");
		await k.act("user", async () => {
			await k.user("A").rename("g/t", "g/v");
			await k.user("A").rename("g/v/s", "g/v/r");
		});
		await k.wait(10_000);
		await k.cycle("A");
		await k.rounds(6);
		expectTree(k, ["g/u/r/a.md", "g/u/r/b.md", "g/x.md"], ["g", "g/u", "g/u/r"]);
		expect(folderOf(k, "r")).toBe(s);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("A moves a into b and renames b/a/s to b/a/r while the web app moves b into a: r keeps s's uuid", async () => {
		// The move back of a (base path a, from b/a) left the held event b/a/s → b/a/r at its vault path.
		const k = await synced(["a/s/x.md", "b/y.md"]);
		const s = folderOf(k, "s");
		k.world.server.admin.moveFolder(folderOf(k, "b"), folderOf(k, "a"));
		await k.act("user", async () => {
			await k.user("A").rename("a", "b/a");
			await k.user("A").rename("b/a/s", "b/a/r");
		});
		await k.wait(10_000);
		await k.cycle("A");
		await k.wait(120_000);
		await k.rounds(6);
		expectTree(k, ["a/b/y.md", "a/r/x.md"], ["a", "a/b", "a/r"]);
		expect(folderOf(k, "r")).toBe(s);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("A moves a into b while the web app moves b into a: the server wins, never a wait without end", async () => {
		// Each move waited for the other's chain, plan after plan: a/x.md and b/y.md never synced again.
		const k = await synced(["a/x.md", "b/y.md"]);
		const a = folderOf(k, "a");
		const b = folderOf(k, "b");
		k.world.server.admin.moveFolder(b, a);
		await k.act("user", () => k.user("A").rename("a", "b/a"));
		await k.wait(10_000);
		await k.cycle("A");
		await k.wait(120_000);
		await k.rounds(6);
		expectTree(k, ["a/b/y.md", "a/x.md"], ["a", "a/b"]);
		expect(folderOf(k, "a")).toBe(a);
		expect(folderOf(k, "b")).toBe(b);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	const fileOf = (k: Kit, name: string): string | undefined =>
		k.world.server.allFiles().find((f) => f.plainName === name && f.status === "EXISTS")?.uuid;
	/** Files retired to the archive (`~e~`, `~d~`): none when every file kept its uuid. */
	const archived = (k: Kit): string[] =>
		k.world.server
			.allFiles()
			.filter((f) => f.plainName.includes("~"))
			.map((f) => f.plainName);
	/** One cycle of A; the paths it reports as `folder-move-blocked`. */
	const blockedOn = async (k: Kit): Promise<string[]> =>
		((await k.cycle("A"))?.notices ?? [])
			.filter((n) => n.reason === "folder-move-blocked")
			.map((n) => n.path)
			.sort();

	it("A moves a into b and writes a file a while the web app moves b into a: no move back, reported", async () => {
		// The server wins past a cycle of plans, but a's place holds A's new file: the move back cannot run.
		const k = await synced(["a/x.md", "b/y.md"]);
		const a = folderOf(k, "a");
		const b = folderOf(k, "b");
		const x = fileOf(k, "x");
		k.world.server.admin.moveFolder(b, a);
		await k.act("user", async () => {
			await k.user("A").rename("a", "b/a");
			await k.user("A").write("a", text("a.txt"));
		});
		await k.wait(10_000);
		// Two cycles of plans wait, then both moves stop asking for replans and are reported.
		expect(await blockedOn(k)).toEqual([]);
		expect(await blockedOn(k)).toEqual([]);
		expect(await blockedOn(k)).toEqual(["b", "b/a"]);
		await k.wait(120_000);
		expect(await blockedOn(k)).toEqual(["b", "b/a"]);
		// Nothing moved, sent, retired or lost meanwhile: A keeps its tree, the server and B the other one.
		await k.rounds(2, ["B"]);
		const vault = k.dev("A").vault;
		expect([...vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort()).toEqual([
			"a",
			"b/a/x.md",
			"b/y.md",
		]);
		expect([...k.remote().keys()].sort()).toEqual(["a/b/y.md", "a/x.md"]);
		expect(archived(k)).toEqual([]);
		// The place free again (the user renames the file), the server wins: a goes back, b follows into it.
		await k.act("user", () => k.user("A").rename("a", "a.txt"));
		await k.wait(10_000);
		await k.rounds(6);
		expectTree(k, ["a.txt", "a/b/y.md", "a/x.md"], ["a", "a/b"]);
		expect(folderOf(k, "a")).toBe(a);
		expect(folderOf(k, "b")).toBe(b);
		expect(fileOf(k, "x")).toBe(x);
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("A moves a into b and creates a new a while the web app moves b into a: past a cycle of plans the old rule, nothing retired", async () => {
		// Both moves wait (a's event proves the new a is a new folder, v3.31), then the server would win but its
		// place for a holds the new folder: the old rule ends the cycle, the folder at a's row path is a, b follows
		// the server into it, taking b/a along. Before v3.26, a/x.md, moved here into b/a, was read as deleted:
		// retired `~d~`, deleted on B, sent again as a new file.
		const k = await synced(["a/x.md", "b/y.md"]);
		const a = folderOf(k, "a");
		const b = folderOf(k, "b");
		const x = fileOf(k, "x");
		k.world.server.admin.moveFolder(b, a);
		await k.act("user", async () => {
			await k.user("A").rename("a", "b/a");
			await k.user("A").create("a/n.md", text("a/n.md"));
		});
		await k.wait(10_000);
		await k.cycle("A");
		await k.wait(120_000);
		await k.rounds(6);
		expectTree(k, ["a/b/a/x.md", "a/b/y.md", "a/n.md"], ["a", "a/b", "a/b/a"]);
		expect(folderOf(k, "a")).toBe(a);
		expect(folderOf(k, "b")).toBe(b);
		expect(fileOf(k, "x")).toBe(x);
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	/** Uuid of the EXISTS folder at `path` under the root. */
	const folderAt = (k: Kit, path: string): string | undefined =>
		[...k.world.server.folderPaths(k.rootUuid() ?? "")].find(([, p]) => p === path)?.[0];

	it.each([
		["A (Linux)", "A", "a"],
		["B (Android, case-insensitive)", "B", "a"],
		["B (Android, case-insensitive), the new folder named A", "B", "A"],
	] as const)(
		"%s: a moved into b, a new folder at its place: a moves by uuid, the new folder is new (v3.31)",
		async (_, dev, name) => {
			// The old rule: a folder at its row's path is that folder. The event a → b/a was dropped, the new folder
			// took a's uuid and b/a became a new folder, its files moved there one by one.
			const k = await synced(["a/x.md", "b/y.md"]);
			const a = folderOf(k, "a");
			const x = fileOf(k, "x");
			await k.act("user", async () => {
				await k.user(dev).rename("a", "b/a");
				await k.user(dev).create(`${name}/n.md`, text(`${name}/n.md`));
			});
			await k.wait(10_000);
			await k.rounds(6);
			expectTree(k, [`${name}/n.md`, "b/a/x.md", "b/y.md"], [name, "b", "b/a"].sort());
			expect(folderAt(k, "b/a")).toBe(a);
			expect(folderAt(k, name)).not.toBe(a);
			expect(fileOf(k, "x")).toBe(x);
			expect(archived(k)).toEqual([]);
			expect(await settled(k)).toEqual([]);
		},
		120_000,
	);

	it.each([
		["a new a again", true],
		["no new a", false],
	] as const)(
		"A renames a to c, creates a new a, renames it to d (%s): a goes to c by uuid, d is new",
		async (_, again) => {
			// The last event from a used to win: a's folder went to d with n.md, x.md moved one by one into a new c.
			const k = await synced(["a/x.md", "b/y.md"]);
			const a = folderOf(k, "a");
			const x = fileOf(k, "x");
			await k.act("user", async () => {
				await k.user("A").rename("a", "c");
				await k.user("A").create("a/n.md", text("a/n.md"));
				await k.user("A").rename("a", "d");
				if (again) await k.user("A").create("a/m.md", text("a/m.md"));
			});
			await k.wait(10_000);
			await k.rounds(8);
			const files = ["b/y.md", "c/x.md", "d/n.md", ...(again ? ["a/m.md"] : [])].sort();
			expectTree(k, files, [...(again ? ["a"] : []), "b", "c", "d"]);
			expect(folderAt(k, "c")).toBe(a);
			expect(folderAt(k, "d")).not.toBe(a);
			expect(fileOf(k, "x")).toBe(x);
			expect(archived(k)).toEqual([]);
			expect(await settled(k)).toEqual([]);
		},
		120_000,
	);

	it("A renames a to c and creates a new a while the web app moves a into b: a follows the server by uuid, the new a is new", async () => {
		// Both renamed: the server's name wins, c goes to b/a; the new a is created as a new folder.
		const k = await synced(["a/x.md", "b/y.md"]);
		const a = folderOf(k, "a");
		const x = fileOf(k, "x");
		k.world.server.admin.moveFolder(a, folderOf(k, "b"));
		await k.act("user", async () => {
			await k.user("A").rename("a", "c");
			await k.user("A").create("a/n.md", text("a/n.md"));
		});
		await k.wait(10_000);
		await k.rounds(6);
		expectTree(k, ["a/n.md", "b/a/x.md", "b/y.md"], ["a", "b", "b/a"]);
		expect(folderAt(k, "b/a")).toBe(a);
		expect(folderAt(k, "a")).not.toBe(a);
		expect(fileOf(k, "x")).toBe(x);
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("A moves a into b while its follow of a/s is stuck and the web app moves b into a: bounded, then the server wins", async () => {
		// The web app renames a/s to a/t; A's local rename of a/s fails with an IO error and the folder stays
		// unreadable: the move stays started, under a. A then moves a into b and the web app b into a. Neither
		// a's rename nor its move back can run while that op holds a: b's move is bounded and reported.
		const k = await synced(["a/s/m.md", "a/x.md", "b/y.md"]);
		const a = folderOf(k, "a");
		const b = folderOf(k, "b");
		const s = folderOf(k, "s");
		const x = fileOf(k, "x");
		k.world.server.admin.renameFolder(s, "t");
		const vault = k.dev("A").vault;
		let broken = false;
		const eio = (path: string): boolean => broken && path === "a/s";
		const rename = vault.rename.bind(vault);
		const stat = vault.stat.bind(vault);
		const exists = vault.exists.bind(vault);
		const faults = [
			vi.spyOn(vault, "rename").mockImplementation(async (from, to) => {
				if (from !== "a/s") return rename(from, to);
				broken = true;
				throw new FsError("EIO", from);
			}),
			vi
				.spyOn(vault, "stat")
				.mockImplementation(async (path) =>
					eio(path) ? Promise.reject(new FsError("EIO", path)) : stat(path),
				),
			vi
				.spyOn(vault, "exists")
				.mockImplementation(async (path, cs) =>
					eio(path) ? Promise.reject(new FsError("EIO", path)) : exists(path, cs),
				),
		];
		await k.wait(10_000);
		await k.cycle("A");
		expect(broken).toBe(true);
		k.world.server.admin.moveFolder(b, a);
		await k.act("user", () => k.user("A").rename("a", "b/a"));
		await k.wait(10_000);
		expect(await blockedOn(k)).toEqual([]);
		expect(await blockedOn(k)).toEqual([]);
		expect(await blockedOn(k)).toEqual(["b"]);
		// Nothing moved file by file, sent, retired or lost meanwhile.
		expect([...vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort()).toEqual([
			"b/a/s/m.md",
			"b/a/x.md",
			"b/y.md",
		]);
		expect([...k.remote().keys()].sort()).toEqual(["a/b/y.md", "a/t/m.md", "a/x.md"]);
		expect(archived(k)).toEqual([]);
		// The folder readable again: the stuck op settles, the crossed moves resolve, the server's places winning.
		for (const f of faults) f.mockRestore();
		await k.wait(10_000);
		await k.cycle("A");
		await k.wait(120_000);
		await k.rounds(6);
		expectTree(k, ["a/b/y.md", "a/t/m.md", "a/x.md"], ["a", "a/b", "a/t"]);
		expect(folderOf(k, "a")).toBe(a);
		expect(folderOf(k, "b")).toBe(b);
		expect(folderOf(k, "t")).toBe(s);
		expect(fileOf(k, "x")).toBe(x);
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("A moves a/x.md out to b while the web app renames a to c: x keeps its uuid, nothing retired", async () => {
		// The new path b/x.md was not held with the event: sent as a new file, then the old row under c read as
		// deleted and retired `~d~`.
		const k = await synced(["a/x.md", "b/y.md"]);
		const x = fileOf(k, "x");
		k.world.server.admin.renameFolder(folderOf(k, "a"), "c");
		await k.act("user", () => k.user("A").rename("a/x.md", "b/x.md"));
		await k.wait(10_000);
		await k.cycle("A");
		await k.rounds(6);
		expectTree(k, ["b/x.md", "b/y.md"], ["b", "c"]);
		expect(fileOf(k, "x")).toBe(x);
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);
	/**
	 * Seed 564887473's shape: g/d moved by the web app to the root as a.md, beside the file a.md (a homonym,
	 * suspended everywhere), then g deleted here on both devices: their row of g/d/e.md stays, never decided
	 * while the homonym lasts. Then the web app renames k to g.
	 */
	async function homonymUnderTarget(files: readonly string[]): Promise<Kit> {
		const k = await synced(["a.md", "g/d/e.md", ...files]);
		const s = k.world.server;
		const root = k.rootUuid() ?? "";
		const d = [...s.folderPaths(root)].find(([, p]) => p === "g/d")?.[0] ?? "";
		s.admin.moveFolder(d, root);
		s.admin.renameFolder(d, "a.md");
		await k.rounds(3);
		await k.act("user", async () => {
			await k.user("A").delete("g");
			await k.user("B").delete("g");
		});
		await k.wait(10_000);
		await k.rounds(3);
		for (const dev of k.devices)
			expect(
				k.base(dev).map(([p]) => p),
				dev.name,
			).toContain("g/d/e.md");
		expect([...k.remote().keys()].sort()).toEqual(["a.md", "a.md/e.md", ...files].sort());
		s.admin.renameFolder(folderOf(k, "k"), "g");
		await k.wait(10_000);
		return k;
	}
	/** Every device's vault outside `.obsidx/`. */
	const files = (k: Kit, name: string): string[] =>
		[...k.dev(name).vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort();

	it("the web app renames k to g over a suspended stale row elsewhere in g: k follows at once (seed 564887473)", async () => {
		// g/d/e.md is no key k's rows take: never waited on (it held k for good, folder-move-blocked).
		const k = await homonymUnderTarget(["k/x.md"]);
		const g = folderOf(k, "g");
		const x = fileOf(k, "x");
		expect(await blockedOn(k)).toEqual([]);
		expect(files(k, "A")).toEqual(["a.md", "g/x.md"]);
		await k.rounds(3);
		for (const dev of k.devices) {
			expect(files(k, dev.name), dev.name).toEqual(["a.md", "g/x.md"]);
			expect(
				[...dev.vault.folders()].filter((p) => !/^\.(obsidx|trash)(\/|$)/.test(p)),
				dev.name,
			).toEqual(["g"]);
		}
		expect(folderOf(k, "g")).toBe(g);
		expect(fileOf(k, "x")).toBe(x);
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("the web app renames k to g over a suspended stale row on the key k/d/e.md takes: past the bound, k follows", async () => {
		// A true collision on a row no plan decides while the homonym lasts: the move waits its bound, then goes
		// through as in 0.1.9 instead of keeping k apart for good. The moved row takes the key; the stale file
		// comes back once the homonym is resolved (its deletion here lost with its row): nothing lost.
		const k = await homonymUnderTarget(["k/d/e.md"]);
		expect(await blockedOn(k)).toEqual([]);
		expect(files(k, "A")).toEqual(["a.md", "k/d/e.md"]);
		await k.rounds(6);
		for (const dev of k.devices) {
			expect(files(k, dev.name), dev.name).toEqual(["a.md", "g/d/e.md"]);
			expect(dev.vault.text("g/d/e.md"), dev.name).toBe(text("k/d/e.md"));
		}
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
		k.world.server.admin.renameFolder(folderOf(k, "a.md"), "r");
		await k.rounds(6);
		expect([...k.remote().keys()].sort()).toEqual(["a.md", "g/d/e.md", "r/e.md"]);
		for (const dev of k.devices) {
			expect(files(k, dev.name), dev.name).toEqual(["a.md", "g/d/e.md", "r/e.md"]);
			expect(dev.vault.text("r/e.md"), dev.name).toBe(text("g/d/e.md"));
		}
		expect(await settled(k)).toEqual([]);
	}, 120_000);

	it("the web app renames k to G over a suspended stale g/d/e.md: the phone waits, never two rows on one key", async () => {
		// Past the bound, the phone moved G/d/e.md beside the stale g/d/e.md on one folded key. That row's file
		// lives on at r/e.md once the homonym is resolved: never forgotten, both suspended for good, B's edit of
		// G/d/e.md never sent. Only a row at the very path the subtree takes is moved onto; a case variant waits.
		const k = await homonymUnderTarget(["k/d/e.md"]);
		k.world.server.admin.renameFolder(folderOf(k, "g"), "G");
		await k.wait(10_000);
		for (let i = 0; i < 12; i++) await blockedOn(k);
		await k.rounds(6);
		await k.act("user", () => k.user("B").write("G/d/e.md", "edited by B\n"));
		await k.wait(10_000);
		await k.rounds(6);
		k.world.server.admin.renameFolder(folderOf(k, "a.md"), "r");
		await k.rounds(6);
		await k.wait(300_000);
		await k.rounds(10);
		for (const dev of k.devices) {
			expect(
				k.base(dev).map(([p]) => p),
				dev.name,
			).toEqual(["G/d/e.md", "a.md", "r/e.md"]);
			expect(dev.vault.text("G/d/e.md"), dev.name).toBe("edited by B\n");
		}
		expect(((await k.cycle("B"))?.notices ?? []).map((n) => n.reason)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 120_000);
});

describe("folder moves waiting without end", () => {
	it("a move stuck in B's journal holds the target of a move B follows: replans stop after two cycles, reported", async () => {
		// The web app renames p to r and moves x into it. B's rename of p fails with a local IO error and the
		// folder stays unreadable: the move stays started, cycle after cycle. x's target r/x lies under it: x
		// waited plan after plan, four plans and a confirmation cycle every minute, silently, forever.
		const k = new Kit({
			devices: [
				{ name: "A", profile: { platform: "linux" } },
				{ name: "B", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
			],
		});
		for (const p of ["p/m.md", "x/n.md"]) k.dev("A").vault.seed(p, text(p), k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(k.dev("B").vault.text("x/n.md")).toBe(text("x/n.md"));
		const s = k.world.server;
		const folder = (name: string): string => {
			const f = s.allFolders().find((f) => f.plainName === name && f.status === "EXISTS");
			if (!f) throw new Error(`no folder ${name}`);
			return f.uuid;
		};
		const p = folder("p");
		const x = folder("x");
		s.admin.renameFolder(p, "r");
		s.admin.moveFolder(x, p);
		await k.wait(10_000);
		await k.rounds(3, ["A"]);
		expect([...k.remote().keys()].sort()).toEqual(["r/m.md", "r/x/n.md"]);
		const vault = k.dev("B").vault;
		let broken = false;
		const eio = (path: string): boolean => broken && path === "p";
		const rename = vault.rename.bind(vault);
		const stat = vault.stat.bind(vault);
		const exists = vault.exists.bind(vault);
		const faults = [
			vi.spyOn(vault, "rename").mockImplementation(async (from, to) => {
				if (from !== "p") return rename(from, to);
				broken = true;
				throw new FsError("EIO", from);
			}),
			vi
				.spyOn(vault, "stat")
				.mockImplementation(async (path) =>
					eio(path) ? Promise.reject(new FsError("EIO", path)) : stat(path),
				),
			vi
				.spyOn(vault, "exists")
				.mockImplementation(async (path, cs) =>
					eio(path) ? Promise.reject(new FsError("EIO", path)) : exists(path, cs),
				),
		];
		// One scan of the vault root per plan.
		const list = vi.spyOn(vault, "list");
		const cycle = async (): Promise<{ plans: number; blocked: boolean }> => {
			list.mockClear();
			const r = await k.cycle("B");
			return {
				plans: list.mock.calls.filter(([path]) => path === "").length,
				blocked: (r?.notices ?? []).some((n) => n.path === "x" && n.reason === "folder-move-blocked"),
			};
		};
		// Two cycles of plans wait for the stuck move, then x stops asking for replans and is reported.
		expect(await cycle()).toEqual({ plans: 4, blocked: false });
		expect(await cycle()).toEqual({ plans: 4, blocked: false });
		expect(await cycle()).toEqual({ plans: 1, blocked: true });
		await k.wait(120_000);
		expect(await cycle()).toEqual({ plans: 1, blocked: true });
		// Nothing moved file by file, nothing lost or duplicated: B keeps x where it was, the server unchanged.
		expect(vault.text("x/n.md")).toBe(text("x/n.md"));
		expect(vault.text("r/x/n.md")).toBeUndefined();
		expect([...k.remote().keys()].sort()).toEqual(["r/m.md", "r/x/n.md"]);
		// The folder readable again: B recovers p's move and follows both folders, by uuid.
		for (const f of faults) f.mockRestore();
		list.mockRestore();
		await k.wait(10_000);
		await k.rounds(6);
		expect([...vault.files().keys()].filter((f) => !f.startsWith(".obsidx/")).sort()).toEqual([
			"r/m.md",
			"r/x/n.md",
		]);
		expect([...vault.folders()].filter((f) => !/^\.(obsidx|trash)(\/|$)/.test(f)).sort()).toEqual(["r", "r/x"]);
		expect(folder("x")).toBe(x);
		expect([...k.remote().keys()].sort()).toEqual(["r/m.md", "r/x/n.md"]);
	}, 120_000);
});

describe('a stale row on the folded target of a followed folder move (seed 320173965, §2 "Casse")', () => {
	it("the phone forgets the stale row before it moves the folder: never two base rows on one folded key", async () => {
		// The phone deletes D while the web app trashes D and renames N to d. Followed at once, the move re-keyed
		// N/e.md to d/e.md beside the stale D/e.md: two base rows on one folded key until staleVariants.
		const k = new Kit({
			devices: [
				{ name: "A", profile: { platform: "linux" } },
				{ name: "B", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
			],
		});
		for (const p of ["N/e.md", "D/e.md"]) k.dev("A").vault.seed(p, text(p), k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(k.dev("B").vault.text("D/e.md")).toBe(text("D/e.md"));
		const s = k.world.server;
		const folder = (name: string): string => {
			const f = s.allFolders().find((f) => f.plainName === name && f.status === "EXISTS");
			if (!f) throw new Error(`no folder ${name}`);
			return f.uuid;
		};
		const n = folder("N");
		// B's committed base rows, checked at each listing of its vault (every scan, so every plan).
		const doubled = new Set<string>();
		const vault = k.dev("B").vault;
		const list = vault.list.bind(vault);
		const spy = vi.spyOn(vault, "list").mockImplementation((path) => {
			const keys = k.base(k.dev("B")).map(([p]) => p.toLowerCase());
			for (const key of keys.filter((key, i) => keys.indexOf(key) !== i)) doubled.add(key);
			return list(path);
		});
		await k.act("user", () => k.user("B").delete("D"));
		s.admin.trash([{ uuid: folder("D"), type: "folder" }]);
		s.admin.renameFolder(n, "d");
		await k.wait(10_000);
		await k.cycle("B");
		spy.mockRestore();
		expect([...doubled]).toEqual([]);
		expect(k.base(k.dev("B")).map(([p]) => p)).toEqual(["d/e.md"]);
		expect(k.dev("B").vault.text("d/e.md")).toBe(text("N/e.md"));
		await k.rounds(4);
		expect([...k.remote().keys()]).toEqual(["d/e.md"]);
		for (const d of k.devices) {
			expect(
				[...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")),
				d.name,
			).toEqual(["d/e.md"]);
			expect(d.vault.text("d/e.md"), d.name).toBe(text("N/e.md"));
		}
		expect(folder("d")).toBe(n);
		expect(await settled(k)).toEqual([]);
	}, 120_000);
});

describe("a synced file becomes a folder of its own name (dense seed 881185620)", () => {
	it.each([
		["", "a plain rename"],
		["i.md", "a file i.md beside it (homonym, suspended)"],
	])(
		"web app renames D to i.md, creates a new D and moves the old one into it (root file %j: %s)",
		async (rootFile) => {
			// Every synced file of D now lives under D/i.md/, a folder named like the synced file D/i.md: the file
			// moves into the folder that takes its own name, through a temporary, then its sibling follows. The
			// moves used to fail and stay started on every cycle (I6), the files never reaching D/i.md/.
			const files = ["D/i.md", "D/e.md", ...(rootFile ? [rootFile] : [])];
			const k = new Kit({
				devices: [
					{ name: "A", profile: { platform: "linux" } },
					{ name: "B", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
				],
			});
			for (const p of files) k.dev("A").vault.seed(p, text(p), k.world.sched.now - 60_000);
			k.startAll();
			await k.rounds(3);
			const s = k.world.server;
			const root = k.rootUuid();
			const old = s.allFolders().find((f) => f.plainName === "D" && f.status === "EXISTS");
			if (!root || !old) throw new Error("not synced");
			s.admin.renameFolder(old.uuid, "i.md");
			s.admin.moveFolder(old.uuid, s.admin.mkdir(root, "D").uuid);
			await k.rounds(5);
			const want = ["D/i.md/e.md", "D/i.md/i.md", ...(rootFile ? [rootFile] : [])].sort();
			expect([...k.remote().keys()].sort()).toEqual(want);
			for (const d of k.devices) {
				expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(
					want,
				);
				for (const p of want) expect(d.vault.text(p), `${d.name} ${p}`).toBe(text(p));
				expect(
					k.journal(d).filter((o) => o.phase === "started"),
					d.name,
				).toEqual([]);
			}
			expect(await settled(k)).toEqual([]);
		},
		120_000,
	);
});

describe("folder move sent within the lag window after another device trashed it (V15)", () => {
	it("the move restores the folder from the trash: it converges everywhere, nothing lost or duplicated", async () => {
		const k = new Kit({
			// The lag window is simulated below by A's stale reads of `d` only; every other read is fresh.
			server: { maxLagMs: 2000 },
			devices: [
				{ name: "A", profile: { platform: "linux" } },
				{ name: "B", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
			],
		});
		const { server } = k.world;
		vi.spyOn(server, "viewTime").mockImplementation(() => k.world.sched.now);
		for (const p of [...FILES, "g/y.md"]) k.dev("A").vault.seed(p, text(p), k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		const d = server.allFolders().find((f) => f.plainName === "d" && f.status === "EXISTS");
		if (!d) throw new Error("no folder d");
		await k.act("users", async () => {
			await k.user("B").delete("d");
			await k.user("A").rename("d", "g/d");
		});
		await k.wait(10_000);
		// A planned the move of `d`; as it reads `d` back, B's whole cycle runs (it retires the files and
		// trashes the emptied `d`), and A's reads of `d` keep showing it in place (a lagging replica).
		const a = remoteOf(k, "A");
		const getFolder = a.getFolder.bind(a);
		let trashed = false;
		let trashedFirst = false;
		a.getFolder = async (uuid) => {
			if (uuid !== d.uuid) return getFolder(uuid);
			if (!trashed) {
				trashed = true;
				await cycleInside(k, "B", "A");
				trashedFirst = server.folderNow(d.uuid)?.status === "TRASHED";
			}
			return { ...d };
		};
		await k.cycle("A");
		a.getFolder = getFolder;
		expect(trashed).toBe(true);
		expect(trashedFirst).toBe(true);
		expect(server.trashedFolderMoves).toBe(1);
		expect(server.folderNow(d.uuid)?.status).toBe("EXISTS");
		await k.rounds(5);
		// The rename wins for `d`: its files, already retired by B, come back from the archive into the restored
		// folder. Its subfolder `s`, which B had emptied and trashed on its own, stays in the trash (the move
		// restores the moved folder only): `4.md` stays in the archive, recoverable, and leaves A too.
		const want = ["g/d/1.md", "g/d/2.md", "g/d/3.md", "g/y.md", "x.md"];
		expect([...k.remote().keys()].sort()).toEqual(want);
		expect([...k.remoteFolders()].sort()).toEqual(["g", "g/d"]);
		for (const dev of k.devices) {
			expect([...dev.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), dev.name).toEqual(
				want,
			);
			for (const p of want) expect(dev.vault.text(p), `${dev.name} ${p}`).toBe(text(p));
		}
		expect(server.trashedFolderMoves).toBe(1);
		expect(await settled(k)).toEqual([]);
	}, 120_000);
});

describe('a folder rename the server refuses (409, §2 "Dossiers")', () => {
	/** Every remote file of the vault by path, with its uuid. */
	const uuids = (k: Kit): Map<string, string> => {
		const root = k.rootUuid() ?? "";
		return new Map([...k.world.server.tree(root)].map(([p, f]) => [p, f.uuid]));
	};
	const archived = (k: Kit): string[] => [...uuids(k).keys()].filter((p) => p.startsWith(".obsidx/archive/"));

	describe.each([
		["A", "e"],
		["A", "D2"],
		["B", "e"],
		["B", "D2"],
	] as const)("%s renames d to %s, every folder move refused", (renamer, to) => {
		it("the files move one by one by uuid, the emptied folders go, the other device follows", async () => {
			const k = await pair(15_000);
			const before = uuids(k);
			const conn = remoteOf(k, renamer);
			let calls = 0;
			const refuse = (): Promise<never> => {
				calls++;
				return Promise.reject(new NameConflictError(new InternxtHttpError("rename", 409, "{}", undefined)));
			};
			conn.renameFolder = refuse;
			conn.moveFolder = refuse;
			await k.act("rename", () => k.user(renamer).rename("d", to));
			await k.wait(10_000);
			await k.cycle(renamer);
			expect(calls).toBe(1);
			await k.rounds(4);
			expect(calls).toBe(1);
			expectRenamed(k, to);
			const after = uuids(k);
			for (const [p, uuid] of before)
				expect(after.get(p.startsWith("d/") ? `${to}/${p.slice(2)}` : p), p).toBe(uuid);
			expect(archived(k)).toEqual([]);
			expect(await settled(k)).toEqual([]);
		}, 60_000);
	});

	it("refused because a folder of that name appeared meanwhile: the files join it by uuid, nothing retired", async () => {
		const k = await pair(15_000);
		const before = uuids(k);
		const s = k.world.server;
		const root = k.rootUuid() ?? "";
		const a = remoteOf(k, "A");
		const renameFolder = a.renameFolder?.bind(a);
		if (!renameFolder) throw new Error("no renameFolder");
		let calls = 0;
		a.renameFolder = (uuid, name) => {
			// Created by the web app after A's last read: the server refuses the rename (V13), A has not seen it.
			if (calls++ === 0) s.admin.upload(s.admin.mkdir(root, "e").uuid, "w.md", new TextEncoder().encode("w\n"));
			return renameFolder(uuid, name);
		};
		await k.act("rename", () => k.user("A").rename("d", "e"));
		await k.wait(10_000);
		await k.cycle("A");
		expect(calls).toBe(1);
		await k.rounds(4);
		expect(calls).toBe(1);
		const want = [...FILES.map((p) => (p.startsWith("d/") ? `e/${p.slice(2)}` : p)), "e/w.md"].sort();
		expect([...k.remote().keys()].sort()).toEqual(want);
		expect([...k.remoteFolders()].sort()).toEqual(["e", "e/s"]);
		for (const d of k.devices)
			expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(want);
		const after = uuids(k);
		for (const [p, uuid] of before) expect(after.get(p.startsWith("d/") ? `e/${p.slice(2)}` : p), p).toBe(uuid);
		expect(archived(k)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	}, 60_000);

	it("a file B edited before the refused rename follows with B's edit: one file, the old folder gone", async () => {
		const k = await pair(15_000);
		await k.act("user", () => k.user("B").write("d/1.md", "edited by B\n"));
		await k.wait(10_000);
		await k.cycle("B");
		const edited = k.remote().get("d/1.md");
		expect(edited).not.toBe(k.remote().get("d/2.md"));
		const a = remoteOf(k, "A");
		let calls = 0;
		const refuse = (): Promise<never> => {
			calls++;
			return Promise.reject(new NameConflictError(new InternxtHttpError("rename", 409, "{}", undefined)));
		};
		a.renameFolder = refuse;
		a.moveFolder = refuse;
		await k.act("rename", () => k.user("A").rename("d", "e"));
		await k.wait(10_000);
		await k.cycle("A");
		expect(calls).toBe(1);
		await k.rounds(4);
		const want = FILES.map((p) => (p.startsWith("d/") ? `e/${p.slice(2)}` : p)).sort();
		expect([...k.remote().keys()].sort()).toEqual(want);
		expect(k.remote().get("e/1.md")).toBe(edited);
		expect([...k.remoteFolders()].sort()).toEqual(["e", "e/s"]);
		for (const d of k.devices) {
			expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(want);
			expect(d.vault.text("e/1.md"), d.name).toBe("edited by B\n");
		}
		expect(await settled(k)).toEqual([]);
	}, 60_000);
	/** B deletes d/1.md and syncs; then A, not having seen it, renames d to e, refused; A may edit 1.md first. */
	async function deletedThenRefused(edit: boolean): Promise<Kit> {
		const k = await pair(15_000);
		await k.act("user", () => k.user("B").delete("d/1.md"));
		await k.wait(10_000);
		await k.cycle("B");
		expect(k.remote().has("d/1.md")).toBe(false);
		const a = remoteOf(k, "A");
		let calls = 0;
		const refuse = (): Promise<never> => {
			calls++;
			return Promise.reject(new NameConflictError(new InternxtHttpError("rename", 409, "{}", undefined)));
		};
		a.renameFolder = refuse;
		a.moveFolder = refuse;
		await k.act("rename", async () => {
			if (edit) await k.user("A").write("d/1.md", "edited by A\n");
			await k.user("A").rename("d", "e");
		});
		await k.wait(10_000);
		await k.cycle("A");
		expect(calls).toBe(1);
		await k.rounds(4);
		expect(calls).toBe(1);
		return k;
	}

	it("a file B deleted before the refused rename stays deleted: A's unchanged copy follows the deletion", async () => {
		const k = await deletedThenRefused(false);
		// A's deletion waits for its proof, the old folder goes after it, then B's empty d for its own proof.
		await k.rounds(4);
		const want = FILES.filter((p) => p !== "d/1.md")
			.map((p) => (p.startsWith("d/") ? `e/${p.slice(2)}` : p))
			.sort();
		expect([...k.remote().keys()].sort()).toEqual(want);
		expect([...k.remoteFolders()].sort()).toEqual(["e", "e/s"]);
		for (const d of k.devices)
			expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(want);
		expect(await settled(k)).toEqual([]);
	}, 60_000);

	it("a file B deleted that A edited before the refused rename: A's edit is kept under e", async () => {
		const k = await deletedThenRefused(true);
		const want = FILES.map((p) => (p.startsWith("d/") ? `e/${p.slice(2)}` : p)).sort();
		expect([...k.remote().keys()].sort()).toEqual(want);
		expect([...k.remoteFolders()].sort()).toEqual(["e", "e/s"]);
		for (const d of k.devices) {
			expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(want);
			expect(d.vault.text("e/1.md"), d.name).toBe("edited by A\n");
		}
		expect(await settled(k)).toEqual([]);
	}, 60_000);
});
