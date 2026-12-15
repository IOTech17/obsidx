/**
 * Transport abstraction. Everything in src/internxt talks HTTP through an
 * injected {@link HttpTransport} so the same code runs on:
 *  - Obsidian desktop/mobile, via `requestUrl` (see src/plugin/transport.ts),
 *    which also bypasses CORS in the Capacitor WebView;
 *  - Node (tests, scripts/poc.ts), via {@link fetchTransport}.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HttpRequest {
	url: string;
	method: HttpMethod;
	headers?: Record<string, string>;
	body?: string | Uint8Array;
}

export interface HttpResponse {
	status: number;
	/** Response headers, keys lower-cased. */
	headers: Record<string, string>;
	/** Raw body bytes. */
	arrayBuffer: ArrayBuffer;
	/** Body decoded as UTF-8. */
	text(): string;
	/** Body parsed as JSON, unvalidated. Throws on invalid JSON. */
	json(): unknown;
}

/**
 * Performs one HTTP exchange. MUST resolve for every HTTP status (including
 * 4xx/5xx) and only reject on network-level failures; status handling is the
 * caller's job.
 */
export type HttpTransport = (req: HttpRequest) => Promise<HttpResponse>;

/** Builds an {@link HttpResponse} from already-read body bytes. */
export function makeResponse(status: number, headers: Record<string, string>, body: ArrayBuffer): HttpResponse {
	const lower: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
	let text: string | undefined;
	const getText = (): string => (text ??= new TextDecoder().decode(body));
	return {
		status,
		headers: lower,
		arrayBuffer: body,
		text: getText,
		json: (): unknown => JSON.parse(getText()),
	};
}

/** {@link HttpTransport} backed by global `fetch` (Node 18+, browsers). */
export const fetchTransport: HttpTransport = async (req) => {
	const res = await fetch(req.url, {
		method: req.method,
		headers: req.headers,
		body: req.body as BodyInit | undefined,
		// Surface a stalled request as an error instead of hanging forever.
		signal: AbortSignal.timeout(60_000),
	});
	const headers: Record<string, string> = {};
	res.headers.forEach((v, k) => {
		headers[k] = v;
	});
	return makeResponse(res.status, headers, await res.arrayBuffer());
};

/**
 * Non-2xx response. `message` is the backend's `message`/`error` field when
 * the body is JSON (mirrors errors.NewHTTPError in the Go adapter).
 * Never carries the request body, so secrets sent in a request can't leak
 * through it.
 */
export class InternxtHttpError extends Error {
	constructor(
		readonly operation: string,
		readonly status: number,
		readonly body: string,
		readonly retryAfterMs: number | undefined,
	) {
		super(`${operation}: ${backendMessage(body) ?? "request failed"} (status ${status})`);
		this.name = "InternxtHttpError";
	}

	/** 408, 429 and 5xx are worth retrying (Go HTTPError.Temporary). */
	get temporary(): boolean {
		return this.status === 408 || this.status === 429 || this.status >= 500;
	}
}

/** The backend's `message`/`error` field, or the start of a non-JSON body. */
export function backendMessage(body: string): string | undefined {
	try {
		const parsed = JSON.parse(body) as { message?: unknown; error?: unknown };
		if (typeof parsed.message === "string" && parsed.message) return parsed.message;
		if (typeof parsed.error === "string" && parsed.error) return parsed.error;
		return undefined;
	} catch {
		return body ? body.slice(0, 200) : undefined;
	}
}

/**
 * The transport rejected: no HTTP status (offline, DNS, connection reset,
 * timeout). The request may or may not have reached the server, so a write
 * that fails this way has an unknown outcome. `cause` is the transport's error.
 */
export class NetworkError extends Error {
	constructor(
		readonly operation: string,
		readonly cause: unknown,
	) {
		super(`${operation}: network error (${cause instanceof Error ? cause.message : String(cause)})`);
		this.name = "NetworkError";
	}
}

/** Parses a Retry-After header (delta-seconds or HTTP-date) into ms. */
export function parseRetryAfter(value: string | undefined, now: number = Date.now()): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : undefined;
	const date = Date.parse(value);
	if (Number.isNaN(date)) return undefined;
	const delay = date - now;
	return delay > 0 ? delay : undefined;
}

export interface RequestOptions extends HttpRequest {
	/** Label used in error messages, e.g. "create folder". */
	operation: string;
	/** Extra attempts after the first on 408/429/5xx. Default 3. */
	retries?: number;
	/** Injected for tests. Default: setTimeout-based. */
	sleep?: (ms: number) => Promise<void>;
}

const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Sends a request, retrying on 408/429/5xx with Retry-After or exponential
 * backoff. Resolves with the 2xx response; throws {@link InternxtHttpError}
 * otherwise. A transport rejection is not retried (a write may have been
 * applied) and is rethrown as a {@link NetworkError}.
 */
export async function request(transport: HttpTransport, opts: RequestOptions): Promise<HttpResponse> {
	const { operation, retries = 3, sleep = defaultSleep, ...req } = opts;
	for (let attempt = 0; ; attempt++) {
		let res: HttpResponse;
		try {
			res = await transport(req);
		} catch (e) {
			throw new NetworkError(operation, e);
		}
		if (res.status >= 200 && res.status < 300) return res;
		const err = new InternxtHttpError(
			operation,
			res.status,
			res.text(),
			parseRetryAfter(res.headers["retry-after"]),
		);
		if (!err.temporary || attempt >= retries) throw err;
		const backoff = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
		await sleep(Math.min(err.retryAfterMs ?? backoff, MAX_BACKOFF_MS));
	}
}

export interface JsonRequestOptions extends Omit<RequestOptions, "body"> {
	/** Serialized with JSON.stringify; sets Content-Type when present. */
	json?: unknown;
}

/**
 * {@link request} with a JSON body and JSON response. An empty response body
 * resolves to `undefined`.
 */
export async function jsonRequest<T>(transport: HttpTransport, opts: JsonRequestOptions): Promise<T> {
	const { json, headers, ...rest } = opts;
	const res = await request(transport, {
		...rest,
		headers: json === undefined ? headers : { "Content-Type": "application/json; charset=utf-8", ...headers },
		body: json === undefined ? undefined : JSON.stringify(json),
	});
	return (res.arrayBuffer.byteLength === 0 ? undefined : res.json()) as T;
}
