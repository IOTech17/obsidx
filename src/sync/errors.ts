/**
 * Error taxonomy of the sync engine (executor-plan §3) and the retry of
 * idempotent reads.
 *
 * Two retry layers exist and must not multiply: `request()` (src/internxt/http.ts)
 * already retries 408/429/5xx with `Retry-After` or backoff, so {@link withRetry}
 * only retries what it does not: network-level failures ({@link NetworkError}).
 */
import { NameConflictError } from "../internxt/api";
import { SessionRequiredError } from "../internxt/client";
import { InvalidResponseError } from "../internxt/dto";
import { InternxtHttpError, NetworkError } from "../internxt/http";
import type { Clock } from "./types";

/**
 * - `name-conflict`: 409 on a create, rename or move (the name is taken);
 * - `not-found`: 404, the item is gone or the read was stale;
 * - `transient`: 408/429/5xx after the HTTP layer's retries, or no response at all;
 * - `auth`: the user must log in again;
 * - `local-io`: the vault file system failed;
 * - `fatal`: anything else (a bug, a permanent server refusal).
 */
export type ErrorClass = "name-conflict" | "not-found" | "transient" | "auth" | "local-io" | "fatal";

/**
 * Classifies an error thrown by a `SyncRemote` or `VaultFs` call.
 * Local IO errors are recognised by a string `code` (Node-style `ENOENT`,
 * `EACCES`…): VaultFs adapters must surface their failures that way. A
 * DOMException's numeric `code` does not match.
 */
export function classify(e: unknown): ErrorClass {
	if (e instanceof NameConflictError) return "name-conflict";
	if (e instanceof InternxtHttpError) {
		if (e.status === 404) return "not-found";
		if (e.status === 401) return "auth";
		return e.temporary ? "transient" : "fatal";
	}
	if (e instanceof NetworkError) return "transient";
	if (e instanceof SessionRequiredError) return "auth";
	if (e instanceof Error && "code" in e && typeof e.code === "string") return "local-io";
	return "fatal";
}

/** Operations of src/internxt/network.ts that hit the object storage through a presigned URL, not the API. */
const STORAGE_OPERATIONS: ReadonlySet<string> = new Set(["transfer", "shard download"]);

/**
 * A server answer the plugin does not understand (§9 "Suspension", v3.35): the detail of the automatic pause, or
 * null. Either a response without the expected shape ({@link InvalidResponseError}), or an HTTP status no rule
 * handles: what {@link classify} files as `fatal`, minus 409. Never 401 (auth flow), 404 and 409 (handled by
 * design), 408/429/5xx (retried, then transient), a network failure or a local IO error. Never either a status of
 * the object storage behind a presigned URL ({@link STORAGE_OPERATIONS}): an expired URL on a long transfer or a
 * storage-side timeout is not an API change, and the next cycle retries with fresh URLs. The detail names the
 * operation and the shape reason or the status only: never a name, path, token or value.
 */
export function serverAnomaly(e: unknown): string | null {
	if (e instanceof InvalidResponseError) return `${e.operation}: ${e.reason}`;
	if (
		e instanceof InternxtHttpError &&
		e.status !== 409 &&
		!STORAGE_OPERATIONS.has(e.operation) &&
		classify(e) === "fatal"
	)
		return `HTTP ${String(e.status)} ${e.operation}`;
	return null;
}

/**
 * The op cannot go on as planned (the local file changed, the editor raced
 * the read, a stale target, a lost claim, the case guard): it is aborted, or
 * kept `started` for recovery when a remote write already happened.
 */
export class OpAborted extends Error {
	constructor(readonly reason: "editor" | "hash-mismatch" | "stale" | "lost-claim" | "case-guard") {
		super(reason);
	}
}

/** Backoff before retry `i` (0-based): 1 s, 4 s, 16 s… */
const backoffMs = (i: number): number => 1000 * 4 ** i;

/**
 * Runs `fn` up to `tries` times while it fails with a network-level error
 * (1 s then 4 s between the three default tries). Only idempotent calls may
 * be wrapped (`list`, `getFile`, `getFolder`, `download`, deltas); HTTP
 * statuses are not retried here, `request()` already did with `Retry-After`.
 */
export async function withRetry<T>(
	clock: Clock,
	fn: () => Promise<T>,
	opts: { tries: number; idempotent: boolean },
): Promise<T> {
	for (let i = 0; ; i++) {
		try {
			return await fn();
		} catch (e) {
			if (!opts.idempotent || i + 1 >= opts.tries || !(e instanceof NetworkError)) throw e;
			await clock.sleep(backoffMs(i));
		}
	}
}
