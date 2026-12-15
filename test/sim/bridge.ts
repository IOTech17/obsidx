/**
 * Regression guard for the Android out-of-memory crash (chunked-plan): on a
 * phone, every request/response body of `requestUrl` and every
 * `readBinary`/`writeBinary`/`appendBinary` payload crosses the native bridge
 * as one Base64 Java string (about 2.7x its size in a 256 MB heap). A 48 MB
 * file killed Obsidian. The fakes report each payload here; a payload over
 * the limits throws {@link BridgeOverflowError} at once (the transfer fails,
 * as the app would) and is kept in `violations` for the scenario checks.
 *
 * Limits: no payload above `wholeCap` at all, and for a file above
 * `wholeCap`, no payload above `chunk`. The chunked calls themselves
 * (`readRange`, `append`) never carry more than `chunk`, whatever the size
 * of the file ({@link BridgeGuard.checkChunk}): a partial file still below
 * `wholeCap` may become a large one.
 */

const MiB = 1024 * 1024;

export interface BridgeLimits {
	/** Largest file moved whole (MOBILE_MAX_FILE_SIZE in src/plugin/platform-info.ts). */
	wholeCap: number;
	/** Largest single payload of a file above `wholeCap` (UPLOAD_PART: no chunk the client moves is larger). */
	chunk: number;
}

/** The mobile limits: 20 MiB whole, 5 MiB chunks. */
export const MOBILE_BRIDGE: BridgeLimits = { wholeCap: 20 * MiB, chunk: 5 * MiB };

class BridgeOverflowError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BridgeOverflowError";
	}
}

export class BridgeGuard {
	readonly violations: string[] = [];
	/** Largest payload seen, bytes. */
	maxPayload = 0;
	/** Payloads seen, by kind (e.g. "fs:append", "net:part"). */
	readonly counts = new Map<string, number>();

	constructor(
		readonly device: string,
		readonly limits: BridgeLimits = MOBILE_BRIDGE,
	) {}

	/** One payload of `payload` bytes for `what`, a file of `fileSize` bytes; throws when over the limits. */
	check(kind: string, what: string, fileSize: number, payload: number): void {
		this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
		this.maxPayload = Math.max(this.maxPayload, payload);
		const { wholeCap, chunk } = this.limits;
		if (payload <= wholeCap && (fileSize <= wholeCap || payload <= chunk)) return;
		const v = `${this.device}: ${kind} of ${payload} bytes for ${what} (${fileSize} bytes) over the bridge limits`;
		this.violations.push(v);
		throw new BridgeOverflowError(v);
	}

	/** One payload of a chunked call (`readRange`, `append`): never above `chunk`. */
	checkChunk(kind: string, what: string, payload: number): void {
		this.check(kind, what, Number.POSITIVE_INFINITY, payload);
	}
}
