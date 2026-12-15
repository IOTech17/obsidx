/**
 * Invariant checkers I1–I7 on hand-built observations, then one end-to-end
 * run with a deliberately naive toy engine to show the harness plumbing
 * (devices, lag, noise, seeds, checkers). The toy is not the design's engine.
 */

import { describe, expect, it } from "vitest";

import { NameConflictError } from "../../src/internxt/api";
import { joinNameExt } from "../../src/internxt/names";
import type { JournalOp } from "../../src/sync/types";
import { type EngineFactory, SimWorld } from "./device";
import type { ServerEvent } from "./fake-internxt";
import {
	assertInvariants,
	checkConflictBound,
	checkConvergence,
	checkForbiddenCalls,
	checkIdempotence,
	checkIntents,
	checkMarkersNotRecreated,
	checkMassDeleteGuard,
	checkNoLoss,
	checkNoResidue,
	collectRecoverable,
	collectRemote,
	type DeviceView,
} from "./invariants";
import { VersionLedger } from "./ledger";
import { startNoise } from "./noise";
import type { ActorRef } from "./scheduler";
import { checkSeeds, type Scenario, ScenarioFailure } from "./shrink";

const view = (name: string, files: Record<string, string>, extra: Partial<DeviceView> = {}): DeviceView => ({
	name,
	files: new Map(Object.entries(files)),
	...extra,
});

describe("checkers", () => {
	it("I1: live records must be recoverable; retired and excused ones need not", () => {
		const l = new VersionLedger();
		l.record("s1", "A:x", 0);
		l.retire(l.record("s2", "A:y", 0));
		l.excuse(l.record("s3", "remote:u", 0), "replace");
		expect(checkNoLoss(l, new Set(["s1"]))).toEqual([]);
		expect(checkNoLoss(l, new Set())).toHaveLength(1);
	});

	it("I1: an excuse covers its own record, not other copies of the same bytes", () => {
		const l = new VersionLedger();
		l.excuse(l.record("tpl", "remote:u", 0), "replace");
		l.record("tpl", "D:b.md", 1);
		expect(checkNoLoss(l, new Set())).toEqual(["I1 lost tpl (was at D:b.md@1)"]);
		expect(checkNoLoss(l, new Set(["tpl"]))).toEqual([]);
	});

	it("I2: same path → sha within scope; folded on case-insensitive devices; I2 exceptions ignored", () => {
		const remote = new Map([
			["a.md", "1"],
			["B.md", "2"],
			[".obsidx/vault.json", "v"],
		]);
		expect(checkConvergence(remote, [view("A", { "a.md": "1", "B.md": "2", ".obsidx/base.json": "x" })])).toEqual(
			[],
		);
		expect(checkConvergence(remote, [view("W", { "a.md": "1", "b.md": "2" }, { caseInsensitive: true })])).toEqual(
			[],
		);
		const bad = checkConvergence(remote, [view("A", { "a.md": "9", "c.md": "3" })]);
		expect(bad).toEqual([
			"I2 A: a.md differs from remote",
			"I2 A: missing B.md",
			"I2 A: extra c.md (not on remote)",
		]);
		expect(checkConvergence(remote, [view("M", { "a.md": "1" }, { inScope: (p) => p !== "B.md" })])).toEqual([]);
		expect(checkConvergence(remote, [view("A", { "a.md": "1" })], (p) => p === "B.md")).toEqual([]);
	});

	it("I2: synced .obsidian config is compared; only the always-excluded config files are skipped", () => {
		const remote = new Map([
			[".obsidian/app.json", "x"],
			[".obsidian/workspace.json", "w"],
			[".obsidian/plugins/obsidx/data.json", "d"],
		]);
		expect(checkConvergence(remote, [view("A", {})])).toEqual(["I2 A: missing .obsidian/app.json"]);
		expect(checkConvergence(remote, [view("A", { ".obsidian/app.json": "x" })])).toEqual([]);
		expect(checkConvergence(remote, [view("M", {}, { inScope: (p) => !p.startsWith(".obsidian/") })])).toEqual([]);
	});

	it("I2 folders: strictly identical trees, empty folders included; out-of-scope content excuses its side", () => {
		const remote = new Map([
			["d/big.bin", "b"],
			["x.md", "x"],
		]);
		const phone = (inScope: (p: string) => boolean, folders: string[] = []) =>
			view("M", { "x.md": "x" }, { inScope, folders });
		// A remote folder kept only by a file too large here: excused while missing here.
		expect(checkConvergence(remote, [phone((p) => p !== "d/big.bin")], undefined, new Set(["d"]))).toEqual([]);
		// An empty remote folder missing here, an empty local folder missing remotely.
		expect(checkConvergence(new Map([["x.md", "x"]]), [phone(() => true)], undefined, new Set(["e"]))).toEqual([
			"I2 M: missing folder e",
		]);
		expect(checkConvergence(new Map([["x.md", "x"]]), [phone(() => true, ["e"])], undefined, new Set())).toEqual([
			"I2 M: extra folder e (not on remote)",
		]);
		expect(checkConvergence(remote, [phone(() => true)], undefined, new Set(["d"]))).toEqual([
			"I2 M: missing d/big.bin",
			"I2 M: missing folder d",
		]);
		// The other side: a folder gone from the remote, kept here by a suspended file.
		const w = (inScope: (p: string) => boolean) => view("W", { "g/h.md": "h" }, { inScope, folders: ["g"] });
		expect(checkConvergence(new Map(), [w((p) => p !== "g/h.md")], undefined, new Set())).toEqual([]);
		expect(checkConvergence(new Map(), [view("W", {}, { folders: ["g"] })], undefined, new Set())).toEqual([
			"I2 W: extra folder g (not on remote)",
		]);
		// A folder kept here above a suspended (out-of-scope) empty folder: excused too.
		const away = view("W", {}, { inScope: (p) => p !== "g/t", folders: ["g", "g/t"] });
		expect(checkConvergence(new Map(), [away], undefined, new Set())).toEqual([]);
		// The config folder's folders are not synced entities.
		expect(
			checkConvergence(
				new Map(),
				[view("W", {}, { folders: [".obsidian", ".obsidian/plugins"] })],
				undefined,
				new Set(),
			),
		).toEqual([]);
	});

	it("I3: no write at rest, no path rehashed twice in a row", () => {
		expect(
			checkIdempotence([
				{ remoteWrites: 0, localWrites: 0, readPaths: ["a"] },
				{ remoteWrites: 0, localWrites: 0, readPaths: ["b"] },
			]),
		).toEqual([]);
		expect(checkIdempotence([{ remoteWrites: 1, localWrites: 0, readPaths: [] }])).toHaveLength(1);
		expect(
			checkIdempotence([
				{ remoteWrites: 0, localWrites: 0, readPaths: ["a"] },
				{ remoteWrites: 0, localWrites: 0, readPaths: ["a"] },
			]),
		).toHaveLength(1);
	});

	it("I4: conflict copies counted by name", () => {
		const paths = [
			"x.md",
			"x (conflit A 2026-10-01 1200).md",
			"y (conflit B 2026-10-01 1201).md",
			"Notes/z (conflit A 2026-10-01 1200)",
		];
		expect(checkConflictBound(paths, 3)).toEqual([]);
		expect(checkConflictBound(paths, 2)).toHaveLength(1);
	});

	it("I5: deletions absent everywhere, renames present, scope exits not deleted", () => {
		const remote = new Map([
			["new.md", "1"],
			["big.bin", "2"],
		]);
		const devices = [view("A", { "new.md": "1", "big.bin": "2" }), view("M", { "new.md": "1", "big.bin": "2" })];
		const intents = [
			{ kind: "deleted", path: "gone.md" },
			{ kind: "renamed", to: "new.md" },
			{ kind: "scope-exit", device: "M", path: "big.bin" },
		] as const;
		expect(checkIntents(intents, remote, devices)).toEqual([]);
		expect(checkIntents([{ kind: "deleted", path: "new.md" }], remote, devices)).toHaveLength(3);
		expect(
			checkIntents([{ kind: "scope-exit", device: "M", path: "big.bin" }], new Map(), [view("M", {})]),
		).toHaveLength(2);
	});

	it("I6: no temporaries, displaced files or started ops", () => {
		const started: JournalOp = { opId: "op1", op: { kind: "forget", path: "a" }, phase: "started", createdAt: 0 };
		expect(
			checkNoResidue({
				remotePaths: ["a.md", ".obsidx/vault.json"],
				devices: [{ name: "A", paths: ["a.md"], journal: [] }],
			}),
		).toEqual([]);
		const v = checkNoResidue({
			remotePaths: [".obsidx-tmp-0123456789ab-new-a.md"],
			devices: [{ name: "A", paths: ["a.md.obsidx-tmp-op", ".obsidx/displaced/op"], journal: [started] }],
		});
		expect(v).toHaveLength(4);
	});

	it("I7: mass-delete window per device and side, reset by confirmation", () => {
		const day = 24 * 3600 * 1000;
		const del = (at: number, count: number) => ({ device: "A", side: "remote" as const, at, count });
		expect(checkMassDeleteGuard([del(0, 15), del(day + 1, 15)], [], 100)).toEqual([]);
		expect(checkMassDeleteGuard([del(0, 15), del(1000, 15)], [], 100)).toHaveLength(1);
		expect(checkMassDeleteGuard([del(0, 15), del(1000, 15)], [{ device: "A", at: 500 }], 100)).toEqual([]);
		expect(checkMassDeleteGuard([del(0, 60)], [], 1000)).toHaveLength(1);
		expect(checkMassDeleteGuard([del(0, 50)], [], 1000)).toEqual([]);
	});

	it("I7: markers never recreated by an engine once lost, unless allowed", () => {
		const m = { rootUuid: "R", obsidxUuid: "O", vaultJsonUuid: "V" };
		const ev = (seq: number, e: Partial<ServerEvent>): ServerEvent => ({
			seq,
			at: seq,
			actor: "A",
			engine: true,
			op: "createFolder",
			kind: "folder",
			uuid: "x",
			name: "",
			parentUuid: null,
			...e,
		});
		const trashed = ev(0, { op: "trash", uuid: "O", engine: false, actor: "web" });
		const recreate = ev(1, { op: "createFolder", uuid: "O2", name: ".obsidx", parentUuid: "R" });
		const json = ev(2, { op: "uploadNew", kind: "file", uuid: "V2", name: "vault.json", parentUuid: "O2" });
		expect(checkMarkersNotRecreated([recreate], m)).toEqual([]);
		expect(checkMarkersNotRecreated([trashed, recreate, json], m)).toHaveLength(2);
		expect(checkMarkersNotRecreated([trashed, recreate, json], m, () => true)).toEqual([]);
		const movedAway = ev(0, {
			op: "move",
			kind: "file",
			uuid: "V",
			name: "vault.json",
			parentUuid: "X",
			engine: false,
		});
		const reupload = ev(1, { op: "uploadNew", kind: "file", uuid: "V3", name: "vault.json", parentUuid: "O" });
		expect(checkMarkersNotRecreated([movedAway, reupload], m)).toHaveLength(1);
		expect(checkMarkersNotRecreated([reupload], m)).toEqual([]);
	});

	it("assertInvariants throws with every violation", () => {
		expect(() => {
			assertInvariants([], ["I2 x"], ["I1 y"]);
		}).toThrow(/I2 x\n {2}I1 y/);
		expect(() => {
			assertInvariants([], []);
		}).not.toThrow();
	});
});

/**
 * Toy engine: flat root, uploads local files missing remotely, downloads
 * remote files missing locally. Enough to drive the fakes end to end.
 */
const toyEngine =
	(root: string, opts: { blindOverwrite?: boolean } = {}): EngineFactory =>
	(d) => ({
		async cycle() {
			const remote = await d.remote.list(root);
			const names = new Map(remote.files.map((f) => [joinNameExt(f.plainName, f.type), f]));
			const local = await d.fs.list("");
			for (const name of local.files) {
				if (names.has(name)) continue;
				const bytes = await d.fs.read(name);
				try {
					await d.remote.uploadNew(root, name, bytes, new Date(d.clock.now()));
				} catch (e) {
					if (!(e instanceof NameConflictError)) throw e;
				}
			}
			for (const [name, f] of names) {
				if (local.files.includes(name)) continue;
				const bytes = await d.remote.download(f);
				if (!(await d.fs.exists(name))) await d.fs.writeNew(name, bytes);
			}
			// Bug on purpose: clobbers a local note with remote bytes it never compared.
			if (opts.blindOverwrite && local.files.includes("shared.md")) {
				const f = names.get("shared.md");
				if (f) await d.fs.writeNew("shared.md", await d.remote.download(f));
			}
		},
	});

const toyScenario =
	(opts: { blindOverwrite?: boolean } = {}): Scenario =>
	async ({ seed, replay }) => {
		const world = new SimWorld({ seed, ...(replay ? { replay } : {}) });
		const root = world.server.admin.mkdirp("Obsidian/V");
		world.sched.now += 3000;
		startNoise(world, { until: world.sched.now + 20_000 });
		const devs = ["A", "B", "C"].map((name, i) =>
			world.addDevice({
				name,
				factory: toyEngine(root, opts),
				skewMs: (i - 1) * 600_000,
				vault: { caseSensitive: i !== 2 },
			}),
		);
		devs.forEach((d, i) => {
			d.vault.seed(`from-${d.name}.md`, `hello ${i}`);
			if (opts.blindOverwrite) d.vault.seed("shared.md", `local edit on ${d.name}`);
			d.start();
		});
		world.spawn("driver", async (me: ActorRef) => {
			for (let round = 0; round < 6; round++) {
				for (const d of devs) {
					const t = d.cycle();
					while (!t.done && d.running) await world.sched.sleep(me, 200);
					if (t.error)
						throw t.error instanceof Error
							? t.error
							: new Error("engine cycle failed with a non-Error value");
				}
				await world.sched.sleep(me, 3000);
			}
		});
		await world.run();
		const remote = collectRemote(world.server, root);
		const violations = [
			...world.sched.errors.map((e) => `error in ${e.actor}: ${String(e.error)}`),
			...checkNoLoss(
				world.ledger,
				collectRecoverable(
					world.server,
					devs.map((d) => d.vault),
				),
			),
			...checkConvergence(
				remote,
				devs.map((d) => ({ name: d.name, files: d.vault.files(), caseInsensitive: !d.profile.caseSensitive })),
			),
			...checkForbiddenCalls(world.server),
		];
		if (!opts.blindOverwrite && remote.size !== 3)
			violations.push(`expected 3 remote files, got ${[...remote.keys()].join(", ")}`);
		if (violations.length)
			throw new ScenarioFailure(new Error(violations.join("; ")), world.rng.choices, world.rng.log);
		return { choices: world.rng.choices, log: world.rng.log };
	};

it("end to end: three devices, lag, noise and skewed clocks converge under a toy engine for many seeds", async () => {
	await expect(checkSeeds(toyScenario(), [1, 2, 3, 4, 5, 6, 7, 8])).resolves.toBeUndefined();
});

it("end to end: a toy engine that clobbers unsynced local edits fails I1, with seed and reduced replay", async () => {
	await expect(checkSeeds(toyScenario({ blindOverwrite: true }), [1, 2, 3], { maxShrinkRuns: 40 })).rejects.toThrow(
		/seed 1: .*I1 lost .*\n.*replay \(\d+ choices\)/,
	);
});
