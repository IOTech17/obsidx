/**
 * ObsidianEditorHost over the obsidian mock: compare-and-write through
 * vault.process, view flushing, keystroke tracking across renames, trashing
 * through fileManager and vault events (files, folder renames) from layout-ready on.
 */
import { describe, expect, it } from "vitest";

import { ObsidianEditorHost } from "../src/plugin/editor-host";
import { FsError } from "../src/plugin/vault-fs";
import type { VaultEvent } from "../src/sync/types";
import { App, Component, type VaultOptions } from "./mocks/obsidian";

function setup(opts: VaultOptions = {}) {
	const clock = { t: 100 };
	const app = new App("vault", { now: () => clock.t, ...opts });
	const disk = app.vault.adapter;
	disk.seed("n.md", "one");
	disk.seed("d/m.md", "two");
	disk.seed(".obsidx/vault-id", "id");
	app.vault.load();
	const plugin = new Component();
	const registered = { count: 0 };
	const host = new ObsidianEditorHost(
		app as never,
		(ref) => {
			registered.count++;
			plugin.registerEvent(ref as never);
		},
		() => clock.t,
	);
	const file = (p: string) => app.vault.getFileByPath(p)!;
	return { app, disk, plugin, host, clock, file, registered };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(FsError);
		return (e as FsError).code;
	}
	throw new Error("expected a rejection");
}

describe("ObsidianEditorHost", () => {
	it("isIndexed follows the vault index (files only, no hidden paths)", () => {
		const { host } = setup();
		expect(host.isIndexed("n.md")).toBe(true);
		expect(host.isIndexed("d/m.md")).toBe(true);
		expect(host.isIndexed("d")).toBe(false);
		expect(host.isIndexed(".obsidx/vault-id")).toBe(false);
		expect(host.isIndexed("missing.md")).toBe(false);
	});

	it("flushes every dirty view on the path and only those", async () => {
		const { app, disk, host, file } = setup();
		const v1 = app.workspace.openText(file("n.md"));
		const v2 = app.workspace.openText(file("n.md"));
		const other = app.workspace.openText(file("d/m.md"));
		app.workspace.type(v1, "typed");
		app.workspace.type(other, "elsewhere");
		await host.flushOpenViews("n.md");
		expect(disk.text("n.md")).toBe("typed");
		expect(v1.saves + v2.saves).toBe(2);
		expect(other.saves).toBe(0);
		expect(disk.text("d/m.md")).toBe("two");
	});

	it("maps a failing save", async () => {
		const { app, disk, host, file } = setup({ mobileErrors: true });
		app.workspace.type(app.workspace.openText(file("n.md")), "typed");
		disk.failNext.set("writeBinary", "EACCES");
		expect(await codeOf(host.flushOpenViews("n.md"))).toBe("EACCES");
	});

	it("returns the in-memory data of the open views", () => {
		const { app, host, file } = setup();
		expect(host.openViewData("n.md")).toEqual([]);
		const v = app.workspace.openText(file("n.md"));
		app.workspace.openText(file("n.md"));
		app.workspace.type(v, "unsaved");
		expect(host.openViewData("n.md").sort()).toEqual(["one", "unsaved"]);
	});

	it("tracks keystrokes, follows renames and stops on unload", async () => {
		const { app, plugin, host, clock, file } = setup();
		expect(host.lastKeystroke("d/m.md")).toBeUndefined();
		clock.t = 500;
		app.workspace.type(app.workspace.openText(file("d/m.md")), "x");
		expect(host.lastKeystroke("d/m.md")).toBe(500);
		await app.vault.rename(file("d/m.md"), "d/k.md");
		expect(host.lastKeystroke("d/m.md")).toBeUndefined();
		expect(host.lastKeystroke("d/k.md")).toBe(500);
		await app.vault.rename(app.vault.getAbstractFileByPath("d")!, "e");
		expect(host.lastKeystroke("e/k.md")).toBe(500);
		plugin.unload();
		clock.t = 900;
		app.workspace.type(app.workspace.openText(file("n.md")), "y");
		expect(host.lastKeystroke("n.md")).toBeUndefined();
	});

	it("reads notes fresh from disk", async () => {
		const { disk, host } = setup();
		disk.entries.get("n.md")!.bytes = new TextEncoder().encode("changed");
		expect(await host.readNote("n.md")).toBe("changed");
		expect(await codeOf(host.readNote("missing.md"))).toBe("ENOENT");
		disk.failNext.set("readBinary", "EACCES");
		expect(await codeOf(host.readNote("n.md"))).toBe("EACCES");
	});

	it("uses device time by default and ignores editor changes without a file", () => {
		const app = new App();
		app.vault.adapter.seed("n.md", "one");
		app.vault.load();
		const host = new ObsidianEditorHost(app as never, () => undefined);
		const view = app.workspace.openText(app.vault.getFileByPath("n.md")!);
		const before = Date.now();
		app.workspace.type(view, "x");
		expect(host.lastKeystroke("n.md")).toBeGreaterThanOrEqual(before);
		app.workspace.trigger("editor-change", {}, { file: null });
		expect(host.lastKeystroke("n.md")).toBeGreaterThanOrEqual(before);
	});
});

describe("processNote", () => {
	it("writes when the content is the expected one, with the mtime, and refreshes clean views", async () => {
		const { app, disk, host, file } = setup();
		const view = app.workspace.openText(file("n.md"));
		expect(await host.processNote("n.md", "one", "merged", 7777)).toBe("written");
		expect(disk.text("n.md")).toBe("merged");
		expect(disk.entries.get("n.md")!.mtime).toBe(7777);
		expect(view.data).toBe("merged");
	});

	it("aborts and writes nothing when the content changed", async () => {
		const { disk, host } = setup();
		expect(await host.processNote("n.md", "stale", "next")).toBe("aborted");
		expect(disk.text("n.md")).toBe("one");
		expect(disk.calls.some((c) => c.startsWith("writeBinary"))).toBe(false);
	});

	it("maps write failures and a missing note", async () => {
		const { disk, host } = setup({ mobileErrors: true });
		disk.failNext.set("writeBinary", "ENOENT");
		expect(await codeOf(host.processNote("n.md", "one", "x"))).toBe("ENOENT");
		expect(await codeOf(host.processNote("gone.md", "", "x"))).toBe("ENOENT");
	});
});

describe("renameIndexed", () => {
	it("creates the missing parents through the vault and keeps the open view on the file", async () => {
		const { app, host, file } = setup();
		const view = app.workspace.openText(file("n.md"));
		await host.renameIndexed("n.md", "a/b/n.md");
		expect(app.vault.getFolderByPath("a/b")).not.toBeNull();
		expect(view.file?.path).toBe("a/b/n.md");
		expect(host.isIndexed("n.md")).toBe(false);
		await host.renameIndexed("a/b/n.md", "back.md");
		expect(host.isIndexed("back.md")).toBe(true);
	});

	it("does not recreate a parent made on disk but not indexed yet", async () => {
		const { disk, host } = setup({ watch: false });
		await disk.mkdir("x");
		await host.renameIndexed("n.md", "x/n.md");
		expect(disk.text("x/n.md")).toBe("one");
	});

	it("refuses an existing target and a missing source", async () => {
		const { host } = setup();
		expect(await codeOf(host.renameIndexed("n.md", "d/m.md"))).toBe("EEXIST");
		expect(await codeOf(host.renameIndexed("gone.md", "z.md"))).toBe("ENOENT");
	});
});

describe("trashFile", () => {
	it("closes the views and follows the user's trash setting", async () => {
		const { app, disk, host, file } = setup();
		app.workspace.openText(file("n.md"));
		await host.trashFile("n.md");
		expect(app.workspace.leaves).toHaveLength(0);
		expect(disk.systemTrashBin).toEqual(["n.md"]);
		app.fileManager.trashOption = "local";
		await host.trashFile("d/m.md");
		expect(disk.text(".trash/m.md")).toBe("two");
		expect(host.isIndexed("d/m.md")).toBe(false);
	});

	it("maps a missing path and a failing trash", async () => {
		const { disk, host } = setup({ mobileErrors: true, systemTrash: false });
		expect(await codeOf(host.trashFile("gone.md"))).toBe("ENOENT");
		disk.failNext.set("trashLocal", "EACCES");
		expect(await codeOf(host.trashFile("n.md"))).toBe("EACCES");
	});
});

describe("onVaultEvent", () => {
	it("reports file events from layout-ready on, folders excluded", async () => {
		const { app, host, file } = setup();
		const events: VaultEvent[] = [];
		const off = host.onVaultEvent((e) => events.push(e));
		await app.vault.create("early.md", "e");
		expect(events).toEqual([]);
		app.workspace.setLayoutReady();
		await app.vault.createFolder("f");
		await app.vault.create("f/new.md", "x");
		await app.vault.modify(file("n.md"), "two");
		await app.vault.rename(file("f/new.md"), "f/renamed.md");
		await app.vault.delete(file("early.md"));
		expect(events).toEqual([
			{ type: "create", path: "f/new.md" },
			{ type: "modify", path: "n.md" },
			{ type: "rename", path: "f/renamed.md", oldPath: "f/new.md" },
			{ type: "delete", path: "early.md" },
		]);
		off();
		await app.vault.create("late.md", "l");
		expect(events).toHaveLength(4);
		expect(app.vault.listenerCount("create")).toBe(0);
	});

	it("reports a folder rename with kind folder, then each descendant; folder creations and deletions are left to the scan", async () => {
		const { app, host } = setup();
		const events: VaultEvent[] = [];
		host.onVaultEvent((e) => events.push(e));
		app.workspace.setLayoutReady();
		await app.vault.createFolder("d/sub");
		await app.vault.createFolder("empty");
		await app.vault.rename(app.vault.getFolderByPath("d")!, "e");
		await app.vault.delete(app.vault.getFolderByPath("empty")!);
		expect(events).toEqual([
			{ type: "rename", path: "e", oldPath: "d", kind: "folder" },
			{ type: "rename", path: "e/m.md", oldPath: "d/m.md" },
			{ type: "rename", path: "e/sub", oldPath: "d/sub", kind: "folder" },
		]);
	});

	it("never subscribes when unsubscribed before layout-ready, and leaves nothing behind in the plugin", () => {
		const { app, host, registered } = setup();
		const own = registered.count;
		const off = host.onVaultEvent(() => undefined);
		off();
		app.workspace.setLayoutReady();
		expect(app.vault.listenerCount("delete")).toBe(0);
		// Every rebuild attaches again: the detach alone drops the refs, none pile up in the plugin.
		for (let i = 0; i < 3; i++) {
			const detach = host.onVaultEvent(() => undefined);
			expect(app.vault.listenerCount("delete")).toBe(1);
			detach();
			expect(app.vault.listenerCount("delete")).toBe(0);
		}
		expect(registered.count).toBe(own);
	});
});
