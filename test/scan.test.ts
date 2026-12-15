/** Local snapshot (§2 step 4): hashing only when needed, quiet delay, temporaries, engineWrites. */

import { describe, expect, it } from "vitest";

import { DISPLACED_DIR, PARTIAL_DIR, QUIET_MS, scanLocal, sha256Hex } from "../src/sync/scan";
import type { BaseRow, DeviceProfile, EngineWrite, VaultFs } from "../src/sync/types";
import { FakeVault, type FakeVaultOptions, FsError } from "./sim/fake-vault";
import { InMemoryKvStore } from "./sim/kv";
import { Rng } from "./sim/rng";
import { ManualSched } from "./sim/scheduler";

const enc = new TextEncoder();
const sha = (s: string) => sha256Hex(enc.encode(s));
const OLD = 60_000;

function setup(opts: FakeVaultOptions = {}) {
	const sched = new ManualSched();
	const app = sched.actor("app");
	const ui = sched.actor("ui");
	const vault = new FakeVault(
		"A",
		sched,
		new Rng(1),
		() => sched.now,
		{ engine: () => app, ui: () => ui },
		undefined,
		opts,
	);
	const kv = new InMemoryKvStore(sched, () => app);
	/** Seeds a file last written a minute ago (outside the quiet delay). */
	const seed = (path: string, text: string, age = OLD) => {
		vault.seed(path, text, sched.now - age);
	};
	const baseRow = (path: string, text: string, extra: Partial<BaseRow> = {}): BaseRow => ({
		uuid: `u-${path}`,
		folderUuid: "f",
		fileId: "fid",
		size: enc.encode(text).byteLength,
		rMtime: "2026-09-01T00:00:00.000Z",
		updatedAt: "2026-09-01T00:00:00.000Z",
		sha256: sha(text),
		lMtime: vault.mtimeOf(path) ?? 0,
		lSize: enc.encode(text).byteLength,
		verifyOnce: false,
		...extra,
	});
	const putBase = (path: string, row: BaseRow) => kv.transact((tx) => tx.put("base", path, row));
	const scan = (
		inScope: (p: string) => boolean = () => true,
		active: ReadonlySet<string> = new Set(),
		fs?: VaultFs,
		device?: DeviceProfile,
	) => scanLocal(fs ?? vault, vault, kv, inScope, sched.now, active, undefined, device);
	return { sched, vault, kv, seed, baseRow, putBase, scan };
}

/** A VaultFs over `v` with some methods replaced. */
function fsWith(v: FakeVault, over: Partial<VaultFs>): VaultFs {
	return {
		list: (d) => v.list(d),
		stat: (p) => v.stat(p),
		read: (p) => v.read(p),
		readRange: (p, o, l) => v.readRange(p, o, l),
		append: (p, b, m) => v.append(p, b, m),
		writeNew: (p, b, m) => v.writeNew(p, b, m),
		rename: (a, b) => v.rename(a, b),
		exists: (p, c) => v.exists(p, c),
		mkdir: (p) => v.mkdir(p),
		remove: (p) => v.remove(p),
		rmdir: (p) => v.rmdir(p),
		trash: (p) => v.trash(p),
		probeCaseSensitive: () => v.probeCaseSensitive(),
		...over,
	};
}

describe("hashing (§1 'Changement local')", () => {
	it("hashes a file without a base row and records its disk name and stat", async () => {
		const { seed, scan, vault } = setup();
		seed("notes/a.md", "hello");
		const r = await scan();
		expect(r.local.get("notes/a.md")).toEqual({
			path: "notes/a.md",
			diskName: "a.md",
			mtime: vault.mtimeOf("notes/a.md"),
			size: 5,
			sha256: sha("hello"),
			quiet: false,
		});
		expect(r.hashRefresh).toEqual([]);
	});

	it("does not read a file whose (mtime, size) matches the cached stat", async () => {
		const { seed, scan, vault, baseRow, putBase, kv } = setup();
		seed("a.md", "hello");
		await putBase("a.md", baseRow("a.md", "hello"));
		const commits = kv.commits;
		const r = await scan();
		expect(r.local.get("a.md")?.sha256).toBeUndefined();
		expect(vault.stats.reads).toEqual([]);
		expect(kv.commits).toBe(commits);
	});

	it("rehashes on a changed mtime; finding the base hash refreshes the cached stat in one transaction", async () => {
		const { seed, scan, baseRow, putBase, kv, vault } = setup();
		seed("a.md", "hello");
		await putBase("a.md", baseRow("a.md", "hello", { lMtime: 1 }));
		const commits = kv.commits;
		const r = await scan();
		const mtime = vault.mtimeOf("a.md") ?? 0;
		expect(r.local.get("a.md")?.sha256).toBe(sha("hello"));
		expect(r.hashRefresh).toEqual([{ path: "a.md", lMtime: mtime, lSize: 5 }]);
		expect(kv.dump("base")[0]?.[1]).toMatchObject({ lMtime: mtime, lSize: 5, verifyOnce: false });
		expect(kv.commits).toBe(commits + 1);
	});

	it("rehashes on a changed size and on a missing cached stat", async () => {
		const { seed, scan, baseRow, putBase } = setup();
		seed("a.md", "hello");
		seed("b.md", "world");
		await putBase("a.md", baseRow("a.md", "hello", { lSize: 99 }));
		const noStat = baseRow("b.md", "world");
		delete noStat.lMtime;
		delete noStat.lSize;
		await putBase("b.md", noStat);
		const r = await scan();
		expect(r.local.get("a.md")?.sha256).toBe(sha("hello"));
		expect(r.local.get("b.md")?.sha256).toBe(sha("world"));
		expect(r.hashRefresh.map((h) => h.path).sort()).toEqual(["a.md", "b.md"]);
	});

	it("rehashes a verifyOnce row even when the stat matches, then lowers verifyOnce", async () => {
		const { seed, scan, baseRow, putBase, kv } = setup();
		seed("a.md", "hello");
		await putBase("a.md", baseRow("a.md", "hello", { verifyOnce: true }));
		const r = await scan();
		expect(r.local.get("a.md")?.sha256).toBe(sha("hello"));
		expect(kv.dump("base")[0]?.[1].verifyOnce).toBe(false);
	});

	it("a changed content gets its new hash and keeps the base row as is", async () => {
		const { seed, scan, baseRow, putBase, kv } = setup();
		seed("a.md", "hello");
		const row = baseRow("a.md", "old!!", { lMtime: 1 });
		await putBase("a.md", row);
		const r = await scan();
		expect(r.local.get("a.md")?.sha256).toBe(sha("hello"));
		expect(r.hashRefresh).toEqual([]);
		expect(kv.dump("base")[0]?.[1]).toEqual(row);
	});

	it("a file that changes while being read is deferred (quiet), without a hash or refresh", async () => {
		const { seed, scan, baseRow, putBase, sched, vault } = setup();
		seed("a.md", "hello");
		await putBase("a.md", baseRow("a.md", "hello", { verifyOnce: true }));
		sched.onPoint = (_actor, label) => {
			if (label === "A:fs:read") {
				sched.onPoint = undefined;
				vault.userWrite("a.md", enc.encode("hello, world"));
			}
		};
		const r = await scan();
		expect(r.local.get("a.md")).toMatchObject({ quiet: true, size: 5 });
		expect(r.local.get("a.md")?.sha256).toBeUndefined();
		expect(r.hashRefresh).toEqual([]);
	});

	it("a read error on a file that still exists defers it instead of hiding it", async () => {
		const { seed, scan, vault } = setup();
		seed("a.md", "hello");
		const fs = fsWith(vault, {
			read: () => Promise.reject(new FsError("EBUSY", "a.md")),
		});
		const r = await scan(undefined, undefined, fs);
		expect(r.local.get("a.md")).toMatchObject({ quiet: true });
		expect(r.local.get("a.md")?.sha256).toBeUndefined();
	});

	it("a file that vanishes during the scan is left out", async () => {
		const { seed, scan, vault } = setup();
		seed("gone-before-stat.md", "x");
		seed("gone-during-read.md", "y");
		seed("gone-after-read.md", "z");
		let afterRead = false;
		const fs = fsWith(vault, {
			stat: async (p) => {
				if (p === "gone-before-stat.md") return null;
				if (p === "gone-after-read.md" && afterRead) return null;
				return vault.stat(p);
			},
			read: async (p) => {
				if (p === "gone-during-read.md") {
					vault.userDelete(p);
					throw new FsError("ENOENT", p);
				}
				afterRead = true;
				return vault.read(p);
			},
		});
		const r = await scan(undefined, undefined, fs);
		expect([...r.local.keys()]).toEqual([]);
	});

	it("keys entries by NFC path and keeps the exact on-disk name", async () => {
		const { seed, scan } = setup();
		const nfd = "Café.md";
		seed(nfd, "x");
		const r = await scan();
		expect(r.local.get("Café.md")).toMatchObject({ path: "Café.md", diskName: nfd });
	});

	it("a subfolder deleted after its parent was listed is left out, as deleted", async () => {
		const { seed, scan, vault } = setup();
		seed("a.md", "x");
		seed("g/h.md", "y");
		seed("g/k/l.md", "z");
		const fs = fsWith(vault, {
			list: async (d) => {
				const listed = await vault.list(d);
				if (d === "") vault.userDelete("g");
				return listed;
			},
		});
		const r = await scan(undefined, undefined, fs);
		expect([...r.local.keys()]).toEqual(["a.md"]);
		expect([...r.folders.keys()]).toEqual([]);
	});

	it("propagates list errors (a missing entry would read as a deletion)", async () => {
		const { seed, scan, vault } = setup();
		seed("a.md", "x");
		const fs = fsWith(vault, { list: () => Promise.reject(new FsError("EACCES", "")) });
		await expect(scan(undefined, undefined, fs)).rejects.toThrow("EACCES");
	});
});

describe("quiet delay (§2 step 4)", () => {
	it("a file written less than 5 s ago is quiet and not hashed", async () => {
		const { seed, scan, vault } = setup();
		seed("a.md", "x", QUIET_MS - 1);
		const r = await scan();
		expect(r.local.get("a.md")).toMatchObject({ quiet: true });
		expect(r.local.get("a.md")?.sha256).toBeUndefined();
		expect(vault.stats.reads).toEqual([]);
	});

	it("a file written exactly 5 s ago is not quiet", async () => {
		const { seed, scan } = setup();
		seed("a.md", "x", QUIET_MS);
		expect((await scan()).local.get("a.md")?.quiet).toBe(false);
	});

	it("a keystroke less than 5 s ago makes the file quiet", async () => {
		const { seed, scan, vault, sched } = setup();
		seed("a.md", "x");
		vault.userEdit("a.md", "xy");
		await sched.advance(QUIET_MS - 1);
		expect((await scan()).local.get("a.md")?.quiet).toBe(true);
	});

	it("an mtime far in the future (another device's clock) is not quiet", async () => {
		const { seed, scan } = setup();
		seed("a.md", "x", -10 * 60_000);
		expect((await scan()).local.get("a.md")?.quiet).toBe(false);
	});
});

describe("scope, temporaries and displaced files (§4, §8)", () => {
	it("drops out-of-scope files and does not descend into out-of-scope folders", async () => {
		const { seed, scan, vault } = setup();
		seed("keep.md", "1");
		seed("private/x.md", "2");
		seed("drop.tmp", "3");
		const listed: string[] = [];
		const fs = fsWith(vault, {
			list: (d) => {
				listed.push(d);
				return vault.list(d);
			},
		});
		const r = await scan((p) => !p.startsWith("private") && !p.endsWith(".tmp"), undefined, fs);
		expect([...r.local.keys()]).toEqual(["keep.md"]);
		expect(listed).not.toContain("private");
	});

	it("routes local temporaries to the temporaries manager, wherever they are named", async () => {
		const { seed, scan } = setup();
		seed("a.png.obsidx-tmp-abcdefghijkl", "1");
		seed("dir/.obsidx-tmp-abcdefghijkl-12345678-a.md", "2");
		const inScope = (p: string) => !p.includes(".obsidx-tmp");
		const r = await scan(inScope);
		expect(r.localTemps.sort()).toEqual([
			"a.png.obsidx-tmp-abcdefghijkl",
			"dir/.obsidx-tmp-abcdefghijkl-12345678-a.md",
		]);
		expect(r.local.size).toBe(0);
	});

	it("lists .obsidx/displaced and skips the rest of .obsidx", async () => {
		const { seed, scan } = setup();
		seed(`${DISPLACED_DIR}/abcdefghijkl`, "1");
		seed(".obsidx/base.json", "{}");
		seed(".obsidx/vault-id", "v");
		const r = await scan();
		expect(r.displaced).toEqual([`${DISPLACED_DIR}/abcdefghijkl`]);
		expect(r.local.size).toBe(0);
		expect(r.localTemps).toEqual([]);
	});

	it("skips .obsidx in any case on a case-insensitive disk", async () => {
		const { seed, scan } = setup({ caseSensitive: false });
		seed(".OBSIDX/base.json", "{}");
		expect((await scan()).local.size).toBe(0);
	});

	it("no displaced folder: no displaced files", async () => {
		const { seed, scan } = setup();
		seed("a.md", "1");
		expect((await scan()).displaced).toEqual([]);
	});

	it("skips the paths of started journal ops", async () => {
		const { seed, scan } = setup();
		seed("busy.png", "1");
		seed("free.png", "2");
		const r = await scan(undefined, new Set(["busy.png"]));
		expect([...r.local.keys()]).toEqual(["free.png"]);
	});
});

describe("engineWrites clearing (§2 'Écritures locales sûres' step 3)", () => {
	const ew = (written: string): EngineWrite => ({
		prevBase: { fileId: "p", sha256: sha("prev") },
		written: { fileId: "w", sha256: sha(written) },
		at: 0,
	});
	const putEw = (kv: InMemoryKvStore, path: string, row: EngineWrite) =>
		kv.transact((tx) => tx.put("engineWrites", path, row));

	it("clears the record when the disk holds `written` (fresh hash) and no view differs", async () => {
		const { seed, scan, kv } = setup();
		seed("a.md", "merged");
		await putEw(kv, "a.md", ew("merged"));
		const r = await scan();
		expect(r.engineWritesCleared).toEqual(["a.md"]);
		expect(kv.dump("engineWrites")).toEqual([]);
	});

	it("clears it on a cached-stat hit too, and when the open views hold `written`", async () => {
		const { seed, scan, kv, baseRow, putBase, vault } = setup();
		seed("a.md", "merged");
		await putBase("a.md", baseRow("a.md", "merged"));
		await putEw(kv, "a.md", ew("merged"));
		vault.userOpen("a.md");
		expect((await scan()).engineWritesCleared).toEqual(["a.md"]);
	});

	it("keeps it while an open view holds other text (mobile stale buffer)", async () => {
		const { seed, scan, kv, vault, sched } = setup({ mobile: true });
		seed("a.md", "before");
		vault.userOpen("a.md");
		vault.userWrite("a.md", enc.encode("merged"), sched.now - OLD);
		await putEw(kv, "a.md", ew("merged"));
		expect(vault.openViewData("a.md")).toEqual(["before"]);
		const r = await scan();
		expect(r.engineWritesCleared).toEqual([]);
		expect(kv.dump("engineWrites")).toHaveLength(1);
	});

	it("keeps it when the disk differs from `written`, the file is absent, quiet, or unhashed", async () => {
		const { seed, scan, kv, baseRow, putBase } = setup();
		seed("other.md", "user text");
		seed("quiet.md", "merged", 0);
		await putEw(kv, "other.md", ew("merged"));
		await putEw(kv, "absent.md", ew("merged"));
		await putEw(kv, "quiet.md", ew("merged"));
		// A cached hit whose base hash is not `written`: the disk is base, not our write.
		seed("cached.md", "base");
		await putBase("cached.md", baseRow("cached.md", "base"));
		await putEw(kv, "cached.md", ew("merged"));
		const r = await scan();
		expect(r.engineWritesCleared).toEqual([]);
		expect(kv.dump("engineWrites")).toHaveLength(4);
	});
});

describe("streaming hash and partial files (chunked-plan §3, §5)", () => {
	const device: DeviceProfile = {
		platform: "android",
		caseSensitive: true,
		mobile: true,
		maxUploadSize: 1024,
		maxDownloadSize: 1024,
		chunkAbove: 8,
		maxNoteSize: 512,
		name: "A",
	};

	/** The vault with its whole-file reads and ranged reads recorded. */
	function recording(vault: FakeVault) {
		const whole: string[] = [];
		const ranges: [string, number, number][] = [];
		const fs = fsWith(vault, {
			read: (p) => {
				whole.push(p);
				return vault.read(p);
			},
			readRange: (p, o, l) => {
				ranges.push([p, o, l]);
				return vault.readRange(p, o, l);
			},
		});
		return { fs, whole, ranges };
	}

	it("hashes a large binary in ranges, never whole; notes and small files are read whole", async () => {
		const { seed, scan, vault } = setup();
		seed("big.bin", "0123456789abcdef-large");
		seed("small.bin", "12345678");
		seed("long.md", "a note longer than eight bytes");
		const { fs, whole, ranges } = recording(vault);
		const r = await scan(undefined, undefined, fs, device);
		expect(r.local.get("big.bin")?.sha256).toBe(sha("0123456789abcdef-large"));
		expect(r.local.get("long.md")?.sha256).toBe(sha("a note longer than eight bytes"));
		expect(whole.sort()).toEqual(["long.md", "small.bin"]);
		expect(ranges).toEqual([["big.bin", 0, 22]]);
	});

	it("without a device profile every file is read whole (unchanged behaviour)", async () => {
		const { seed, scan, vault } = setup();
		seed("big.bin", "0123456789abcdef-large");
		const { fs, whole, ranges } = recording(vault);
		await scan(undefined, undefined, fs);
		expect(whole).toEqual(["big.bin"]);
		expect(ranges).toEqual([]);
	});

	it("a short ranged read (the file shrank) defers the file instead of hashing it", async () => {
		const { seed, scan, vault } = setup();
		seed("big.bin", "0123456789abcdef-large");
		const fs = fsWith(vault, { readRange: () => Promise.resolve(new Uint8Array(0)) });
		const e = (await scan(undefined, undefined, fs, device)).local.get("big.bin");
		expect(e).toMatchObject({ quiet: true });
		expect(e?.sha256).toBeUndefined();
	});

	it("lists .obsidx/partial apart, never as user files or temporaries", async () => {
		const { seed, scan } = setup();
		seed(`${PARTIAL_DIR}/abcdefghijkl`, "torn");
		const r = await scan();
		expect(r.partials).toEqual([`${PARTIAL_DIR}/abcdefghijkl`]);
		expect(r.local.size).toBe(0);
		expect(r.localTemps).toEqual([]);
		expect(r.displaced).toEqual([]);
	});

	it("no partial folder: no partial files", async () => {
		const { seed, scan } = setup();
		seed("a.md", "1");
		expect((await scan()).partials).toEqual([]);
	});
});
