import { describe, expect, it } from "vitest";

import { type HttpRequest, InternxtHttpError, jsonRequest, makeResponse, parseRetryAfter } from "../src/internxt/http";

const enc = (s: string) => new TextEncoder().encode(s).buffer;

function scripted(responses: [number, string, Record<string, string>?][]) {
	const seen: HttpRequest[] = [];
	const transport = async (req: HttpRequest) => {
		seen.push(req);
		const [status, body, headers] = responses.shift()!;
		return makeResponse(status, headers ?? {}, enc(body));
	};
	return { transport, seen };
}

describe("jsonRequest", () => {
	it("sends JSON and parses the response", async () => {
		const { transport, seen } = scripted([[200, '{"ok":true}']]);
		const res = await jsonRequest<{ ok: boolean }>(transport, {
			operation: "t",
			method: "POST",
			url: "https://x/y",
			json: { a: 1 },
		});
		expect(res).toEqual({ ok: true });
		expect(seen[0]!.body).toBe('{"a":1}');
		expect(seen[0]!.headers!["Content-Type"]).toContain("application/json");
	});

	it("returns undefined for an empty body", async () => {
		const { transport } = scripted([[204, ""]]);
		expect(await jsonRequest(transport, { operation: "t", method: "DELETE", url: "u" })).toBeUndefined();
	});

	it("retries 429/5xx honoring Retry-After", async () => {
		const { transport, seen } = scripted([
			[429, "", { "Retry-After": "2" }],
			[503, ""],
			[200, "{}"],
		]);
		const sleeps: number[] = [];
		await jsonRequest(transport, {
			operation: "t",
			method: "GET",
			url: "u",
			sleep: async (ms) => void sleeps.push(ms),
		});
		expect(seen).toHaveLength(3);
		expect(sleeps).toEqual([2000, 1000]);
	});

	it("does not retry 4xx and exposes the backend message", async () => {
		const { transport, seen } = scripted([[401, '{"message":"Unauthorized"}']]);
		const err = (await jsonRequest(transport, { operation: "list files", method: "GET", url: "u" }).catch(
			(e: unknown) => e,
		)) as InternxtHttpError;
		expect(err).toBeInstanceOf(InternxtHttpError);
		expect(err.status).toBe(401);
		expect(err.message).toBe("list files: Unauthorized (status 401)");
		expect(seen).toHaveLength(1);
	});

	it("gives up after the retry budget", async () => {
		const { transport, seen } = scripted([
			[500, ""],
			[500, ""],
		]);
		const err = (await jsonRequest(transport, {
			operation: "t",
			method: "GET",
			url: "u",
			retries: 1,
			sleep: () => Promise.resolve(),
		}).catch((e: unknown) => e)) as InternxtHttpError;
		expect(err.status).toBe(500);
		expect(seen).toHaveLength(2);
	});
});

describe("parseRetryAfter", () => {
	it("parses seconds and HTTP dates", () => {
		expect(parseRetryAfter("3")).toBe(3000);
		expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
		expect(parseRetryAfter("garbage")).toBeUndefined();
		expect(parseRetryAfter(undefined)).toBeUndefined();
	});
});
