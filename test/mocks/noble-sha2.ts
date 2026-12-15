/**
 * Test-only stand-in for `@noble/hashes/sha2.js` (aliased in vitest.config.ts):
 * the same `sha256`/`sha512` calls over Node's native hashes. Under V8 block
 * coverage the pure-JS compression loop of noble runs about ten times slower,
 * enough to time out the tests that hash tens of MiB. The shipped bundle keeps
 * noble (no Node built-ins in src/); the digests are identical.
 */
import { createHash, type Hash } from "node:crypto";

interface Hasher {
	update(data: Uint8Array): Hasher;
	digest(): Uint8Array;
}

function hasher(algo: "sha256" | "sha512") {
	const wrap = (h: Hash): Hasher => ({
		update(data) {
			h.update(data);
			return this;
		},
		digest: () => new Uint8Array(h.digest()),
	});
	return Object.assign((data: Uint8Array): Uint8Array => new Uint8Array(createHash(algo).update(data).digest()), {
		create: (): Hasher => wrap(createHash(algo)),
	});
}

export const sha256 = hasher("sha256");
export const sha512 = hasher("sha512");
