/**
 * ObsidianVaultFs over the obsidian mock's MemAdapter: error mapping (desktop
 * codes, mobile messages), never-overwrite renames in both V10 modes, mkdir,
 * mtime, trash fallback and the case probe.
 */
import { describe, expect, it } from "vitest";

import { FsError, ObsidianVaultFs, toFsError } from "../src/plugin/vault-fs";
import { classify } from "../src/sync/errors";
import { MemAdapter, type MemAdapterOptions } from "./mocks/obsidian";

function setup(opts: MemAdapterOptions = {}) {
	const adapter = new MemAdapter("vault", { now: () => 1000, ...opts });
	return { adapter, fs: new ObsidianVaultFs(adapter as never) };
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

describe("toFsError", () => {
	it("keeps a desktop error code and drops the raw message", () => {
		const e = toFsError(Object.assign(new Error("EACCES: /data/vault/a.md"), { code: "EACCES" }), "a.md");
		expect(e.code).toBe("EACCES");
		expect(e.message).toBe("EACCES: a.md");
		expect(classify(e)).toBe("local-io");
	});

	it("reads a code embedded in the message", () => {
		expect(toFsError(new Error("Error: ENOTDIR, not a directory"), "a").code).toBe("ENOTDIR");
	});

	it.each([
		["File does not exist.", "ENOENT"],
		["Directory not found", "ENOENT"],
		["No such file", "ENOENT"],
		["File already exists.", "EEXIST"],
		["Folder is not empty.", "ENOTEMPTY"],
		["Permission denied", "EACCES"],
		["Something odd", "EIO"],
	])("maps the mobile message %j to %s", (message, code) => {
		const e = toFsError(new Error(message), "p");
		expect(e.code).toBe(code);
		expect(classify(e)).toBe("local-io");
	});

	it("maps non-Error values to EIO and passes FsErrors through", () => {
		expect(toFsError("boom", "p").code).toBe("EIO");
		const fe = new FsError("ENOENT", "p");
		expect(toFsError(fe, "q")).toBe(fe);
		expect(toFsError(Object.assign(new Error("x"), { code: 42 }), "p").code).toBe("EIO");
	});
});

describe.each([false, true])("ObsidianVaultFs (mobile errors: %s)", (mobileErrors) => {
	it("lists base names, root included", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("a.md", "a");
		adapter.seed("d/b.png", "b");
		adapter.seed("d/e/c.md", "c");
		expect(await fs.list("")).toEqual({ files: ["a.md"], folders: ["d"] });
		expect(await fs.list("d")).toEqual({ files: ["b.png"], folders: ["e"] });
		expect(await codeOf(fs.list("missing"))).toBe("ENOENT");
	});

	it("stats files and folders, null when missing", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("d/a.md", "hello", 5000);
		expect(await fs.stat("d/a.md")).toEqual({ kind: "file", mtime: 5000, size: 5 });
		expect(await fs.stat("d")).toMatchObject({ kind: "folder", size: 0 });
		expect(await fs.stat("nope")).toBeNull();
		adapter.failNext.set("stat", "ENOENT");
		expect(await fs.stat("d/a.md")).toBeNull();
		adapter.failNext.set("stat", "EACCES");
		expect(await codeOf(fs.stat("d/a.md"))).toBe("EACCES");
	});

	it("reads bytes and maps a missing file to ENOENT", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("a.bin", new Uint8Array([1, 2, 3]));
		expect([...(await fs.read("a.bin"))]).toEqual([1, 2, 3]);
		expect(await codeOf(fs.read("b.bin"))).toBe("ENOENT");
	});

	it("writeNew creates the parents, honours mtime and writes only the view's bytes", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		const shared = new Uint8Array([9, 1, 2, 9]);
		await fs.writeNew("x/y/z.bin", shared.subarray(1, 3), 4242);
		expect([...adapter.entries.get("x/y/z.bin")!.bytes]).toEqual([1, 2]);
		expect(adapter.entries.get("x/y")?.kind).toBe("folder");
		expect((await fs.stat("x/y/z.bin"))?.mtime).toBe(4242);
		await fs.writeNew("now.md", new TextEncoder().encode("n"));
		expect((await fs.stat("now.md"))?.mtime).toBe(1000);
	});

	it("writeNew refuses an existing path", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("a.md", "old");
		expect(await codeOf(fs.writeNew("a.md", new Uint8Array([1])))).toBe("EEXIST");
		expect(adapter.text("a.md")).toBe("old");
	});

	it("mkdir creates each missing ancestor", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("a/keep.md", "");
		await fs.mkdir("a/b/c");
		expect(adapter.calls.filter((c) => c.startsWith("mkdir"))).toEqual(["mkdir a/b", "mkdir a/b/c"]);
		expect(await fs.exists("a/b/c")).toBe(true);
		adapter.seed("f", "file");
		expect(await codeOf(fs.mkdir("f/g"))).toBe("EEXIST");
	});

	it("mkdir is idempotent on a folder and refuses a path held by a file", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("a/keep.md", "");
		await fs.mkdir("a");
		expect(adapter.calls.filter((c) => c.startsWith("mkdir"))).toEqual([]);
		expect(await codeOf(fs.mkdir("a/keep.md"))).toBe("EEXIST");
		expect(adapter.text("a/keep.md")).toBe("");
	});

	it("rmdir removes an empty folder only, without asking the adapter when it holds anything", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("d/e/a.md", "a");
		await fs.mkdir("empty");
		await fs.rmdir("empty");
		expect(await fs.exists("empty")).toBe(false);
		adapter.calls.length = 0;
		expect(await codeOf(fs.rmdir("d"))).toBe("ENOTEMPTY");
		expect(await codeOf(fs.rmdir("d/e"))).toBe("ENOTEMPTY");
		expect(adapter.calls.filter((c) => c.startsWith("rmdir"))).toEqual([]);
		expect(adapter.text("d/e/a.md")).toBe("a");
		expect(await codeOf(fs.rmdir("d/e/a.md"))).toBe("ENOENT");
		expect(await codeOf(fs.rmdir("gone"))).toBe("ENOENT");
	});

	it("removes files and empty folders only", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.seed("d/a.md", "a");
		expect(await codeOf(fs.remove("d"))).toBe("ENOTEMPTY");
		await fs.remove("d/a.md");
		await fs.remove("d");
		expect(adapter.entries.size).toBe(0);
		expect(await codeOf(fs.remove("d"))).toBe("ENOENT");
	});

	it("maps a failed exists to an FsError", async () => {
		const { adapter, fs } = setup({ mobileErrors });
		adapter.failNext.set("exists", "EACCES");
		expect(await codeOf(fs.exists("a"))).toBe("EACCES");
	});
});

describe.each([false, true])("rename never overwrites (adapter overwrites: %s)", (renameOverwrites) => {
	it("refuses an existing target and leaves both files", async () => {
		const { adapter, fs } = setup({ renameOverwrites });
		adapter.seed("a.md", "a");
		adapter.seed("b.md", "b");
		expect(await codeOf(fs.rename("a.md", "b.md"))).toBe("EEXIST");
		expect(adapter.text("a.md")).toBe("a");
		expect(adapter.text("b.md")).toBe("b");
		expect(adapter.calls.some((c) => c.startsWith("rename"))).toBe(false);
	});

	it("refuses a target that only differs by case on a case-insensitive disk", async () => {
		const { adapter, fs } = setup({ renameOverwrites, caseSensitive: false });
		adapter.seed("a.md", "a");
		adapter.seed("B.md", "b");
		expect(await codeOf(fs.rename("a.md", "b.md"))).toBe("EEXIST");
	});

	it("moves to a free name and lets a case-only rename through", async () => {
		const { adapter, fs } = setup({ renameOverwrites, caseSensitive: false });
		adapter.seed("d/a.md", "a");
		await fs.rename("d/a.md", "d/c.md");
		expect(adapter.text("d/c.md")).toBe("a");
		await fs.rename("d/c.md", "d/C.md");
		expect([...adapter.entries.keys()]).toContain("d/C.md");
	});

	it("maps a missing source", async () => {
		const { fs } = setup({ renameOverwrites, mobileErrors: true });
		expect(await codeOf(fs.rename("nope.md", "x.md"))).toBe("ENOENT");
	});
});

describe("trash", () => {
	it("uses the system trash when it accepts", async () => {
		const { adapter, fs } = setup();
		adapter.seed("a.png", "a");
		await fs.trash("a.png");
		expect(adapter.systemTrashBin).toEqual(["a.png"]);
		expect(await fs.exists("a.png")).toBe(false);
	});

	it("falls back to the vault's .trash", async () => {
		const { adapter, fs } = setup({ systemTrash: false });
		adapter.seed("d/a.png", "a");
		await fs.trash("d/a.png");
		expect(adapter.text(".trash/a.png")).toBe("a");
		expect(await fs.exists("d/a.png")).toBe(false);
	});

	it("fails with ENOENT on a missing path", async () => {
		const { fs } = setup();
		expect(await codeOf(fs.trash("gone.png"))).toBe("ENOENT");
	});
});

describe("probeCaseSensitive", () => {
	it.each([true, false])("reports the disk's case rule (%s) and cleans up", async (caseSensitive) => {
		const { adapter, fs } = setup({ caseSensitive });
		adapter.seed(".obsidx/case-probe", "stale");
		expect(await fs.probeCaseSensitive()).toBe(caseSensitive);
		expect([...adapter.entries.keys()]).toEqual([".obsidx"]);
	});

	it("creates .obsidx when missing", async () => {
		const { adapter, fs } = setup();
		expect(await fs.probeCaseSensitive()).toBe(true);
		expect(adapter.entries.get(".obsidx")?.kind).toBe("folder");
	});
});
