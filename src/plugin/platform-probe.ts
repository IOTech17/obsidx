/**
 * On-device platform probe (integration plan §6): answers the questions only
 * a real Obsidian install can (docs/SYNC_DESIGN.md §11 V8, V10, plus the
 * plugin's own P4–P7 assumptions), as a copyable text report.
 *
 * The report holds the app version, the Platform flags and one PASS, FAIL,
 * INCONCLUSIVE or INFO line per check: never a token, email, uuid or file content.
 * Every artifact lives under `.obsidx/probe/` or is named `obsidx-probe-*`
 * and is removed at the end, except the random `probe-persist` key of P5 in
 * the IndexedDB database `obsidx-probe` (it must survive a restart to be
 * checked on the next run; it protects nothing) and the network objects of
 * P10 (no Drive entry, invisible in Drive; there is no delete call for them).
 *
 * P8–P10 check the chunked-transfer assumptions (chunked-plan §6, §7): ranged
 * or streamed local reads, appendBinary, Range through requestUrl, and a
 * single-part upload at the mobile limit (multipart is refused below 100 MiB).
 */

import { apiVersion, type App, normalizePath, Platform, TFile } from "obsidian";

import type { InternxtClient } from "../internxt/client";
import { aesCtrEncrypt, bucketAuthHeader, generateFileKey } from "../internxt/crypto";
import { CLIENT_NAME, NETWORK_VERSION } from "../internxt/endpoints";
import { InternxtHttpError, jsonRequest } from "../internxt/http";
import type { BucketFileInfo } from "../internxt/types";
import { deviceProfile, MOBILE_MAX_FILE_SIZE, type TransferCaps } from "./platform-info";
import { appSecretStorage, type SessionBackendKind } from "./session-store";
import { obsidianTransport } from "./transport";
import { appendBinaryOf, localReadMode, probeLocalCaps } from "./vault-fs";

/** INFO: nothing to verify here (a missing optional API, a setting). */
type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE" | "INFO";

interface CheckResult {
	verdict: Verdict;
	detail: string;
}

const PROBE_DIR = ".obsidx/probe";
const PROBE_DB = "obsidx-probe";
/** The only secret the probe writes (P6); left empty after each run. */
const PROBE_SECRET_ID = "obsidx-probe";
const PERSIST_KEY = "probe-persist";
const P7_TIMEOUT_MS = 5_000;
/** A 1×1 transparent PNG. */
const PNG_1X1 = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
	(c) => c.charCodeAt(0),
);

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		window.setTimeout(resolve, ms);
	});

function randomTag(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(4));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * How a local error looks: its string `code` if any (desktop Node errors),
 * else its name and message (mobile errors carry no code; the message is what
 * vault-fs maps). Only probe paths can appear in these messages.
 */
function describeLocalError(e: unknown): string {
	if (!(e instanceof Error)) return `non-Error ${typeof e}`;
	const code = "code" in e && typeof e.code === "string" ? e.code : null;
	return code !== null ? `code ${code}` : `no code, ${e.name} "${e.message.slice(0, 80)}"`;
}

/** Remote errors: the name only (a message may echo a uuid). */
const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

async function ensureDir(app: App, dir: string): Promise<void> {
	const adapter = app.vault.adapter;
	let path = "";
	for (const part of dir.split("/")) {
		path = path === "" ? part : `${path}/${part}`;
		if (!(await adapter.exists(path))) await adapter.mkdir(path);
	}
}

// ------------------------------------------------------------------ checks

async function v8(client: InternxtClient): Promise<CheckResult> {
	if (!client.isLoggedIn) return { verdict: "INCONCLUSIVE", detail: "log in first" };
	try {
		await client.getFolder(client.requireSession().rootFolderUuid);
	} catch (e) {
		return { verdict: "INCONCLUSIVE", detail: `getFolder failed (${errorName(e)})` };
	}
	const server = client.lastServerTime();
	if (server === undefined) return { verdict: "FAIL", detail: "no Date header readable through requestUrl" };
	const skew = Math.round((server - Date.now()) / 1000);
	return { verdict: "PASS", detail: `Date header present, server minus device ${skew} s` };
}

async function v10a(app: App): Promise<CheckResult> {
	const adapter = app.vault.adapter;
	const a = `${PROBE_DIR}/a`;
	const b = `${PROBE_DIR}/b`;
	await adapter.write(a, "A");
	await adapter.write(b, "B");
	try {
		await adapter.rename(a, b);
	} catch (e) {
		return { verdict: "PASS", detail: `rename onto an existing file throws (${describeLocalError(e)})` };
	}
	const aLeft = await adapter.exists(a);
	const bText = await adapter.read(b);
	if (!aLeft && bText === "A") return { verdict: "FAIL", detail: "rename OVERWRITES the existing target" };
	return {
		verdict: "PASS",
		detail: `rename returned; source left ${aLeft ? "yes" : "no"}, target kept ${bText === "B" ? "yes" : "no"}`,
	};
}

async function v10b(app: App): Promise<CheckResult> {
	const path = normalizePath(`obsidx-probe-${randomTag()}.md`);
	const text = "obsidx probe\n";
	const file = await app.vault.create(path, text);
	try {
		await sleep(1_100);
		const before = (await app.vault.adapter.stat(path))?.mtime;
		await app.vault.process(file, (d) => d);
		const after = (await app.vault.adapter.stat(path))?.mtime;
		const same = (await app.vault.read(file)) === text;
		const rewritten = before !== after;
		return {
			verdict: rewritten || !same ? "FAIL" : "PASS",
			detail: `process(identity): mtime changed ${rewritten ? "yes" : "no"}, content kept ${same ? "yes" : "no"}`,
		};
	} finally {
		await app.vault.adapter.remove(path);
	}
}

async function caseProbe(app: App): Promise<CheckResult> {
	const adapter = app.vault.adapter;
	const lower = `${PROBE_DIR}/case-probe`;
	await adapter.write(lower, "x");
	try {
		const insensitive = await adapter.exists(`${PROBE_DIR}/CASE-PROBE`);
		return { verdict: "PASS", detail: `file system is case-${insensitive ? "insensitive" : "sensitive"}` };
	} finally {
		await adapter.remove(lower);
	}
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => {
			resolve(req.result);
		};
		req.onerror = () => {
			reject(req.error ?? new Error("IndexedDB request failed"));
		};
	});
}

function openProbeDb(): Promise<IDBDatabase> {
	const req = indexedDB.open(PROBE_DB, 1);
	req.onupgradeneeded = () => {
		req.result.createObjectStore("s");
	};
	return idbRequest(req);
}

async function idbOp<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) {
	return idbRequest(fn(db.transaction("s", mode).objectStore("s")));
}

async function p4(): Promise<CheckResult> {
	const locks = "locks" in navigator ? "present" : "MISSING (IndexedDB lease fallback)";
	const db = await openProbeDb();
	try {
		const key = `p4-${randomTag()}`;
		await idbOp(db, "readwrite", (s) => s.put({ v: 42 }, key));
		const back: unknown = await idbOp(db, "readonly", (s) => s.get(key));
		await idbOp(db, "readwrite", (s) => s.delete(key));
		const ok = typeof back === "object" && back !== null && "v" in back && back.v === 42;
		return {
			verdict: ok ? "PASS" : "FAIL",
			detail: `IndexedDB round-trip ${ok ? "ok" : "WRONG"}; navigator.locks ${locks}`,
		};
	} finally {
		db.close();
	}
}

interface PersistRow {
	key: CryptoKey;
	iv: Uint8Array;
	ct: ArrayBuffer;
}

const PLAIN = new TextEncoder().encode("obsidx probe");

async function decrypts(row: PersistRow): Promise<boolean> {
	try {
		const pt = new Uint8Array(
			await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv as Uint8Array<ArrayBuffer> }, row.key, row.ct),
		);
		return pt.length === PLAIN.length && pt.every((v, i) => v === PLAIN[i]);
	} catch {
		return false;
	}
}

async function p5(): Promise<CheckResult> {
	const db = await openProbeDb();
	try {
		const previous = (await idbOp(db, "readonly", (s) => s.get(PERSIST_KEY))) as PersistRow | undefined;
		const persisted =
			previous === undefined
				? "no key from a previous run yet (run again after a restart)"
				: `key from a previous run decrypts: ${(await decrypts(previous)) ? "yes" : "NO"}`;
		const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, PLAIN);
		await idbOp(db, "readwrite", (s) => s.put({ key, iv, ct } satisfies PersistRow, PERSIST_KEY));
		const back = (await idbOp(db, "readonly", (s) => s.get(PERSIST_KEY))) as PersistRow | undefined;
		const ok = back !== undefined && !back.key.extractable && (await decrypts(back));
		const failedBefore = previous !== undefined && !(await decrypts(previous));
		return {
			verdict: ok && !failedBefore ? "PASS" : "FAIL",
			detail: `non-extractable key stored and read back: ${ok ? "ok" : "FAILED"}; ${persisted}`,
		};
	} finally {
		db.close();
	}
}

/** Names and mtimes of the vault root and the config folder (one level each). */
async function snapshot(app: App): Promise<Map<string, number | null>> {
	const adapter = app.vault.adapter;
	const out = new Map<string, number | null>();
	for (const dir of ["", app.vault.configDir]) {
		const { files, folders } = await adapter.list(dir === "" ? "/" : dir);
		for (const f of files) out.set(f, (await adapter.stat(f))?.mtime ?? null);
		for (const f of folders) out.set(`${f}/`, null);
	}
	return out;
}

function diff(a: Map<string, number | null>, b: Map<string, number | null>): string[] {
	const names = new Set([...a.keys(), ...b.keys()]);
	return [...names].filter((n) => a.get(n) !== b.get(n) || a.has(n) !== b.has(n));
}

async function p6(app: App): Promise<CheckResult> {
	const secrets = appSecretStorage(app);
	if (!secrets)
		return {
			verdict: "INFO",
			detail: "secretStorage not available on this Obsidian version (fallback: encrypted IndexedDB)",
		};
	// One fixed id, emptied afterwards: SecretStorage has no delete, so a random id per run would pile up entries.
	const id = PROBE_SECRET_ID;
	const secret = randomTag() + randomTag();
	const quiet1 = await snapshot(app);
	await sleep(500);
	const quiet2 = await snapshot(app);
	const noise = diff(quiet1, quiet2);
	try {
		secrets.setSecret(id, secret);
		await sleep(500);
		const after = await snapshot(app);
		const back = secrets.getSecret(id);
		const changed = diff(quiet2, after);
		const roundTrip = back === secret ? "ok" : "WRONG";
		if (changed.length === 0)
			return {
				verdict: back === secret ? "PASS" : "FAIL",
				detail: `no vault or config file changed; get ${roundTrip}`,
			};
		const verdict: Verdict = noise.length > 0 ? "INCONCLUSIVE" : "FAIL";
		return {
			verdict,
			detail: `changed after setSecret: ${changed.join(", ")}; background changes before: ${noise.length}; get ${roundTrip}`,
		};
	} finally {
		secrets.setSecret(id, "");
	}
}

async function p7(app: App): Promise<CheckResult> {
	const path = normalizePath(`obsidx-probe-${randomTag()}.png`);
	await app.vault.adapter.writeBinary(path, PNG_1X1.slice().buffer);
	try {
		const t0 = Date.now();
		while (Date.now() - t0 < P7_TIMEOUT_MS) {
			if (app.vault.getFileByPath(path) instanceof TFile) {
				return { verdict: "PASS", detail: `adapter write indexed after ${Date.now() - t0} ms` };
			}
			await sleep(250);
		}
		return {
			verdict: "FAIL",
			detail: `not indexed after ${P7_TIMEOUT_MS} ms: writeNew must use vault.createBinary`,
		};
	} finally {
		await app.vault.adapter.remove(path);
	}
}

const MIB = 1024 * 1024;

/** Pseudo-random bytes (getRandomValues fills at most 64 KiB per call). */
function randomBytes(n: number): Uint8Array {
	const out = new Uint8Array(n);
	for (let at = 0; at < n; at += 65536) crypto.getRandomValues(out.subarray(at, Math.min(at + 65536, n)));
	return out;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
	a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

/** Remote failures: the name, plus operation and status for HTTP errors (never a URL or a body). */
function describeRemoteError(e: unknown): string {
	if (e instanceof InternxtHttpError) return `${e.name} ${e.operation} ${e.status}`;
	if (e instanceof Error && e.message.startsWith("transfer: no ETag")) return "no ETag header on a part PUT";
	return errorName(e);
}

/**
 * Why P8 failed: one line per fetch variant (Range with no-store as the plugin sends it, Range with the default
 * cache, plain GET), giving status, Content-Range, bytes received and whether they match, or the error. Only the
 * URL's scheme and host are shown, never the vault path.
 */
async function diagnoseLocalRead(url: string, content: Uint8Array, start: number, end: number): Promise<string> {
	const range = { Range: `bytes=${start}-${end}` };
	const variants: [string, RequestInit][] = [
		["range+no-store", { headers: range, cache: "no-store" }],
		["range", { headers: range }],
		["plain", {}],
	];
	const out = [`url ${/^[a-z]+:\/\/[^/]*/i.exec(url)?.[0] ?? "(no scheme)"}`];
	for (const [name, init] of variants) {
		try {
			const res = await window.fetch(url, init);
			const body = new Uint8Array(await res.arrayBuffer());
			const match = sameBytes(body, content.subarray(start, end + 1))
				? "the range"
				: sameBytes(body, content)
					? "the whole file"
					: "no match";
			const contentRange = res.headers.get("content-range") ?? "none";
			out.push(`${name}: ${res.status}, content-range ${contentRange}, ${body.byteLength} B, ${match}`);
		} catch (e) {
			out.push(`${name}: ${errorName(e)} ${e instanceof Error ? e.message.slice(0, 120) : ""}`.trimEnd());
		}
	}
	return out.join("; ");
}

/** P8: the WebView serves a vault file with Range (or streams it), and never stale bytes after a rewrite. */
async function p8(app: App): Promise<CheckResult> {
	const adapter = app.vault.adapter;
	const path = `${PROBE_DIR}/p8.bin`;
	const first = randomBytes(3 * MIB);
	// 1600 bytes across the 1 MiB boundary.
	const [start, end] = [MIB - 800, MIB + 799];
	await adapter.writeBinary(path, first.slice().buffer);
	const mode = await localReadMode(adapter, path, first, start, end);
	if (mode === "none")
		return {
			verdict: "FAIL",
			detail: `fetch(getResourcePath) gives neither the range (206 or 200) nor the whole file; ${await diagnoseLocalRead(adapter.getResourcePath(path), first, start, end)}`,
		};
	await adapter.remove(path);
	const second = randomBytes(3 * MIB);
	await adapter.writeBinary(path, second.slice().buffer);
	const again = await localReadMode(adapter, path, second, start, end);
	if (again !== mode)
		return { verdict: "FAIL", detail: `mode ${mode}, then ${again} after a rewrite (stale cache?)` };
	return { verdict: "PASS", detail: `local read mode "${mode}", fresh bytes after a rewrite` };
}

/** P9: appendBinary (API 1.12.3) builds a file chunk by chunk with exactly the bytes written. */
async function p9(app: App): Promise<CheckResult> {
	const adapter = app.vault.adapter;
	const appendBinary = appendBinaryOf(adapter);
	if (appendBinary === undefined)
		return { verdict: "INFO", detail: "appendBinary missing (API < 1.12.3): files stay whole-file" };
	const path = `${PROBE_DIR}/p9.bin`;
	const expected = randomBytes(2 * MIB + 7);
	await adapter.writeBinary(path, expected.slice(0, MIB).buffer);
	await appendBinary(path, expected.slice(MIB, 2 * MIB).buffer);
	await appendBinary(path, expected.slice(2 * MIB).buffer);
	const same = sameBytes(new Uint8Array(await adapter.readBinary(path)), expected);
	const size = (await adapter.stat(path))?.size;
	return {
		verdict: same && size === expected.byteLength ? "PASS" : "FAIL",
		detail: `write 1 MiB + append 1 MiB + append 7 B: bytes ${same ? "equal" : "DIFFER"}, size ${size ?? "none"}`,
	};
}

/** P10a: a ranged GET of a shard through requestUrl answers 206 with exactly the asked ciphertext. */
async function p10a(client: InternxtClient): Promise<CheckResult> {
	if (!client.isLoggedIn) return { verdict: "INCONCLUSIVE", detail: "log in first" };
	const session = client.requireSession();
	const plain = randomBytes(100 * 1024);
	const { fileId } = await client.network.uploadFile(session, plain);
	const info = await jsonRequest<BucketFileInfo>(obsidianTransport, {
		operation: "get bucket file info",
		method: "GET",
		url: client.network.endpoints.bucketFileInfo(session.bucket, fileId),
		headers: {
			Authorization: bucketAuthHeader(session.bridgeUser, session.userId),
			"internxt-version": NETWORK_VERSION,
			"internxt-client": CLIENT_NAME,
		},
	});
	const url = info.shards?.[0]?.url;
	if (url === undefined) return { verdict: "FAIL", detail: "uploaded object has no shard" };
	const res = await obsidianTransport({
		url,
		method: "GET",
		headers: { Range: "bytes=16-1039", "internxt-client": CLIENT_NAME },
	});
	const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, info.index);
	const cipher = await aesCtrEncrypt(key, iv, plain);
	const range = res.headers["content-range"] ?? "none";
	const bytesOk = sameBytes(new Uint8Array(res.arrayBuffer), cipher.subarray(16, 1040));
	const ok = res.status === 206 && range === `bytes 16-1039/${plain.byteLength}` && bytesOk;
	const etag = "etag" in res.headers ? "present" : "absent";
	return {
		verdict: ok ? "PASS" : "FAIL",
		detail: `status ${res.status}, content-range ${range}, bytes ${bytesOk ? "exact" : "WRONG"}, etag on GET ${etag}`,
	};
}

/** A byte count as MiB with one decimal. */
const mib = (n: number): string => `${(n / MIB).toFixed(1)} MiB`;

/**
 * P10b: what a mobile device relies on (§7, §11 V12): a single-part upload of MOBILE_MAX_FILE_SIZE (one body
 * through requestUrl: the server refuses multipart below 100 MiB), downloaded back in ranged chunks, each
 * appended to a local file (appendBinary). Reports the upload and download limits derived from the probed
 * capabilities, as the plugin computes them at the start of a session.
 */
async function p10b(app: App, client: InternxtClient): Promise<CheckResult> {
	if (!client.isLoggedIn) return { verdict: "INCONCLUSIVE", detail: "log in first" };
	const adapter = app.vault.adapter;
	const appendBinary = appendBinaryOf(adapter);
	if (appendBinary === undefined)
		return { verdict: "INFO", detail: "appendBinary missing (API < 1.12.3): downloads stay whole-file" };
	const session = client.requireSession();
	const plain = randomBytes(MOBILE_MAX_FILE_SIZE);
	const { fileId } = await client.network.uploadFile(session, plain);
	const { ranged, etag } = await client.probeRangedDownload(fileId);
	const path = `${PROBE_DIR}/p10b.bin`;
	let at = 0;
	let chunks = 0;
	await client.network.downloadStream(session, fileId, async (chunk) => {
		const data = chunk.slice().buffer;
		if (at === 0) await adapter.writeBinary(path, data);
		else await appendBinary(path, data);
		at += chunk.byteLength;
		chunks++;
	});
	const same = at === plain.byteLength && sameBytes(new Uint8Array(await adapter.readBinary(path)), plain);
	const caps: TransferCaps = { ...(await probeLocalCaps(adapter)), rangedDownload: ranged, etag };
	const profile = deviceProfile("probe", true, caps);
	const chunked = profile.chunkAbove === undefined ? "" : " (chunked)";
	return {
		verdict: same && ranged ? "PASS" : "FAIL",
		detail:
			`single-part upload of ${mib(plain.byteLength)} accepted; Range ${ranged ? "honoured" : "IGNORED"}, ` +
			`downloaded in ${chunks} chunks ` +
			`appended locally, bytes ${same ? "equal" : "DIFFER"}; derived limits: upload ` +
			`${mib(profile.maxUploadSize)}, download ${mib(profile.maxDownloadSize)}${chunked}`,
	};
}

/** Runs a remote check, reporting a failure as FAIL with a safe description. */
async function remote(fn: () => Promise<CheckResult>): Promise<CheckResult> {
	try {
		return await fn();
	} catch (e) {
		return { verdict: "FAIL", detail: describeRemoteError(e) };
	}
}

// ------------------------------------------------------------------ report

async function run(name: string, fn: () => Promise<CheckResult>): Promise<string> {
	try {
		const { verdict, detail } = await fn();
		return `${verdict.padEnd(12)} ${name}: ${detail}`;
	} catch (e) {
		return `${"INCONCLUSIVE".padEnd(12)} ${name}: probe failed (${describeLocalError(e)})`;
	}
}

const BACKEND_LABEL: Record<SessionBackendKind, string> = {
	"secret-storage": "Obsidian secretStorage",
	indexeddb: "encrypted IndexedDB (AES-GCM, non-extractable key)",
	memory: "memory only (remember me off, or no persistent backend)",
};

/** Runs every check in turn; returns the report text. `sessionBackend` is the store the plugin uses now. */
export async function runPlatformProbe(
	app: App,
	client: InternxtClient,
	sessionBackend: SessionBackendKind,
): Promise<string> {
	const flags = (Object.keys(Platform) as (keyof typeof Platform)[]).filter((k) => Platform[k]).join(", ");
	const lines = [`obsidx platform probe`, `Obsidian API ${apiVersion}`, `Platform: ${flags}`, ""];
	const hadObsidx = await app.vault.adapter.exists(".obsidx");
	// P6 first: the other checks create files that would read as changes.
	lines.push(await run("P6 secret storage writes nothing in the vault", () => p6(app)));
	lines.push(await run("V8 server Date header", () => v8(client)));
	try {
		await ensureDir(app, PROBE_DIR);
		lines.push(await run("V10a adapter.rename onto an existing file", () => v10a(app)));
		lines.push(await run("V10b vault.process with identical text", () => v10b(app)));
		lines.push(await run("Case sensitivity", () => caseProbe(app)));
		lines.push(await run("P8 fetch(getResourcePath) with Range or streamed", () => p8(app)));
		lines.push(await run("P9 appendBinary", () => p9(app)));
		lines.push(await run("P10a requestUrl ranged GET on a shard", () => remote(() => p10a(client))));
		lines.push(
			await run("P10b single-part upload, ranged download appended locally", () =>
				remote(() => p10b(app, client)),
			),
		);
	} finally {
		await app.vault.adapter.rmdir(PROBE_DIR, true).catch(() => undefined);
		if (!hadObsidx) await app.vault.adapter.rmdir(".obsidx", true).catch(() => undefined);
	}
	lines.push(await run("P4 IndexedDB and navigator.locks", () => p4()));
	lines.push(await run("P5 non-extractable CryptoKey in IndexedDB", () => p5()));
	lines.push(await run("P7 adapter write appears in the vault index", () => p7(app)));
	lines.push(`${"INFO".padEnd(12)} Session backend: ${BACKEND_LABEL[sessionBackend]}`);
	return lines.join("\n");
}
