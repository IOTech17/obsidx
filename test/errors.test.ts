/** Error taxonomy and read retries (executor-plan §3) against real-transport error shapes. */

import { describe, expect, it } from "vitest";

import { NameConflictError, PaymentRequiredError, UnauthorizedError } from "../src/internxt/api";
import { SessionRequiredError } from "../src/internxt/client";
import { InvalidResponseError } from "../src/internxt/dto";
import { InternxtHttpError, makeResponse, NetworkError, request } from "../src/internxt/http";
import { classify, OpAborted, serverAnomaly, withRetry } from "../src/sync/errors";
import { SimNetworkError } from "./sim/fake-internxt";
import { FsError } from "./sim/fake-vault";

const http = (status: number) => new InternxtHttpError("op", status, "{}", undefined);

/** A clock whose sleeps only record their length. */
function recordingClock() {
	const slept: number[] = [];
	return { slept, clock: { now: () => 0, sleep: (ms: number) => Promise.resolve(void slept.push(ms)) } };
}

describe('serverAnomaly (§9 "Suspension", v3.35)', () => {
	it("an invalid response and an HTTP status no rule handles are anomalies, named without any value", () => {
		expect(serverAnomaly(new InvalidResponseError("create folder", "uuid"))).toBe("create folder: uuid");
		expect(serverAnomaly(new InvalidResponseError("files delta", "missing the files array"))).toBe(
			"files delta: missing the files array",
		);
		for (const s of [400, 403, 405, 410, 413, 422]) expect(serverAnomaly(http(s))).toBe(`HTTP ${s} op`);
		const lapsed = new PaymentRequiredError(new InternxtHttpError("replace file", 402, '{"message":"secret"}', 0));
		expect(serverAnomaly(lapsed)).toBe("HTTP 402 replace file");
	});

	it("never on what a rule handles: 401, 404, 409, retried statuses, network, session, local IO, aborts, bugs", () => {
		const handled: unknown[] = [
			http(401),
			new UnauthorizedError(http(401)),
			http(404),
			http(409),
			new NameConflictError(http(409)),
			...[408, 429, 500, 502, 503].map(http),
			new NetworkError("list", new TypeError("fetch failed")),
			new SimNetworkError("list", false),
			new SessionRequiredError("no session"),
			new FsError("EACCES", "a.md"),
			new OpAborted("editor"),
			new TypeError("x is undefined"),
			new Error("bug"),
		];
		for (const e of handled) expect(serverAnomaly(e), String(e)).toBeNull();
	});

	it("never on a status of the object storage behind a presigned URL (expired URL, storage timeout)", () => {
		for (const op of ["transfer", "shard download"])
			for (const s of [400, 403, 410])
				expect(serverAnomaly(new InternxtHttpError(op, s, "{}", undefined)), `${op} ${s}`).toBeNull();
		expect(serverAnomaly(new InternxtHttpError("start upload", 403, "{}", undefined))).toBe(
			"HTTP 403 start upload",
		);
	});
});

describe("classify", () => {
	it("HTTP statuses: 409 name conflict, 404, 401, temporary, permanent", () => {
		expect(classify(new NameConflictError(http(409)))).toBe("name-conflict");
		expect(classify(http(404))).toBe("not-found");
		expect(classify(http(401))).toBe("auth");
		for (const s of [408, 429, 500, 503]) expect(classify(http(s))).toBe("transient");
		expect(classify(http(400))).toBe("fatal");
	});

	it("a transport failure (offline, timeout) is transient once request() wraps it", async () => {
		const offline = new TypeError("fetch failed");
		const timeout = new DOMException("The operation timed out.", "TimeoutError");
		for (const cause of [offline, timeout]) {
			const failing = (): Promise<never> => Promise.reject(cause);
			const e: unknown = await request(failing, { operation: "list", method: "GET", url: "u" }).catch(
				(x: unknown) => x,
			);
			expect(e).toBeInstanceOf(NetworkError);
			expect((e as NetworkError).cause).toBe(cause);
			expect(classify(e)).toBe("transient");
		}
		expect(classify(new SimNetworkError("list", false))).toBe("transient");
	});

	it("local IO needs a string code: a DOMException's numeric code is not local IO", () => {
		expect(classify(new FsError("ENOENT", "a.md"))).toBe("local-io");
		const timeout = new DOMException("x", "TimeoutError");
		expect("code" in timeout).toBe(true);
		expect(classify(timeout)).toBe("fatal");
		expect(classify(new TypeError("fetch failed"))).toBe("fatal");
		expect(classify("nope")).toBe("fatal");
	});

	it("a missing or expired session asks the user to log in (auth)", () => {
		expect(classify(new SessionRequiredError("Internxt session expired; log in again"))).toBe("auth");
	});

	it("OpAborted carries its reason", () => {
		expect(new OpAborted("editor").reason).toBe("editor");
	});
});

describe("withRetry", () => {
	it("retries a network failure of an idempotent read: 1 s then 4 s, three tries", async () => {
		const { clock, slept } = recordingClock();
		let calls = 0;
		const fn = () => (++calls < 3 ? Promise.reject(new NetworkError("get", "reset")) : Promise.resolve("ok"));
		expect(await withRetry(clock, fn, { tries: 3, idempotent: true })).toBe("ok");
		expect(slept).toEqual([1000, 4000]);
		calls = -10;
		await expect(withRetry(clock, fn, { tries: 3, idempotent: true })).rejects.toBeInstanceOf(NetworkError);
	});

	it("does not multiply the HTTP layer's retries: a 429/5xx (already retried with Retry-After) is not retried", async () => {
		for (const status of [429, 503]) {
			const { clock, slept } = recordingClock();
			let calls = 0;
			const fn = () => {
				calls++;
				return Promise.reject(new InternxtHttpError("get", status, "{}", 30_000));
			};
			await expect(withRetry(clock, fn, { tries: 3, idempotent: true })).rejects.toMatchObject({ status });
			expect(calls).toBe(1);
			expect(slept).toEqual([]);
		}
	});

	it("never retries a non-idempotent call", async () => {
		const { clock } = recordingClock();
		let calls = 0;
		const fn = () => {
			calls++;
			return Promise.reject(new NetworkError("upload", "reset"));
		};
		await expect(withRetry(clock, fn, { tries: 3, idempotent: false })).rejects.toBeInstanceOf(NetworkError);
		expect(calls).toBe(1);
	});

	it("request() still retries a 503 itself, then resolves", async () => {
		const responses = [503, 200];
		const transport = () => Promise.resolve(makeResponse(responses.shift() ?? 500, {}, new ArrayBuffer(0)));
		const res = await request(transport, {
			operation: "get",
			method: "GET",
			url: "u",
			sleep: () => Promise.resolve(),
		});
		expect(res.status).toBe(200);
	});
});
