/** FakeVault: platform behaviours of §10 and the simulated editor. */

import { describe, expect, it } from "vitest";

import type { VaultEvent } from "../../src/sync/types";
import { BridgeGuard } from "./bridge";
import { FakeVault, type FakeVaultOptions, FsError } from "./fake-vault";
import { checkNoLoss } from "./invariants";
import { sha256hex, VersionLedger } from "./ledger";
import { Rng } from "./rng";
import { type ActorRef, ManualSched } from "./scheduler";

const b = (s: string) => new TextEncoder().encode(s);
const flush = () => new Promise<void>((r) => setImmediate(r));

function setup(opts: FakeVaultOptions = {}, rng = new Rng(1)) {
	const sched = new ManualSched();
	const ledger = new VersionLedger();
	const app = sched.actor("app");
	let ui: ActorRef | null = sched.actor("ui");
	const vault = new FakeVault("A", sched, rng, () => sched.now, { engine: () => app, ui: () => ui }, ledger, opts);
	const user = vault.user(sched.actor("user"));
	const events: VaultEvent[] = [];
	vault.onVaultEvent((e) => events.push(e));
	const closeApp = () => {
		if (ui) sched.crash(ui);
		ui = null;
	};
	const lost = () => checkNoLoss(ledger, vault.recoverableShas());
	return { sched, vault, user, ledger, events, app, closeApp, lost };
}

describe("case sensitivity", () => {
	it("case-insensitive disk: folded lookups, exact names in list, overwrite keeps the disk name", async () => {
		const { vault } = setup({ caseSensitive: false });
		await vault.mkdir("Notes");
		await vault.writeNew("notes/A.md", b("1"));
		expect(await vault.exists("NOTES/a.md")).toBe(true);
		expect(await vault.exists("notes/A.md", true)).toBe(false);
		expect(await vault.exists("Notes/A.md", true)).toBe(true);
		expect(await vault.list("notes")).toEqual({ files: ["A.md"], folders: [] });
		await vault.writeNew("Notes/a.md", b("2"));
		expect([...vault.files().keys()]).toEqual(["Notes/A.md"]);
		expect(vault.text("notes/a.md")).toBe("2");
		expect(await vault.probeCaseSensitive()).toBe(false);
	});

	it("case-sensitive disk keeps A.md and a.md apart; the probe says so", async () => {
		const { vault } = setup();
		await vault.writeNew("A.md", b("1"));
		await vault.writeNew("a.md", b("2"));
		expect([...vault.files().keys()].sort()).toEqual(["A.md", "a.md"]);
		expect(await vault.probeCaseSensitive()).toBe(true);
		expect(vault.files().has(".obsidx/case-probe")).toBe(false);
	});

	it("case-only rename works on an insensitive disk (fs and vault.rename)", async () => {
		const { vault } = setup({ caseSensitive: false });
		await vault.writeNew("a.md", b("1"));
		await vault.rename("a.md", "A.md");
		expect([...vault.files().keys()]).toEqual(["A.md"]);
		await vault.renameIndexed("A.md", "a.md");
		expect([...vault.files().keys()]).toEqual(["a.md"]);
		await vault.writeNew("b.md", b("2"));
		await expect(vault.renameIndexed("b.md", "A.md")).rejects.toMatchObject({ code: "EEXIST" });
	});
});

it("windowsNames rejects names Windows cannot store", async () => {
	const { vault } = setup({ windowsNames: true });
	for (const bad of ["a:b.md", "q?.md", "trail.", "trail ", "CON.md", "dir|x/a.md"])
		await expect(vault.writeNew(bad, b("x"))).rejects.toMatchObject({ code: "EINVAL" });
	await expect(vault.writeNew("fine (1).md", b("x"))).resolves.toBeUndefined();
});

describe("rename onto an existing file (V10)", () => {
	it("overwrites in POSIX mode, fails in the other mode", async () => {
		const posix = setup();
		await posix.vault.writeNew("tmp", b("new"));
		await posix.vault.writeNew("p.md", b("old"));
		await posix.vault.rename("tmp", "p.md");
		expect(posix.vault.text("p.md")).toBe("new");
		const strict = setup({ renameOverwrites: false });
		await strict.vault.writeNew("tmp", b("new"));
		await strict.vault.writeNew("p.md", b("old"));
		await expect(strict.vault.rename("tmp", "p.md")).rejects.toMatchObject({ code: "EEXIST" });
	});

	it("excuses (§0 source 3) a file recreated after the engine checked the target, not a blind overwrite", async () => {
		const t = setup();
		await t.vault.writeNew("tmp", b("downloaded"));
		expect(await t.vault.exists("p.md")).toBe(false);
		await t.user.write("p.md", "typed in the window");
		await t.vault.rename("tmp", "p.md");
		expect(t.lost()).toEqual([]);

		const blind = setup();
		await blind.user.write("p.md", "never seen by the engine");
		await blind.vault.writeNew("tmp", b("downloaded"));
		await blind.vault.rename("tmp", "p.md");
		expect(blind.lost()).toHaveLength(1);
	});
});

it("mtime modes: exact, requested ignored, 2 s granularity; touchAll resets", async () => {
	const exact = setup();
	exact.sched.now = 1_000_000_000_500;
	await exact.vault.writeNew("a", b("1"), 1_600_000_001_234);
	expect((await exact.vault.stat("a"))?.mtime).toBe(1_600_000_001_234);
	const ignore = setup({ mtime: "ignore-requested" });
	await ignore.vault.writeNew("a", b("1"), 1_600_000_001_234);
	expect((await ignore.vault.stat("a"))?.mtime).toBe(ignore.sched.now);
	const coarse = setup({ mtime: "coarse-2s" });
	await coarse.vault.writeNew("a", b("1"), 1_600_000_001_234);
	expect((await coarse.vault.stat("a"))?.mtime).toBe(1_600_000_000_000);
	await exact.user.touchAll(42);
	expect((await exact.vault.stat("a"))?.mtime).toBe(42);
});

it("writes are not atomic: a crash between the two halves leaves a truncated file", async () => {
	const { sched, vault, app } = setup();
	sched.onPoint = (actor, label) => {
		if (label.endsWith("fs:writeNew:rest")) sched.crash(actor);
	};
	void vault.writeNew("x.bin", b("0123456789"));
	await flush();
	expect(vault.text("x.bin")).toBe("01234");
	expect(sched.isAlive(app)).toBe(false);
});

describe("simulated editor", () => {
	it("autosaves 2 s after the last keystroke; flushOpenViews saves at once", async () => {
		const { sched, vault, user } = setup();
		vault.seed("n.md", "v0");
		await user.edit("n.md", "v1");
		expect(vault.lastKeystroke("n.md")).toBe(sched.now);
		await sched.advance(1000);
		await user.edit("n.md", "v2");
		await sched.advance(1999);
		expect(vault.text("n.md")).toBe("v0");
		await sched.advance(1);
		expect(vault.text("n.md")).toBe("v2");
		await user.edit("n.md", "v3");
		await vault.flushOpenViews("n.md");
		expect(vault.text("n.md")).toBe("v3");
	});

	it("desktop: a clean view follows the engine's write; mobile: the stale buffer later overwrites it", async () => {
		const desk = setup();
		desk.vault.seed("n.md", "base");
		await desk.user.open("n.md");
		expect(await desk.vault.processNote("n.md", "base", "theirs")).toBe("written");
		expect(desk.vault.openViewData("n.md")).toEqual(["theirs"]);

		const mob = setup({ mobile: true });
		mob.vault.seed("n.md", "base");
		await mob.user.open("n.md");
		await mob.vault.processNote("n.md", "base", "theirs");
		expect(mob.vault.openViewData("n.md")).toEqual(["base"]);
		await mob.user.edit("n.md", "base+typed");
		await mob.sched.advance(2000);
		expect(mob.vault.text("n.md")).toBe("base+typed");
	});

	it("processNote is a compare-and-write", async () => {
		const { vault } = setup();
		vault.seed("n.md", "mine");
		expect(await vault.processNote("n.md", "base", "theirs")).toBe("aborted");
		expect(vault.text("n.md")).toBe("mine");
	});

	it("trashFile closes the views without saving and follows the deleted-files setting", async () => {
		for (const mode of ["system", "local", "permanent"] as const) {
			const { vault, user } = setup({ trashMode: mode });
			vault.seed("n.md", "saved");
			await user.edit("n.md", "unsaved");
			await vault.trashFile("n.md");
			expect(vault.openViewData("n.md")).toEqual([]);
			expect(vault.text("n.md")).toBeUndefined();
			expect(vault.systemTrashBin.map((t) => t.path)).toEqual(mode === "system" ? ["n.md"] : []);
			expect(vault.text(".trash/n.md")).toBe(mode === "local" ? "saved" : undefined);
		}
	});

	it("permanent trash: a keystroke saved after the engine's last read is excused (§0 source 3), unread content is not", async () => {
		const t = setup({ trashMode: "permanent" });
		t.vault.seed("n.md", "base");
		expect(await t.vault.readNote("n.md")).toBe("base");
		await t.user.edit("n.md", "base+late");
		await t.vault.flushOpenViews("n.md");
		await t.vault.trashFile("n.md");
		// "base" was superseded by the user's own save; "base+late" died in the window.
		expect(t.lost()).toEqual([]);
		const late = t.ledger.all().find((r) => r.sha === sha256hex(b("base+late")));
		expect(t.ledger.isExcused(late?.id)).toBe(true);

		const blind = setup({ trashMode: "permanent" });
		blind.vault.seed("n.md", "never read");
		await blind.vault.trashFile("n.md");
		expect(blind.lost()).toHaveLength(1);
	});

	it("editing needs the app open", async () => {
		const { user, closeApp } = setup();
		closeApp();
		await expect(user.edit("n.md", "x")).rejects.toThrow(/app is closed/);
	});
});

describe("vault events", () => {
	it("are delivered on the UI actor, for indexed paths only", async () => {
		const { vault, user, events } = setup();
		await user.create("n.md", "x");
		await vault.mkdir(".obsidian");
		await vault.writeNew(".obsidian/app.json", b("{}"));
		await flush();
		expect(events).toEqual([{ type: "create", path: "n.md" }]);
		await vault.renameIndexed("n.md", "m.md");
		await flush();
		expect(events[1]).toEqual({ type: "rename", path: "m.md", oldPath: "n.md" });
	});

	it("a folder rename reports the folder (kind folder) then every descendant; empty folders survive it", async () => {
		const { vault, user, events } = setup();
		await user.create("d/n.md", "x");
		await user.mkdir("d/empty");
		await flush();
		events.length = 0;
		await user.rename("d", "e");
		await flush();
		expect(events).toEqual([
			{ type: "rename", path: "e", oldPath: "d", kind: "folder" },
			{ type: "rename", path: "e/empty", oldPath: "d/empty", kind: "folder" },
			{ type: "rename", path: "e/n.md", oldPath: "d/n.md" },
		]);
		expect(vault.folders().sort()).toEqual(["e", "e/empty"]);
		expect(await vault.list("e/empty")).toEqual({ files: [], folders: [] });
		events.length = 0;
		await vault.rename("e", "f");
		await flush();
		expect(events.map((e) => (e.type === "rename" ? `${e.oldPath}>${e.path}` : e.type))).toEqual([
			"e>f",
			"e/empty>f/empty",
			"e/n.md>f/n.md",
		]);
	});

	it("rmdir refuses a folder that holds anything, mkdir keeps an empty folder", async () => {
		const { vault, user } = setup();
		await user.create("d/n.md", "x");
		await vault.mkdir("d/empty/deeper");
		await expect(vault.rmdir("d")).rejects.toMatchObject({ code: "ENOTEMPTY" });
		await expect(vault.rmdir("d/empty")).rejects.toMatchObject({ code: "ENOTEMPTY" });
		await vault.rmdir("d/empty/deeper");
		expect(await vault.list("d/empty")).toEqual({ files: [], folders: [] });
		await vault.rmdir("d/empty");
		expect(vault.folders()).toEqual(["d"]);
	});

	it("are lost while the app is closed, dropped at dropEventRate, and adapter writes are silent on mobile", async () => {
		const closed = setup();
		closed.closeApp();
		await closed.user.write("ext.md", "edited while closed");
		await flush();
		expect(closed.events).toEqual([]);
		expect(closed.vault.text("ext.md")).toBe("edited while closed");

		const lossy = setup({ dropEventRate: 1 });
		await lossy.user.create("n.md", "x");
		await flush();
		expect(lossy.events).toEqual([]);
		expect(lossy.vault.stats.droppedEvents).toBe(1);

		const mob = setup({ mobile: true });
		await mob.vault.writeNew("a.md", b("x"));
		await mob.vault.processNote("a.md", "x", "y");
		await flush();
		expect(mob.events).toEqual([{ type: "modify", path: "a.md" }]);
	});
});

describe("ledger bookkeeping", () => {
	it("a user overwrite retires the old content; an engine overwrite of seen content does not", async () => {
		const t = setup();
		await t.user.write("n.md", "v1");
		await t.user.write("n.md", "v2");
		expect(t.lost()).toEqual([]);
		await t.vault.read("n.md");
		await t.vault.processNote("n.md", "v2", "v3");
		expect(t.lost()).toHaveLength(1);
	});

	it("errors look like Node fs errors", async () => {
		const { vault } = setup();
		const e = await vault.read("missing").catch((x: unknown) => x);
		expect(e).toBeInstanceOf(FsError);
		expect((e as FsError).code).toBe("ENOENT");
		await expect(vault.writeNew("no/parent.md", b("x"))).rejects.toMatchObject({ code: "ENOENT" });
	});
});

describe("chunked IO (readRange, append)", () => {
	const MiB = 1024 * 1024;

	it("readRange returns the slice, append extends the file", async () => {
		const { vault } = setup();
		await vault.writeNew("f.bin", b("0123"));
		await vault.append("f.bin", b("45"));
		await vault.append("f.bin", b("6789"), 77);
		expect(vault.text("f.bin")).toBe("0123456789");
		expect(vault.mtimeOf("f.bin")).toBe(77);
		expect(vault.sizeOf("f.bin")).toBe(10);
		expect(new TextDecoder().decode(await vault.readRange("f.bin", 3, 4))).toBe("3456");
		expect(new TextDecoder().decode(await vault.readRange("f.bin", 8, 4))).toBe("89");
	});

	it("without the capabilities both throw ENOTSUP and change nothing", async () => {
		const { vault } = setup({ readRange: false, appendBinary: false });
		await vault.writeNew("f.bin", b("0123"));
		await expect(vault.readRange("f.bin", 0, 2)).rejects.toMatchObject({ code: "ENOTSUP" });
		await expect(vault.append("f.bin", b("4"))).rejects.toMatchObject({ code: "ENOTSUP" });
		expect(vault.text("f.bin")).toBe("0123");
	});

	it("the bridge guard fails a chunked call above the chunk size, even for a small file so far", async () => {
		const { vault } = setup();
		const guard = new BridgeGuard("A");
		vault.bridge = guard;
		await vault.writeNew("f.bin", new Uint8Array(1));
		await vault.append("f.bin", new Uint8Array(5 * MiB));
		await expect(vault.append("f.bin", new Uint8Array(5 * MiB + 1))).rejects.toThrow(/fs:append of 5242881 bytes/);
		await expect(vault.readRange("f.bin", 0, 5 * MiB + 1)).rejects.toThrow(/fs:readRange/);
		expect(guard.violations).toHaveLength(2);
		// A whole read of a file up to the 20 MiB cap is fine.
		await expect(vault.read("f.bin")).resolves.toHaveLength(5 * MiB + 1);
	});
});
