/**
 * File and folder of the same name (docs/SYNC_DESIGN.md §2 "Fichier et dossier homonymes", V13): the server
 * lets a folder take the exact name of a sibling file, which no disk can hold. Seen from a Linux desktop (case
 * sensitive), a Mac and an Android phone (case insensitive, mobile limits): both entries are ignored and
 * reported, nothing is renamed, retired, trashed or deleted on either side, the folder's subtree is suspended
 * (never read as deleted), and once the user renames or trashes one of them in the web app every device
 * converges. Real engine, FakeInternxt, FakeVault.
 */
import { describe, expect, it } from "vitest";

import type { Violations } from "./sim/invariants";
import { Kit } from "./sim/scenario-kit";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Linux desktop L, Mac M, Android phone P, synced on `files` (seeded on L). */
async function trio(files: Record<string, string>): Promise<Kit> {
	const k = new Kit({
		devices: [
			{ name: "L", profile: { platform: "linux" } },
			{ name: "M", vault: { caseSensitive: false }, profile: { platform: "macos" } },
			{ name: "P", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
		],
	});
	for (const [p, text] of Object.entries(files)) k.dev("L").vault.seed(p, text, k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(3);
	expect([...k.remote().keys()].sort()).toEqual(Object.keys(files).sort());
	return k;
}

function root(k: Kit): string {
	const r = k.rootUuid();
	if (!r) throw new Error("no root");
	return r;
}

function folderUuid(k: Kit, name: string): string {
	const f = k.world.server.allFolders().find((x) => x.plainName === name && x.status === "EXISTS");
	if (!f) throw new Error(`no folder ${name}`);
	return f.uuid;
}

function fileUuid(k: Kit, plainName: string): string {
	const f = k.world.server.allFiles().find((x) => x.plainName === plainName && x.status === "EXISTS");
	if (!f) throw new Error(`no file ${plainName}`);
	return f.uuid;
}

/** User files of a device's disk, sorted. */
const files = (k: Kit, name: string): string[] =>
	[...k.dev(name).vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort();

/** User folders of a device's disk, sorted. */
const folders = (k: Kit, name: string): string[] =>
	[...k.dev(name).vault.folders()].filter((p) => !/^\.(obsidx|trash|obsidian)(\/|$)/.test(p)).sort();

/** Engine writes to the server since event `mark`. */
const engineWrites = (k: Kit, mark: number): string[] =>
	k.world.server.events
		.slice(mark)
		.filter((e) => e.engine)
		.map((e) => `${e.actor}:${e.op} ${e.name}`);

/** Paths a device reported as a file↔folder collision in its last cycle. */
const reported = (k: Kit, name: string): string[] => {
	const { reports } = k.handle(name);
	const notices = reports[reports.length - 1]?.notices ?? [];
	return [...new Set(notices.filter((n) => n.reason === "file-folder-collision").map((n) => n.path))].sort();
};

/** No loss, convergence outside the suspended paths, no residue, then two idle cycles without a write. */
async function settled(k: Kit): Promise<Violations> {
	return [...k.baseline(), ...(await k.idempotence())];
}

const DEVICES = ["L", "M", "P"] as const;

describe('file and folder homonyms (V13, §2 "Fichier et dossier homonymes")', () => {
	it("homonym created in the web app: neither is downloaded anywhere, both reported, then the folder renamed converges", async () => {
		const k = await trio({ "keep.md": "k\n" });
		const s = k.world.server;
		const mark = s.events.length;
		s.admin.upload(root(k), "X.md", enc("file X\n"));
		const dir = s.admin.mkdir(root(k), "X.md");
		s.admin.upload(dir.uuid, "in.md", enc("in\n"));
		await k.rounds(4);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["keep.md"]);
			expect(folders(k, d), d).toEqual([]);
			expect(reported(k, d), d).toEqual(["X.md", "X.md/in.md"]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);

		s.admin.renameFolder(dir.uuid, "Y");
		await k.rounds(3);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["X.md", "Y/in.md", "keep.md"]);
			expect(k.dev(d).vault.text("X.md"), d).toBe("file X\n");
			expect(reported(k, d), d).toEqual([]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	});

	it("synced file, a folder renamed onto its name (the V13 probe): the file stays, edits wait, the file renamed converges", async () => {
		const k = await trio({ "keep.md": "k\n", "X.md": "file X\n" });
		const s = k.world.server;
		const mark = s.events.length;
		const u = s.admin.mkdir(root(k), "U");
		s.admin.upload(u.uuid, "in.md", enc("in\n"));
		await k.rounds(2);
		expect(files(k, "P")).toContain("U/in.md");
		s.admin.renameFolder(u.uuid, "X.md");
		await k.act("edit", () => k.user("L").write("X.md", "file X edited on L\n"));
		await k.wait(10_000);
		await k.rounds(4);
		for (const d of DEVICES) {
			// The file is kept as it is, the folder (and its old local copy U) left alone: nothing deleted here.
			expect(files(k, d), d).toEqual(["U/in.md", "X.md", "keep.md"]);
			expect(reported(k, d), d).toContain("X.md");
		}
		expect(k.dev("L").vault.text("X.md")).toBe("file X edited on L\n");
		expect(k.dev("M").vault.text("X.md")).toBe("file X\n");
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);

		// The user renames the file in the web app: the edit follows the rename, the folder arrives, no copy.
		s.admin.rename(fileUuid(k, "X"), "Z.md");
		await k.rounds(5);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["X.md/in.md", "Z.md", "keep.md"]);
			expect(k.dev(d).vault.text("Z.md"), d).toBe("file X edited on L\n");
		}
		// Only L's edit, sent as a new version of Z.md (the previous one archived): no conflict copy.
		const writes = engineWrites(k, mark);
		expect(writes.filter((w) => !w.includes(".obsidx-tmp-") && !/~e~|createFolder/.test(w))).toEqual([
			"L:rename Z.md",
		]);
		expect(await settled(k)).toEqual([]);
	});

	it("synced folder with content, a file uploaded with its name: nothing renamed, the subtree kept, the file trashed converges", async () => {
		const k = await trio({ "keep.md": "k\n", "X.md/in.md": "in\n", "X.md/sub/deep.md": "deep\n" });
		const s = k.world.server;
		const mark = s.events.length;
		const f = s.admin.upload(root(k), "X.md", enc("file X\n"));
		await k.rounds(2);
		// Edits and a deletion under the suspended folder wait; nothing is read as deleted.
		await k.act("users", async () => {
			await k.user("M").write("X.md/in.md", "in edited on M\n");
			await k.user("P").delete("X.md/sub/deep.md");
		});
		await k.wait(10_000);
		await k.rounds(3);
		for (const d of DEVICES) expect(reported(k, d), d).toContain("X.md");
		expect(files(k, "L")).toEqual(["X.md/in.md", "X.md/sub/deep.md", "keep.md"]);
		expect(files(k, "P")).toEqual(["X.md/in.md", "keep.md"]);
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);

		s.admin.trash([{ uuid: f.uuid, type: "file" }]);
		await k.rounds(5);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["X.md/in.md", "keep.md"]);
			expect(k.dev(d).vault.text("X.md/in.md"), d).toBe("in edited on M\n");
			expect(folders(k, d), d).toEqual(["X.md", "X.md/sub"]);
		}
		expect(await settled(k)).toEqual([]);
	});

	it("case-fold variant: file x.md and folder X.md sync on Linux, are suspended on the Mac and the phone, then converge", async () => {
		const k = await trio({ "keep.md": "k\n", "x.md": "file x\n" });
		const s = k.world.server;
		const mark = s.events.length;
		const dir = s.admin.mkdir(root(k), "X.md");
		s.admin.upload(dir.uuid, "in.md", enc("in\n"));
		await k.rounds(4);
		expect(files(k, "L")).toEqual(["X.md/in.md", "keep.md", "x.md"]);
		expect(reported(k, "L")).toEqual([]);
		for (const d of ["M", "P"]) {
			expect(files(k, d), d).toEqual(["keep.md", "x.md"]);
			expect(k.dev(d).vault.text("x.md"), d).toBe("file x\n");
			expect(reported(k, d), d).toEqual(["X.md", "X.md/in.md", "x.md"]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);

		s.admin.renameFolder(folderUuid(k, "X.md"), "Y");
		await k.rounds(4);
		for (const d of DEVICES) expect(files(k, d), d).toEqual(["Y/in.md", "keep.md", "x.md"]);
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	});

	it("a synced folder renamed in the web app onto a file's name stays where it is here, with its files, until renamed again", async () => {
		const k = await trio({ "keep.md": "k\n", "N.md": "file N\n", "g/h.md": "h\n" });
		const s = k.world.server;
		const mark = s.events.length;
		s.admin.renameFolder(folderUuid(k, "g"), "N.md");
		await k.rounds(4);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["N.md", "g/h.md", "keep.md"]);
			expect(folders(k, d), d).toEqual(["g"]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);

		s.admin.renameFolder(folderUuid(k, "N.md"), "t");
		await k.rounds(4);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["N.md", "keep.md", "t/h.md"]);
			expect(folders(k, d), d).toEqual(["t"]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	});

	it("a folder renamed onto a file's name before its row was stored stays here, emptied, until trashed (seed 541664586)", async () => {
		// L sends D/i.md: the folder D is known here only through that file's row (implied, stored next cycle).
		// The web app renames D onto c.md before that, then L deletes D/i.md: the deletion waits (suspended), the
		// empty D stays here. Its implied row used to stay unstored, so D read as extra (I2), and once the user
		// trashed the folder in the web app, the row went with the file's and L created D again as a new folder.
		const k = await trio({ "keep.md": "k\n", "c.md": "file c\n" });
		const s = k.world.server;
		await k.act("user", () => k.user("L").write("D/i.md", "i\n"));
		await k.wait(10_000);
		await k.cycle("L");
		const dir = folderUuid(k, "D");
		const mark = s.events.length;
		s.admin.renameFolder(dir, "c.md");
		await k.act("user", () => k.user("L").delete("D/i.md"));
		await k.wait(10_000);
		await k.rounds(4);
		expect(folders(k, "L")).toEqual(["D"]);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["c.md", "keep.md"]);
			expect(reported(k, d), d).toContain("c.md");
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);

		s.admin.trash([{ uuid: dir, type: "folder" }]);
		await k.wait(60_000);
		await k.rounds(6);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["c.md", "keep.md"]);
			expect(folders(k, d), d).toEqual([]);
			expect(reported(k, d), d).toEqual([]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	});

	it("synced file, a folder renamed onto its name, the file trashed in the web app: archived here, no copy, the folder arrives", async () => {
		const k = await trio({ "keep.md": "k\n", "X.md": "file X\n" });
		const s = k.world.server;
		const mark = s.events.length;
		const u = s.admin.mkdir(root(k), "U");
		s.admin.upload(u.uuid, "in.md", enc("in\n"));
		await k.rounds(2);
		s.admin.renameFolder(u.uuid, "X.md");
		await k.rounds(3);
		for (const d of DEVICES) expect(reported(k, d), d).toContain("X.md");
		expect(engineWrites(k, mark)).toEqual([]);

		// The user's trash is honoured: the unedited file is archived on every device, never sent back.
		s.admin.trash([{ uuid: fileUuid(k, "X"), type: "file" }]);
		await k.wait(60_000);
		await k.rounds(8);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["X.md/in.md", "keep.md"]);
			expect(reported(k, d), d).toEqual([]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	});

	it("case-fold variant, the file trashed in the web app: the Mac and the phone archive it, no copy", async () => {
		const k = await trio({ "keep.md": "k\n", "x.md": "file x\n" });
		const s = k.world.server;
		const mark = s.events.length;
		const dir = s.admin.mkdir(root(k), "X.md");
		s.admin.upload(dir.uuid, "in.md", enc("in\n"));
		await k.rounds(4);
		for (const d of ["M", "P"]) expect(reported(k, d), d).toContain("x.md");

		s.admin.trash([{ uuid: fileUuid(k, "x"), type: "file" }]);
		await k.wait(60_000);
		await k.rounds(8);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["X.md/in.md", "keep.md"]);
			expect(reported(k, d), d).toEqual([]);
		}
		expect(engineWrites(k, mark)).toEqual([]);
		expect(await settled(k)).toEqual([]);
	});

	it("synced file edited during the suspension, then trashed in the web app: only the edit comes back, as a copy", async () => {
		const k = await trio({ "keep.md": "k\n", "X.md": "file X\n" });
		const s = k.world.server;
		const mark = s.events.length;
		const u = s.admin.mkdir(root(k), "U");
		s.admin.upload(u.uuid, "in.md", enc("in\n"));
		await k.rounds(2);
		s.admin.renameFolder(u.uuid, "X.md");
		await k.act("edit", () => k.user("M").write("X.md", "file X edited on M\n"));
		await k.wait(10_000);
		await k.rounds(3);
		expect(engineWrites(k, mark)).toEqual([]);

		s.admin.trash([{ uuid: fileUuid(k, "X"), type: "file" }]);
		await k.wait(60_000);
		await k.rounds(8);
		for (const d of DEVICES)
			expect(files(k, d), d).toEqual([
				expect.stringMatching(/^X \(conflit M .*\)\.md$/),
				"X.md/in.md",
				"keep.md",
			]);
		const writes = engineWrites(k, mark).filter((w) => !w.includes(".obsidx-tmp-"));
		expect(writes).toEqual([expect.stringMatching(/^M:uploadNew X \(conflit M .*\)\.md$/)]);
		expect(await settled(k)).toEqual([]);
	});

	it("synced folder, a file uploaded with its name, the folder trashed in the web app: the file arrives under its own name", async () => {
		const k = await trio({ "keep.md": "k\n", "X.md/in.md": "in\n" });
		const s = k.world.server;
		const mark = s.events.length;
		s.admin.upload(root(k), "X.md", enc("file X\n"));
		await k.rounds(3);
		for (const d of DEVICES) expect(reported(k, d), d).toContain("X.md");
		expect(engineWrites(k, mark)).toEqual([]);

		s.admin.trash([{ uuid: folderUuid(k, "X.md"), type: "folder" }]);
		await k.wait(60_000);
		await k.rounds(8);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual(["X.md", "keep.md"]);
			expect(k.dev(d).vault.text("X.md"), d).toBe("file X\n");
			expect(reported(k, d), d).toEqual([]);
		}
		// Nothing renamed on the server: the user's file keeps its name.
		expect(engineWrites(k, mark).filter((w) => w.includes("rename"))).toEqual([]);
		expect(await settled(k)).toEqual([]);
	});

	it("synced folder edited during the suspension, then trashed in the web app: the edit is kept, nothing renamed", async () => {
		const k = await trio({ "keep.md": "k\n", "X.md/in.md": "in\n" });
		const s = k.world.server;
		const mark = s.events.length;
		s.admin.upload(root(k), "X.md", enc("file X\n"));
		await k.rounds(2);
		await k.act("edit", () => k.user("M").write("X.md/in.md", "in edited on M\n"));
		await k.wait(10_000);
		await k.rounds(3);
		expect(engineWrites(k, mark)).toEqual([]);

		s.admin.trash([{ uuid: folderUuid(k, "X.md"), type: "folder" }]);
		await k.wait(60_000);
		await k.rounds(8);
		// The edit outlives the trash; the user's file is never renamed. Both are on the Drive again: reported.
		expect(engineWrites(k, mark).filter((w) => w.includes("rename"))).toEqual([]);
		expect(k.dev("M").vault.text("X.md/in.md")).toBe("in edited on M\n");
		for (const d of DEVICES) expect(reported(k, d), d).toContain("X.md");
		expect(await settled(k)).toEqual([]);
	});

	it("local type change (file replaced by a folder of the same name) is unchanged: the file moves aside first, no homonym", async () => {
		const k = await trio({ "keep.md": "k\n", "X.md": "file X\n" });
		const s = k.world.server;
		const mark = s.events.length;
		await k.act("user", async () => {
			await k.user("L").delete("X.md");
			await k.user("L").write("X.md/in.md", "in\n");
		});
		await k.wait(10_000);
		await k.rounds(5);
		const writes = engineWrites(k, mark);
		expect(writes).toHaveLength(3);
		expect(writes[0]).toMatch(/^L:rename X \(conflit L .*\)\.md$/);
		expect(writes.slice(1)).toEqual(["L:createFolder X.md", "L:uploadNew in.md"]);
		for (const d of DEVICES) {
			expect(files(k, d), d).toEqual([expect.stringMatching(/^X \(conflit L /), "X.md/in.md", "keep.md"]);
			expect(reported(k, d), d).toEqual([]);
		}
		expect(await settled(k)).toEqual([]);
	});
});
