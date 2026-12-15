/**
 * Deterministic randomness for the simulation (§10 "Ordonnanceur").
 *
 * Every random decision of a run (interleaving, lag, faults, user actions,
 * crashes) goes through one {@link Rng}, which records the value it returned.
 * Replaying the recorded list reproduces the run exactly; the shrinker edits
 * that list. When a replay list runs out, `int` returns 0, so every caller
 * must make 0 the "benign" choice (first ready actor, no lag, no fault).
 *
 * Identifiers do not come from here: they come from {@link IdGen}, so that
 * shrinking choices never makes two uuids collide.
 */

import { createCipheriv } from "node:crypto";

/**
 * `n` deterministic pseudo-random bytes for `seed` (AES-128-CTR keystream,
 * native: large test files stay cheap even under coverage instrumentation).
 */
export function pseudoRandomBytes(n: number, seed: number): Uint8Array {
	const key = new Uint8Array(16);
	new DataView(key.buffer).setUint32(0, seed >>> 0);
	const cipher = createCipheriv("aes-128-ctr", key, new Uint8Array(16));
	return new Uint8Array(cipher.update(new Uint8Array(n)));
}

export class Rng {
	/** Values returned so far, in order (the replayable trace). */
	readonly choices: number[] = [];
	/** `label=value` for each recorded choice, for failure reports. */
	readonly log: string[] = [];
	private state: number;
	private pos = 0;

	/**
	 * @param seed PRNG seed used when no replay value is available.
	 * @param replay Recorded choices to replay; past its end, values are 0.
	 */
	constructor(
		readonly seed: number,
		private readonly replay?: readonly number[],
	) {
		this.state = seed | 0;
	}

	/** Uniform integer in [0, n). n <= 1 returns 0 and records nothing. */
	int(n: number, label = "?"): number {
		if (n <= 1) return 0;
		let v: number;
		if (this.replay) {
			v = this.replay[this.pos] ?? 0;
			if (v >= n || v < 0) v = Math.abs(v) % n;
		} else {
			v = Math.floor(this.next() * n);
		}
		this.pos++;
		this.choices.push(v);
		this.log.push(`${label}=${v}`);
		return v;
	}

	/** True with probability p; the recorded value 0 always means false. */
	chance(p: number, label = "chance"): boolean {
		if (p <= 0) return false;
		if (p >= 1) return true;
		return this.int(1_000_000, label) >= Math.round((1 - p) * 1_000_000);
	}

	/** Uniform element; the first element is the benign default. */
	pick<T>(items: readonly T[], label = "pick"): T {
		if (items.length === 0) throw new Error("Rng.pick on an empty list");
		return items[this.int(items.length, label)] as T;
	}

	/** Uniform integer in [lo, hi]. */
	between(lo: number, hi: number, label = "between"): number {
		return lo + this.int(hi - lo + 1, label);
	}

	/** mulberry32. */
	private next(): number {
		this.state = (this.state + 0x6d2b79f5) | 0;
		let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	}
}

/**
 * Unique, deterministic, random-looking hex identifiers (a bijective mix of a
 * counter), independent of the choice trace.
 */
export class IdGen {
	private n = 0;

	constructor(private readonly seed: number) {}

	/** `len` hex characters (len <= 32), unique for this generator. */
	hex(len: number): string {
		const i = ++this.n;
		let out = "";
		for (let k = 0; out.length < len; k++)
			out += mix32(i, this.seed + k * 0x9e3779b9)
				.toString(16)
				.padStart(8, "0");
		return out.slice(0, len);
	}

	/** UUID-shaped id (8-4-4-4-12). */
	uuid(): string {
		const h = this.hex(32);
		return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
	}
}

/** murmur3 finalizer over (x, salt): a bijection of x for a fixed salt. */
function mix32(x: number, salt: number): number {
	let h = (x ^ salt) >>> 0;
	h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
	return (h ^ (h >>> 16)) >>> 0;
}
