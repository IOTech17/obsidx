/**
 * Deletion convergence (docs/SYNC_DESIGN.md §2 "Dossiers vides", §6), from the
 * incident of 2026-10-02: Linux deleted a nested folder of about 150 files,
 * the folder was then trashed in the Internxt web app, and Android kept 108
 * files in 24 folders. Real engine, FakeInternxt, FakeVault (§10).
 */
import { describe, expect, it } from "vitest";

import type { DeleteConfirmation, MassDeleteLimits } from "../src/sync/types";
import { checkConvergence, type Violations } from "./sim/invariants";
import { pseudoRandomBytes } from "./sim/rng";
import { Kit } from "./sim/scenario-kit";

const violations = (...lists: Violations[]): string[] => lists.flat();

/** Every scenario runs with the default deletion proof delay (15 s) and with 60 s (the setting). */
const PROOF_DELAYS = [15_000, 60_000] as const;

/** 150 notes in ITNotes/ and 24 subfolders, plus content that stays. */
function incidentFiles(): Record<string, string> {
	const files: Record<string, string> = { "keep.md": "keep\n", "notes/n.md": "note\n" };
	for (let i = 0; i < 150; i++) {
		const dir = i < 6 ? "ITNotes" : `ITNotes/p${i % 12}/s${i % 24}`;
		files[`${dir}/n${i}.md`] = `iot ${i}\n`;
	}
	return files;
}

/** Linux desktop L and Android phone P, linked and synced on `files`; `guard`: mass-delete guard on both. */
async function incident(proofDelayMs: number, guard?: MassDeleteLimits): Promise<Kit> {
	const k = new Kit({
		devices: [
			{ name: "L", profile: { platform: "linux" } },
			{ name: "P", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
		],
		engine: { proofDelayMs, ...(guard ? { massDelete: () => guard } : {}) },
	});
	const files = incidentFiles();
	const l = k.dev("L");
	for (const [p, text] of Object.entries(files)) l.vault.seed(p, text, k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(3);
	expect(k.dev("P").vault.files().size).toBeGreaterThanOrEqual(Object.keys(files).length);
	return k;
}

/** User folders of a device (engine and trash folders left out), sorted. */
function userFolders(names: Iterable<string>): string[] {
	return [...names].filter((p) => !/^\.(obsidx|trash)(\/|$)/.test(p)).sort();
}

/** The confirmation of what a paused engine shows: its subtrees and loose files. */
function confirmationOf(k: Kit, name: string): DeleteConfirmation[] {
	const status = k.handle(name).engine?.status();
	if (status?.state !== "paused") return [];
	return status.pauses.map((p) => ({
		side: p.side,
		folders: p.units.flatMap((u) => (u.kind === "folder" ? [u.path] : [])),
		files: p.units.flatMap((u) => (u.kind === "files" ? u.paths : [])),
	}));
}

/** Rounds where the user confirms every pause as soon as it shows; returns what each device asked. */
async function roundsConfirming(k: Kit, n: number, asked: Map<string, DeleteConfirmation[][]>): Promise<void> {
	for (let i = 0; i < n; i++) {
		await k.rounds(1);
		for (const d of k.devices) {
			const confirmed = confirmationOf(k, d.name);
			if (confirmed.length === 0) continue;
			asked.set(d.name, [...(asked.get(d.name) ?? []), confirmed]);
			k.handle(d).nextOptions = { deleteConfirmed: confirmed };
		}
	}
}

/** Identical trees: same files and same user folders on the remote and every device. */
function expectIdenticalTrees(k: Kit, files: readonly string[], folders: readonly string[]): void {
	expect([...k.remote().keys()].sort()).toEqual([...files].sort());
	expect(userFolders(k.remoteFolders())).toEqual([...folders].sort());
	for (const d of k.devices) {
		expect([...d.vault.files().keys()].filter((p) => !p.startsWith(".obsidx/")).sort(), d.name).toEqual(
			[...files].sort(),
		);
		expect(userFolders(d.vault.folders()), d.name).toEqual([...folders].sort());
	}
}

const itnotes = Object.keys(incidentFiles()).filter((p) => p.startsWith("ITNotes/"));
const deletedIntents = itnotes.map((path) => ({ kind: "deleted" as const, path }));

describe.each(PROOF_DELAYS)("deletion convergence (incident 2026-10-02), proof delay %i ms", (proofDelayMs) => {
	it("guard off (default): Linux deletes the 150-file folder, Android converges to the identical tree", async () => {
		const k = await incident(proofDelayMs);
		await k.act("user", () => k.user("L").delete("ITNotes"));
		await k.wait(10_000);
		await k.rounds(4);
		expectIdenticalTrees(k, ["keep.md", "notes/n.md"], ["notes"]);
		// Everything stays recoverable: the archive holds every retired note, the phone's trash its copies.
		expect(violations(k.baseline(), k.intents(deletedIntents), await k.idempotence())).toEqual([]);
		for (const d of k.devices) expect(k.handle(d).reports.every((r) => r.paused.length === 0)).toBe(true);
	}, 120_000);

	it("the folder trashed in the Internxt web app: both devices delete the subtree on one folder-level proof", async () => {
		const k = await incident(proofDelayMs);
		const s = k.world.server;
		const root = k.rootUuid() ?? "";
		const folder = s.allFolders().find((f) => f.plainName === "ITNotes" && f.parentUuid === root);
		if (!folder) throw new Error("no ITNotes");
		const reads = { file: 0, folder: 0 };
		const p = k.dev("P").remote;
		if (!p) throw new Error("P not running");
		const getFile = p.getFile.bind(p);
		const getFolder = p.getFolder.bind(p);
		p.getFile = (uuid) => {
			reads.file++;
			return getFile(uuid);
		};
		p.getFolder = (uuid) => {
			reads.folder++;
			return getFolder(uuid);
		};
		await k.act("web", () => k.world.webClient("web").trash([{ uuid: folder.uuid, type: "folder" }]));
		await k.rounds(3);
		expectIdenticalTrees(k, ["keep.md", "notes/n.md"], ["notes"]);
		// One proof for the subtree: no direct read per child (the children stay EXISTS, V2).
		expect(reads.file).toBeLessThan(10);
		expect(violations(k.baseline(), k.intents(deletedIntents), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("guard on: exactly one confirmation per device, even when the phone reads the deletion mid-way", async () => {
		const k = await incident(proofDelayMs, { count: 20, percent: 5 });
		await k.act("user", () => k.user("L").delete("ITNotes"));
		await k.wait(10_000);
		const asked = new Map<string, DeleteConfirmation[][]>();
		// L pauses on its first cycle: one unit, the whole folder.
		await roundsConfirming(k, 1, asked);
		expect(asked.get("L")).toEqual([[{ side: "remote", folders: ["ITNotes"], files: [] }]]);
		expect(k.remote().size).toBe(152);
		// L runs the confirmed deletion while the phone syncs at the same time: P reads it in batches.
		await k.concurrent(["L", "P"]);
		await roundsConfirming(k, 5, asked);
		expect(asked.get("L")).toHaveLength(1);
		expect(asked.get("P")).toEqual([[{ side: "local", folders: ["ITNotes"], files: [] }]]);
		expectIdenticalTrees(k, ["keep.md", "notes/n.md"], ["notes"]);
		expect(violations(k.baseline(), k.intents(deletedIntents), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("guard on: a later unrelated deletion is checked on its own, not covered by the folder's confirmation", async () => {
		const k = await incident(proofDelayMs, { count: 3, percent: null });
		await k.act("user", () => k.user("L").delete("ITNotes"));
		await k.wait(10_000);
		const asked = new Map<string, DeleteConfirmation[][]>();
		await roundsConfirming(k, 4, asked);
		expect(asked.get("L")).toHaveLength(1);
		// Covered deletions are not counted: one more note deleted runs without a pause.
		await k.act("user", () => k.user("L").delete("keep.md"));
		await k.wait(10_000);
		await roundsConfirming(k, 3, asked);
		expect(asked.get("L")).toHaveLength(1);
		expect(k.remote().has("keep.md")).toBe(false);
	}, 120_000);

	it("a folder emptied by the user but kept stays on every device; a folder created empty is synced too", async () => {
		const k = await incident(proofDelayMs);
		await k.act("user", async () => {
			await k.user("L").delete("notes/n.md");
			await k.user("P").mkdir("Inbox");
		});
		await k.wait(10_000);
		await k.rounds(4);
		expect(userFolders(k.remoteFolders())).toContain("notes");
		for (const d of k.devices) expect(userFolders(d.vault.folders()), d.name).toContain("notes");
		// Folders are synced entities (§2 "Dossiers"): an empty one created on the phone appears everywhere.
		expect(userFolders(k.remoteFolders())).toContain("Inbox");
		for (const d of k.devices) expect(userFolders(d.vault.folders()), d.name).toContain("Inbox");
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("a folder renamed on the desktop: the old folder disappears everywhere, the new one holds the files", async () => {
		const k = await incident(proofDelayMs);
		await k.act("user", () => k.user("L").rename("notes", "archive-notes"));
		await k.wait(10_000);
		await k.rounds(4);
		const want = Object.keys(incidentFiles())
			.map((p) => (p.startsWith("notes/") ? `archive-notes/${p.slice(6)}` : p))
			.sort();
		const folders = [
			...new Set(
				want.flatMap((p) =>
					p
						.split("/")
						.slice(0, -1)
						.map((_, i, a) => a.slice(0, i + 1).join("/")),
				),
			),
		];
		expectIdenticalTrees(k, want, folders);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("a file created in the folder on the phone while it is deleted elsewhere survives, with its folder", async () => {
		const k = await incident(proofDelayMs);
		await k.act("users", async () => {
			await k.user("L").delete("ITNotes");
			await k.user("P").write("ITNotes/p1/s1/new.md", "written on the phone\n");
		});
		await k.wait(10_000);
		await k.rounds(5);
		expect(k.remote().get("ITNotes/p1/s1/new.md")).toBeDefined();
		for (const d of k.devices) expect(d.vault.text("ITNotes/p1/s1/new.md"), d.name).toBe("written on the phone\n");
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("a new note whose upload lands in a folder trashed in the web app during the transfer survives, with its folder", async () => {
		const k = await smallPair(proofDelayMs);
		const d = remoteFolderUuid(k, "d");
		await k.act("user", () => k.user("A").write("d/new.md", "new on A\n"));
		await k.wait(10_000);
		const a = k.dev("A").remote;
		if (!a) throw new Error("A is not running");
		const upload = a.uploadNew.bind(a);
		a.uploadNew = async (folder, name, data, mtime, retry) => {
			if (name === "new.md") await k.world.webClient("web").trash([{ uuid: d, type: "folder" }]);
			return upload(folder, name, data, mtime, retry);
		};
		await k.cycle("A");
		a.uploadNew = upload;
		await k.wait(10_000);
		await k.rounds(6);
		expectIdenticalTrees(k, ["d/new.md", "x.md"], ["d"]);
		for (const dev of k.devices) expect(dev.vault.text("d/new.md"), dev.name).toBe("new on A\n");
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("a new note whose slow upload lands after another device removed its emptied folder survives, with its folder", async () => {
		const k = await smallPair(proofDelayMs);
		await k.act("users", async () => {
			await k.user("A").write("d/new.md", "new on A\n");
			await k.user("B").delete("d");
		});
		await k.wait(10_000);
		const a = k.dev("A");
		const remote = a.remote;
		if (!remote) throw new Error("A is not running");
		const upload = remote.uploadNew.bind(remote);
		remote.uploadNew = async (folder, name, data, mtime) => {
			if (name === "new.md") await a.clock.sleep(120_000); // a long chunked transfer
			return upload(folder, name, data, mtime);
		};
		const slow = a.cycle();
		k.world.spawn("B later", async (me) => {
			await k.world.sched.sleep(me, 20_000);
			const b = k.dev("B").cycle();
			while (!b.done) await k.world.sched.sleep(me, 500);
		});
		await k.world.run();
		expect(slow.error).toBeUndefined();
		remote.uploadNew = upload;
		await k.wait(10_000);
		await k.rounds(6);
		expectIdenticalTrees(k, ["d/new.md", "x.md"], ["d"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("a phone deletes a folder the remote keeps for a file too large for it: the folder stays deleted there", async () => {
		const k = new Kit({
			engine: { proofDelayMs },
			devices: [
				{ name: "A", profile: { platform: "linux" } },
				{ name: "M", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
			],
		});
		const big = pseudoRandomBytes(21 * 1024 * 1024, 7);
		const seed: [string, string | Uint8Array][] = [
			["d/e.md", "e\n"],
			["d/big.bin", big],
			["x.md", "x\n"],
		];
		for (const [p, data] of seed) k.dev("A").vault.seed(p, data, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(k.dev("M").vault.text("d/e.md")).toBe("e\n");
		await k.act("user", () => k.user("M").delete("d"));
		await k.wait(10_000);
		await k.rounds(6);
		expect([...k.remote().keys()].sort()).toEqual(["d/big.bin", "x.md"]);
		expect(userFolders(k.dev("A").vault.folders())).toEqual(["d"]);
		expect(userFolders(k.dev("M").vault.folders())).toEqual([]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	}, 120_000);

	it("folders differing only by case stay suspended on a Mac, before and after it deletes one of them", async () => {
		const k = await smallPair(proofDelayMs);
		await k.act("user", () => k.user("A").write("D/x.md", "X\n"));
		await k.wait(10_000);
		await k.rounds(4);
		expect(userFolders(k.remoteFolders())).toEqual(["D", "d"]);
		expect(k.dev("B").vault.text("D/x.md")).toBeUndefined();
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
		await k.act("user", () => k.user("B").delete("d"));
		await k.wait(10_000);
		await k.rounds(6);
		expect([...k.remote().keys()].sort()).toEqual(["D/x.md", "d/e.md", "x.md"]);
		expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
	}, 120_000);
});

// ------------------------------------------------------------------ incident 2026-10-05

/** The 11 folders the phone kept empty (incident of 2026-10-05). */
const LEFT_EMPTY = [
	"ITNotes",
	"ITNotes/Field-Work",
	"ITNotes/Field-Work/FLOW (flow-engine)",
	"ITNotes/Field-Work/FLOW (flow-engine)/Stacks",
	"ITNotes/Field-Work/NET",
	"ITNotes/Field-Work/NET/Plugins",
	"ITNotes/Field-Work/NET/Plugins/Stacks",
	"ITNotes/Field-Work/NET/Scripts",
	"ITNotes/Field-Work/OPS",
	"ITNotes/Field-Work/Pyramid",
	"ITNotes/Misc ITEMS",
];
/** The 13 other subfolders, which the phone did remove. */
const REMOVED = [
	...[0, 1, 2, 3, 4].map((i) => `ITNotes/Field-Work/Pyramid/vm${i}`),
	...[0, 1, 2, 3].map((i) => `ITNotes/Misc ITEMS/app${i}`),
	...[0, 1, 2, 3].map((i) => `ITNotes/Field-Work/OPS/srv${i}`),
];
/** 108 notes spread over the 24 folders, plus content that stays. */
function itnotesFiles(): Record<string, string> {
	const dirs = [...LEFT_EMPTY, ...REMOVED];
	const files: Record<string, string> = { "keep.md": "keep\n", "notes/n.md": "note\n" };
	for (let i = 0; i < 108; i++) files[`${dirs[i % dirs.length] ?? ""}/n${i}.md`] = `iot ${i}\n`;
	return files;
}

/**
 * The phone's state after the incident: ITNotes/ trashed in the web app and gone from the desktop; an older
 * version on the phone deleted its 108 files and 13 of its folders, dropped their rows and never recorded
 * known folders, leaving the 11 folders empty. The phone is closed; `start` it to run the current version.
 */
async function emptiedUnderOlderVersion(proofDelayMs: number): Promise<Kit> {
	const k = new Kit({
		engine: { proofDelayMs },
		devices: [
			{ name: "L", profile: { platform: "linux" } },
			{ name: "P", vault: { caseSensitive: false, mobile: true }, profile: { platform: "android" } },
		],
	});
	for (const [p, text] of Object.entries(itnotesFiles())) k.dev("L").vault.seed(p, text, k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(3);
	const phone = k.dev("P");
	expect(userFolders(phone.vault.folders())).toEqual([...LEFT_EMPTY, ...REMOVED, "notes"].sort());
	phone.close();
	const folder = remoteFolderUuid(k, "ITNotes");
	await k.act("web", () => k.world.webClient("web").trash([{ uuid: folder, type: "folder" }]));
	await k.rounds(3);
	expect(userFolders(k.dev("L").vault.folders())).toEqual(["notes"]);
	await k.act("older version", async () => {
		const user = k.user(phone);
		for (const p of Object.keys(itnotesFiles())) if (p.startsWith("ITNotes/")) await user.delete(p);
		for (const d of REMOVED) await user.delete(d);
	});
	for (const name of phone.origin.names()) {
		const db = phone.origin.db(name);
		if (!db) continue;
		k.world.spawn("older version:kv", (me) =>
			db
				.as(() => me)
				.transact(async (tx) => {
					for (const [p] of await tx.getAll("base")) if (p.startsWith("ITNotes/")) await tx.delete("base", p);
					// Older versions had no folder rows (§2 "Dossiers"): the current one migrates on its next start.
					for (const [key] of await tx.getAll("folderBase")) await tx.delete("folderBase", key);
					const meta = await tx.get("meta", "meta");
					if (meta) {
						const older = { ...meta, pendingDeletes: {} };
						delete older.knownFolders;
						delete older.folderSyncMigrated;
						await tx.put("meta", "meta", older);
					}
				}),
		);
		await k.world.run();
	}
	expect(userFolders(phone.vault.folders())).toEqual([...LEFT_EMPTY, "notes"].sort());
	expect(k.folderRows(phone)).toEqual(new Set());
	return k;
}

describe.each(PROOF_DELAYS)(
	"empty folders left by an older version (incident 2026-10-05), proof delay %i ms",
	(proofDelayMs) => {
		it("the 11 empty folders whose remote folder is proven trashed are removed: identical trees", async () => {
			const k = await emptiedUnderOlderVersion(proofDelayMs);
			k.dev("P").start();
			await k.rounds(3);
			expectIdenticalTrees(k, ["keep.md", "notes/n.md"], ["notes"]);
			expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
			expect(checkConvergence(k.remote(), k.views(), () => false, k.remoteFolders())).toEqual([]);
		}, 120_000);

		it("a folder created empty by the user, one whose remote folder exists, one holding an out-of-scope file stay, synced", async () => {
			const k = await emptiedUnderOlderVersion(proofDelayMs);
			k.world.server.admin.mkdir(k.rootUuid() ?? "", "Web");
			await k.rounds(2, ["L"]);
			k.dev("P").start();
			await k.act("user", async () => {
				const user = k.user("P");
				await user.mkdir("Inbox");
				await user.mkdir("Web");
				await user.write("ITNotes/Field-Work/OPS/.DS_Store", "finder\n");
			});
			await k.rounds(3);
			expect(userFolders(k.dev("P").vault.folders())).toEqual(
				["ITNotes", "ITNotes/Field-Work", "ITNotes/Field-Work/OPS", "Inbox", "Web", "notes"].sort(),
			);
			expect(k.dev("P").vault.text("ITNotes/Field-Work/OPS/.DS_Store")).toBe("finder\n");
			// Kept folders are synced entities once migrated (§2 "Dossiers"): the trees end identical, the
			// out-of-scope file staying on the phone only.
			const tree = ["ITNotes", "ITNotes/Field-Work", "ITNotes/Field-Work/OPS", "Inbox", "Web", "notes"].sort();
			await k.rounds(1);
			expect(userFolders(k.remoteFolders())).toEqual(tree);
			expect(userFolders(k.dev("L").vault.folders())).toEqual(tree);
			expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
		}, 120_000);

		it("a note written in a folder while its proof matures keeps the folder and its ancestors, and is sent", async () => {
			const k = await emptiedUnderOlderVersion(proofDelayMs);
			k.dev("P").start();
			await k.cycle("P");
			expect(userFolders(k.dev("P").vault.folders())).toEqual([...LEFT_EMPTY, "notes"].sort());
			await k.act("user", () => k.user("P").write("ITNotes/Field-Work/NET/new.md", "written on the phone\n"));
			await k.wait(10_000);
			await k.rounds(4);
			expectIdenticalTrees(
				k,
				["ITNotes/Field-Work/NET/new.md", "keep.md", "notes/n.md"],
				["ITNotes", "ITNotes/Field-Work", "ITNotes/Field-Work/NET", "notes"],
			);
			for (const d of k.devices)
				expect(d.vault.text("ITNotes/Field-Work/NET/new.md"), d.name).toBe("written on the phone\n");
			expect(violations(k.baseline(), await k.idempotence())).toEqual([]);
		}, 120_000);
	},
);

/** Linux desktop A and macOS laptop B, linked and synced on d/e.md and x.md. */
async function smallPair(proofDelayMs: number): Promise<Kit> {
	const k = new Kit({
		engine: { proofDelayMs },
		devices: [
			{ name: "A", profile: { platform: "linux" } },
			{ name: "B", vault: { caseSensitive: false }, profile: { platform: "macos" } },
		],
	});
	for (const [p, text] of [
		["d/e.md", "e\n"],
		["x.md", "x\n"],
	] as const)
		k.dev("A").vault.seed(p, text, k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(3);
	return k;
}

/** Uuid of the remote folder `name` directly under the vault root. */
function remoteFolderUuid(k: Kit, name: string): string {
	const f = k.world.server
		.allFolders()
		.find((x) => x.plainName === name && x.parentUuid === k.rootUuid() && x.status === "EXISTS");
	if (!f) throw new Error(`no remote folder ${name}`);
	return f.uuid;
}
