/**
 * Randomized simulation of the real engine (§10 "Ordonnanceur", executor-plan
 * §4): 2–4 devices (mixed case sensitivity, a mobile in a third of the seeds,
 * clocks ±10 min), 1–2 user actors per device, a web-app actor, read lag,
 * 429/5xx faults, lost responses, no `Date` header in 30 % of the seeds, and
 * crashes at any await (one device never comes back in 10 % of the seeds).
 * After the active phase the actors stop, faults and crashes end, and quiet
 * cycles run over 25 simulated hours; then I1, I2, I3, I6 and the forbidden
 * calls are checked. Run by random.test.ts.
 *
 * Stress mode (`{ stress: true }`) also draws Windows profiles (reserved
 * names, rename that never overwrites), mtime granularity (exact, ignored,
 * 2 s), Obsidian trash settings, dropped vault events, autosave delays of
 * 0.1–15 s, crash rates up to 1 %, faults up to 3 % each, small delta pages,
 * and web-app renames to names forbidden on some platforms.
 *
 * Folders (§2 "Dossiers"): in half of the seeds users also create empty
 * folders (nested, or differing from another by case only), delete, rename,
 * move and case-rename folders, and the web app renames, trashes, creates
 * and moves them; the trees must end strictly identical (I2), empty folders
 * included. In half of those seeds, a folder is also deleted on one device while another renames or
 * moves it, at the same moment (the rename wins). A trashed file
 * holding its name (`trashedHoldsName`, not probed) stays off.
 *
 * Dense mode (`{ dense: true }`, combinable with stress) packs more into the
 * active phase: 3–4 devices, 140 user steps, frequent web-app actions and
 * shorter gaps between cycles.
 *
 * Large files (chunked-plan, §7): in 30 % of the seeds users also write
 * binaries of 4–7 MiB now and then (always one body: multipart is refused
 * below 100 MiB), and in half of those, sometimes, one of 20–24 MiB (above
 * the mobile upload cap). A mobile device gets transfer capabilities as the
 * plugin probes them: all working in half of the seeds (the chunked profile:
 * large files download through ranged GETs and append, are hashed and read
 * through readRange, across every crash and fault above; one written on the
 * phone above 20 MiB is kept there, reported, never uploaded), else one
 * missing (no appendBinary, no local ranged read or a bucket ignoring
 * Range), which the server and the vault then really lack and which leaves
 * the 20 MiB cap both ways (files above it are suspended there), or no ETag,
 * which only rules out multipart uploads (100 MiB and more, never drawn
 * here) and keeps the chunked profile otherwise. The mobile device's bridge guard fails the seed on any
 * payload over its limits. These draws come from their own generator: other
 * seeds keep their runs.
 *
 * File and folder homonyms (V13, §2 "Fichier et dossier homonymes"): in a
 * quarter of the seeds (own generator: other seeds keep their runs), the
 * web app also gives a folder the name of a sibling file, or the reverse, a
 * few times; in half of those, once the users stop, every homonym is
 * resolved by renaming the folder or the file in the web app, or (half of
 * those) by trashing it. Unresolved ones stay suspended on every device (I2
 * leaves them out); resolved ones must converge like any other path.
 */

import type { FolderMeta } from "../../src/internxt/types";
import { chunkedReady, type TransferCaps } from "../../src/plugin/platform-info";
import { MOBILE_CHUNKED, MOBILE_CHUNKED_NO_ETAG, type SimDevice } from "./device";
import type { FakeInternxtOptions } from "./fake-internxt";
import type { FakeVaultOptions, VaultUser } from "./fake-vault";
import { pseudoRandomBytes, Rng } from "./rng";
import { Kit, type KitDevice } from "./scenario-kit";
import type { ActorRef } from "./scheduler";
import { type Scenario, ScenarioFailure } from "./shrink";

/** Rhythm of the active phase: user actions per run and the gaps (base + U(0, span)) in ms. */
const PACE = {
	normal: { steps: 40, user: [1000, 30_000], trigger: [5000, 55_000], web: [20_000, 200_000], webAct: 0.3 },
	dense: { steps: 140, user: [500, 12_000], trigger: [2000, 20_000], web: [5000, 40_000], webAct: 0.7 },
} as const;
/** `D/i.md`: a folder differing from `d` by case only, suspended on case-insensitive devices (§2 "Casse"). */
const NAMES = ["a.md", "b.md", "c.md", "d/e.md", "d/f.md", "g/h.md", "img.png", "B.md", "D/i.md"];
/** Stress: names Obsidian refuses but the web app accepts, forbidden on some platforms (§2 "Autres cas"). */
const WEB_NAMES = [...NAMES, "q?.md", "con.md", "k:l.md", "dot.md."];
/** Large binaries: above the chunked threshold (4 MiB), below the 20 MiB whole-file cap. */
const LARGE_NAMES = ["big.bin", "d/big.bin"];
const MiB = 1024 * 1024;

const READY: TransferCaps = { appendBinary: true, localRead: "range", rangedDownload: true, etag: true };
/** One capability missing each: what a failed probe reports. */
const MISSING: readonly Partial<TransferCaps>[] = [
	{ appendBinary: false },
	{ localRead: "none" },
	{ rangedDownload: false },
	{ etag: false },
];

/** Large-file settings and mobile transfer capabilities of a seed, from their own generator. */
function largeConfig(seed: number): { large: boolean; huge: boolean; caps: TransferCaps } {
	const c = new Rng(seed * 104_729 + 3);
	const large = c.chance(0.3);
	const caps = c.chance(0.5) ? READY : { ...READY, ...c.pick(MISSING) };
	return { large, huge: large && c.chance(0.5), caps };
}

/** Whether users and the web app also delete and rename whole folders in this seed, from its own generator. */
function folderConfig(seed: number): boolean {
	return new Rng(seed * 15_485_863 + 11).chance(0.5);
}

/**
 * Whether a seed with folder actors also races a folder deletion against its rename on two devices
 * (§2 "Dossiers", "Courses"), from its own generator: other seeds keep their runs.
 */
function raceConfig(seed: number): boolean {
	return new Rng(seed * 2_750_159 + 7).chance(0.5);
}

/**
 * Whether the web app creates file↔folder homonyms in this seed, whether they are resolved at the end of
 * the active phase (V13), and whether by trashing one of the two rather than renaming it, from their own
 * generator: other seeds keep their runs.
 */
function homonymConfig(seed: number): { on: boolean; resolve: boolean; trash: boolean } {
	const c = new Rng(seed * 32_452_843 + 13);
	return { on: c.chance(0.25), resolve: c.chance(0.5), trash: c.chance(0.5) };
}

/**
 * Folder actors (§2 "Dossiers"): folders of the user names and empty ones (nested, `N` differing from `n` by
 * case only), what a folder may be renamed or moved to (in place, into another folder, a case-only change),
 * and the folders a user or the web app creates empty.
 */
const FOLDERS = ["d", "g", "n", "n/m", "d/s"];
const FOLDER_TARGETS = ["d", "g", "k", "D", "g/d", "n/m/k", "N"];
const NEW_FOLDERS = ["n", "n/m", "d/s", "g/t", "N", "k"];

/** `path` with the case of its last segment swapped (a case-only rename). */
function swapCase(path: string): string {
	const i = path.lastIndexOf("/") + 1;
	const name = path.slice(i);
	const swapped = Array.from(name, (c) => c)
		.map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
		.join("");
	return path.slice(0, i) + swapped;
}

/** Per-seed configuration, from its own generator so a replay keeps it. */
function config(seed: number, stress: boolean, dense: boolean) {
	const c = new Rng(seed * 7919 + 17);
	const n = dense ? 3 + c.int(2) : 2 + c.int(3);
	const mobileAt = c.chance(1 / 3) ? c.int(n) : -1;
	const devices: KitDevice[] = Array.from({ length: n }, (_, i) => {
		const mobile = i === mobileAt;
		const caseSensitive = !mobile && c.chance(0.5);
		return {
			name: String.fromCharCode(65 + i),
			vault: { caseSensitive, mobile },
			profile: caseSensitive ? { platform: "linux" } : { platform: mobile ? "android" : "macos" },
			skewMs: c.int(1_200_001) - 600_000,
		};
	});
	const base = {
		devices,
		actors: devices.map(() => 1 + c.int(2)),
		dateHeader: !c.chance(0.3),
		neverReturns: c.chance(0.1),
		crashRate: 0.003,
		server: { maxLagMs: 2000, instanceSkewMs: 3000 } as FakeInternxtOptions,
		faults: { http429: 0.01, http5xx: 0.01, lostResponse: 0.01 },
	};
	if (!stress) return base;
	// Stress: more platform profiles, editor and trash settings, fault and crash rates.
	for (const d of devices) {
		const v: FakeVaultOptions = { ...d.vault };
		if (!v.mobile && v.caseSensitive === false && c.chance(0.5)) {
			d.profile = { platform: "windows" };
			v.windowsNames = true;
			v.renameOverwrites = false;
		}
		v.mtime = c.pick(["exact", "ignore-requested", "coarse-2s"] as const);
		v.trashMode = c.chance(0.15) ? "permanent" : c.pick(["system", "local"] as const);
		v.systemTrash = !c.chance(0.3);
		v.dropEventRate = c.chance(0.3) ? c.int(20) / 100 : 0;
		v.autosaveMs = 100 + c.int(15_000);
		d.vault = v;
	}
	base.crashRate = c.int(11) / 1000;
	base.server = {
		maxLagMs: c.int(2001),
		instanceSkewMs: c.int(5001),
		deletedInDelta: !c.chance(0.5),
		defaultDeltaLimit: 1 + c.int(50),
	};
	const rate = (): number => c.int(4) / 100;
	base.faults = { http429: rate(), http5xx: rate(), lostResponse: rate() };
	return base;
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Path of a remote folder under the vault root, or null. */
function folderPath(k: Kit, uuid: string): string | null {
	const root = k.rootUuid();
	const s = k.world.server;
	const parts: string[] = [];
	for (let id: string | null = uuid; id !== root;) {
		const f: FolderMeta | undefined = id === null ? undefined : s.allFolders().find((x) => x.uuid === id);
		if (f?.status !== "EXISTS") return null;
		parts.unshift(f.plainName);
		id = f.parentUuid;
	}
	return parts.join("/");
}

/**
 * One random folder action of a user on `d` in Obsidian (§2 "Dossiers"): a folder created empty, deleted
 * with its subtree, renamed or moved, or renamed by case only. Refusals (ENOENT, EEXIST…) are ordinary.
 */
async function folderStep(k: Kit, d: SimDevice, actor: string): Promise<void> {
	const rng = k.world.rng;
	const user = d.vault.user(k.world.sched.actor(actor));
	const dir = rng.pick(FOLDERS, "u-folder-path");
	try {
		switch (rng.int(4, "u-folder-op")) {
			case 0:
				await user.mkdir(rng.pick(NEW_FOLDERS, "u-folder-new"));
				break;
			case 1:
				await user.delete(dir);
				break;
			case 2:
				await user.rename(dir, rng.pick(FOLDER_TARGETS, "u-folder-to"));
				break;
			case 3:
				await user.rename(dir, swapCase(dir));
				break;
		}
	} catch (e) {
		// The app may close between the check and the action (a crash): Obsidian is gone, nothing happens.
		if (e instanceof Error && /cannot .* while the app is closed/.test(e.message)) return;
		if (!(e instanceof Error) || !("code" in e)) throw e;
	}
}

/**
 * A folder deleted on one device and renamed or moved on another at the same moment (§2 "Dossiers",
 * "Courses"): the rename wins whichever reaches the server first. Refusals (ENOENT, EEXIST…) are ordinary.
 */
async function folderRace(k: Kit, actor: string): Promise<void> {
	const rng = k.world.rng;
	const running = k.devices.filter((d) => d.running);
	if (running.length < 2) return;
	const deleter = rng.pick(running, "race-deleter");
	const renamer = rng.pick(
		running.filter((d) => d !== deleter),
		"race-renamer",
	);
	const dir = rng.pick(FOLDERS, "race-path");
	const to = rng.pick(FOLDER_TARGETS, "race-to");
	for (const [d, act] of [
		[deleter, (u: VaultUser) => u.delete(dir)],
		[renamer, (u: VaultUser) => u.rename(dir, to)],
	] as const) {
		try {
			await act(d.vault.user(k.world.sched.actor(`${actor}/${d.name}`)));
		} catch (e) {
			if (e instanceof Error && /cannot .* while the app is closed/.test(e.message)) continue;
			if (!(e instanceof Error) || !("code" in e)) throw e;
		}
	}
}

/** One random user action on `d`; filesystem refusals (ENOENT, EEXIST…) are ordinary outcomes. */
async function userStep(
	k: Kit,
	d: SimDevice,
	actor: string,
	step: number,
	big: { large: boolean; huge: boolean; folders: boolean },
): Promise<void> {
	const rng = k.world.rng;
	const user = d.vault.user(k.world.sched.actor(actor));
	if (big.folders && d.running && rng.chance(0.06, "u-folder")) {
		await folderStep(k, d, actor);
		return;
	}
	if (big.large && rng.chance(0.05, "u-large")) {
		const huge = big.huge && rng.chance(0.3, "u-huge");
		const size = huge
			? 20 * MiB + 1 + rng.int(4 * MiB, "u-huge-size")
			: 4 * MiB + 1 + rng.int(3 * MiB, "u-large-size");
		await user.write(rng.pick(LARGE_NAMES, "u-large-path"), pseudoRandomBytes(size, rng.int(1e9, "u-large-seed")));
		return;
	}
	const path = rng.pick(NAMES, "u-path");
	const text = `${actor} #${step}\nline\n${rng.int(3, "u-line") === 0 ? "shared\n" : `${actor}\n`}`;
	try {
		switch (rng.int(8, "u-op")) {
			case 0:
			case 1:
				await user.write(path, path.endsWith(".png") ? enc(text) : text);
				break;
			case 2:
				if (d.running) await user.edit(path, text);
				break;
			case 3:
				if (d.running) await user.delete(path);
				break;
			case 4:
				if (d.running) await user.rename(path, rng.pick(NAMES, "u-to"));
				break;
			case 5:
				if (d.running) await user.open(path);
				break;
			case 6:
				if (d.running) await user.close(path);
				break;
			case 7:
				if (d.running) await user.create(path, text);
				break;
		}
	} catch (e) {
		if (!(e instanceof Error) || !("code" in e) || /cannot .* while the app is closed/.test(e.message)) return;
	}
}

/**
 * Whether trashing `path` (a file, or a folder with its subtree) would leave
 * nothing under the root outside `.obsidx/`: the engines would then stop with
 * "root-emptied" by design (§2 step 2), and I2 could not hold.
 */
function emptiesRoot(k: Kit, root: string, path: string): boolean {
	const s = k.world.server;
	const user = (p: string): boolean => p !== ".obsidx" && !p.startsWith(".obsidx/");
	const left = (p: string): boolean => user(p) && p !== path && !p.startsWith(`${path}/`);
	return ![...s.tree(root).keys(), ...s.folderTree(root)].some(left);
}

/**
 * One random folder action of the web app (§2 "Dossiers"): rename, trash (never the one that empties the
 * root), create an empty folder, or move a folder within the vault.
 */
async function webFolderStep(k: Kit): Promise<void> {
	const root = k.rootUuid();
	if (!root) return;
	const s = k.world.server;
	const dirs = [...s.folderTree(root)].filter((p) => p !== ".obsidx" && !p.startsWith(".obsidx/"));
	if (dirs.length === 0) return;
	const rng = k.world.rng;
	const dir = rng.pick(dirs.sort(), "w-folder-path");
	const uuid = s.allFolders().find((f) => f.status === "EXISTS" && folderPath(k, f.uuid) === dir)?.uuid;
	if (!uuid) return;
	const web = k.world.webClient("web");
	try {
		switch (rng.int(4, "w-folder-op")) {
			case 0:
				await web.renameFolder(uuid, rng.pick(FOLDER_TARGETS, "w-folder-to").split("/").pop() ?? "k");
				break;
			case 1:
				if (!emptiesRoot(k, root, dir)) await web.trash([{ uuid, type: "folder" }]);
				break;
			case 2:
				// A folder created empty in the web app, at the root or inside this one.
				await web.createFolder(
					rng.chance(0.5, "w-folder-in") ? uuid : root,
					rng.pick(["w", "W", "n"], "w-folder-new"),
				);
				break;
			case 3: {
				// Moved into another folder of the vault, or to the root (never into its own subtree).
				const to = rng.pick(
					[root, ...dirs.filter((p) => p !== dir && !p.startsWith(`${dir}/`))],
					"w-folder-dest",
				);
				const dest =
					to === root
						? root
						: s.allFolders().find((f) => f.status === "EXISTS" && folderPath(k, f.uuid) === to)?.uuid;
				if (dest) await web.moveFolder(uuid, dest);
				break;
			}
		}
	} catch {
		// 409 or 404: the web app shows an error, nothing happens.
	}
}

/** Uuid of the EXISTS folder at vault path `dir` ("" = the root), or undefined. */
function folderAt(k: Kit, root: string, dir: string): string | undefined {
	if (dir === "") return root;
	return k.world.server.allFolders().find((f) => f.status === "EXISTS" && folderPath(k, f.uuid) === dir)?.uuid;
}

/**
 * A file↔folder homonym made in the web app (V13): a folder renamed to the name of a sibling file (the probed
 * case), a folder created under a file's name with a note inside, a file uploaded under a folder's name, or
 * a file renamed to a sibling folder's name. A refusal (409, 404) is ordinary.
 */
async function webHomonymStep(k: Kit): Promise<void> {
	const root = k.rootUuid();
	if (!root) return;
	const s = k.world.server;
	const rng = k.world.rng;
	// User paths only: never the engine's archive or one of its temporaries.
	const user = (p: string): boolean => p !== ".obsidx" && !p.startsWith(".obsidx/") && !p.includes(".obsidx-tmp");
	const files = [...s.tree(root)].filter(([p]) => user(p));
	const dirs = [...s.folderTree(root)].filter(user).sort();
	const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));
	const nameOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
	const web = k.world.webClient("web");
	try {
		switch (rng.int(4, "h-op")) {
			case 0: {
				if (files.length === 0 || dirs.length === 0) return;
				const [path] = rng.pick(files, "h-file");
				const dir = rng.pick(dirs, "h-dir");
				const uuid = folderAt(k, root, dir);
				const dest = folderAt(k, root, parentOf(path));
				if (!uuid || !dest || path.startsWith(`${dir}/`)) return;
				if (parentOf(dir) !== parentOf(path)) await web.moveFolder(uuid, dest);
				await web.renameFolder(uuid, nameOf(path));
				break;
			}
			case 1: {
				if (files.length === 0) return;
				const [path] = rng.pick(files, "h-file");
				const parent = folderAt(k, root, parentOf(path));
				if (!parent) return;
				const made = await web.createFolder(parent, nameOf(path));
				await web.uploadNew(made.uuid, "w.md", enc("web note\n"), new Date(k.world.sched.now));
				break;
			}
			case 2: {
				if (dirs.length === 0) return;
				const dir = rng.pick(dirs, "h-dir");
				const parent = folderAt(k, root, parentOf(dir));
				if (parent) await web.uploadNew(parent, nameOf(dir), enc("web file\n"), new Date(k.world.sched.now));
				break;
			}
			case 3: {
				if (files.length === 0 || dirs.length === 0) return;
				const [path, f] = rng.pick(files, "h-file");
				const dir = rng.pick(
					dirs.filter((d) => parentOf(d) === parentOf(path)),
					"h-dir",
				);
				await web.renameFile(f.uuid, nameOf(dir));
				break;
			}
		}
	} catch {
		// 409, 404, or no sibling to pick: the web app shows an error, nothing happens.
	}
}

/**
 * Every file↔folder homonym of the vault (same name, folded, in one folder) resolved in the web app: the
 * folder or the file renamed to a free name, or (`trash`) put in the trash, unless that empties the root
 * (V13, §2 "Fichier et dossier homonymes").
 */
function resolveHomonyms(k: Kit, trash: boolean): void {
	const root = k.rootUuid();
	if (!root) return;
	const s = k.world.server;
	const rng = k.world.rng;
	const dirs = new Map([...s.folderPaths(root)].map(([uuid, p]) => [p.toLowerCase(), uuid]));
	let n = 0;
	for (const [path, f] of s.tree(root)) {
		const dir = dirs.get(path.toLowerCase());
		if (dir === undefined || path.startsWith(".obsidx/")) continue;
		n++;
		try {
			const folder = rng.chance(0.5, "h-resolve");
			if (trash && !emptiesRoot(k, root, path))
				s.admin.trash([folder ? { uuid: dir, type: "folder" } : { uuid: f.uuid, type: "file" }]);
			else if (folder) s.admin.renameFolder(dir, `resolved${String(n)}`);
			else s.admin.rename(f.uuid, `resolved${String(n)}.md`);
		} catch {
			// Already resolved by an earlier rename or trash (two homonyms of one folder): nothing to do.
		}
	}
}

/**
 * Web-app actions on the vault: rename or trash a user file, or (`folders`) a
 * whole folder. Never the trash that empties the root (see {@link emptiesRoot}).
 */
async function webStep(k: Kit, names: readonly string[], folders: boolean): Promise<void> {
	const root = k.rootUuid();
	if (!root) return;
	const s = k.world.server;
	if (folders && k.world.rng.chance(0.3, "w-folder")) {
		await webFolderStep(k);
		return;
	}
	const files = [...s.tree(root)].filter(([p]) => !p.startsWith(".obsidx/"));
	if (files.length === 0) return;
	const rng = k.world.rng;
	const [path, f] = rng.pick(files, "w-file");
	const web = k.world.webClient("web");
	try {
		if (rng.int(2, "w-op") === 0) await web.renameFile(f.uuid, rng.pick(names, "w-to").split("/").pop() ?? "x.md");
		else if (!emptiesRoot(k, root, path)) await web.trash([{ uuid: f.uuid, type: "file" }]);
	} catch {
		// 409 or 404: the web app shows an error, nothing happens.
	}
}

/**
 * The randomized scenario; `inspect` sees the final kit (debugging); `proofDelayMs`: the setting (default 15 s);
 * `server`: overrides of the server options (regression tests pinning an unprobed answer).
 */
export const randomScenario =
	(
		inspect?: (k: Kit) => void,
		opts: { stress?: boolean; dense?: boolean; proofDelayMs?: number; server?: FakeInternxtOptions } = {},
	): Scenario =>
	async ({ seed, replay }) => {
		const cfg = config(seed, opts.stress === true, opts.dense === true);
		const big = { ...largeConfig(seed), folders: folderConfig(seed), race: raceConfig(seed) };
		const homonyms = homonymConfig(seed);
		const mobile = cfg.devices.find((d) => d.vault?.mobile === true);
		if (mobile) {
			// The plugin's profile from the probed capabilities, which the vault and the server really have.
			const { caps } = big;
			mobile.vault = { ...mobile.vault, appendBinary: caps.appendBinary, readRange: caps.localRead !== "none" };
			cfg.server = { ...cfg.server, ignoreRange: caps.rangedDownload !== true, etagHeader: caps.etag === true };
			if (chunkedReady(caps))
				mobile.profile = {
					...mobile.profile,
					...(caps.etag === true ? MOBILE_CHUNKED : MOBILE_CHUNKED_NO_ETAG),
				};
		}
		const pace = opts.dense === true ? PACE.dense : PACE.normal;
		const k = new Kit({
			seed,
			...(replay ? { replay } : {}),
			devices: cfg.devices,
			server: { ...cfg.server, dateHeader: cfg.dateHeader, faults: cfg.faults, ...opts.server },
			restart: { minMs: 2000, maxMs: 120_000, neverRate: 0 },
			...(opts.proofDelayMs === undefined ? {} : { engine: { proofDelayMs: opts.proofDelayMs } }),
		});
		const w = k.world;
		const first = k.devices[0];
		if (first) {
			first.vault.seed("a.md", "seed a\n", w.sched.now - 60_000);
			first.vault.seed("d/e.md", "seed e\n", w.sched.now - 60_000);
		}
		k.startAll();
		const ctl = { stop: false };
		const failures: string[] = [];
		// Each device syncs on its own rhythm (§9): after a cycle, its confirmation delay or 5–60 s.
		for (const d of k.devices) {
			w.spawn(`${d.name}:trigger`, async (me: ActorRef) => {
				while (!ctl.stop) {
					if (d.running) {
						const t = d.cycle();
						const waiting = (): boolean => !t.done && d.running && !ctl.stop;
						while (waiting()) await w.sched.sleep(me, 500);
						if (t.error !== undefined)
							failures.push(
								`${d.name} cycle: ${t.error instanceof Error ? (t.error.stack ?? t.error.message) : JSON.stringify(t.error)}`,
							);
					}
					await w.sched.sleep(me, pace.trigger[0] + w.rng.int(pace.trigger[1], "trigger-gap"));
				}
			});
		}
		let steps = 0;
		k.devices.forEach((d, i) => {
			for (let a = 0; a < (cfg.actors[i] ?? 1); a++) {
				const actor = `${d.name}/user${a}`;
				w.spawn(`${actor}:script`, async (me: ActorRef) => {
					while (steps < pace.steps) {
						await w.sched.sleep(me, pace.user[0] + w.rng.int(pace.user[1], "user-gap"));
						steps++;
						await userStep(k, d, actor, steps, big);
					}
				});
			}
		});
		if (big.folders) {
			// Folder actors over the whole active phase, once the vaults are linked (§2 "Dossiers").
			const actors = [...k.devices.map((d) => d.name), "web"];
			const stopped = (): boolean => ctl.stop;
			for (const name of actors) {
				w.spawn(`${name}/folders:script`, async (me: ActorRef) => {
					for (let n = 0; n < 6 && !ctl.stop; n++) {
						await w.sched.sleep(me, 60_000 + w.rng.int(240_000, "folder-gap"));
						const d = k.devices.find((x) => x.name === name);
						// The active phase may have ended during the sleep.
						if (stopped()) return;
						if (!d) await webFolderStep(k);
						else if (d.running) await folderStep(k, d, `${name}/folders`);
					}
				});
			}
		}
		if (big.folders && big.race) {
			// Deletion against rename of one folder on two devices, a few times over the active phase.
			const stopped = (): boolean => ctl.stop;
			w.spawn("race:script", async (me: ActorRef) => {
				for (let n = 0; n < 3 && !ctl.stop; n++) {
					await w.sched.sleep(me, 60_000 + w.rng.int(300_000, "race-gap"));
					// The active phase may have ended during the sleep.
					if (!stopped()) await folderRace(k, "race");
				}
			});
		}
		if (homonyms.on) {
			// File↔folder homonyms made in the web app, a few times over the active phase (V13).
			const stopped = (): boolean => ctl.stop;
			w.spawn("web/homonyms:script", async (me: ActorRef) => {
				for (let n = 0; n < 3 && !ctl.stop; n++) {
					await w.sched.sleep(me, 60_000 + w.rng.int(300_000, "homonym-gap"));
					// The active phase may have ended during the sleep.
					if (!stopped()) await webHomonymStep(k);
				}
			});
		}
		w.spawn("web:script", async (me: ActorRef) => {
			while (steps < pace.steps) {
				await w.sched.sleep(me, pace.web[0] + w.rng.int(pace.web[1], "web-gap"));
				if (w.rng.chance(pace.webAct, "web-act"))
					await webStep(k, opts.stress === true ? WEB_NAMES : NAMES, big.folders);
			}
		});
		// Active phase, with crashes at any await.
		await w.run({ crashRate: cfg.crashRate, until: w.sched.now + 30 * 60_000, maxSteps: 2_000_000 });
		if (cfg.neverReturns) {
			const victim = k.devices[w.rng.int(k.devices.length, "never")];
			if (victim?.running) {
				victim.crash();
				w.gone.add(victim.name);
			}
		}
		// Quiesce: actors and triggers stop, faults end, crashed devices come back.
		ctl.stop = true;
		steps = pace.steps;
		const faults = w.server.opts.faults;
		faults.http429 = 0;
		faults.http5xx = 0;
		faults.lostResponse = 0;
		await w.run({ maxSteps: 2_000_000 });
		if (homonyms.on && homonyms.resolve) resolveHomonyms(k, homonyms.trash);
		for (const d of k.devices) {
			if (w.gone.has(d.name)) continue;
			if (d.running) d.close();
			d.start();
		}
		await k.wait(10_000);
		await k.rounds(3);
		await k.wait(25 * 3600_000);
		// Not 3: a `~e~` without successor becomes a delete after 24 h, which needs
		// its two-read proof, then may restore an edit and spawn a conflict copy
		// that the other devices download (5 rounds).
		await k.rounds(6);
		const violations = [...failures, ...k.baseline(), ...(await k.idempotence())];
		inspect?.(k);
		if (violations.length > 0)
			throw new ScenarioFailure(new Error(violations.join("\n")), w.rng.choices, w.rng.log);
		return { choices: w.rng.choices, log: w.rng.log };
	};
