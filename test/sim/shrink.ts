/**
 * Running scenarios under seeds and shrinking failing traces (§10 "en cas
 * d'échec, graine affichée et trace réduite").
 *
 * A scenario builds its world from the given seed and replay list (see
 * SimWorld) and throws on failure. Since every random decision goes through
 * the world's Rng and 0 is always the benign choice, a failing run is
 * reduced by editing its recorded choices (truncate, zero, delete, halve)
 * and keeping any edit that still fails.
 */

export interface SimInput {
	seed: number;
	/** Replay list; absent = fresh run from the seed. */
	replay?: readonly number[];
}

/** A scenario must return the choices it consumed (world.rng.choices) and log, or throw. */
export type Scenario = (input: SimInput) => Promise<{ choices: readonly number[]; log: readonly string[] }>;

export interface SimRun {
	seed: number;
	ok: boolean;
	error?: unknown;
	choices: number[];
	log: string[];
}

/** Error thrown by a scenario, carrying the consumed choices for shrinking. */
export class ScenarioFailure extends Error {
	constructor(
		readonly failure: unknown,
		readonly choices: readonly number[],
		readonly log: readonly string[],
	) {
		super(failure instanceof Error ? failure.message : String(failure));
		this.name = "ScenarioFailure";
	}
}

export async function runSim(scenario: Scenario, input: SimInput): Promise<SimRun> {
	try {
		const r = await scenario(input);
		return { seed: input.seed, ok: true, choices: [...r.choices], log: [...r.log] };
	} catch (e) {
		if (e instanceof ScenarioFailure)
			return { seed: input.seed, ok: false, error: e.failure, choices: [...e.choices], log: [...e.log] };
		return { seed: input.seed, ok: false, error: e, choices: [...(input.replay ?? [])], log: [] };
	}
}

/**
 * Greedy shrinking of a failing run. Any failure counts (not only the same
 * message). Returns the smallest failing run found within `maxRuns`.
 */
export async function shrink(scenario: Scenario, failing: SimRun, maxRuns = 300): Promise<SimRun> {
	let best = failing;
	let runs = 0;
	const attempt = async (choices: number[]): Promise<boolean> => {
		if (runs >= maxRuns) return false;
		runs++;
		const r = await runSim(scenario, { seed: best.seed, replay: choices });
		if (r.ok) return false;
		// Keep only what the failing replay actually consumed.
		const consumed = r.choices.length <= choices.length ? r.choices : choices;
		if (cost(consumed) >= cost(best.choices)) return false;
		best = { ...r, choices: [...consumed] };
		return true;
	};
	for (let improved = true; improved && runs < maxRuns;) {
		improved = false;
		// 1. Shortest failing prefix (the rest replays as zeros).
		for (let len = 0; len < best.choices.length && runs < maxRuns; len = len === 0 ? 1 : len * 2) {
			if (await attempt(best.choices.slice(0, len))) {
				improved = true;
				break;
			}
		}
		// 2. Delete chunks.
		for (let size = 8; size >= 1; size >>= 1) {
			for (let i = 0; i + size <= best.choices.length && runs < maxRuns;) {
				const c = [...best.choices.slice(0, i), ...best.choices.slice(i + size)];
				if (await attempt(c)) improved = true;
				else i += size;
			}
		}
		// 3. Zero, then halve, single values.
		for (let i = best.choices.length - 1; i >= 0 && runs < maxRuns; i--) {
			const v = best.choices[i] ?? 0;
			if (v === 0) continue;
			const zero = [...best.choices];
			zero[i] = 0;
			if (await attempt(zero)) {
				improved = true;
				continue;
			}
			const half = [...best.choices];
			half[i] = v >> 1;
			if (v > 1 && (await attempt(half))) improved = true;
		}
	}
	return best;
}

/** Lexicographic size: fewer choices first, then smaller values. */
function cost(choices: readonly number[]): number {
	let sum = 0;
	for (const c of choices) sum += Math.min(c, 1_000_000);
	return choices.length * 1e12 + sum;
}

/**
 * Runs `scenario` under each seed; on the first failure, shrinks it and
 * throws an error with the seed, the reduced replay list and its log tail.
 */
export async function checkSeeds(
	scenario: Scenario,
	seeds: Iterable<number>,
	opts: { maxShrinkRuns?: number } = {},
): Promise<void> {
	for (const seed of seeds) {
		const r = await runSim(scenario, { seed });
		if (r.ok) continue;
		const small = await shrink(scenario, r, opts.maxShrinkRuns);
		const msg = small.error instanceof Error ? small.error.message : String(small.error);
		throw new Error(
			`simulation failed with seed ${seed}: ${msg}\n` +
				`replay (${small.choices.length} choices): ${JSON.stringify(small.choices)}\n` +
				`last steps: ${small.log.slice(-30).join(" ")}`,
		);
	}
}
