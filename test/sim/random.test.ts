/**
 * Randomized simulation (test/sim/random-scenario.ts). CI runs a fixed list
 * of seeds; `OBSIDX_SIM_SEEDS=N` adds N random seeds (long runs). A failure
 * is shrunk and reported with its seed and reduced replay list
 * (test/sim/shrink.ts). The stress mode also varies platforms (Windows
 * names, no-overwrite rename), mtime granularity, editor autosave, trash
 * settings, dropped events and the fault, lag and crash rates;
 * `OBSIDX_SIM_STRESS=N` adds N random stress seeds. The dense mode packs
 * more devices, user steps and web-app actions into the active phase;
 * `OBSIDX_SIM_DENSE=N` adds N random dense seeds.
 */

import { expect, it } from "vitest";

import { randomScenario } from "./random-scenario";
import { checkSeeds } from "./shrink";

/** `count` fixed CI seeds and `regressions` (seeds that once failed), plus `env` random ones (long runs). */
function seeds(count: number, env: string | undefined, regressions: readonly number[] = []): number[] {
	const fixed = [...Array.from({ length: count }, (_, i) => i + 1), ...regressions];
	const extra = Number(env ?? "0");
	const base = Math.floor(Math.random() * 1e9);
	return [...fixed, ...Array.from({ length: Number.isFinite(extra) ? extra : 0 }, (_, i) => base + i)];
}

it("randomized simulation: devices, users, faults and crashes keep I1, I2, I3, I6 and the golden rule", async () => {
	await expect(
		checkSeeds(
			randomScenario(),
			seeds(
				150,
				process.env.OBSIDX_SIM_SEEDS,
				[75144504, 402, 561, 698, 740793880, 738516489, 541664586, 738517257, 320173965, 564887473],
			),
			{ maxShrinkRuns: 60 },
		),
	).resolves.toBeUndefined();
}, 600_000);

it("seed 738516556: a folder rename raced with another device's trash of it, applied in the trash (V15, §2 Dossiers)", async () => {
	// A device renames a folder just after another one trashed it; its location check read a lagging replica
	// showing the folder in place. The server applies the rename and the folder stays TRASHED (V15): the trash
	// wins, the empty folder is removed here. Seed 738516489 first showed it; the fresh-folder retries (§2
	// "Dossiers implicites", v3.12) shifted its timing past the race, then 738517460 lost it to the noted
	// temporary folder (v3.14), then 738520925 to the folder rows stored for held folders (v3.19), then
	// 738516232 to the folder moves waiting on stranger rows (v3.23): this seed (found by scanning) keeps it reached.
	let renames = -1;
	const scenario = randomScenario((k) => {
		renames = k.world.server.trashedFolderRenames;
	});
	await expect(checkSeeds(scenario, [738516556])).resolves.toBeUndefined();
	expect(renames).toBeGreaterThan(0);
}, 600_000);

it("randomized simulation with a 60 s deletion proof delay (the setting; default 15 s)", async () => {
	await expect(
		checkSeeds(randomScenario(undefined, { proofDelayMs: 60_000 }), seeds(50, undefined, [53]), {
			maxShrinkRuns: 60,
		}),
	).resolves.toBeUndefined();
}, 600_000);

it("randomized simulation, stress mode: more platforms, settings and fault rates", async () => {
	await expect(
		checkSeeds(
			randomScenario(undefined, { stress: true }),
			seeds(50, process.env.OBSIDX_SIM_STRESS, [201467, 76144554, 306439188]),
			{
				maxShrinkRuns: 60,
			},
		),
	).resolves.toBeUndefined();
}, 600_000);

it("randomized simulation, dense mode: more devices, user steps and web-app actions", async () => {
	await expect(
		checkSeeds(
			randomScenario(undefined, { dense: true }),
			seeds(
				40,
				process.env.OBSIDX_SIM_DENSE,
				[
					100328, 201655, 77144072, 881053987, 100978225, 288612978, 738164723, 753472216, 414269722,
					881185620, 116345196, 682704672, 39619891,
				],
			),
			{
				maxShrinkRuns: 60,
			},
		),
	).resolves.toBeUndefined();
}, 600_000);
