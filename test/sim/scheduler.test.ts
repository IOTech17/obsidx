/** Seeded scheduler, replay, crash injection, shrinking and the device runner. */

import { describe, expect, it } from "vitest";

import { idleEngine, SimWorld } from "./device";
import { Rng } from "./rng";
import { type ActorRef, Scheduler } from "./scheduler";
import { checkSeeds, runSim, type Scenario, ScenarioFailure, shrink } from "./shrink";

/** Three actors, three points each, appending to a shared log. */
async function interleave(seed: number, replay?: number[]) {
	const rng = new Rng(seed, replay);
	const sched = new Scheduler(rng);
	const log: string[] = [];
	for (const name of ["a", "b", "c"]) {
		const actor = sched.actor(name);
		sched.spawn(actor, async () => {
			for (let i = 0; i < 3; i++) {
				await sched.point(actor, `${name}${i}`);
				log.push(`${name}${i}`);
			}
		});
	}
	expect(await sched.run()).toBe("idle");
	return { log, rng };
}

describe("Scheduler", () => {
	it("is deterministic for a seed, explores different interleavings across seeds, and replays a trace", async () => {
		const first = await interleave(42);
		expect((await interleave(42)).log).toEqual(first.log);
		const orders = new Set<string>();
		for (let s = 0; s < 20; s++) orders.add((await interleave(s)).log.join(","));
		expect(orders.size).toBeGreaterThan(5);
		expect((await interleave(999, first.rng.choices)).log).toEqual(first.log);
	});

	it("a crashed actor never resumes; the others finish", async () => {
		const sched = new Scheduler(new Rng(1));
		const log: string[] = [];
		const victim = sched.actor("victim");
		const other = sched.actor("other");
		const t = sched.spawn(victim, async () => {
			await sched.point(victim, "v1");
			log.push("v1");
			sched.crash(victim);
			await sched.point(victim, "v2");
			log.push("v2");
		});
		sched.spawn(other, async () => {
			for (let i = 0; i < 3; i++) await sched.point(other, "o");
			log.push("o");
		});
		expect(await sched.run()).toBe("idle");
		expect(log.sort()).toEqual(["o", "v1"]);
		expect(t.done).toBe(false);
		expect(() => sched.point({ name: "ghost", epoch: 1 }, "x")).toThrow(/unknown actor/);
	});

	it("timers jump virtual time; run stops at `until`", async () => {
		const sched = new Scheduler(new Rng(1));
		const a = sched.actor("a");
		const start = sched.now;
		const t = sched.spawn(a, async () => sched.sleep(a, 10_000));
		expect(await sched.run({ until: start + 5000 })).toBe("until");
		expect(t.done).toBe(false);
		expect(sched.now).toBe(start + 5000);
		expect(await sched.run()).toBe("idle");
		expect(t.done).toBe(true);
		expect(sched.now).toBeGreaterThanOrEqual(start + 10_000);
	});

	it("benign default: an exhausted replay picks the first actor, no lag, no fault", () => {
		const rng = new Rng(1, []);
		expect(rng.int(10)).toBe(0);
		expect(rng.chance(0.99)).toBe(false);
		expect(rng.choices).toEqual([0, 0]);
	});
});

describe("device runner", () => {
	it("starts, cycles, crashes with buffers lost, and restarts with a fresh engine on the same disk and stores", async () => {
		const world = new SimWorld({ seed: 3 });
		let built = 0;
		const d = world.addDevice({
			name: "A",
			factory: (deps) => {
				built++;
				return {
					cycle: async () => {
						const kv = deps.openKv("obsidx/v/i");
						await kv.transact(async (tx) =>
							tx.put("engineWrites", `c${built}`, {
								prevBase: { fileId: null, sha256: "" },
								written: { fileId: null, sha256: "" },
								at: deps.clock.now(),
							}),
						);
						await deps.fs.writeNew(`cycle${built}.md`, new TextEncoder().encode("x"));
					},
				};
			},
		});
		d.vault.seed("n.md", "saved");
		d.start();
		const t = d.cycle();
		await world.run();
		expect(t.done).toBe(true);
		const user = d.user();
		world.spawn("script", async () => user.edit("n.md", "unsaved"));
		await world.run({ until: world.sched.now + 100 });
		d.crash();
		await world.run();
		expect(d.vault.text("n.md")).toBe("saved");
		expect(() => d.cycle()).toThrow(/not running/);
		d.start();
		d.cycle();
		await world.run();
		expect(built).toBe(2);
		expect([...d.vault.files().keys()].sort()).toEqual(["cycle1.md", "cycle2.md", "n.md"]);
		expect(
			d.origin
				.db("obsidx/v/i")
				?.dump("engineWrites")
				.map(([k]) => k),
		).toEqual(["c1", "c2"]);
		expect(d.connections).toHaveLength(2);
	});

	it("crash injection kills devices at random points and restarts them (or not)", async () => {
		let crashes = 0;
		for (let seed = 1; seed <= 5; seed++) {
			const world = new SimWorld({ seed, restart: { minMs: 1000, maxMs: 5000, neverRate: 0.2 } });
			const devs = ["A", "B"].map((name) => world.addDevice({ name, factory: idleEngine }));
			for (const d of devs) d.start();
			world.spawn("driver", async (me: ActorRef) => {
				for (let i = 0; i < 20; i++) {
					for (const d of devs) if (d.running) d.cycle();
					await world.sched.sleep(me, 500);
				}
			});
			await world.run({ crashRate: 0.05 });
			crashes += devs.reduce((n, d) => n + d.starts - 1, 0) + world.gone.size;
		}
		expect(crashes).toBeGreaterThan(0);
	});
});

describe("shrinking", () => {
	/** Fails when any of its 20 draws is ≥ 50. */
	const scenario: Scenario = async ({ seed, replay }) => {
		const rng = new Rng(seed, replay);
		const draws = Array.from({ length: 20 }, () => rng.int(100, "d"));
		if (draws.some((v) => v >= 50))
			throw new ScenarioFailure(new Error(`bad draw in ${draws.join(",")}`), rng.choices, rng.log);
		return { choices: rng.choices, log: rng.log };
	};

	it("reduces a failing trace to a minimal one that still fails and replays", async () => {
		const failing = await runSim(scenario, { seed: 5 });
		expect(failing.ok).toBe(false);
		const small = await shrink(scenario, failing);
		expect(small.choices).toHaveLength(1);
		expect(small.choices[0]).toBeGreaterThanOrEqual(50);
		expect((await runSim(scenario, { seed: 5, replay: small.choices })).ok).toBe(false);
	});

	it("checkSeeds reports the seed and the reduced replay", async () => {
		await expect(checkSeeds(scenario, [1, 2, 3])).rejects.toThrow(/seed 1: bad draw.*\n.*replay \(1 choices\)/);
	});
});
