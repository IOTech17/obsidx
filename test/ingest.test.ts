/** Remote snapshot (§2 step 1): delta walk, full listing, direct reads. */

import { describe, expect, it } from "vitest";

import { InvalidResponseError } from "../src/internxt/dto";
import { InternxtHttpError } from "../src/internxt/http";
import type { FileMeta, SyncQuery } from "../src/internxt/types";
import {
	DELTA_OVERLAP_MS,
	FULL_LISTING_PERIOD_MS,
	ingest,
	NO_DATE_HEADER_MARGIN_MS,
	rereadForPlan,
	resolveUnconfirmed,
} from "../src/sync/ingest";
import type { CycleCtx } from "../src/sync/kv-rows";
import { DEFAULT_PROOF_DELAY_MS } from "../src/sync/planner";
import type { FolderRow, Meta, RemoteRow, SyncRemote } from "../src/sync/types";
import { FakeClock } from "./sim/clock";
import { FakeInternxt, type FakeInternxtOptions, type RemoteConnection } from "./sim/fake-internxt";
import { InMemoryKvStore } from "./sim/kv";
import { IdGen, Rng } from "./sim/rng";
import { ManualSched } from "./sim/scheduler";

const enc = new TextEncoder();
/** Deletion proof delay (the default setting). */
const DELAY = DEFAULT_PROOF_DELAY_MS;
const iso = (ms: number) => new Date(ms).toISOString();
const fileName = (f: FileMeta) => (f.type === "" ? f.plainName : `${f.plainName}.${f.type}`);

const newCtx = (): CycleCtx => ({ observed: new Set<string>() });

/** Server with no lag and no instance skew; a linked vault whose meta is in the KV store. */
function setup(opts: FakeInternxtOptions = {}) {
	const sched = new ManualSched();
	let app = sched.actor("app");
	const server = new FakeInternxt(sched, new Rng(1), new IdGen(1), undefined, {
		maxLagMs: 0,
		instanceSkewMs: 0,
		...opts,
	});
	const root = server.admin.mkdirp("Obsidian/V");
	const obsidx = server.admin.mkdir(root, ".obsidx").uuid;
	const vaultJson = server.admin.upload(obsidx, "vault.json", enc.encode("{}")).uuid;
	const remote = server.connect("A", () => app);
	const clock = new FakeClock(sched, () => app);
	const kv = new InMemoryKvStore(sched, () => app);
	const meta: Meta = {
		rootUuid: root,
		obsidxUuid: obsidx,
		vaultJsonUuid: vaultJson,
		linkedVaultId: "v",
		instanceId: "i",
		caseSensitive: true,
		deltaHighWater: { files: null, folders: null },
		lastFullReconcile: null,
		pendingDeletes: {},
		deleteWindow: [],
		scopeHash: "s",
	};
	const ready = kv.transact((tx) => tx.put("meta", "meta", meta));
	/** Advances true time so the next server write gets a later updatedAt (second precision). */
	const tick = (ms = 1000) => {
		sched.now += ms;
	};
	const restart = () => {
		app = sched.actor("app");
	};
	const run = (ctx = newCtx(), r: SyncRemote = remote) => ingest(r, kv, clock, ctx);
	const getMeta = () => kv.dump("meta")[0]?.[1] as Meta;
	const fileRow = (uuid: string) => kv.dump("remote").find(([k]) => k === uuid)?.[1];
	const folderRow = (uuid: string) => kv.dump("folders").find(([k]) => k === uuid)?.[1];
	const putMeta = (patch: Partial<Meta>) =>
		kv.transact(async (tx) => tx.put("meta", "meta", { ...getMeta(), ...patch }));
	return {
		sched,
		server,
		remote,
		clock,
		kv,
		root,
		obsidx,
		vaultJson,
		ready,
		tick,
		restart,
		run,
		getMeta,
		fileRow,
		folderRow,
		putMeta,
	};
}

type Setup = ReturnType<typeof setup>;

/** Runs a first full listing, then moves time on so later writes are newer. */
async function linked(s: Setup): Promise<void> {
	await s.ready;
	await s.run();
	s.tick();
}

/** A SyncRemote over `r` with some methods replaced. */
function remoteWith(r: RemoteConnection, over: Partial<SyncRemote>): SyncRemote {
	return {
		list: (u) => r.list(u),
		getFile: (u) => r.getFile(u),
		getFolder: (u) => r.getFolder(u),
		createFolder: (p, n) => r.createFolder(p, n),
		uploadNew: (f, n, b, m) => r.uploadNew(f, n, b, m),
		download: (f) => r.download(f),
		downloadTo: (f, s) => r.downloadTo(f, s),
		renameFile: (u, n) => r.renameFile(u, n),
		moveFile: (u, d, n) => r.moveFile(u, d, n),
		trash: (i) => r.trash(i),
		filesDelta: (q) => r.filesDelta(q),
		foldersDelta: (q) => r.foldersDelta(q),
		lastServerDate: () => r.lastServerDate(),
		...over,
	};
}

/** Delta pages of `size` items instead of DELTA_LIMIT. */
function smallPages(r: RemoteConnection, size: number): SyncRemote {
	const shrink = (q: SyncQuery): SyncQuery => ({ ...q, limit: size });
	return remoteWith(r, {
		filesDelta: (q) => r.filesDelta(shrink(q)),
		foldersDelta: (q) => r.foldersDelta(shrink(q)),
	});
}

const httpError = (status: number) => new InternxtHttpError("op", status, "{}", undefined);

// ---------------------------------------------------------------- full listing

describe("full listing (§2 step 1)", () => {
	it("first sync: lists the root recursively, .obsidx/ included, and sets the high-water from the Date header", async () => {
		const s = setup();
		await s.ready;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		const f1 = s.server.admin.upload(s.root, "x.md", enc.encode("1")).uuid;
		const f2 = s.server.admin.upload(a, "y.md", enc.encode("2")).uuid;
		const start = s.sched.now;
		expect(await s.run()).toEqual({ fullListingDone: true });
		expect(s.fileRow(f1)).toMatchObject({ unconfirmed: false, observations: 1, firstSeenAt: s.clock.now() });
		expect(s.fileRow(f2)?.meta.folderUuid).toBe(a);
		expect(s.fileRow(s.vaultJson)).toBeDefined();
		expect(s.folderRow(a)).toMatchObject({ parentUuid: s.root, name: "a", status: "EXISTS", unconfirmed: false });
		expect(s.folderRow(s.obsidx)).toMatchObject({ name: ".obsidx" });
		const meta = s.getMeta();
		const hw = iso(Math.floor(start / 1000) * 1000 - DELTA_OVERLAP_MS);
		expect(meta.deltaHighWater).toEqual({ files: hw, folders: hw });
		expect(meta.lastFullReconcile).toBe(s.clock.now());
		expect(meta.listing).toBeUndefined();
	});

	it("commits one transaction per folder, plus the final one", async () => {
		const s = setup();
		await s.ready;
		s.server.admin.mkdir(s.server.admin.mkdir(s.root, "a").uuid, "b");
		const before = s.kv.commits;
		await s.run();
		// root, .obsidx, a, b, then the end of the listing.
		expect(s.kv.commits - before).toBe(5);
		expect(s.remote.callLog.filter((c) => c === "list")).toHaveLength(4);
	});

	it("without a Date header, the listing starts at the device clock minus 1 h", async () => {
		const s = setup({ dateHeader: false });
		await s.ready;
		await s.run();
		const hw = iso(s.clock.now() - NO_DATE_HEADER_MARGIN_MS - DELTA_OVERLAP_MS);
		expect(s.getMeta().deltaHighWater).toEqual({ files: hw, folders: hw });
	});

	it("is resumed after a crash: done folders are not listed again", async () => {
		const s = setup();
		await s.ready;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		s.server.admin.mkdir(a, "b");
		s.server.admin.upload(a, "y.md", enc.encode("2"));
		let lists = 0;
		s.sched.onPoint = (actor, label) => {
			if (label === "A:list" && ++lists === 3) s.sched.crash(actor);
		};
		void s.run();
		await new Promise((r) => setImmediate(r));
		s.sched.onPoint = undefined;
		const partial = s.getMeta().listing;
		expect(partial?.doneFolders).toHaveLength(2);
		s.restart();
		const calls = s.remote.callLog.length;
		await s.run();
		expect(s.remote.callLog.slice(calls).filter((c) => c === "list")).toHaveLength(2);
		const meta = s.getMeta();
		expect(meta.listing).toBeUndefined();
		const hw = iso(Date.parse(partial?.serverStart ?? "") - DELTA_OVERLAP_MS);
		expect(meta.deltaHighWater.files).toBe(hw);
		expect(
			s.kv
				.dump("remote")
				.map(([, r]) => fileName(r.meta))
				.sort(),
		).toEqual(["vault.json", "y.md"]);
	});

	it("marks unconfirmed the known rows that the listing does not return, never deletes them", async () => {
		const s = setup();
		await linked(s);
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		const inA = s.server.admin.upload(a, "in-a.md", enc.encode("1")).uuid;
		const inRoot = s.server.admin.upload(s.root, "r.md", enc.encode("2")).uuid;
		await s.putMeta({ lastFullReconcile: null });
		await s.run();
		// Moved away by a client the delta never showed: a (folder) leaves the root, r.md goes to the trash.
		s.server.admin.moveFolder(a, s.server.accountRoot);
		s.server.admin.trash([{ uuid: inRoot, type: "file" }]);
		await s.putMeta({ lastFullReconcile: null });
		await s.run();
		expect(s.fileRow(inRoot)).toMatchObject({ unconfirmed: true, meta: { status: "EXISTS" } });
		expect(s.folderRow(a)).toMatchObject({ unconfirmed: true, parentUuid: s.root });
		// Its folder was not listed: unconfirmed at the end.
		expect(s.fileRow(inA)?.unconfirmed).toBe(true);
	});

	it("leaves alone rows already outside through a confirmed chain", async () => {
		const s = setup();
		await s.ready;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		const inA = s.server.admin.upload(a, "in-a.md", enc.encode("1")).uuid;
		await s.run();
		s.tick();
		s.server.admin.trash([{ uuid: a, type: "folder" }]);
		await s.putMeta({ lastFullReconcile: s.clock.now() });
		await s.run();
		expect(s.folderRow(a)).toMatchObject({ status: "TRASHED", unconfirmed: false });
		await s.putMeta({ lastFullReconcile: null });
		await s.run();
		expect(s.fileRow(inA)?.unconfirmed).toBe(false);
		expect(s.folderRow(a)?.unconfirmed).toBe(false);
	});

	it("a folder gone (404) while listing is marked unconfirmed and not descended", async () => {
		const s = setup();
		await s.ready;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		s.server.admin.upload(a, "y.md", enc.encode("2"));
		let lists = 0;
		s.sched.onPoint = (_actor, label) => {
			// Lists: root, .obsidx, then a.
			if (label === "A:list" && ++lists === 3) {
				s.sched.onPoint = undefined;
				s.server.admin.deletePermanently({ uuid: a, type: "folder" });
			}
		};
		await s.run();
		// a was returned by the root listing, then deleted before its own listing.
		expect(s.folderRow(a)?.unconfirmed).toBe(true);
		expect(s.kv.dump("remote").map(([, r]) => fileName(r.meta))).toEqual(["vault.json"]);
	});

	it("runs again after 24 h, or when the device clock moved back", async () => {
		const s = setup();
		await linked(s);
		const lists = () => s.remote.callLog.filter((c) => c === "list").length;
		let n = lists();
		expect(await s.run()).toEqual({ fullListingDone: false });
		expect(lists()).toBe(n);
		await s.putMeta({ lastFullReconcile: s.clock.now() - FULL_LISTING_PERIOD_MS });
		expect(await s.run()).toEqual({ fullListingDone: true });
		n = lists();
		await s.putMeta({ lastFullReconcile: s.clock.now() + 60_000 });
		expect(await s.run()).toEqual({ fullListingDone: true });
		expect(lists()).toBeGreaterThan(n);
	});

	it("runs when a stream has no high-water", async () => {
		const s = setup();
		await linked(s);
		await s.putMeta({ deltaHighWater: { files: s.getMeta().deltaHighWater.files, folders: null } });
		expect(await s.run()).toEqual({ fullListingDone: true });
	});

	it("propagates listing errors other than 404; the listing resumes next time", async () => {
		const s = setup();
		await s.ready;
		const r = remoteWith(s.remote, { list: () => Promise.reject(httpError(401)) });
		await expect(s.run(newCtx(), r)).rejects.toMatchObject({ status: 401 });
		expect(s.getMeta().lastFullReconcile).toBeNull();
		expect(await s.run()).toEqual({ fullListingDone: true });
	});

	it("needs a linked vault", async () => {
		const s = setup();
		await s.ready;
		await s.kv.transact((tx) => tx.delete("meta", "meta"));
		await expect(s.run()).rejects.toThrow("no meta row");
	});
});

describe('requested full listing (§9 "Suspension", v3.36)', () => {
	it("a request lists the whole vault instead of walking a delta that is not due", async () => {
		const s = setup();
		await linked(s);
		const lists = () => s.remote.callLog.filter((c) => c === "list").length;
		const n = lists();
		expect(await ingest(s.remote, s.kv, s.clock, newCtx(), 1)).toEqual({ fullListingDone: true });
		expect(lists()).toBeGreaterThan(n);
		expect(s.getMeta().lastFullReconcile).toBe(s.clock.now());
		expect(s.getMeta().listing).toBeUndefined();
	});

	it("an interrupted requested listing is resumed for the same request, restarted for another or a due one", async () => {
		const s = setup();
		await linked(s);
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		s.server.admin.mkdir(a, "b");
		const crashAt = (n: number) => {
			let lists = 0;
			s.sched.onPoint = (actor, label) => {
				if (label === "A:list" && ++lists === n) s.sched.crash(actor);
			};
		};
		// A due listing interrupted after two folders.
		await s.putMeta({ lastFullReconcile: null });
		crashAt(3);
		void s.run();
		await new Promise((r) => setImmediate(r));
		s.sched.onPoint = undefined;
		expect(s.getMeta().listing).toMatchObject({ doneFolders: [s.root, s.obsidx] });
		expect(s.getMeta().listing?.request).toBeUndefined();
		// A request does not resume it: it starts over from the root, and is interrupted in turn.
		s.restart();
		crashAt(2);
		void ingest(s.remote, s.kv, s.clock, newCtx(), 1);
		await new Promise((r) => setImmediate(r));
		s.sched.onPoint = undefined;
		expect(s.getMeta().listing).toMatchObject({ doneFolders: [s.root], request: 1 });
		// The same request resumes it: the root is not listed again (.obsidx and a, then the crash on b).
		s.restart();
		const calls = s.remote.callLog.length;
		crashAt(3);
		void ingest(s.remote, s.kv, s.clock, newCtx(), 1);
		await new Promise((r) => setImmediate(r));
		s.sched.onPoint = undefined;
		expect(s.remote.callLog.slice(calls).filter((c) => c === "list")).toHaveLength(2);
		expect(s.getMeta().listing?.request).toBe(1);
		expect(new Set(s.getMeta().listing?.doneFolders)).toEqual(new Set([s.root, s.obsidx, a]));
		// A newer request (another anomaly meanwhile) starts over and completes.
		s.restart();
		const again = s.remote.callLog.length;
		expect(await ingest(s.remote, s.kv, s.clock, newCtx(), 2)).toEqual({ fullListingDone: true });
		expect(s.remote.callLog.slice(again).filter((c) => c === "list")).toHaveLength(4);
		expect(s.getMeta().listing).toBeUndefined();
	});
});

// ---------------------------------------------------------------- delta

describe("delta walk (§2 step 1)", () => {
	it("records new files and folders and moves each high-water to the last item of its last page", async () => {
		const s = setup();
		await linked(s);
		const a = s.server.admin.mkdir(s.root, "a");
		s.tick();
		const f = s.server.admin.upload(a.uuid, "x.md", enc.encode("1"));
		expect(await s.run()).toEqual({ fullListingDone: false });
		expect(s.folderRow(a.uuid)).toMatchObject({ parentUuid: s.root, name: "a" });
		expect(s.fileRow(f.uuid)?.meta).toEqual(f);
		expect(s.getMeta().deltaHighWater).toEqual({ files: f.updatedAt, folders: a.updatedAt });
	});

	it("asks since = high-water − 2 min with pages of 1000", async () => {
		const s = setup();
		await linked(s);
		const queries: SyncQuery[] = [];
		const r = remoteWith(s.remote, {
			filesDelta: (q) => {
				queries.push(q);
				return s.remote.filesDelta(q);
			},
		});
		const hw = s.getMeta().deltaHighWater.files ?? "";
		await s.run(newCtx(), r);
		expect(queries).toEqual([{ updatedAt: iso(Date.parse(hw) - DELTA_OVERLAP_MS), limit: 1000 }]);
	});

	it("commits one transaction per page; a crash keeps the pages already committed", async () => {
		const s = setup();
		await linked(s);
		const uploads = ["1.md", "2.md", "3.md"].map((n) => {
			s.tick();
			return s.server.admin.upload(s.root, n, enc.encode(n));
		});
		const r = smallPages(s.remote, 2);
		let pages = 0;
		s.sched.onPoint = (actor, label) => {
			if (label === "A:filesDelta" && ++pages === 2) s.sched.crash(actor);
		};
		void s.run(newCtx(), r);
		await new Promise((res) => setImmediate(res));
		s.sched.onPoint = undefined;
		// Page [vault.json, 1.md] committed; the second request died.
		expect(s.getMeta().deltaHighWater.files).toBe(uploads[0]?.updatedAt);
		expect(s.fileRow(uploads[1]?.uuid ?? "")).toBeUndefined();
		s.restart();
		await s.run(newCtx(), r);
		expect(s.fileRow(uploads[2]?.uuid ?? "")).toBeDefined();
		expect(s.getMeta().deltaHighWater.files).toBe(uploads[2]?.updatedAt);
	});

	it("goes on past a page whose items were all refused by the shape checks", async () => {
		const s = setup();
		await linked(s);
		const uploads = ["1.md", "2.md", "3.md"].map((n) => {
			s.tick();
			return s.server.admin.upload(s.root, n, enc.encode(n));
		});
		// Page 1 [vault.json, 1.md] comes back refused (dropped by dto.ts keepValid), cursor still set.
		const refused = new Set([s.vaultJson, uploads[0]?.uuid]);
		const small = smallPages(s.remote, 2);
		const r = remoteWith(s.remote, {
			filesDelta: async (q) => {
				const page = await small.filesDelta(q);
				const items = page.items.filter((f) => !refused.has(f.uuid));
				return { ...page, items, dropped: page.items.length - items.length };
			},
			foldersDelta: (q) => small.foldersDelta(q),
		});
		await s.run(newCtx(), r);
		expect(s.fileRow(uploads[2]?.uuid ?? "")).toBeDefined();
		expect(s.getMeta().deltaHighWater.files).toBe(uploads[2]?.updatedAt);
	});

	it("an empty page commits nothing", async () => {
		const s = setup();
		await linked(s);
		const future = iso(s.sched.now + 10 * 60_000);
		await s.putMeta({ deltaHighWater: { files: future, folders: future } });
		const before = s.kv.commits;
		await s.run();
		expect(s.kv.commits).toBe(before);
	});

	it("never moves a high-water back", async () => {
		const s = setup();
		await linked(s);
		const future = iso(s.sched.now + 60_000);
		await s.putMeta({ deltaHighWater: { files: future, folders: future } });
		await s.run();
		expect(s.getMeta().deltaHighWater).toEqual({ files: future, folders: future });
	});

	it("joins folders by fixed point and lists a newly attached folder recursively", async () => {
		const s = setup();
		const outside = s.server.admin.mkdir(s.server.accountRoot, "elsewhere").uuid;
		const a = s.server.admin.mkdir(outside, "a").uuid;
		const b = s.server.admin.mkdir(a, "b").uuid;
		const old = s.server.admin.upload(b, "old.md", enc.encode("old")).uuid;
		await linked(s);
		// b changes first (earlier updatedAt), then a enters the root: b's parent is unknown on its page.
		s.server.admin.renameFolder(b, "b2");
		s.tick();
		s.server.admin.moveFolder(a, s.root);
		await s.run(newCtx(), smallPages(s.remote, 1));
		expect(s.folderRow(a)).toMatchObject({ parentUuid: s.root });
		expect(s.folderRow(b)).toMatchObject({ parentUuid: a, name: "b2" });
		// old.md predates the window: only the recursive listing finds it.
		expect(s.fileRow(old)?.meta.folderUuid).toBe(b);
		// One listing: a; b is covered by it.
		expect(s.remote.callLog.filter((c) => c === "list")).toHaveLength(2 + 2);
	});

	it("ignores foreign folders and files", async () => {
		const s = setup();
		await linked(s);
		const foreign = s.server.admin.mkdir(s.server.accountRoot, "other").uuid;
		const sub = s.server.admin.mkdir(foreign, "sub").uuid;
		const file = s.server.admin.upload(sub, "f.md", enc.encode("x")).uuid;
		await s.run();
		expect(s.folderRow(foreign)).toBeUndefined();
		expect(s.folderRow(sub)).toBeUndefined();
		expect(s.fileRow(file)).toBeUndefined();
	});

	it("a trashed ancestor: the folder row turns TRASHED, its files keep EXISTS (V2)", async () => {
		const s = setup();
		await s.ready;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		const f = s.server.admin.upload(a, "x.md", enc.encode("x")).uuid;
		await s.run();
		s.tick();
		s.server.admin.trash([{ uuid: a, type: "folder" }]);
		await s.run();
		expect(s.folderRow(a)?.status).toBe("TRASHED");
		expect(s.fileRow(f)?.meta.status).toBe("EXISTS");
	});

	it("keeps following a known file that leaves the vault", async () => {
		const s = setup();
		await s.ready;
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x")).uuid;
		await s.run();
		s.tick();
		s.server.admin.move(f, s.server.accountRoot);
		await s.run();
		expect(s.fileRow(f)?.meta.folderUuid).toBe(s.server.accountRoot);
	});

	it("a known folder moved out keeps its row, with its new parent", async () => {
		const s = setup();
		await s.ready;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		await s.run();
		s.tick();
		s.server.admin.moveFolder(a, s.server.accountRoot);
		await s.run();
		expect(s.folderRow(a)?.parentUuid).toBe(s.server.accountRoot);
	});

	it("a non-transient delta error falls back to a full listing", async () => {
		const s = setup();
		await linked(s);
		const r = remoteWith(s.remote, { foldersDelta: () => Promise.reject(httpError(400)) });
		expect(await s.run(newCtx(), r)).toEqual({ fullListingDone: true });
	});

	it("auth and transient delta errors propagate (after the read retries)", async () => {
		const s = setup();
		await linked(s);
		const auth = remoteWith(s.remote, { filesDelta: () => Promise.reject(httpError(401)) });
		await expect(s.run(newCtx(), auth)).rejects.toThrow(InternxtHttpError);
		const busy = remoteWith(s.remote, { foldersDelta: () => Promise.reject(httpError(503)) });
		const p = s.run(newCtx(), busy).catch((e: unknown) => e);
		for (let i = 0; i < 4; i++) {
			await new Promise((r) => setImmediate(r));
			await s.sched.advance(60_000);
		}
		expect(await p).toMatchObject({ status: 503 });
	});
});

// ---------------------------------------------------------------- direct reads

/** A remote row as kv-rows stores it. */
function row(meta: FileMeta, unconfirmed = false): RemoteRow {
	return { meta, firstSeenAt: 0, observations: 1, unconfirmed };
}

describe("resolveUnconfirmed (§2 step 1)", () => {
	it("reads unconfirmed folders then files; a 404 is recorded as DELETED", async () => {
		const s = setup();
		await linked(s);
		const a = s.server.admin.mkdir(s.root, "a");
		const f = s.server.admin.upload(a.uuid, "x.md", enc.encode("x"));
		const ghost: FileMeta = { ...f, uuid: "ghost-file" };
		const ghostFolder: FolderRow = {
			parentUuid: s.root,
			name: "g",
			status: "EXISTS",
			updatedAt: a.updatedAt,
			unconfirmed: true,
		};
		await s.kv.transact(async (tx) => {
			await tx.put("folders", a.uuid, {
				parentUuid: s.root,
				name: "a",
				status: "EXISTS",
				updatedAt: a.updatedAt,
				unconfirmed: true,
			});
			await tx.put("folders", "ghost-folder", ghostFolder);
			await tx.put("remote", f.uuid, row(f, true));
			await tx.put("remote", ghost.uuid, row(ghost, true));
			await tx.put("remote", "confirmed", row({ ...f, uuid: "confirmed" }));
		});
		const calls = s.remote.callLog.length;
		await resolveUnconfirmed(s.remote, s.kv, s.clock, newCtx());
		expect(s.folderRow(a.uuid)?.unconfirmed).toBe(false);
		expect(s.folderRow("ghost-folder")).toMatchObject({ status: "DELETED", unconfirmed: false });
		expect(s.fileRow(f.uuid)).toMatchObject({ unconfirmed: false });
		expect(s.fileRow(ghost.uuid)).toMatchObject({ unconfirmed: false, meta: { status: "DELETED" } });
		expect(s.remote.callLog.slice(calls).sort()).toEqual(["getFile", "getFile", "getFolder", "getFolder"]);
	});

	it("propagates errors other than 404", async () => {
		const s = setup();
		await linked(s);
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x"));
		await s.kv.transact((tx) => tx.put("remote", f.uuid, row(f, true)));
		const r = remoteWith(s.remote, { getFile: () => Promise.reject(httpError(401)) });
		await expect(resolveUnconfirmed(r, s.kv, s.clock, newCtx())).rejects.toMatchObject({ status: 401 });
	});
});

describe("refused direct reads (dto.ts InvalidResponseError)", () => {
	const refused = () => Promise.reject(new InvalidResponseError("get meta", "status"));

	it("resolveUnconfirmed leaves a refused row unconfirmed and goes on with the others", async () => {
		const s = setup();
		await linked(s);
		const a = s.server.admin.mkdir(s.root, "a");
		const bad = s.server.admin.upload(s.root, "bad.md", enc.encode("b"));
		const good = s.server.admin.upload(s.root, "good.md", enc.encode("g"));
		await s.kv.transact(async (tx) => {
			await tx.put("folders", a.uuid, {
				parentUuid: s.root,
				name: "a",
				status: "EXISTS",
				updatedAt: a.updatedAt,
				unconfirmed: true,
			});
			await tx.put("remote", bad.uuid, row(bad, true));
			await tx.put("remote", good.uuid, row(good, true));
		});
		const r = remoteWith(s.remote, {
			getFile: (u) => (u === bad.uuid ? refused() : s.remote.getFile(u)),
			getFolder: (u) => (u === a.uuid ? refused() : s.remote.getFolder(u)),
		});
		await resolveUnconfirmed(r, s.kv, s.clock, newCtx());
		expect(s.fileRow(bad.uuid)).toMatchObject({ unconfirmed: true, meta: { status: "EXISTS" } });
		expect(s.folderRow(a.uuid)).toMatchObject({ unconfirmed: true, status: "EXISTS" });
		expect(s.fileRow(good.uuid)?.unconfirmed).toBe(false);
	});

	it("rereadForPlan: a refused read is no second proof; a refused ancestor ends the chain", async () => {
		const s = setup();
		await linked(s);
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x")).uuid;
		const g = s.server.admin.upload(s.root, "y.md", enc.encode("y")).uuid;
		const d = s.server.admin.mkdir(s.root, "d").uuid;
		await s.run();
		const now = s.clock.now();
		const pending = {
			"x.md": { uuid: f, firstAt: now - DELAY },
			"y.md": { uuid: g, firstAt: now - DELAY },
			d: { uuid: d, firstAt: now - DELAY, folder: true as const },
		};
		const r = remoteWith(s.remote, {
			getFile: (u) => (u === f ? refused() : s.remote.getFile(u)),
			getFolder: (u) => (u === d ? refused() : s.remote.getFolder(u)),
		});
		const direct = await rereadForPlan(r, s.kv, s.clock, newCtx(), [f], pending, DELAY);
		expect([...direct]).toEqual([g]);
		expect(s.fileRow(f)?.meta.status).toBe("EXISTS");
		expect(s.folderRow(d)?.status).toBe("EXISTS");
	});
});

describe("rereadForPlan (§2 'Renommage distant', 'D*')", () => {
	it("re-reads the previous plan's uuids: one more observation in a new cycle", async () => {
		const s = setup();
		await s.ready;
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x")).uuid;
		await s.run();
		expect(s.fileRow(f)?.observations).toBe(1);
		await rereadForPlan(s.remote, s.kv, s.clock, newCtx(), [f], {}, DELAY);
		expect(s.fileRow(f)?.observations).toBe(2);
	});

	it("reads matured pending deletes only, with the getFolder of their uncertain ancestors", async () => {
		const s = setup();
		await s.ready;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		const f = s.server.admin.upload(a, "x.md", enc.encode("x")).uuid;
		const young = s.server.admin.upload(s.root, "y.md", enc.encode("y")).uuid;
		await s.run();
		s.tick();
		s.server.admin.trash([{ uuid: a, type: "folder" }]);
		await s.putMeta({ lastFullReconcile: s.clock.now() });
		await s.run();
		s.tick();
		s.server.admin.restore({ uuid: a, type: "folder" });
		const now = s.clock.now();
		const calls = s.remote.callLog.length;
		const direct = await rereadForPlan(
			s.remote,
			s.kv,
			s.clock,
			newCtx(),
			[],
			{
				"a/x.md": { uuid: f, firstAt: now - DELAY },
				"y.md": { uuid: young, firstAt: now - DELAY + 1 },
			},
			DELAY,
		);
		expect(s.remote.callLog.slice(calls)).toEqual(["getFile", "getFolder"]);
		// Only the pending deletes read directly may confirm a D* proof (§2 "D*").
		expect([...direct]).toEqual([f]);
		expect(s.folderRow(a)?.status).toBe("EXISTS");
	});

	it("matures pending deletes at the configured delay", async () => {
		const s = setup();
		await linked(s);
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x")).uuid;
		const now = s.clock.now();
		const pending = { "x.md": { uuid: f, firstAt: now - 15_000 } };
		expect([...(await rereadForPlan(s.remote, s.kv, s.clock, newCtx(), [], pending, 15_000))]).toEqual([f]);
		expect((await rereadForPlan(s.remote, s.kv, s.clock, newCtx(), [], pending, 60_000)).size).toBe(0);
	});

	it("does not read anything when nothing is due", async () => {
		const s = setup();
		await linked(s);
		const calls = s.remote.callLog.length;
		expect((await rereadForPlan(s.remote, s.kv, s.clock, newCtx(), [], {}, DELAY)).size).toBe(0);
		expect(s.remote.callLog.length).toBe(calls);
	});

	it("a 404 on a known file is DELETED; on an unknown uuid nothing is recorded", async () => {
		const s = setup();
		await linked(s);
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x"));
		await s.kv.transact((tx) => tx.put("remote", "gone", row({ ...f, uuid: "gone" })));
		await rereadForPlan(s.remote, s.kv, s.clock, newCtx(), ["gone", "never-seen"], {}, DELAY);
		expect(s.fileRow("gone")?.meta.status).toBe("DELETED");
		expect(s.fileRow("never-seen")).toBeUndefined();
	});

	it("an ancestor chain that reaches the root stores the unknown folders; a foreign one does not", async () => {
		const s = setup();
		await linked(s);
		const outside = s.server.admin.mkdir(s.server.accountRoot, "outside").uuid;
		const inner = s.server.admin.mkdir(outside, "inner").uuid;
		const a = s.server.admin.mkdir(s.root, "a").uuid;
		const b = s.server.admin.mkdir(a, "b").uuid;
		const fIn = s.server.admin.upload(b, "in.md", enc.encode("1"));
		const fOut = s.server.admin.upload(inner, "out.md", enc.encode("2"));
		await s.kv.transact(async (tx) => {
			await tx.put("remote", fIn.uuid, row(fIn));
			await tx.put("remote", fOut.uuid, row(fOut));
		});
		const now = s.clock.now();
		await rereadForPlan(
			s.remote,
			s.kv,
			s.clock,
			newCtx(),
			[],
			{
				"in.md": { uuid: fIn.uuid, firstAt: now - DELAY },
				"out.md": { uuid: fOut.uuid, firstAt: now - DELAY },
			},
			DELAY,
		);
		expect(s.folderRow(a)?.parentUuid).toBe(s.root);
		expect(s.folderRow(b)?.parentUuid).toBe(a);
		expect(s.folderRow(outside)).toBeUndefined();
		expect(s.folderRow(inner)).toBeUndefined();
	});

	it("a 404 on an ancestor: a known one is recorded DELETED, an unknown one ends the chain", async () => {
		const s = setup();
		await linked(s);
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x"));
		const known: FolderRow = {
			parentUuid: s.root,
			name: "k",
			status: "TRASHED",
			updatedAt: f.updatedAt,
			unconfirmed: false,
		};
		await s.kv.transact(async (tx) => {
			await tx.put("folders", "known-gone", known);
			await tx.put("remote", "in-known", row({ ...f, uuid: "in-known", folderUuid: "known-gone" }));
			await tx.put("remote", "in-unknown", row({ ...f, uuid: "in-unknown", folderUuid: "unknown-gone" }));
		});
		const r = remoteWith(s.remote, {
			getFile: async (u) => {
				const base = s.fileRow(u)?.meta as FileMeta;
				return { ...base };
			},
		});
		const now = s.clock.now();
		await rereadForPlan(
			r,
			s.kv,
			s.clock,
			newCtx(),
			[],
			{
				"k/x.md": { uuid: "in-known", firstAt: now - DELAY },
				"u/x.md": { uuid: "in-unknown", firstAt: now - DELAY },
			},
			DELAY,
		);
		expect(s.folderRow("known-gone")?.status).toBe("DELETED");
		expect(s.folderRow("unknown-gone")).toBeUndefined();
	});

	it("propagates errors other than 404 on an ancestor", async () => {
		const s = setup();
		await linked(s);
		const f = s.server.admin.upload(s.root, "x.md", enc.encode("x"));
		const g = { ...f, uuid: "g", folderUuid: "trashed" };
		const trashed: FolderRow = {
			parentUuid: s.root,
			name: "t",
			status: "TRASHED",
			updatedAt: f.updatedAt,
			unconfirmed: false,
		};
		await s.kv.transact(async (tx) => {
			await tx.put("folders", "trashed", trashed);
			await tx.put("remote", "g", row(g));
		});
		const r = remoteWith(s.remote, {
			getFile: () => Promise.resolve(g),
			getFolder: () => Promise.reject(httpError(401)),
		});
		const now = s.clock.now();
		await expect(
			rereadForPlan(r, s.kv, s.clock, newCtx(), [], { "t/x.md": { uuid: "g", firstAt: now - DELAY } }, DELAY),
		).rejects.toMatchObject({ status: 401 });
	});
});
