/**
 * The fake server reproduces the real-server probe results
 * (probe-results.md, design §11). Each `it` names the probe it mirrors.
 */

import { describe, expect, it } from "vitest";

import { NameConflictError } from "../../src/internxt/api";
import { InternxtHttpError } from "../../src/internxt/http";
import { joinNameExt } from "../../src/internxt/names";
import type { FileMeta, FolderMeta } from "../../src/internxt/types";
import { SimWorld } from "./device";
import { FakeInternxt, type FakeInternxtOptions, ForbiddenCallError, SimNetworkError } from "./fake-internxt";
import { checkForbiddenCalls } from "./invariants";
import { sha256hex, VersionLedger } from "./ledger";
import { startNoise } from "./noise";
import { IdGen, Rng } from "./rng";
import { ManualSched, Scheduler } from "./scheduler";

const b = (s: string) => new TextEncoder().encode(s);
const name = (f: FileMeta) => joinNameExt(f.plainName, f.type);

/** Lag and instance skew 0 unless asked: every read sees the primary, stamps follow commit order. */
function setup(opts: FakeInternxtOptions = {}, replay?: number[]) {
	const sched = new ManualSched();
	const ledger = new VersionLedger();
	const server = new FakeInternxt(sched, new Rng(1, replay), new IdGen(1), ledger, {
		maxLagMs: 0,
		instanceSkewMs: 0,
		...opts,
	});
	const me = sched.actor("A");
	const remote = server.connect("A", () => me);
	const root = server.admin.mkdirp("Obsidian/V");
	/** Another client with its own live actor. */
	const client = (name: string, opts: { engine?: boolean; faults?: FakeInternxtOptions["faults"] } = {}) => {
		const actor = sched.actor(name);
		return server.connect(name, () => actor, opts);
	};
	return { sched, server, remote, root, ledger, client };
}

/** Reads every delta page from `since`, following cursors. */
async function walk<T extends FileMeta | FolderMeta>(
	page: (q: {
		updatedAt?: string;
		cursor?: string;
		limit?: number;
	}) => Promise<{ items: T[]; nextCursor: string | null }>,
	since: string,
	limit = 1000,
): Promise<T[]> {
	const out: T[] = [];
	let cursor: string | undefined;
	for (;;) {
		const p = await page(cursor ? { cursor, limit } : { updatedAt: since, limit });
		out.push(...p.items);
		if (!p.nextCursor || p.items.length === 0) return out;
		cursor = p.nextCursor;
	}
}

describe("V1: unique names per folder, 409 = path claim", () => {
	it("rejects create, rename and move onto a taken name with NameConflictError and creates nothing", async () => {
		const { server, remote, root } = setup();
		const sub = server.admin.mkdir(root, "sub").uuid;
		const x = await remote.uploadNew(root, "x.md", b("1"), new Date());

		const err = await remote.uploadNew(root, "x.md", b("2"), new Date()).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(NameConflictError);
		expect((err as NameConflictError).status).toBe(409);
		expect((err as NameConflictError).backendMessage).toBe("File already exists");

		const y = await remote.uploadNew(root, "y.md", b("y"), new Date());
		await expect(remote.renameFile(y.uuid, "x.md")).rejects.toBeInstanceOf(NameConflictError);
		const z = await remote.uploadNew(sub, "x.md", b("z"), new Date());
		await expect(remote.moveFile(z.uuid, root)).rejects.toBeInstanceOf(NameConflictError);
		await expect(remote.moveFile(z.uuid, root, "y.md")).rejects.toBeInstanceOf(NameConflictError);
		await expect(remote.createFolder(root, "sub")).rejects.toBeInstanceOf(NameConflictError);

		const listed = await remote.list(root);
		expect(listed.files.map(name)).toEqual(["x.md", "y.md"]);
		expect(listed.folders.map((f) => f.plainName)).toEqual(["sub"]);
		expect(server.fileNow(y.uuid)?.plainName).toBe("y");
		expect(server.fileNow(z.uuid)?.folderUuid).toBe(sub);

		// Once the holder leaves, the name can be claimed.
		await remote.moveFile(x.uuid, sub, "x-old.md");
		await remote.renameFile(y.uuid, "x.md");
		expect([...server.tree(root).keys()].sort()).toEqual(["sub/x-old.md", "sub/x.md", "x.md"]);
	});

	it("only EXISTS items hold a name by default: a trashed file frees it for create, rename and move (V11)", async () => {
		const { server, remote, root } = setup();
		const sub = server.admin.mkdir(root, "sub").uuid;
		const x = await remote.uploadNew(root, "x.md", b("1"), new Date());
		await remote.trash([{ uuid: x.uuid, type: "file" }]);
		await expect(remote.uploadNew(root, "x.md", b("2"), new Date())).resolves.toBeDefined();
		const r = await remote.uploadNew(root, "r.md", b("r"), new Date());
		await remote.trash([{ uuid: r.uuid, type: "file" }]);
		const s1 = await remote.uploadNew(root, "s.md", b("s"), new Date());
		await expect(remote.renameFile(s1.uuid, "r.md")).resolves.toBeUndefined();
		const m = await remote.uploadNew(sub, "m.md", b("m"), new Date());
		await remote.trash([{ uuid: m.uuid, type: "file" }]);
		const m2 = await remote.uploadNew(root, "m.md", b("m2"), new Date());
		await expect(remote.moveFile(m2.uuid, sub)).resolves.toBeUndefined();
		const strict = setup({ trashedHoldsName: true });
		const y = await strict.remote.uploadNew(strict.root, "y.md", b("1"), new Date());
		await strict.remote.trash([{ uuid: y.uuid, type: "file" }]);
		await expect(strict.remote.uploadNew(strict.root, "y.md", b("2"), new Date())).rejects.toBeInstanceOf(
			NameConflictError,
		);
	});

	it("is atomic under any interleaving: exactly one of five concurrent claims wins", async () => {
		for (let seed = 1; seed <= 15; seed++) {
			const rng = new Rng(seed);
			const sched = new Scheduler(rng);
			const server = new FakeInternxt(sched, rng, new IdGen(seed), undefined, { maxLagMs: 2000 });
			const root = server.admin.mkdirp("Obsidian/V");
			const tmp = [0, 1, 2, 3, 4].map((i) => server.admin.upload(root, `tmp${i}`, b(`v${i}`)));
			sched.now += 5000;
			const results: string[] = [];
			for (let i = 0; i < 5; i++) {
				const actor = sched.actor(`D${i}`);
				const conn = server.connect(`D${i}`, () => actor);
				sched.spawn(actor, async () => {
					try {
						if (i % 2 === 0) await conn.uploadNew(root, "x.md", b(`new${i}`), new Date(sched.now));
						else await conn.renameFile((tmp[i] as FileMeta).uuid, "x.md");
						results.push("won");
					} catch (e) {
						results.push(e instanceof NameConflictError ? "409" : String(e));
					}
				});
			}
			expect(await sched.run()).toBe("idle");
			expect(results.filter((r) => r === "won")).toHaveLength(1);
			expect(results.filter((r) => r === "409")).toHaveLength(4);
			expect([...server.tree(root).keys()].filter((p) => p === "x.md")).toHaveLength(1);
		}
	});
});

it("V13: a folder and a file of the same name coexist (two files or two folders still 409, V1)", async () => {
	const { server, remote, root, client } = setup();
	const web = client("web", { engine: false });
	await remote.uploadNew(root, "Nf", b("f"), new Date());
	await remote.uploadNew(root, "Nx.md", b("x"), new Date());
	const u = await remote.createFolder(root, "U");
	const w = await remote.createFolder(root, "W");
	// The probe: renameFolder onto a sibling file's exact name answers 200.
	await web.renameFolder(u.uuid, "Nf");
	await web.renameFolder(w.uuid, "Nx.md");
	// Not probed, allowed alike: a folder created, a file uploaded or renamed onto the other kind's name.
	await remote.createFolder(root, "Ny.md");
	await remote.uploadNew(root, "Ny.md", b("y"), new Date());
	const z = await remote.uploadNew(root, "z.md", b("z"), new Date());
	await remote.renameFile(z.uuid, "U2");
	await remote.createFolder(root, "U2");
	expect([...server.tree(root).keys()].sort()).toEqual(["Nf", "Nx.md", "Ny.md", "U2"]);
	expect([...server.folderTree(root)].sort()).toEqual(["Nf", "Nx.md", "Ny.md", "U2"]);
	// Same kind, same name: still refused.
	await expect(remote.createFolder(root, "Nf")).rejects.toBeInstanceOf(NameConflictError);
	await expect(remote.uploadNew(root, "Nx.md", b("2"), new Date())).rejects.toBeInstanceOf(NameConflictError);
});

it("V7: names are case-sensitive on the server", async () => {
	const { server, remote, root } = setup();
	const a = await remote.uploadNew(root, "Case.md", b("A"), new Date());
	await remote.uploadNew(root, "case.md", b("a"), new Date());
	expect([...server.tree(root).keys()].sort()).toEqual(["Case.md", "case.md"]);
	await expect(remote.renameFile(a.uuid, "case.md")).rejects.toBeInstanceOf(NameConflictError);
	await remote.renameFile(a.uuid, "CASE.md");
	expect(server.fileNow(a.uuid)?.plainName).toBe("CASE");
});

describe("V2: rename, move, trash in the delta; trashed folder keeps its children EXISTS", () => {
	it("bumps updatedAt on rename, move and trash, each visible in the delta", async () => {
		const { sched, server, remote, root } = setup();
		const sub = server.admin.mkdir(root, "sub").uuid;
		const f = await remote.uploadNew(root, "a.md", b("a"), new Date());
		let prev = f.updatedAt;
		const steps: [string, () => Promise<void>, Partial<FileMeta>][] = [
			["rename", () => remote.renameFile(f.uuid, "b.md"), { plainName: "b", status: "EXISTS" }],
			["move", () => remote.moveFile(f.uuid, sub), { folderUuid: sub, status: "EXISTS" }],
			["trash", () => remote.trash([{ uuid: f.uuid, type: "file" }]), { status: "TRASHED" }],
		];
		for (const [, act, expected] of steps) {
			await sched.advance(1000);
			const since = new Date(sched.now).toISOString();
			await act();
			const cur = await remote.getFile(f.uuid);
			expect(cur.updatedAt > prev).toBe(true);
			expect(cur).toMatchObject(expected);
			const delta = await walk((q) => remote.filesDelta(q), since);
			expect(delta.map((x) => x.uuid)).toEqual([f.uuid]);
			expect(delta[0]).toMatchObject(expected);
			prev = cur.updatedAt;
		}
	});

	it("a rename within the same second as the previous write keeps updatedAt (2026-10-06), even across instances", async () => {
		const { sched, remote, root } = setup({ instanceSkewMs: 3000 });
		sched.now = Math.ceil(sched.now / 1000) * 1000 + 100;
		const f = await remote.uploadNew(root, "a.md", b("a"), new Date());
		await sched.advance(300);
		await remote.renameFile(f.uuid, "b.md");
		const renamed = await remote.getFile(f.uuid);
		expect(renamed).toMatchObject({ plainName: "b", updatedAt: f.updatedAt });
		// Invisible to a delta strictly after the old stamp; an inclusive one (the engine's overlap) sees it.
		const after = new Date(Date.parse(f.updatedAt) + 1).toISOString();
		expect((await walk((q) => remote.filesDelta(q), after)).map((x) => x.uuid)).not.toContain(f.uuid);
		const inclusive = await walk((q) => remote.filesDelta(q), f.updatedAt);
		expect(inclusive.find((x) => x.uuid === f.uuid)).toMatchObject({ plainName: "b" });
	});

	it("trashing a folder emits only the folder; children stay EXISTS, unchanged, absent from the files delta", async () => {
		const { sched, server, remote, root } = setup();
		const sub = server.admin.mkdir(root, "sub").uuid;
		const deep = server.admin.mkdir(sub, "deep").uuid;
		const child = server.admin.upload(sub, "c.md", b("c"));
		const grandchild = server.admin.upload(deep, "g.md", b("g"));
		await sched.advance(5000);
		const since = new Date(sched.now).toISOString();
		await remote.trash([{ uuid: sub, type: "folder" }]);
		await sched.advance(33_000);

		const folders = await walk((q) => remote.foldersDelta(q), since);
		expect(folders.map((f) => [f.uuid, f.status])).toEqual([[sub, "TRASHED"]]);
		expect(await walk((q) => remote.filesDelta(q), since)).toEqual([]);
		for (const c of [child, grandchild]) {
			const now = await remote.getFile(c.uuid);
			expect(now.status).toBe("EXISTS");
			expect(now.updatedAt).toBe(c.updatedAt);
		}
		expect((await remote.getFolder(deep)).status).toBe("EXISTS");
		// Membership by folder chain: the whole subtree left the vault.
		expect([...server.tree(root).keys()]).toEqual([]);
	});
});

describe("V3: second-precision updatedAt, (updatedAt, uuid) order, stable keyset cursor", () => {
	it("stamps updatedAt to the second (ties within a second), keeps creation/modification ms", async () => {
		const { sched, remote, root } = setup();
		sched.now += 123;
		const files: FileMeta[] = [];
		for (let i = 0; i < 5; i++)
			files.push(await remote.uploadNew(root, `f${i}.md`, b(`${i}`), new Date(sched.now + i)));
		for (const f of files) expect(f.updatedAt).toMatch(/\.000Z$/);
		expect(new Set(files.map((f) => f.updatedAt)).size).toBe(1);
		expect(files[1]?.modificationTime).toMatch(/\.124Z$/);

		const delta = await walk((q) => remote.filesDelta(q), (files[0] as FileMeta).updatedAt);
		expect(delta.map((f) => f.uuid)).toEqual(files.map((f) => f.uuid).sort());
	});

	it("is inclusive on updatedAt, sorted, and pages with a base64 JSON cursor; last short page has no cursor", async () => {
		const { sched, remote, root } = setup();
		const made: FileMeta[] = [];
		for (let i = 0; i < 5; i++) {
			made.push(await remote.uploadNew(root, `f${i}.md`, b(`${i}`), new Date()));
			if (i % 2 === 1) await sched.advance(1000);
		}
		const p1 = await remote.filesDelta({ updatedAt: (made[0] as FileMeta).updatedAt, limit: 2 });
		expect(p1.items).toHaveLength(2);
		const cursor = JSON.parse(atob(p1.nextCursor as string)) as { updatedAt: string; uuid: string };
		expect(cursor).toEqual({ updatedAt: p1.items[1]?.updatedAt, uuid: p1.items[1]?.uuid });
		const all = await walk((q) => remote.filesDelta(q), (made[0] as FileMeta).updatedAt, 2);
		const keys = all.map((f) => `${f.updatedAt}|${f.uuid}`);
		expect(keys).toEqual([...keys].sort());
		expect(all).toHaveLength(5);
		const last = await remote.filesDelta({ updatedAt: (made[4] as FileMeta).updatedAt, limit: 2 });
		expect(last.items).toHaveLength(1);
		expect(last.nextCursor).toBeNull();
	});

	it("paging limit=2 with writes mid-walk: no duplicates, no misses, the late item is seen", async () => {
		const { sched, remote, root } = setup();
		const since = new Date(sched.now).toISOString();
		const made: FileMeta[] = [];
		for (let i = 0; i < 6; i++) {
			made.push(await remote.uploadNew(root, `f${i}.md`, b(`${i}`), new Date()));
			await sched.advance(400);
		}
		const seen: string[] = [];
		let cursor: string | undefined;
		let late: FileMeta | undefined;
		for (let page = 0; ; page++) {
			const p = await remote.filesDelta(cursor ? { cursor, limit: 2 } : { updatedAt: since, limit: 2 });
			seen.push(...p.items.map((f) => f.uuid));
			if (page === 0) {
				await sched.advance(1000);
				late = await remote.uploadNew(root, "late.md", b("late"), new Date());
				// An unseen item that changes moves to the end and is seen once.
				const unseen = made.find((f) => !seen.includes(f.uuid)) as FileMeta;
				await remote.renameFile(unseen.uuid, "moved.md");
			}
			if (!p.nextCursor) break;
			cursor = p.nextCursor;
		}
		expect(new Set(seen).size).toBe(seen.length);
		expect(new Set(seen)).toEqual(new Set([...made.map((f) => f.uuid), (late as FileMeta).uuid]));
	});
});

describe("V12: bucket transfers", () => {
	const source = (bytes: Uint8Array) => ({
		size: bytes.byteLength,
		read: async (offset: number, length: number) => bytes.slice(offset, offset + length),
	});

	it("multipart below 100 MiB answers 400 at start (V12b/c); nothing is created or left open", async () => {
		const { server, remote, root } = setup({ minPartSize: 5 });
		remote.partSize = 5;
		remote.multipartThreshold = 9; // as if the client sent multipart below 100 MiB
		const upload = remote.uploadNew(root, "a.bin", source(b("0123456789abcdef")), new Date());
		await expect(upload).rejects.toBeInstanceOf(InternxtHttpError);
		await expect(upload).rejects.toMatchObject({ status: 400 });
		await expect(upload).rejects.toThrow("Multipart is not allowed for files smaller than 100MB");
		expect(server.openUploads()).toBe(0);
		expect([...server.tree(root).keys()]).toEqual([]);
	});

	it("a ByteSource below 100 MiB goes single-part, like InternxtClient", async () => {
		const { server, remote, root } = setup({ minPartSize: 5 });
		remote.partSize = 5;
		const f = await remote.uploadNew(root, "a.bin", source(b("0123456789abcdef")), new Date());
		expect(remote.callLog.filter((c) => c.startsWith("uploadNew:"))).toEqual([]);
		expect(server.fileSha(f)).toBe(sha256hex(b("0123456789abcdef")));
		// The multipart path itself still works where the server allows it (100 MiB and more).
		const big = setup({ minPartSize: 5, multipartMinSize: 0 });
		big.remote.partSize = 5;
		big.remote.multipartThreshold = 9;
		const g = await big.remote.uploadNew(big.root, "b.bin", source(b("0123456789abcdef")), new Date());
		expect(big.remote.callLog.filter((c) => c === "uploadNew:part")).toHaveLength(4);
		expect(big.server.fileSha(g)).toBe(sha256hex(b("0123456789abcdef")));
	});
});

describe("V5: fileId survives a move, replace destroys it", () => {
	it("a moved (archived) file keeps its fileId and stays downloadable", async () => {
		const { server, remote, root } = setup();
		const archive = server.admin.mkdirp("Obsidian/V/.obsidx/archive/2026-10");
		const f = await remote.uploadNew(root, "x.md", b("base"), new Date());
		await remote.moveFile(f.uuid, archive, "x~e~op~uuid~sha.md");
		const moved = await remote.getFile(f.uuid);
		expect(moved.fileId).toBe(f.fileId);
		expect(new TextDecoder().decode(await remote.download(moved))).toBe("base");
	});

	it("replace by another client destroys the old fileId at once (excused as §0 source 2)", async () => {
		const { remote, root, ledger, client } = setup();
		const web = client("web", { engine: false });
		const f = await remote.uploadNew(root, "x.md", b("old"), new Date());
		const after = await web.replace(f.uuid, b("new"), new Date());
		expect(after.uuid).toBe(f.uuid);
		expect(after.fileId).not.toBe(f.fileId);
		const err = await remote.download(f).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(InternxtHttpError);
		expect((err as InternxtHttpError).status).toBe(404);
		const old = ledger.all().find((r) => r.sha === sha256hex(b("old")));
		expect(ledger.isExcused(old?.id)).toBe(true);
	});

	it("the probe records and rejects replace, permanent deletes and moveFolder from an engine", async () => {
		const { server, remote, root } = setup();
		const f = await remote.uploadNew(root, "x.md", b("x"), new Date());
		const sub = server.admin.mkdir(root, "sub").uuid;
		await expect(remote.replace(f.uuid, b("y"), new Date())).rejects.toBeInstanceOf(ForbiddenCallError);
		await expect(remote.deleteFilePermanently(f.uuid)).rejects.toBeInstanceOf(ForbiddenCallError);
		await expect(remote.deleteFolderPermanently(sub)).rejects.toBeInstanceOf(ForbiddenCallError);
		await expect(remote.moveFolder(sub, root, "s2")).rejects.toBeInstanceOf(ForbiddenCallError);
		expect(server.forbidden.map((c) => c.op)).toEqual([
			"replace",
			"deleteFilePermanently",
			"deleteFolderPermanently",
			"moveFolder",
		]);
		expect(checkForbiddenCalls(server)).toHaveLength(4);
		// Nothing was applied.
		expect(server.fileNow(f.uuid)?.fileId).toBe(f.fileId);
		expect(server.folderNow(sub)?.status).toBe("EXISTS");
	});

	it("confined folder moves: an engine renames and moves folders within the vault root only (§0)", async () => {
		const { server, remote, root } = setup();
		server.confineFolderMoves(() => root);
		const obsidx = server.admin.mkdir(root, ".obsidx").uuid;
		const a = server.admin.mkdir(root, "a").uuid;
		const b = server.admin.mkdir(root, "b").uuid;
		await remote.renameFolder(a, "a2");
		await remote.moveFolder(a, b);
		expect(server.folderNow(a)).toMatchObject({ plainName: "a2", parentUuid: b });
		await expect(remote.moveFolder(a, obsidx)).rejects.toBeInstanceOf(ForbiddenCallError);
		await expect(remote.moveFolder(a, server.accountRoot)).rejects.toBeInstanceOf(ForbiddenCallError);
		await expect(remote.renameFolder(root, "W")).rejects.toBeInstanceOf(ForbiddenCallError);
		await expect(remote.renameFolder(obsidx, "x")).rejects.toBeInstanceOf(ForbiddenCallError);
		expect(server.forbidden.map((c) => c.op)).toEqual(["moveFolder", "moveFolder", "renameFolder", "renameFolder"]);
		expect(server.folderNow(a)?.parentUuid).toBe(b);
	});

	/** Folder `a` (holding `inside.md`) trashed 300 ms ago: a lagging replica may still show it in place. */
	async function trashedInLagWindow() {
		const t = setup({ maxLagMs: 2000 });
		t.server.confineFolderMoves(() => t.root);
		const a = t.server.admin.mkdir(t.root, "a").uuid;
		const inside = t.server.admin.upload(a, "inside.md", b("x"));
		const dest = t.server.admin.mkdir(t.root, "b").uuid;
		await t.sched.advance(5000);
		t.server.admin.trash([{ uuid: a, type: "folder" }]);
		await t.sched.advance(300);
		return { ...t, a, b: dest, inside };
	}

	/** Past the window no replica shows it in place: outside the vault, forbidden (§0). */
	async function pastLagWindow(t: Awaited<ReturnType<typeof trashedInLagWindow>>) {
		expect(t.server.forbidden).toEqual([]);
		await t.sched.advance(2000);
		await expect(t.remote.renameFolder(t.a, "M")).rejects.toBeInstanceOf(ForbiddenCallError);
		expect(t.server.forbidden.map((c) => c.op)).toEqual(["renameFolder"]);
	}

	it("a folder trashed within the lag window: an engine's rename applies inside the trash (V15)", async () => {
		const t = await trashedInLagWindow();
		await t.remote.renameFolder(t.a, "N");
		expect(t.server.folderNow(t.a)).toMatchObject({ plainName: "N", parentUuid: t.root, status: "TRASHED" });
		expect(t.server.trashedFolderRenames).toBe(1);
		await pastLagWindow(t);
	});

	it("a folder trashed within the lag window: an engine's move restores it with its files (V15)", async () => {
		const t = await trashedInLagWindow();
		const before = t.server.fileNow(t.inside.uuid);
		await t.remote.moveFolder(t.a, t.b);
		expect(t.server.folderNow(t.a)).toMatchObject({ plainName: "a", parentUuid: t.b, status: "EXISTS" });
		expect(t.server.trashedFolderMoves).toBe(1);
		// Its file kept EXISTS all along and is untouched (V15; updatedAt as for a trash, V2).
		expect(t.server.fileNow(t.inside.uuid)).toEqual(before);
		expect(before?.status).toBe("EXISTS");
		t.server.admin.trash([{ uuid: t.a, type: "folder" }]);
		await t.sched.advance(300);
		await pastLagWindow(t);
	});

	it("a parent trashed within the lag window: a rename in place applies and stays in the trash, a move does not", async () => {
		const t = setup({ maxLagMs: 2000 });
		t.server.confineFolderMoves(() => t.root);
		const n = t.server.admin.mkdir(t.root, "n").uuid;
		const m = t.server.admin.mkdir(n, "m").uuid;
		await t.sched.advance(5000);
		t.server.admin.trash([{ uuid: n, type: "folder" }]);
		await t.sched.advance(200);
		await t.remote.renameFolder(m, "M");
		expect(t.server.folderNow(m)).toMatchObject({ plainName: "M", parentUuid: n, status: "EXISTS" });
		expect(t.server.folderNow(n)?.status).toBe("TRASHED");
		await expect(t.remote.moveFolder(m, t.root)).rejects.toBeInstanceOf(ForbiddenCallError);
		await t.sched.advance(2000);
		await expect(t.remote.renameFolder(m, "m")).rejects.toBeInstanceOf(ForbiddenCallError);
		expect(t.server.forbidden.map((c) => c.op)).toEqual(["moveFolder", "renameFolder"]);
	});
});

describe("permanent folder delete (§0 source 1)", () => {
	it("emptying the trash with a trashed folder destroys its whole subtree, excused", async () => {
		const { server, remote, root, ledger } = setup();
		const archive = server.admin.mkdirp("Obsidian/V/.obsidx/archive");
		const month = server.admin.mkdir(archive, "2026-10").uuid;
		const f = await remote.uploadNew(month, "x~d~op~uuid~sha.md", b("old"), new Date());
		const kept = await remote.uploadNew(root, "kept.md", b("kept"), new Date());
		await remote.trash([
			{ uuid: archive, type: "folder" },
			{ uuid: month, type: "folder" },
		]);
		server.admin.emptyTrash();
		expect(server.folderNow(archive)?.status).toBe("DELETED");
		expect(server.folderNow(month)?.status).toBe("DELETED");
		expect(server.fileNow(f.uuid)?.status).toBe("DELETED");
		const err = await remote.download(f).catch((e: unknown) => e);
		expect((err as InternxtHttpError).status).toBe(404);
		const recoverable = server.recoverableShas();
		expect(recoverable.has(sha256hex(b("old")))).toBe(false);
		expect(recoverable.has(sha256hex(b("kept")))).toBe(true);
		const old = ledger.all().find((r) => r.sha === sha256hex(b("old")));
		expect(ledger.isExcused(old?.id)).toBe(true);
		expect(server.fileNow(kept.uuid)?.status).toBe("EXISTS");
	});
});

describe("instance skew (§10)", () => {
	it("by default, a write can become visible with an updatedAt below an earlier reader's high-water", async () => {
		const sched = new ManualSched();
		const server = new FakeInternxt(sched, new Rng(1), new IdGen(1), undefined, { maxLagMs: 0 });
		const me = sched.actor("A");
		const remote = server.connect("A", () => me);
		const root = server.admin.mkdirp("Obsidian/V");
		const since = new Date(sched.now - 60_000).toISOString();
		/** Uploads stamped behind the high-water, with what a resume at that high-water returns. */
		const behind: { uuid: string; resumed: string[] }[] = [];
		for (let i = 0; i < 20; i++) {
			const high = (await walk((q) => remote.filesDelta(q), since)).reduce(
				(m, f) => (f.updatedAt > m ? f.updatedAt : m),
				"",
			);
			const f = await remote.uploadNew(root, `f${i}.md`, b(`${i}`), new Date());
			if (f.updatedAt < high) {
				const resumed = (await walk((q) => remote.filesDelta(q), high)).map((x) => x.uuid);
				behind.push({ uuid: f.uuid, resumed });
			}
			await sched.advance(500);
		}
		expect(behind.length).toBeGreaterThan(0);
		// Resuming at the high-water misses them; only an overlap finds them.
		for (const { uuid, resumed } of behind) expect(resumed).not.toContain(uuid);
	});
});

describe("read replicas", () => {
	it("serves reads from a snapshot up to maxLagMs old; writes 404 on a stale snapshot", async () => {
		// Choices: upload lag 0, getFile lag 2000, rename lag 2000, getFile lag 0, then lag 2000 after catching up.
		const { sched, remote, root } = setup({ maxLagMs: 2000 }, [0, 2000, 2000, 0, 2000]);
		await sched.advance(3000);
		const f = await remote.uploadNew(root, "x.md", b("x"), new Date());
		const stale = await remote.getFile(f.uuid).catch((e: unknown) => e);
		expect((stale as InternxtHttpError).status).toBe(404);
		const staleWrite = await remote.renameFile(f.uuid, "y.md").catch((e: unknown) => e);
		expect((staleWrite as InternxtHttpError).status).toBe(404);
		expect((await remote.getFile(f.uuid)).plainName).toBe("x");
		await sched.advance(2001);
		expect((await remote.getFile(f.uuid)).plainName).toBe("x");
	});

	it("a lagging read returns the previous version with its older updatedAt", async () => {
		// upload lag 0, rename lag 0, getFile lag 1500.
		const { sched, remote, root } = setup({ maxLagMs: 2000 }, [0, 0, 1500]);
		await sched.advance(3000);
		const f = await remote.uploadNew(root, "x.md", b("x"), new Date());
		await sched.advance(2000);
		await remote.renameFile(f.uuid, "y.md");
		const old = await remote.getFile(f.uuid);
		expect(old.plainName).toBe("x");
		expect(old.updatedAt).toBe(f.updatedAt);
	});

	it("V13: a lagging create or upload into a folder created moments ago answers 404 and creates nothing", async () => {
		// Choices: createFolder lag 0, createFolder and upload into it lag 2000, then both lag 0.
		const { sched, server, remote, root } = setup({ maxLagMs: 2000 }, [0, 2000, 2000, 0, 0]);
		await sched.advance(3000);
		const a = await remote.createFolder(root, "a");
		const sub = await remote.createFolder(a.uuid, "b").catch((e: unknown) => e);
		expect(sub).toBeInstanceOf(InternxtHttpError);
		expect((sub as InternxtHttpError).status).toBe(404);
		const up = await remote.uploadNew(a.uuid, "x.md", b("x"), new Date()).catch((e: unknown) => e);
		expect((up as InternxtHttpError).status).toBe(404);
		expect(server.allFolders().some((f) => f.parentUuid === a.uuid)).toBe(false);
		expect(server.allFiles().some((f) => f.folderUuid === a.uuid)).toBe(false);
		// A replica that caught up: the same writes go through, once.
		expect((await remote.createFolder(a.uuid, "b")).parentUuid).toBe(a.uuid);
		expect((await remote.uploadNew(a.uuid, "x.md", b("x"), new Date())).folderUuid).toBe(a.uuid);
	});

	it("staleWrite404: false creates into a folder created moments ago", async () => {
		const { sched, remote, root } = setup({ maxLagMs: 2000, staleWrite404: false }, [0, 2000]);
		await sched.advance(3000);
		const a = await remote.createFolder(root, "a");
		await expect(remote.createFolder(a.uuid, "b")).resolves.toMatchObject({ parentUuid: a.uuid });
	});

	it("staleWrite404: false checks writes against the primary", async () => {
		const { sched, remote, root } = setup({ maxLagMs: 2000, staleWrite404: false }, [0, 2000]);
		await sched.advance(3000);
		const f = await remote.uploadNew(root, "x.md", b("x"), new Date());
		await expect(remote.renameFile(f.uuid, "y.md")).resolves.toBeUndefined();
	});
});

describe("faults", () => {
	it("injects 5xx and 429 as InternxtHttpError after the client's retries", async () => {
		const { remote, root } = setup({ faults: { http5xx: 1 } });
		const err = await remote.getFolder(root).catch((e: unknown) => e);
		expect((err as InternxtHttpError).status).toBe(503);
		const t = setup({ faults: { http429: 1 } });
		const e2 = await t.remote.getFolder(t.root).catch((e: unknown) => e);
		expect((e2 as InternxtHttpError).status).toBe(429);
		expect((e2 as InternxtHttpError).retryAfterMs).toBe(1000);
	});

	it("timeout: nothing applied; lost response: applied, and the retry gets a 409", async () => {
		const t = setup({ faults: { timeout: 1 } });
		const e1 = await t.remote.uploadNew(t.root, "x.md", b("x"), new Date()).catch((e: unknown) => e);
		expect(e1).toBeInstanceOf(SimNetworkError);
		expect((e1 as SimNetworkError).applied).toBe(false);
		expect(t.server.tree(t.root).size).toBe(0);

		const l = setup({ faults: { lostResponse: 1 } });
		const e2 = await l.remote.uploadNew(l.root, "x.md", b("x"), new Date()).catch((e: unknown) => e);
		expect((e2 as SimNetworkError).applied).toBe(true);
		expect([...l.server.tree(l.root).keys()]).toEqual(["x.md"]);
		// The retry after a lost response finds its own file holding the name (§3 "réponse perdue").
		await expect(l.remote.uploadNew(l.root, "x.md", b("x"), new Date())).rejects.toBeInstanceOf(NameConflictError);
	});

	it("web connections never fail", async () => {
		const { root, client } = setup({ faults: { http5xx: 1, timeout: 1 } });
		const web = client("web", { engine: false });
		await expect(web.getFolder(root)).resolves.toMatchObject({ uuid: root });
	});
});

describe("Date header (V8)", () => {
	it("is null before any gateway response, then the second-precision server time; not from downloads", async () => {
		const { sched, remote, root } = setup();
		expect(remote.lastServerDate()).toBeNull();
		sched.now += 1234;
		const f = await remote.uploadNew(root, "x.md", b("x"), new Date());
		expect(remote.lastServerDate()).toBe(new Date(Math.floor(sched.now / 1000) * 1000).toISOString());
		const before = remote.lastServerDate();
		await sched.advance(5000);
		await remote.download(f);
		expect(remote.lastServerDate()).toBe(before);
		// Errors carry a Date too.
		await remote.getFile("missing").catch(() => undefined);
		expect(remote.lastServerDate()).not.toBe(before);
	});

	it("stays null when the header is unavailable", async () => {
		const { remote, root } = setup({ dateHeader: false });
		await remote.getFolder(root);
		expect(remote.lastServerDate()).toBeNull();
	});
});

it("noise: foreign activity fills the account-wide delta and never touches the vault root", async () => {
	const run = async (seed: number) => {
		const world = new SimWorld({ seed });
		const root = world.server.admin.mkdirp("Obsidian/V");
		world.server.admin.upload(root, "mine.md", b("mine"));
		const start = world.sched.now;
		startNoise(world, { until: start + 60_000 });
		expect(await world.run()).toBe("idle");
		// The run is over: read the primary directly (a connection would wait for the scheduler).
		const files = await walk(
			async (q) => world.server.delta<FileMeta>("files", q, world.sched.now),
			new Date(start).toISOString(),
		);
		return { root, world, files };
	};
	const { root, world, files } = await run(7);
	expect(files.length).toBeGreaterThan(10);
	expect(files.some((f) => f.folderUuid !== root)).toBe(true);
	expect([...world.server.tree(root).keys()]).toEqual(["mine.md"]);
	// Deterministic for a seed.
	expect((await run(7)).world.server.events.length).toBe(world.server.events.length);
});
