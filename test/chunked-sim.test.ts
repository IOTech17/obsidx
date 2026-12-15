/**
 * Large files on a phone, end to end in the simulator (chunked-plan, §7): a
 * desktop and a mobile device running the real engine against FakeInternxt
 * (ranged shard GETs; multipart refused below 100 MiB, §11 V12) and
 * FakeVault (readRange/append). The phone downloads up to the "maximum file
 * size" setting (1 GiB) in chunks; it uploads one body up to 20 MiB and,
 * from 100 MiB, multipart parts of 5 MiB: a file in between is never sent
 * from it. Every vault and network payload of the mobile device goes
 * through the bridge guard (test/sim/bridge.ts): one payload above 5 MiB
 * for a file above 20 MiB, or any payload above 20 MiB, fails the run. That
 * is the regression guard for the Android OutOfMemoryError of a 48 MB file
 * in requestUrl. The 150 MiB scenarios guard the desktop the same way
 * (nothing of a file above 100 MiB − 1 held whole).
 */

import { describe, expect, it, vi } from "vitest";

import { UPLOAD_PART } from "../src/internxt/network";
import { chunkedReady, deviceProfile, probeRemoteCaps, type TransferCaps } from "../src/plugin/platform-info";
import { ABSENCE_DELAY_MS } from "../src/sync/executor";
import { IO_CHUNK } from "../src/sync/stream";
import type { DeviceProfile } from "../src/sync/types";
import { Platform } from "./mocks/obsidian";
import { DESKTOP_LARGE, MOBILE_CHUNKED, MOBILE_CHUNKED_NO_ETAG, type SimDevice } from "./sim/device";
import { sha256hex } from "./sim/ledger";
import { pseudoRandomBytes } from "./sim/rng";
import { Kit, type KitOptions } from "./sim/scenario-kit";

const MiB = 1024 * 1024;
const READY: TransferCaps = { appendBinary: true, localRead: "range", rangedDownload: true, etag: true };

const blob = pseudoRandomBytes;

/** The plugin's profile for an Android device with these capabilities (src/plugin/platform-info.ts). */
function androidProfile(caps: TransferCaps | undefined): DeviceProfile {
	const saved = { ...Platform };
	Object.assign(Platform, {
		isDesktop: false,
		isDesktopApp: false,
		isLinux: false,
		isMobile: true,
		isMobileApp: true,
		isAndroidApp: true,
		isPhone: true,
	});
	try {
		return deviceProfile("M", false, caps);
	} finally {
		Object.assign(Platform, saved);
	}
}

/** A desktop "A" and a mobile "M" with the given profile. */
function kit(profile: DeviceProfile, opts: Partial<KitOptions> = {}): Kit {
	return new Kit({
		devices: [{ name: "A" }, { name: "M", vault: { mobile: true, caseSensitive: false }, profile }],
		...opts,
	});
}

const shaOf = (bytes: Uint8Array): string => sha256hex(bytes);

function guard(d: SimDevice) {
	if (!d.bridge) throw new Error(`${d.name} has no bridge guard`);
	return d.bridge;
}

describe("chunked profile", () => {
	it("is the plugin's mobile profile when every capability works, and the 20 MiB cap otherwise", () => {
		expect(androidProfile(READY)).toMatchObject(MOBILE_CHUNKED);
		expect(androidProfile({ ...READY, etag: false })).toMatchObject(MOBILE_CHUNKED_NO_ETAG);
		expect(androidProfile({ ...READY, etag: false }).maxSinglePartUpload).toBeUndefined();
		expect(chunkedReady(READY)).toBe(true);
		expect(deviceProfile("A", true, READY)).toMatchObject(DESKTOP_LARGE);
		const without = androidProfile({ ...READY, appendBinary: false });
		expect(without).toMatchObject({ maxUploadSize: 20 * MiB, maxDownloadSize: 20 * MiB });
		expect(without.chunkAbove).toBeUndefined();
		expect(androidProfile(undefined).chunkAbove).toBeUndefined();
	});
});

/** Remote calls of `d` made by `fn`, by name. */
async function callsDuring(d: SimDevice, fn: () => Promise<void>): Promise<string[]> {
	const log = (): string[] => d.connections.flatMap((c) => c.callLog);
	const before = log().length;
	await fn();
	return log().slice(before);
}

/** Paths of the notices of `reason` in M's reports. */
const noticed = (k: Kit, reason: string): string[] => [
	...new Set(
		k
			.handle("M")
			.reports.flatMap((r) => r.notices)
			.filter((n) => n.reason === reason)
			.map((n) => n.path),
	),
];

/** Transfer calls: what a loop on a large file would repeat. */
const transfers = (calls: readonly string[]): string[] =>
	calls.filter((c) => c.startsWith("uploadNew") || c.startsWith("download") || c === "getFile");

describe("large files on a chunked mobile (one-body uploads up to 20 MiB, chunked downloads)", () => {
	it("a 48 MB file created on the desktop is downloaded on the phone in chunks; no bridge payload above 5 MiB", async () => {
		const k = kit(androidProfile(READY));
		const a = k.dev("A");
		const m = k.dev("M");
		const a48 = blob(48_000_000, 1);
		a.vault.seed("media/a48.bin", a48, k.world.sched.now - 60_000);
		a.vault.seed("n.md", "a note\n", k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(m.vault.files().get("media/a48.bin")).toBe(shaOf(a48));
		expect(m.vault.text("n.md")).toBe("a note\n");
		const g = guard(m);
		expect(g.violations).toEqual([]);
		expect(g.maxPayload).toBeLessThanOrEqual(UPLOAD_PART);
		expect(g.counts.get("net:get")).toBeGreaterThanOrEqual(Math.ceil(48_000_000 / (4 * MiB)));
		expect(g.counts.get("fs:read") ?? 0).toBeLessThan(10);
		expect(g.counts.get("net:part") ?? 0).toBe(0);
		expect(noticed(k, "too-large")).toEqual([]);
		expect([...m.vault.files().keys()].filter((p) => p.startsWith(".obsidx/partial/"))).toEqual([]);
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 120_000);

	it("a 48 MB file created on the phone is kept there, reported and never uploaded: no loop", async () => {
		const k = kit(androidProfile(READY));
		const a = k.dev("A");
		const m = k.dev("M");
		const m48 = blob(48_000_000, 2);
		const m12 = blob(12 * MiB, 3);
		m.vault.seed("media/m48.bin", m48, k.world.sched.now - 60_000);
		m.vault.seed("media/m12.bin", m12, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		// The 12 MiB file goes up in one body; the 48 MB one stays where it is.
		expect(a.vault.files().get("media/m12.bin")).toBe(shaOf(m12));
		expect(k.remote().has("media/m48.bin")).toBe(false);
		expect(a.vault.files().has("media/m48.bin")).toBe(false);
		expect(m.vault.files().get("media/m48.bin")).toBe(shaOf(m48));
		expect(noticed(k, "too-large-upload")).toEqual(["media/m48.bin"]);
		const g = guard(m);
		expect(g.violations).toEqual([]);
		expect(g.counts.get("net:part") ?? 0).toBe(0);
		expect(g.maxPayload).toBe(12 * MiB);
		expect(k.world.server.openUploads()).toBe(0);
		// Later cycles: no transfer, no read of the file, nothing written.
		const reads = vi.spyOn(m.vault, "readRange");
		const calls = await callsDuring(m, () => k.rounds(3));
		expect(transfers(calls)).toEqual([]);
		expect(reads.mock.calls.filter(([p]) => p === "media/m48.bin")).toEqual([]);
		expect(m.vault.files().get("media/m48.bin")).toBe(shaOf(m48));
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 120_000);

	it("a 30 MB file downloaded on the phone and edited there: the edit is kept and reported, never overwritten", async () => {
		const k = kit(androidProfile(READY));
		const a = k.dev("A");
		const m = k.dev("M");
		const v1 = blob(30_000_000, 1);
		a.vault.seed("media/v.bin", v1, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(m.vault.files().get("media/v.bin")).toBe(shaOf(v1));

		const mine = blob(30_000_000, 2);
		await k.act("phone edit", () => k.user("M").write("media/v.bin", mine));
		await k.wait(10_000);
		await k.rounds(3);
		expect(m.vault.files().get("media/v.bin")).toBe(shaOf(mine));
		expect(k.remote().get("media/v.bin")).toBe(shaOf(v1));
		expect(a.vault.files().get("media/v.bin")).toBe(shaOf(v1));
		expect(noticed(k, "too-large-upload")).toEqual(["media/v.bin"]);
		// No loop: no transfer while nothing changes.
		expect(transfers(await callsDuring(m, () => k.rounds(2)))).toEqual([]);

		// The desktop edits it too: the phone's edit still wins locally, the desktop's lands on the remote.
		const theirs = blob(30_000_000, 3);
		await k.act("desktop edit", () => k.user("A").write("media/v.bin", theirs));
		await k.wait(10_000);
		await k.rounds(3);
		expect(m.vault.files().get("media/v.bin")).toBe(shaOf(mine));
		expect(k.remote().get("media/v.bin")).toBe(shaOf(theirs));
		expect(transfers(await callsDuring(m, () => k.rounds(2)))).toEqual([]);
		expect(guard(m).violations).toEqual([]);
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);

		// Once the phone's copy is put back to the remote version, the file converges again.
		await k.act("phone revert", () => k.user("M").write("media/v.bin", theirs));
		await k.wait(10_000);
		await k.rounds(3);
		expect(m.vault.files().get("media/v.bin")).toBe(shaOf(theirs));
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 180_000);
});

const SIZE = 13 * MiB + 123; // 4 ranged GETs, 4 local range reads, uploaded in one body

/**
 * A and M hold v1 of big.bin; `writer` writes v2. M's transfer of v2 is
 * killed once `count()` reached `nth`, `extra` scheduler steps later.
 * Returns false when the cycle ended first.
 */
async function crashMidTransfer(dir: "download" | "upload", nth: number, extra: number) {
	const k = kit(androidProfile(READY));
	const m = k.dev("M");
	const v1 = blob(SIZE, 1);
	const v2 = blob(SIZE, 2);
	k.dev("A").vault.seed("big.bin", v1, k.world.sched.now - 60_000);
	k.startAll();
	await k.rounds(3);
	expect(m.vault.files().get("big.bin")).toBe(shaOf(v1));
	await k.act("edit", () => k.user(dir === "download" ? "A" : "M").write("big.bin", v2));
	await k.wait(10_000);
	if (dir === "download") await k.cycle("A");
	const appends = vi.spyOn(m.vault, "append");
	// An upload reads big.bin in ranges twice (scan hash, then the source of the one-body upload).
	const ranges = vi.spyOn(m.vault, "readRange");
	const count = (): number =>
		dir === "download"
			? appends.mock.calls.filter(([p]) => p.startsWith(".obsidx/partial/")).length
			: ranges.mock.calls.filter(([p]) => p === "big.bin").length;
	const task = m.cycle();
	let left = extra;
	for (let i = 0; i < 100_000 && !task.done; i++) {
		if (count() >= nth && left-- <= 0) break;
		await k.world.run({ maxSteps: 1 }).catch(() => undefined);
	}
	const crashed = !task.done;
	if (crashed) {
		m.crash();
		await k.world.run();
	}
	return { k, m, v1, v2, crashed };
}

/** What a user can see at big.bin, on each device and remotely: a whole version, never a torn one. */
function visible(k: Kit, ok: readonly string[]): string[] {
	const out: string[] = [];
	const seen = [
		...k.devices.map((d) => [d.name, d.vault.files().get("big.bin")] as const),
		["remote", k.remote().get("big.bin")] as const,
	];
	for (const [where, sha] of seen) if (sha === undefined || !ok.includes(sha)) out.push(`${where}: ${sha}`);
	return out;
}

describe("crash after each chunk", () => {
	for (const dir of ["download", "upload"] as const) {
		const chunks = dir === "download" ? Math.ceil(SIZE / (4 * MiB)) : 2 * Math.ceil(SIZE / IO_CHUNK);
		it(
			`${dir}: killed at every chunk, the path only ever shows a whole version, recovery converges`,
			{
				timeout: 120_000,
			},
			async () => {
				let crashes = 0;
				/** Download: crashes that left a partial file. */
				let midway = 0;
				for (let nth = 1; nth <= chunks; nth++) {
					for (const extra of [0, 1, 3]) {
						const what = `${dir} chunk ${nth} +${extra}`;
						const { k, m, v1, v2, crashed } = await crashMidTransfer(dir, nth, extra);
						expect(crashed, what).toBe(true);
						crashes++;
						const partials = [...m.vault.files().keys()].filter((p) => p.startsWith(".obsidx/partial/"));
						midway += partials.length;
						expect(visible(k, [shaOf(v1), shaOf(v2)]), what).toEqual([]);
						// Below 100 MiB nothing goes multipart (§11 V12): no upload is ever left open.
						expect(k.world.server.openUploads(), what).toBe(0);
						m.start();
						// Recovery concludes a temporary absent only after ABSENCE_DELAY_MS (§4), longer than a round.
						await k.rounds(1);
						await k.wait(ABSENCE_DELAY_MS);
						await k.rounds(4);
						expect(visible(k, [shaOf(v2)]), what).toEqual([]);
						expect(
							[...m.vault.files().keys()].filter((p) => p.startsWith(".obsidx/partial/")),
							what,
						).toEqual([]);
						expect(guard(m).violations, what).toEqual([]);
						expect([...k.baseline(), ...(await k.idempotence())], what).toEqual([]);
					}
				}
				expect(crashes).toBe(chunks * 3);
				// Download: some crashes left a partial file (removed by recovery); an upload leaves nothing midway.
				expect(midway).toBeGreaterThanOrEqual(dir === "download" ? chunks : 0);
			},
		);
	}
});

describe("capabilities missing: the 20 MiB whole-file cap", () => {
	/** A syncs first; M's profile then comes from the plugin's probe of the server and these local caps. */
	async function probedKit(local: Pick<TransferCaps, "appendBinary" | "localRead">, ignoreRange: boolean) {
		const k = kit(androidProfile(undefined), { server: { ignoreRange } });
		const a = k.dev("A");
		const m = k.dev("M");
		const t0 = k.world.sched.now - 60_000;
		a.vault.seed("media/a48.bin", blob(48_000_000, 1), t0);
		a.vault.seed("small.bin", blob(3 * MiB, 2), t0);
		m.vault.seed("media/m30.bin", blob(30_000_000, 3), t0);
		m.vault.seed("n.md", "from the phone\n", t0);
		a.start();
		await k.rounds(2, ["A"]);
		const marker = k.world.server.tree(k.rootUuid() ?? "").get(".obsidx/vault.json");
		const probe = k.world.webClient("M-probe");
		probe.bridge = m.bridge;
		let caps: TransferCaps = { ...local, rangedDownload: "unknown", etag: "unknown" };
		await k.act("M:probe", async () => {
			caps = { ...local, ...(await probeRemoteCaps(probe, marker?.uuid ?? "")) };
		});
		m.profile = { ...m.profile, ...androidProfile(caps), name: "M" };
		m.start();
		await k.rounds(3);
		return { k, a, m, caps };
	}

	const tooLarge = (k: Kit): string[] =>
		k
			.handle("M")
			.reports.flatMap((r) => r.notices)
			.filter((n) => n.reason === "too-large")
			.map((n) => n.path);

	async function expectSkipped(k: Kit, a: SimDevice, m: SimDevice): Promise<void> {
		expect(m.profile.maxDownloadSize).toBe(20 * MiB);
		expect(m.profile.chunkAbove).toBeUndefined();
		// Small files sync, the large ones stay where they are, reported, never read or fetched.
		expect(m.vault.files().get("small.bin")).toBe(a.vault.files().get("small.bin"));
		expect(a.vault.text("n.md")).toBe("from the phone\n");
		expect(m.vault.files().has("media/a48.bin")).toBe(false);
		expect(k.remote().has("media/m30.bin")).toBe(false);
		expect(new Set(tooLarge(k))).toEqual(new Set(["media/a48.bin", "media/m30.bin"]));
		expect(guard(m).violations).toEqual([]);
		expect(guard(m).maxPayload).toBeLessThanOrEqual(3 * MiB);
		const large = (p: string): boolean => p === "media/a48.bin" || p === "media/m30.bin";
		expect([...k.baseline({ ignore: large }), ...(await k.idempotence())]).toEqual([]);
	}

	it(
		"server ignores Range: the probe says so, files above 20 MiB are skipped and reported",
		{ timeout: 300_000 },
		async () => {
			const { k, a, m, caps } = await probedKit({ appendBinary: true, localRead: "range" }, true);
			expect(caps.rangedDownload).toBe(false);
			await expectSkipped(k, a, m);
		},
	);

	it(
		"Obsidian older than 1.12.3 (no appendBinary): files above 20 MiB are skipped and reported",
		{ timeout: 300_000 },
		async () => {
			const { k, a, m, caps } = await probedKit({ appendBinary: false, localRead: "range" }, false);
			expect(caps.rangedDownload).toBe(true);
			await expectSkipped(k, a, m);
		},
	);

	it(
		"the guard catches a chunked profile on a server that ignores Range (the whole shard crosses the bridge)",
		{ timeout: 300_000 },
		async () => {
			const k = kit(androidProfile(READY), { server: { ignoreRange: true } });
			const a = k.dev("A");
			a.vault.seed("media/a48.bin", blob(48_000_000, 1), k.world.sched.now - 60_000);
			a.start();
			await k.rounds(2, ["A"]);
			k.dev("M").start();
			await k.cycle("M").catch(() => null);
			const v = guard(k.dev("M")).violations;
			expect(v.length).toBeGreaterThan(0);
			expect(v[0]).toMatch(/net:get of 48000000 bytes/);
			expect(k.dev("M").vault.files().has("media/a48.bin")).toBe(false);
		},
	);
});

describe("changes during a chunked transfer", () => {
	/** A and M hold v1 of big.bin (13 MiB: 3 parts, 4 ranged GETs). */
	async function synced() {
		const k = kit(androidProfile(READY));
		const v1 = blob(SIZE, 1);
		k.dev("A").vault.seed("big.bin", v1, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(k.dev("M").vault.files().get("big.bin")).toBe(shaOf(v1));
		return { k, a: k.dev("A"), m: k.dev("M"), v1 };
	}

	/** Steps the scheduler until `reached()` while `task` runs; false when the task ended first. */
	async function stepUntil(k: Kit, task: { done: boolean }, reached: () => boolean): Promise<boolean> {
		for (let i = 0; i < 100_000 && !task.done && !reached(); i++)
			await k.world.run({ maxSteps: 1 }).catch(() => undefined);
		return !task.done;
	}

	/** sha of every remote file of `size` bytes (any path, archives included). */
	const remoteShas = (k: Kit, size: number): string[] =>
		k.world.server
			.allFiles()
			.filter((f) => f.size === size)
			.map((f) => k.world.server.fileSha(f) ?? "");

	it("a file edited on the phone during its upload is never registered; the edit is uploaded later", async () => {
		const { k, a, m, v1 } = await synced();
		const v2 = blob(SIZE, 2);
		const v3 = blob(SIZE, 3);
		await k.act("edit v2", () => k.user("M").write("big.bin", v2));
		await k.wait(10_000);
		// The user saves v3 once the upload has read the first range of v2: the later ranges read v3's bytes.
		const remote = m.remote;
		if (!remote) throw new Error("M is not running");
		const upload = remote.uploadNew.bind(remote);
		let uploading = false;
		vi.spyOn(remote, "uploadNew").mockImplementation((...args) => {
			uploading = true;
			return upload(...args);
		});
		const read = m.vault.readRange.bind(m.vault);
		let edited = false;
		vi.spyOn(m.vault, "readRange").mockImplementation(async (p, offset, length) => {
			if (uploading && !edited && p === "big.bin" && offset > 0) {
				edited = true;
				await k.user("M").write("big.bin", v3);
			}
			return read(p, offset, length);
		});
		await k.cycle("M");
		expect(edited).toBe(true);
		// Nothing of v2 (nor a mix of v2 and v3) was sent or registered: the seal fails before the body is sent.
		expect(remoteShas(k, SIZE).filter((s) => s !== shaOf(v1))).toEqual([]);
		expect(k.remote().get("big.bin")).toBe(shaOf(v1));
		expect(k.world.server.openUploads()).toBe(0);
		vi.restoreAllMocks();
		await k.wait(10_000);
		await k.rounds(3);
		for (const d of [a, m]) expect(d.vault.files().get("big.bin"), d.name).toBe(shaOf(v3));
		expect(new Set(remoteShas(k, SIZE))).toEqual(new Set([shaOf(v1), shaOf(v3)]));
		expect(guard(m).violations).toEqual([]);
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 120_000);

	for (const how of ["replace", "trash and re-upload"] as const) {
		it(`remote file changed during a chunked download (${how}): no torn file, the new version arrives`, async () => {
			const { k, a, m, v1 } = await synced();
			const v2 = blob(SIZE, 2);
			const v3 = blob(SIZE, 3);
			await k.act("edit v2", () => k.user("A").write("big.bin", v2));
			await k.wait(10_000);
			await k.cycle("A");
			const appends = vi.spyOn(m.vault, "append");
			const partialAppends = (): number =>
				appends.mock.calls.filter(([p]) => p.startsWith(".obsidx/partial/")).length;
			const task = m.cycle();
			expect(await stepUntil(k, task, () => partialAppends() >= 1)).toBe(true);
			// Another client (the web app) changes big.bin while M has one chunk of v2.
			const root = k.rootUuid() ?? "";
			const f = k.world.server.tree(root).get("big.bin");
			if (!f) throw new Error("big.bin is not remote");
			const web = k.world.webClient("web");
			const change = k.world.spawn("web:change", async () => {
				if (how === "replace") {
					await web.replace(f.uuid, v3, new Date(k.world.sched.now));
					return;
				}
				await web.trash([{ uuid: f.uuid, type: "file" }]);
				await web.uploadNew(f.folderUuid, "big.bin", v3, new Date(k.world.sched.now));
			});
			await k.world.run();
			expect(change.error).toBeUndefined();
			// M shows v1 or the whole v2, never a torn or mixed file, and keeps no partial. A replaced
			// shard answers 404 to the next ranged GET: the download is abandoned and v1 stays.
			const whole = how === "replace" ? [shaOf(v1)] : [shaOf(v1), shaOf(v2)];
			expect(whole).toContain(m.vault.files().get("big.bin"));
			expect(
				[...m.vault.files().keys()].filter(
					(p) => p.startsWith(".obsidx/partial/") || p.includes(".obsidx-tmp"),
				),
			).toEqual([]);
			await k.wait(10_000);
			await k.rounds(4);
			for (const d of [a, m]) expect(d.vault.files().get("big.bin"), d.name).toBe(shaOf(v3));
			expect(guard(m).violations).toEqual([]);
			// `replace` destroyed v2's only remote copy (§0 loss source 2): A's base copy may then go too.
			const replaced = (v: string): boolean =>
				how === "replace" && v.startsWith(`I1 lost ${shaOf(v2).slice(0, 12)}`);
			expect([...k.baseline(), ...(await k.idempotence())].filter((v) => !replaced(v))).toEqual([]);
		}, 120_000);
	}
});

/** Desktop payload limits: nothing above 100 MiB − 1 at all, nothing above a 5 MiB part for a larger file. */
const DESKTOP_BRIDGE = { wholeCap: 100 * MiB - 1, chunk: UPLOAD_PART };

describe("150 MiB files between a desktop and a phone (multipart from 100 MiB)", () => {
	const BIG = 150 * MiB + 77;
	const PARTS = Math.ceil(BIG / UPLOAD_PART);

	/** A desktop "A" with the large-file profile and a chunked phone "M" (`mobile`), both guarded. */
	function bigKit(mobile: DeviceProfile = androidProfile(READY)): Kit {
		return new Kit({
			devices: [
				{ name: "A", profile: { ...DESKTOP_LARGE, name: "A" }, bridge: DESKTOP_BRIDGE },
				{ name: "M", vault: { mobile: true, caseSensitive: false }, profile: mobile },
			],
		});
	}

	/** Multipart starts, part PUTs and finishes made by `d` so far. */
	const multipart = (d: SimDevice): { start: number; part: number; finish: number } => {
		const calls = d.connections.flatMap((c) => c.callLog);
		const n = (name: string): number => calls.filter((c) => c === name).length;
		return { start: n("uploadNew:start"), part: n("uploadNew:part"), finish: n("uploadNew:finish") };
	};

	const partials = (d: SimDevice): string[] =>
		[...d.vault.files().keys()].filter((p) => p.startsWith(".obsidx/partial/"));

	it("desktop → phone: uploaded in 5 MiB parts, downloaded in ranged chunks; no payload holds the file", async () => {
		const k = bigKit();
		const a = k.dev("A");
		const m = k.dev("M");
		const v1 = blob(BIG, 1);
		a.vault.seed("media/v.bin", v1, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(k.remote().get("media/v.bin")).toBe(shaOf(v1));
		expect(m.vault.files().get("media/v.bin")).toBe(shaOf(v1));
		expect(multipart(a)).toEqual({ start: 1, part: PARTS, finish: 1 });
		expect(k.world.server.openUploads()).toBe(0);
		for (const d of [a, m]) {
			expect(guard(d).violations, d.name).toEqual([]);
			expect(guard(d).maxPayload, d.name).toBeLessThanOrEqual(UPLOAD_PART);
			expect(partials(d), d.name).toEqual([]);
		}
		expect(guard(m).counts.get("net:get")).toBeGreaterThanOrEqual(Math.ceil(BIG / (4 * MiB)));
		expect(noticed(k, "too-large")).toEqual([]);
		// Converged: later cycles move nothing.
		expect(transfers(await callsDuring(m, () => k.rounds(2)))).toEqual([]);
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 300_000);

	it("new-folder-lag (§11, v3.15): a multipart upload into a new folder on a lagging replica sends its parts once, only the entry again", async () => {
		const k = bigKit();
		const a = k.dev("A");
		k.startAll();
		await k.rounds(1);
		const v1 = blob(BIG, 4);
		a.vault.seed("new/v.bin", v1, k.world.sched.now - 60_000);
		await k.wait(10_000);
		// Every request served by a replica 1.5 s behind: `new` answers 404 to the file entry that follows it.
		const { sched, server } = k.world;
		server.opts.maxLagMs = 2000;
		const lag = vi.spyOn(server, "viewTime").mockImplementation(() => sched.now - 1500);
		const calls = await callsDuring(a, async () => {
			expect((await k.cycle("A"))?.aborted).toBe(0);
		});
		lag.mockRestore();
		server.opts.maxLagMs = 0;
		expect(k.remote().get("new/v.bin")).toBe(shaOf(v1));
		expect(multipart(a)).toEqual({ start: 1, part: PARTS, finish: 1 });
		expect(calls.filter((c) => c === "uploadNew").length).toBeGreaterThan(1);
		expect(server.openUploads()).toBe(0);
		expect(guard(a).violations).toEqual([]);
		await k.rounds(3);
		expect(k.dev("M").vault.files().get("new/v.bin")).toBe(shaOf(v1));
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 300_000);

	it("phone → desktop, then a phone edit: each version goes up multipart, never one body", async () => {
		const k = bigKit();
		const a = k.dev("A");
		const m = k.dev("M");
		const v1 = blob(BIG, 2);
		m.vault.seed("media/p.bin", v1, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(a.vault.files().get("media/p.bin")).toBe(shaOf(v1));
		expect(multipart(m)).toEqual({ start: 1, part: PARTS, finish: 1 });
		expect(guard(m).counts.get("net:upload") ?? 0).toBe(0);

		const v2 = blob(BIG, 3);
		await k.act("phone edit", () => k.user("M").write("media/p.bin", v2));
		await k.wait(10_000);
		await k.rounds(3);
		expect(k.remote().get("media/p.bin")).toBe(shaOf(v2));
		expect(a.vault.files().get("media/p.bin")).toBe(shaOf(v2));
		expect(multipart(m)).toEqual({ start: 2, part: 2 * PARTS, finish: 2 });
		expect(noticed(k, "too-large-upload")).toEqual([]);
		expect(k.world.server.openUploads()).toBe(0);
		for (const d of [a, m]) {
			expect(guard(d).violations, d.name).toEqual([]);
			expect(guard(d).maxPayload, d.name).toBeLessThanOrEqual(UPLOAD_PART);
		}
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 300_000);

	it("a phone without the etag header downloads 150 MiB but keeps its own 150 MiB file, reported", async () => {
		const k = bigKit(androidProfile({ ...READY, etag: false }));
		const a = k.dev("A");
		const m = k.dev("M");
		const fromA = blob(BIG, 4);
		const fromM = blob(BIG, 5);
		a.vault.seed("media/a.bin", fromA, k.world.sched.now - 60_000);
		m.vault.seed("media/m.bin", fromM, k.world.sched.now - 60_000);
		k.startAll();
		await k.rounds(3);
		expect(m.vault.files().get("media/a.bin")).toBe(shaOf(fromA));
		expect(k.remote().has("media/m.bin")).toBe(false);
		expect(m.vault.files().get("media/m.bin")).toBe(shaOf(fromM));
		expect(noticed(k, "too-large-upload")).toEqual(["media/m.bin"]);
		expect(multipart(m).start).toBe(0);
		expect(guard(m).violations).toEqual([]);
		expect(transfers(await callsDuring(m, () => k.rounds(2)))).toEqual([]);
		expect([...k.baseline(), ...(await k.idempotence())]).toEqual([]);
	}, 300_000);

	it("a desktop at the setting's limit: a file above it is kept and reported both ways, never read", async () => {
		const small = { ...DESKTOP_LARGE, maxUploadSize: 120 * MiB, maxDownloadSize: 120 * MiB, name: "A" };
		const k = new Kit({
			devices: [
				{ name: "A", profile: small, bridge: DESKTOP_BRIDGE },
				{ name: "M", vault: { mobile: true, caseSensitive: false }, profile: androidProfile(READY) },
			],
		});
		const a = k.dev("A");
		const m = k.dev("M");
		const fromA = blob(BIG, 6);
		const fromM = blob(BIG, 7);
		a.vault.seed("media/a.bin", fromA, k.world.sched.now - 60_000);
		m.vault.seed("media/m.bin", fromM, k.world.sched.now - 60_000);
		const reads = vi.spyOn(a.vault, "readRange");
		k.startAll();
		await k.rounds(3);
		expect(k.remote().has("media/a.bin")).toBe(false);
		expect(k.remote().get("media/m.bin")).toBe(shaOf(fromM));
		expect(a.vault.files().has("media/m.bin")).toBe(false);
		expect(reads.mock.calls.filter(([p]) => p === "media/a.bin")).toEqual([]);
		const tooLargeOnA = new Set(
			k
				.handle("A")
				.reports.flatMap((r) => r.notices)
				.filter((n) => n.reason === "too-large")
				.map((n) => n.path),
		);
		expect(tooLargeOnA).toEqual(new Set(["media/a.bin", "media/m.bin"]));
		expect(guard(a).violations).toEqual([]);
		const large = (p: string): boolean => p === "media/a.bin" || p === "media/m.bin";
		expect([...k.baseline({ ignore: large }), ...(await k.idempotence())]).toEqual([]);
	}, 300_000);

	it("a phone killed between multipart parts: nothing registered, the open upload is left to expire, recovery converges", async () => {
		for (const nth of [1, Math.floor(PARTS / 2), PARTS]) {
			const what = `killed after part ${nth}`;
			const k = bigKit();
			const a = k.dev("A");
			const m = k.dev("M");
			const v1 = blob(BIG, 8);
			m.vault.seed("media/k.bin", v1, k.world.sched.now - 60_000);
			a.start();
			await k.rounds(1, ["A"]);
			m.start();
			const task = m.cycle();
			for (let i = 0; i < 1_000_000 && !task.done && multipart(m).part < nth; i++)
				await k.world.run({ maxSteps: 1 }).catch(() => undefined);
			expect(task.done, what).toBe(false);
			m.crash();
			await k.world.run();
			expect(k.remote().has("media/k.bin"), what).toBe(false);
			expect(k.world.server.openUploads(), what).toBe(1);
			expect(m.vault.files().get("media/k.bin"), what).toBe(shaOf(v1));

			m.start();
			await k.rounds(1);
			await k.wait(ABSENCE_DELAY_MS);
			await k.rounds(3);
			expect(k.remote().get("media/k.bin"), what).toBe(shaOf(v1));
			expect(a.vault.files().get("media/k.bin"), what).toBe(shaOf(v1));
			// The abandoned upload is never finished nor reused; the new one is complete.
			expect(k.world.server.openUploads(), what).toBe(1);
			expect(
				k.world.server.allFiles().filter((f) => f.size === BIG),
				what,
			).toHaveLength(1);
			expect(guard(m).violations, what).toEqual([]);
			expect([...k.baseline(), ...(await k.idempotence())], what).toEqual([]);
		}
	}, 600_000);
});
