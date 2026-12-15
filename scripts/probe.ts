/**
 * Answers the Internxt behaviour questions V1–V7 and V11 of
 * docs/SYNC_DESIGN.md §11 empirically, against the real account, and V12
 * (ranged shard GETs; multipart starts below 100 MiB, refused by the server
 * since 2026-10-06, and the single-part upload the client sends instead):
 * V12 never prints a presigned url or upload id. V9: moveFile with a new name
 * in one call (status, uuid and fileId kept, updatedAt, files delta), beside
 * a plain move as in V5. V13: folder rename / move (updatedAt, folders delta)
 * and folder name conflicts. V14 (opt-in): a 101 MiB multipart upload and its
 * ranged download, timed: the large-file path of docs/SYNC_DESIGN.md §7
 * (files of 100 MiB and more, up to the "maximum file size" setting), to
 * confirm before relying on it. V15: rename and move of a TRASHED folder
 * (status, does it stay TRASHED, its content). V16: the file / folder homonym
 * directions V13 did not probe (createFolder on a file's name, a file entry,
 * renameFile, moveFile and moveFolder onto the other kind's name).
 *
 * Answered on the real server (2026-10-07, §11): V9 (one call moves and
 * renames, uuid and fileId kept, in the files delta), V15 (a rename leaves the
 * folder TRASHED, a move RESTORES it to EXISTS; its files stay EXISTS) and V16
 * (every direction accepted, both homonyms coexist). Kept to re-check them.
 *
 *   npm run probe                               run every probe but V14
 *   npm run probe -- --allow-permanent-delete   also permanently delete one throwaway
 *                                               file to see whether DELETED shows in the delta (V4)
 *   npm run probe -- --large                    also run V14 (uploads 101 MiB, holds ~200 MiB in memory)
 *   npm run probe -- --only=V9,V15,V16          run only these probes (V4 alone lacks V2's trash result)
 *
 * Everything happens under a fresh "obsidx-probe-<timestamp>" folder in the
 * root, which is moved to the trash at the end (even after a failure).
 * Nothing is permanently deleted unless the flag is given.
 *
 * Output: for each question, `evidence:` lines (statuses, backend messages,
 * updatedAt values, delta statuses, latencies) and one `ANSWER Vn:` line;
 * the answers are repeated in a summary at the end. Never prints secrets.
 *
 * Writes whose first response we want to observe (V1, V6, V7, V9, V11, V13, V15, V16) go through a
 * second DriveApi whose `sleep` throws: DriveApi retries 404 on creations as
 * stale replica reads (and ./http retries 5xx), so the normal client would
 * only show the retried outcome. A first 404/409 is retried once after 5 s
 * (`rawTwice`): the ANSWER gives the answer after that retry, the evidence
 * lines give both. Setup renames, moves and replaces through the
 * normal client, which no longer retries their 404, go through `lagged`.
 */
import { createHash, randomBytes } from "node:crypto";

import { DriveApi, listAllPages } from "../src/internxt/api";
import { InternxtClient } from "../src/internxt/client";
import {
	aesCtrEncrypt,
	bucketAuthHeader,
	computeShardHash,
	createCtr,
	ENCRYPT_VERSION,
	generateFileKey,
	generateRandomIndex,
} from "../src/internxt/crypto";
import { CLIENT_NAME, DEFAULT_BASE_URL, NETWORK_VERSION } from "../src/internxt/endpoints";
import { type HttpTransport, InternxtHttpError, jsonRequest, request } from "../src/internxt/http";
import { joinNameExt, splitNameExt } from "../src/internxt/names";
import { DOWNLOAD_CHUNK, UPLOAD_PART } from "../src/internxt/network";
import type {
	BucketFileInfo,
	ByteSource,
	CreateFileEntryRequest,
	FileDto,
	FileMeta,
	FolderMeta,
	StartUploadResponse,
	SyncQuery,
} from "../src/internxt/types";
import { cliTransport, login } from "./cli";

const MTIME = new Date("2024-01-02T03:04:05.000Z");
/** Same backoff as selftest's eventually(): ~31.5 s in total. */
const POLL_DELAYS_MS = [0, 500, 1000, 2000, 4000, 8000, 16000];
/** Shorter poll for things we expect NOT to happen (e.g. a rejected duplicate). */
const SHORT_POLL_DELAYS_MS = [0, 1000, 2000];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nameOf = (f: { plainName: string; type: string | null }) => joinNameExt(f.plainName, f.type);
const short = (uuid: string) => uuid.slice(0, 8);
const plus1ms = (iso: string) => new Date(Date.parse(iso) + 1).toISOString();
const yn = (b: boolean) => (b ? "yes" : "no");

function content(label: string, size: number): Uint8Array {
	const line = `obsidx probe ${label} ${new Date().toISOString()}\n`;
	return new TextEncoder().encode(line.repeat(Math.ceil(size / line.length))).slice(0, size);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && Buffer.compare(a, b) === 0;
}

const MiB = 1024 * 1024;

/** In-memory ByteSource that reports whether seal() ran. */
function bufferSource(data: Uint8Array): ByteSource & { sealed: boolean } {
	return {
		size: data.length,
		sealed: false,
		read: (offset, length) => Promise.resolve(data.subarray(offset, offset + length)),
		seal() {
			this.sealed = true;
			return Promise.resolve();
		},
	};
}

/** Sink collecting copies of the chunks. */
function collect(chunks: Uint8Array[]): (c: Uint8Array) => Promise<void> {
	return (c) => {
		chunks.push(c.slice());
		return Promise.resolve();
	};
}

/** Status and backend message of a failed call, never a url. */
const failure = (e: unknown) =>
	e instanceof InternxtHttpError ? `${e.operation} -> ${e.status} "${e.message}"` : `error "${msg(e)}"`;

// ------------------------------------------------------------------ output

const answers: string[] = [];
const header = (q: string, title: string) => {
	console.log(`\n=== ${q}: ${title}`);
};
const ev = (text: string) => {
	console.log(`  evidence: ${text}`);
};
function answer(q: string, text: string): void {
	const line = `ANSWER ${q}: ${text}`;
	answers.push(line);
	console.log(line);
}

// ------------------------------------------------------------------- polling

interface Polled<T> {
	value: T;
	ok: boolean;
	ms: number;
}

/** Re-reads until `ok` holds (replica lag); returns the last value either way, with the elapsed time. */
async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, delays = POLL_DELAYS_MS): Promise<Polled<T>> {
	const t0 = Date.now();
	let value: T | undefined;
	for (const delay of delays) {
		await sleep(delay);
		value = await read();
		if (ok(value)) return { value, ok: true, ms: Date.now() - t0 };
	}
	return { value: value as T, ok: false, ms: Date.now() - t0 };
}

const lag = (p: Polled<unknown>) => (p.ok ? `after ${p.ms} ms` : `NOT reached after ${p.ms} ms`);

/** A setup rename, move or replace of the probe's own item, its replica-lag 404 retried (DriveApi does not). */
async function lagged<T>(write: () => Promise<T>): Promise<T> {
	for (const delay of POLL_DELAYS_MS.slice(1, 5)) {
		try {
			return await write();
		} catch (e) {
			if (!(e instanceof InternxtHttpError) || e.status !== 404) throw e;
			ev(`setup write answered 404 (replica lag), retried after ${delay} ms`);
			await sleep(delay);
		}
	}
	return write();
}

// ------------------------------------------------------------ raw first call

class NoRetry extends Error {}

type RawResult<T> = { ok: true; status: number; value: T } | { ok: false; status: number; message: string };

const fmtRaw = (r: RawResult<unknown>) => (r.ok ? `${r.status} OK` : `${r.status} "${r.message}"`);

/**
 * DriveApi that never retries: its sleep throws, and a recording transport
 * remembers the response that triggered the (aborted) retry.
 */
class RawDrive {
	private last: { status: number; body: string } | undefined;
	readonly api: DriveApi;

	constructor(
		private readonly transport: HttpTransport,
		private readonly getToken: () => string,
	) {
		const recording: HttpTransport = async (req) => {
			const res = await transport(req);
			this.last = { status: res.status, body: res.text() };
			return res;
		};
		this.api = new DriveApi(recording, DEFAULT_BASE_URL, getToken, { sleep: () => Promise.reject(new NoRetry()) });
	}

	/** Runs one DriveApi call and reports the FIRST response status. */
	async first<T>(fn: (api: DriveApi) => Promise<T>): Promise<RawResult<T>> {
		this.last = undefined;
		// Read through a function: TS would otherwise keep `this.last` narrowed to undefined.
		const last = () => this.last;
		try {
			const value = await fn(this.api);
			return { ok: true, status: last()?.status ?? 0, value };
		} catch (e) {
			if (e instanceof InternxtHttpError) return { ok: false, status: e.status, message: e.message };
			const res = last();
			if (e instanceof NoRetry && res) {
				const err = new InternxtHttpError("first response", res.status, res.body, undefined);
				return { ok: false, status: err.status, message: err.message };
			}
			throw e;
		}
	}

	/** One raw page of GET /files/sync, keeping the wire fields (id, createdAt) DriveApi drops. */
	async filesDeltaPage(query: SyncQuery): Promise<RawResult<{ items: FileDto[]; nextCursor: string | null }>> {
		const q = new URLSearchParams();
		if (query.updatedAt !== undefined) q.set("updatedAt", query.updatedAt);
		if (query.cursor !== undefined) q.set("cursor", query.cursor);
		if (query.limit !== undefined) q.set("limit", String(query.limit));
		try {
			const body = await jsonRequest<Record<string, unknown> | undefined>(this.transport, {
				operation: "files delta (raw)",
				method: "GET",
				url: `${this.api.endpoints.filesSync()}?${q.toString()}`,
				headers: { "internxt-client": CLIENT_NAME, Authorization: `Bearer ${this.getToken()}` },
			});
			const items = body?.files;
			if (!Array.isArray(items)) throw new Error("files delta response is missing the files array");
			const c = body?.nextCursor;
			return {
				ok: true,
				status: 200,
				value: { items: items as FileDto[], nextCursor: typeof c === "string" && c !== "" ? c : null },
			};
		} catch (e) {
			if (e instanceof InternxtHttpError) return { ok: false, status: e.status, message: e.message };
			throw e;
		}
	}
}

// ------------------------------------------------------------------- probe

class Probe {
	readonly raw: RawDrive;

	constructor(
		readonly client: InternxtClient,
		readonly transport: HttpTransport,
		/** The obsidx-probe-<timestamp> folder everything is created in. */
		readonly base: FolderMeta,
		readonly allowPermanentDelete: boolean,
	) {
		this.raw = new RawDrive(transport, () => client.requireSession().token);
	}

	folder(name: string, parent = this.base.uuid): Promise<FolderMeta> {
		return this.client.createFolder(parent, name);
	}

	upload(folderUuid: string, name: string, bytes: Uint8Array): Promise<FileMeta> {
		return this.client.uploadNew(folderUuid, name, bytes, MTIME);
	}

	/** Uploads then waits until the file is listed in its folder (so later writes don't hit replica 404s). */
	async uploadListed(folderUuid: string, name: string, bytes: Uint8Array): Promise<FileMeta> {
		const f = await this.upload(folderUuid, name, bytes);
		const p = await this.waitListed(folderUuid, f.uuid);
		ev(`uploaded ${name} (${short(f.uuid)}), listed ${lag(p)}`);
		return f;
	}

	waitListed(folderUuid: string, uuid: string): Promise<Polled<FileMeta[]>> {
		return poll(
			async () => (await this.client.list(folderUuid)).files,
			(files) => files.some((f) => f.uuid === uuid),
		);
	}

	/** POST /files body for `name` (extension split off) pointing at an uploaded `fileId`. */
	entryRequest(folderUuid: string, name: string, fileId: string, size: number): CreateFileEntryRequest {
		const [plainName, type] = splitNameExt(name);
		const time = MTIME.toISOString();
		return {
			name: plainName,
			plainName,
			type,
			bucket: this.client.requireSession().bucket,
			fileId,
			encryptVersion: ENCRYPT_VERSION,
			folderUuid,
			size,
			creationTime: time,
			date: time,
			modificationTime: time,
		};
	}

	/** Network upload through the normal client, then POST /files through the raw API (first status). */
	async rawCreate(folderUuid: string, name: string, bytes: Uint8Array): Promise<RawResult<FileMeta>> {
		const { fileId } = await this.client.network.uploadFile(this.client.requireSession(), bytes);
		return this.raw.first((api) =>
			api.createFileEntry(this.entryRequest(folderUuid, name, fileId, bytes.byteLength)),
		);
	}

	/**
	 * Raw call; when the first answer is 404/409, waits 5 s and tries once more (lag vs real conflict). Returns
	 * the retry's answer when there was one: a first 404 is often replica lag on a just-created item, and the
	 * answer after the lag is the server's real one. Both are printed as evidence.
	 */
	async rawTwice(label: string, fn: (api: DriveApi) => Promise<unknown>): Promise<RawResult<unknown>> {
		const r1 = await this.raw.first(fn);
		ev(`${label}: first response ${fmtRaw(r1)}`);
		if (r1.ok || (r1.status !== 404 && r1.status !== 409)) return r1;
		await sleep(5000);
		const r2 = await this.raw.first(fn);
		ev(`${label}: retried once after 5 s -> ${fmtRaw(r2)}`);
		return r2;
	}

	async getFileSafe(uuid: string): Promise<{ meta?: FileMeta; error?: string }> {
		try {
			return { meta: await this.client.getFile(uuid) };
		} catch (e) {
			return { error: msg(e) };
		}
	}

	async filesDelta(since: string): Promise<FileMeta[]> {
		return listAllPages((cursor) =>
			this.client.filesDelta(cursor ? { cursor, limit: 1000 } : { updatedAt: since, limit: 1000 }),
		);
	}

	async foldersDelta(since: string): Promise<FolderMeta[]> {
		return listAllPages((cursor) =>
			this.client.foldersDelta(cursor ? { cursor, limit: 1000 } : { updatedAt: since, limit: 1000 }),
		);
	}

	/** Polls the files delta since `since` for `uuid` matching `ok`; returns the last entry seen for it. */
	async findInFilesDelta(
		since: string,
		uuid: string,
		ok: (f: FileMeta) => boolean = () => true,
	): Promise<{ entry?: FileMeta; occurrences: number; p: Polled<FileMeta[]> }> {
		const p = await poll(
			async () => (await this.filesDelta(since)).filter((f) => f.uuid === uuid),
			(m) => {
				const last = m[m.length - 1];
				return last !== undefined && ok(last);
			},
		);
		return { entry: p.value[p.value.length - 1], occurrences: p.value.length, p };
	}

	// ---------------------------------------------------------------- V1

	async v1(): Promise<void> {
		header("V1", "duplicate names in one folder (first response, then one retry)");
		const dir = await this.folder("v1");
		const src = await this.folder("v1-src");
		const count = async () => (await this.client.list(dir.uuid)).files.filter((f) => nameOf(f) === "dup.md").length;
		const listing = async () =>
			(await this.client.list(dir.uuid)).files.map((f) => `${nameOf(f)}(${short(f.uuid)})`).join(", ");

		await this.uploadListed(dir.uuid, "dup.md", content("dup", 256));
		const results: string[] = [];

		const check = async (label: string, r: RawResult<unknown>, before: number) => {
			const p = await poll(count, (n) => n > before, r.ok ? POLL_DELAYS_MS : SHORT_POLL_DELAYS_MS);
			const created = p.value > before;
			ev(
				`${label}: "dup.md" entries ${before} -> ${p.value} (${created ? `duplicate visible ${lag(p)}` : `no duplicate after ${p.ms} ms`})`,
			);
			ev(`${label}: folder listing now: ${await listing()}`);
			results.push(`${label} ${r.status}${r.ok ? "" : ` (${r.message})`}, duplicate created: ${yn(created)}`);
			return p.value;
		};

		let n = await count();
		const created = await this.rawCreate(dir.uuid, "dup.md", content("dup-2", 256));
		ev(`createFileEntry dup.md into v1: first response ${fmtRaw(created)}`);
		n = await check("createFileEntry", created, n);

		const other = await this.uploadListed(dir.uuid, "other.md", content("other", 256));
		const renamed = await this.rawTwice("renameFile other.md -> dup.md", (api) =>
			api.renameFile(other.uuid, "dup", "md"),
		);
		n = await check("renameFile", renamed, n);

		const mover = await this.uploadListed(src.uuid, "dup.md", content("mover", 256));
		const moved = await this.rawTwice("moveFile v1-src/dup.md -> v1/", (api) => api.moveFile(mover.uuid, dir.uuid));
		await check("moveFile", moved, n);

		answer("V1", results.join("; "));
	}

	// ---------------------------------------------------------------- V2

	/** Set by v2() for V4. */
	trashedFileInDelta: string | undefined;

	async v2(): Promise<void> {
		header("V2", "updatedAt and delta visibility of rename / move / trash");
		const dir = await this.folder("v2");
		const a = await this.folder("a", dir.uuid);
		const b = await this.folder("b", dir.uuid);
		const file = await this.uploadListed(a.uuid, "f.md", content("f", 256));
		const results: string[] = [];

		let before =
			(
				await poll(
					() => this.getFileSafe(file.uuid),
					(r) => !!r.meta,
				)
			).value.meta?.updatedAt ?? file.updatedAt;
		ev(`f.md initial updatedAt ${before}`);

		/** Applies `op`, waits for `done` via getFile, then looks for the file in delta(since before+1ms). */
		const observe = async (
			label: string,
			op: () => Promise<void>,
			done: (r: { meta?: FileMeta; error?: string }) => boolean,
			inDelta: (f: FileMeta) => boolean,
		) => {
			await op();
			const p = await poll(() => this.getFileSafe(file.uuid), done);
			const after = p.value.meta?.updatedAt;
			ev(
				`${label}: getFile ${p.value.meta ? `status ${p.value.meta.status}` : `error "${p.value.error}"`}, effect visible ${lag(p)}`,
			);
			ev(`${label}: updatedAt before ${before} after ${after ?? "(unreadable)"}`);
			const d = await this.findInFilesDelta(plus1ms(before), file.uuid, inDelta);
			ev(
				`${label}: delta(updatedAt=${plus1ms(before)}) ${d.entry ? `has it, status ${d.entry.status}, updatedAt ${d.entry.updatedAt}, ${d.occurrences} entr${d.occurrences === 1 ? "y" : "ies"}` : "does NOT contain it"} (${lag(d.p)})`,
			);
			const changed = after !== undefined ? after !== before : d.entry !== undefined;
			results.push(
				`${label}: updatedAt changed ${after === undefined ? "?" : yn(changed)}, in delta ${d.entry ? `yes (${d.entry.status})` : "no"}`,
			);
			if (d.entry) before = d.entry.updatedAt;
			else if (after) before = after;
			return d.entry;
		};

		await observe(
			"rename f.md -> g.md",
			() => lagged(() => this.client.renameFile(file.uuid, "g.md")),
			(r) => !!r.meta && nameOf(r.meta) === "g.md",
			(f) => nameOf(f) === "g.md",
		);
		await observe(
			"move a/ -> b/",
			() => lagged(() => this.client.moveFile(file.uuid, b.uuid)),
			(r) => r.meta?.folderUuid === b.uuid,
			(f) => f.folderUuid === b.uuid,
		);
		const trashed = await observe(
			"trash file",
			() => this.client.trash([{ uuid: file.uuid, type: "file" }]),
			(r) => r.meta?.status !== "EXISTS",
			(f) => f.status !== "EXISTS",
		);
		this.trashedFileInDelta = trashed?.status;

		// Folder with a child, then trash the folder.
		const c = await this.folder("c", dir.uuid);
		const child = await this.uploadListed(c.uuid, "h.md", content("h", 256));
		const childBefore =
			(
				await poll(
					() => this.getFileSafe(child.uuid),
					(r) => !!r.meta,
				)
			).value.meta?.updatedAt ?? child.updatedAt;
		const folderBefore = c.updatedAt || new Date(Date.now() - 60_000).toISOString();
		await this.client.trash([{ uuid: c.uuid, type: "folder" }]);
		const fp = await poll(
			async () => (await this.foldersDelta(folderBefore)).filter((f) => f.uuid === c.uuid),
			(m) => m.length > 0 && m[m.length - 1]?.status !== "EXISTS",
		);
		const fEntry = fp.value[fp.value.length - 1];
		ev(
			`trash folder c/: folders delta ${fEntry ? `status ${fEntry.status}, updatedAt ${fEntry.updatedAt}` : "does NOT contain it"} (${lag(fp)})`,
		);
		const cd = await this.findInFilesDelta(plus1ms(childBefore), child.uuid);
		ev(
			`trash folder c/: child h.md updatedAt before ${childBefore}; files delta(updatedAt=${plus1ms(childBefore)}) ${cd.entry ? `has it, status ${cd.entry.status}, updatedAt ${cd.entry.updatedAt}` : "does NOT contain it"} (${lag(cd.p)})`,
		);
		const childNow = await this.getFileSafe(child.uuid);
		ev(
			`trash folder c/: getFile(h.md) -> ${childNow.meta ? `status ${childNow.meta.status}, updatedAt ${childNow.meta.updatedAt}` : `error "${childNow.error}"`}`,
		);
		results.push(
			`trashed folder: in folders delta ${fEntry ? `yes (${fEntry.status})` : "no"}, its child in files delta ${cd.entry ? `yes (${cd.entry.status})` : "no"}`,
		);

		answer("V2", results.join("; "));
	}

	// ---------------------------------------------------------------- V3

	async v3(): Promise<void> {
		header("V3", "delta ordering, updatedAt precision, cursor stability");
		const dir = await this.folder("v3");
		const since = dir.updatedAt || new Date(Date.now() - 60_000).toISOString();
		ev(`since = v3 folder updatedAt ${since}`);

		// 0-byte files skip the network upload, so these POSTs really are concurrent.
		const created = await Promise.all(
			[0, 1, 2, 3, 4].map((i) => this.upload(dir.uuid, `n${i}.md`, new Uint8Array(0))),
		);
		const ours = new Set(created.map((f) => f.uuid));
		ev(
			`created concurrently: ${created.map((f) => `${nameOf(f)}(${short(f.uuid)}) updatedAt ${f.updatedAt}`).join(", ")}`,
		);

		const fullRaw = async (): Promise<FileDto[]> => {
			const all: FileDto[] = [];
			let cursor: string | undefined;
			for (let i = 0; i < 50; i++) {
				const r = await this.raw.filesDeltaPage(
					cursor ? { cursor, limit: 1000 } : { updatedAt: since, limit: 1000 },
				);
				if (!r.ok) throw new Error(`raw files delta: ${fmtRaw(r)}`);
				all.push(...r.value.items);
				if (!r.value.nextCursor || r.value.items.length === 0) break;
				cursor = r.value.nextCursor;
			}
			return all;
		};
		const p = await poll(fullRaw, (items) => [...ours].every((u) => items.some((f) => f.uuid === u)));
		const items = p.value;
		ev(`full delta since ${since}: ${items.length} items, all 5 present ${lag(p)}`);
		for (const f of items.slice(0, 30)) {
			ev(
				`  id ${f.id}  ${short(f.uuid)}  ${nameOf(f).padEnd(12)} updatedAt ${f.updatedAt}  createdAt ${f.createdAt}  ${f.status}${ours.has(f.uuid) ? "  (batch)" : ""}`,
			);
		}
		const ts = items.map((f) => Date.parse(f.updatedAt ?? ""));
		const ids = items.map((f) => f.id);
		const byUpdatedAt = ts.every((t, i) => i === 0 || t >= (ts[i - 1] ?? -Infinity));
		const byId = ids.every((id, i) => i === 0 || id > (ids[i - 1] ?? -Infinity));
		const ties = items.length - new Set(items.map((f) => f.updatedAt)).size;
		const fractions = items.map((f) => /\.(\d+)/.exec(f.updatedAt ?? "")?.[1] ?? "");
		const digits = Math.max(0, ...fractions.map((s) => s.length));
		const nonZeroMs = fractions.filter((s) => /[1-9]/.test(s)).length;
		ev(
			`sorted by updatedAt asc: ${yn(byUpdatedAt)}; sorted by id asc: ${yn(byId)}; identical updatedAt values: ${ties}`,
		);
		ev(
			`fraction digits in updatedAt: ${digits}; items with non-zero sub-second part: ${nonZeroMs}/${items.length}`,
		);

		// Paging with limit=2 while a write happens between pages.
		const pages: FileDto[][] = [];
		let late: FileMeta | undefined;
		let pageError: string | undefined;
		let cursor: string | undefined;
		for (let i = 0; i < 40; i++) {
			const r = await this.raw.filesDeltaPage(cursor ? { cursor, limit: 2 } : { updatedAt: since, limit: 2 });
			if (!r.ok) {
				pageError = `page ${i}: ${fmtRaw(r)}`;
				break;
			}
			pages.push(r.value.items);
			ev(
				`page ${i}: ${r.value.items.map((f) => `${nameOf(f)}(${short(f.uuid)} ${f.updatedAt})`).join(", ") || "(empty)"}; nextCursor ${r.value.nextCursor ? r.value.nextCursor.slice(0, 80) : "null"}`,
			);
			if (i === 0) {
				late = await this.upload(dir.uuid, "late.md", new Uint8Array(0));
				ev(`wrote late.md (${short(late.uuid)}, updatedAt ${late.updatedAt}) between page 0 and page 1`);
			}
			if (!r.value.nextCursor || r.value.items.length === 0) break;
			cursor = r.value.nextCursor;
		}
		const walked = pages.flat();
		const uniq = new Set(walked.map((f) => f.uuid));
		const dups = walked.length - uniq.size;
		const missing = [...ours].filter((u) => !uniq.has(u)).length;
		const lateSeen = late !== undefined && uniq.has(late.uuid);
		const oversized = pages.filter((pg) => pg.length > 2).length;
		if (pageError) ev(`paging error: ${pageError}`);
		ev(
			`paging: ${pages.length} pages, ${walked.length} items, ${dups} duplicates, ${missing}/5 batch files missing, late.md seen: ${yn(lateSeen)}, pages over limit: ${oversized}`,
		);
		if (late) {
			const lp = await poll(fullRaw, (all) => all.some((f) => f.uuid === late.uuid));
			ev(`late.md in a fresh full delta ${lag(lp)}`);
		}

		answer(
			"V3",
			`order by updatedAt asc ${yn(byUpdatedAt)}, by id asc ${yn(byId)}, ${ties} identical updatedAt; updatedAt has ${digits} fraction digits (${nonZeroMs}/${items.length} non-zero); ` +
				(pageError
					? `limit=2 paging failed: ${pageError}`
					: `limit=2 paging: ${pages.length} pages, ${dups} duplicates, ${missing} batch files missing, file written mid-walk seen: ${yn(lateSeen)}`),
		);
	}

	// ---------------------------------------------------------------- V4

	async v4(): Promise<void> {
		header("V4", "TRASHED / DELETED visibility in the delta");
		const trashed = this.trashedFileInDelta;
		ev(`from V2: trashed file in delta with status ${trashed ?? "(not seen)"}`);
		if (!this.allowPermanentDelete) {
			answer(
				"V4",
				`trashed file in delta: ${trashed ? `yes (status ${trashed})` : "no / not seen"}; DELETED not tested (needs --allow-permanent-delete); trash retention not testable by a probe`,
			);
			return;
		}
		const dir = await this.folder("v4");
		const file = await this.uploadListed(dir.uuid, "throwaway.md", content("throwaway", 128));
		const before =
			(
				await poll(
					() => this.getFileSafe(file.uuid),
					(r) => !!r.meta,
				)
			).value.meta?.updatedAt ?? file.updatedAt;
		const del = await this.raw.first((api) => api.deleteFilePermanently(file.uuid));
		ev(
			`permanent DELETE of throwaway.md (${short(file.uuid)}): first response ${fmtRaw(del)}; updatedAt before ${before}`,
		);
		const d = await this.findInFilesDelta(plus1ms(before), file.uuid, (f) => f.status === "DELETED");
		ev(
			`delta(updatedAt=${plus1ms(before)}): ${d.entry ? `status ${d.entry.status}, updatedAt ${d.entry.updatedAt}` : "does NOT contain it"} (${lag(d.p)})`,
		);
		const meta = await this.getFileSafe(file.uuid);
		ev(`getFile after delete: ${meta.meta ? `status ${meta.meta.status}` : `error "${meta.error}"`}`);
		answer(
			"V4",
			`trashed file in delta: ${trashed ? `yes (status ${trashed})` : "no / not seen"}; permanently deleted file in delta: ${d.entry ? `yes (status ${d.entry.status})` : "no"}; trash retention not testable by a probe`,
		);
	}

	// ---------------------------------------------------------------- V5

	async v5(): Promise<void> {
		header("V5", "download by fileId after move, and old fileId after replace");
		const dir = await this.folder("v5");
		const sub = await this.folder("sub", dir.uuid);
		const tryDownload = async (label: string, meta: Pick<FileMeta, "fileId" | "size">, expected: Uint8Array) => {
			try {
				const bytes = await this.client.download(meta);
				const same = sameBytes(bytes, expected);
				ev(`${label}: downloaded ${bytes.length} bytes, match ${yn(same)}`);
				return same ? "ok, bytes match" : "ok, bytes DIFFER";
			} catch (e) {
				ev(`${label}: download failed "${msg(e)}"`);
				return `failed (${msg(e)})`;
			}
		};

		const a = content("move", 2048);
		const x = await this.uploadListed(dir.uuid, "x.md", a);
		await lagged(() => this.client.moveFile(x.uuid, sub.uuid));
		const mp = await this.waitListed(sub.uuid, x.uuid);
		const moved = mp.value.find((f) => f.uuid === x.uuid);
		ev(`moved x.md into sub/ (listed ${lag(mp)}); fileId before ${x.fileId}, after ${moved?.fileId ?? "?"}`);
		const afterMove = await tryDownload("old FileMeta after move", x, a);

		const b = content("before-replace", 1500);
		const c = content("after-replace", 900);
		const y = await this.uploadListed(dir.uuid, "y.md", b);
		const replaced = await lagged(() => this.client.replace(y.uuid, c, MTIME));
		const rp = await poll(
			() => this.getFileSafe(y.uuid),
			(r) => r.meta?.size === c.length,
		);
		const current = rp.value.meta ?? replaced;
		ev(
			`replace y.md: fileId old ${y.fileId}, new ${current.fileId} (changed ${yn(y.fileId !== current.fileId)}), size ${current.size}, visible ${lag(rp)}`,
		);
		const oldNow = await tryDownload("old fileId right after replace", y, b);
		await sleep(10_000);
		const oldLater = await tryDownload("old fileId 10 s after replace", y, b);
		const newOne = await tryDownload("new fileId", current, c);

		answer(
			"V5",
			`moved file by original fileId: ${afterMove}; old fileId after replace: immediately ${oldNow}, after 10 s ${oldLater}; new fileId ${newOne}`,
		);
	}

	// ---------------------------------------------------------------- V6

	async v6(): Promise<void> {
		header("V6", 'folder named ".obsidx"');
		let r = await this.raw.first((api) => api.createFolder(this.base.uuid, ".obsidx"));
		ev(`createFolder .obsidx: first response ${fmtRaw(r)}`);
		if (!r.ok && r.status === 404) {
			await sleep(5000);
			r = await this.raw.first((api) => api.createFolder(this.base.uuid, ".obsidx"));
			ev(`createFolder .obsidx: retried once after 5 s -> ${fmtRaw(r)}`);
		}
		const created = r.ok ? r.value : undefined;
		if (created)
			ev(`created: plainName "${created.plainName}", uuid ${short(created.uuid)}, status ${created.status}`);
		const p = await poll(
			async () => (await this.client.list(this.base.uuid)).folders,
			(fs) => fs.some((f) => f.plainName === ".obsidx"),
			r.ok ? POLL_DELAYS_MS : SHORT_POLL_DELAYS_MS,
		);
		const listed = p.value.find((f) => f.plainName === ".obsidx");
		ev(`probe folder listing: ${p.value.map((f) => `"${f.plainName}"`).join(", ")}`);
		answer(
			"V6",
			`create ${fmtRaw(r)}; listed as ${listed ? `"${listed.plainName}" (${lag(p)})` : "NOT listed"}; hidden-in-Internxt-apps must be checked by hand (it is in the trash with the probe folder)`,
		);
	}

	// ---------------------------------------------------------------- V7

	async v7(): Promise<void> {
		header("V7", "case sensitivity of names");
		const dir = await this.folder("v7");
		await this.uploadListed(dir.uuid, "Case.md", content("Case", 128));
		const r = await this.rawCreate(dir.uuid, "case.md", content("case", 128));
		ev(`createFileEntry case.md next to Case.md: first response ${fmtRaw(r)}`);
		const p = await poll(
			async () => (await this.client.list(dir.uuid)).files,
			(fs) => fs.length >= 2,
			r.ok ? POLL_DELAYS_MS : SHORT_POLL_DELAYS_MS,
		);
		const names = p.value.map(nameOf);
		ev(`v7 listing: ${names.map((n) => `"${n}"`).join(", ")} (${lag(p)})`);
		const both = names.includes("Case.md") && names.includes("case.md");
		answer(
			"V7",
			`case.md next to Case.md: ${fmtRaw(r)}; both listed: ${yn(both)} -> names are case-${both ? "sensitive" : "insensitive (or rejected)"}`,
		);
	}

	// ---------------------------------------------------------------- V9

	async v9(): Promise<void> {
		header("V9", "moveFile with a new name in one call, compared with a plain move (V5)");
		const dir = await this.folder("v9");
		const a = await this.folder("a", dir.uuid);
		const b = await this.folder("b", dir.uuid);
		const results: string[] = [];
		const where = (uuid: string) => (uuid === a.uuid ? "a/" : uuid === b.uuid ? "b/" : short(uuid));

		/** Raw move of a fresh a/`from` into b/ (renamed `to` in the same call when given), then what survived. */
		const observe = async (label: string, from: string, to?: string) => {
			const bytes = content(`v9-${from}`, 512);
			const f = await this.uploadListed(a.uuid, from, bytes);
			const before =
				(
					await poll(
						() => this.getFileSafe(f.uuid),
						(g) => !!g.meta,
					)
				).value.meta ?? f;
			// updatedAt has second precision: let the second change first (V2).
			await sleep(1100);
			const split = to === undefined ? undefined : splitNameExt(to);
			const r = await this.rawTwice(label, (api) =>
				api.moveFile(f.uuid, b.uuid, split && { plainName: split[0], type: split[1] }),
			);
			if (!r.ok) {
				results.push(`${label}: ${fmtRaw(r)}`);
				return;
			}
			const want = to ?? from;
			const p = await poll(
				() => this.getFileSafe(f.uuid),
				(g) => !!g.meta && g.meta.folderUuid === b.uuid && nameOf(g.meta) === want,
			);
			const now = p.value.meta;
			ev(
				`${label}: getFile(same uuid) ${now ? `"${nameOf(now)}" in ${where(now.folderUuid)}, status ${now.status}` : `error "${p.value.error}"`} (${p.ok ? `"${want}" in b/ ${lag(p)}` : `"${want}" in b/ NOT reached after ${p.ms} ms`})`,
			);
			if (!now) {
				results.push(`${label}: ${fmtRaw(r)}, file unreadable afterwards`);
				return;
			}
			const lp = await this.waitListed(b.uuid, f.uuid);
			const listed = lp.value.find((x) => x.uuid === f.uuid);
			const stillInA = (await this.client.list(a.uuid)).files.some((x) => x.uuid === f.uuid);
			ev(
				`${label}: b/ lists the same uuid ${listed ? `as "${nameOf(listed)}"` : "NOT"} (${lag(lp)}); a/ still lists it ${yn(stillInA)}; b/ entries named "${want}": ${lp.value.filter((x) => nameOf(x) === want).length}`,
			);
			ev(
				`${label}: fileId before ${before.fileId} after ${now.fileId}; updatedAt before ${before.updatedAt} after ${now.updatedAt}`,
			);
			const d = await this.findInFilesDelta(plus1ms(before.updatedAt), f.uuid, (x) => x.folderUuid === b.uuid);
			ev(
				`${label}: files delta(updatedAt=${plus1ms(before.updatedAt)}) ${d.entry ? `has it, "${nameOf(d.entry)}" in ${where(d.entry.folderUuid)}, status ${d.entry.status}, updatedAt ${d.entry.updatedAt}` : "does NOT contain it"} (${lag(d.p)})`,
			);
			let intact: string;
			try {
				intact = yn(sameBytes(await this.client.download(now), bytes));
			} catch (e) {
				intact = `download failed (${msg(e)})`;
			}
			ev(`${label}: content by the current fileId intact ${intact}`);
			results.push(
				`${label}: ${fmtRaw(r)}, moved ${yn(now.folderUuid === b.uuid)}, name "${nameOf(now)}"${to === undefined ? "" : ` (renamed ${yn(nameOf(now) === want)})`}, uuid kept ${yn(listed !== undefined)}, fileId kept ${yn(now.fileId === before.fileId)}, updatedAt changed ${yn(now.updatedAt !== before.updatedAt)}, in files delta ${yn(d.entry !== undefined)}, content intact ${intact}`,
			);
		};

		await observe("plain moveFile x.md a/ -> b/ (as V5)", "x.md");
		await observe("moveFile y.md a/ -> b/ as y2.txt (one call)", "y.md", "y2.txt");
		await observe("moveFile z.md a/ -> b/ as z (one call, extension cleared)", "z.md", "z");

		answer("V9", results.join("; "));
	}

	// ---------------------------------------------------------------- V11

	async v11(): Promise<void> {
		header("V11", "does a trashed file still hold its name? (first response, then one retry)");
		const dir = await this.folder("v11");
		const side = await this.folder("v11-side");
		const listing = async () =>
			(await this.client.list(dir.uuid)).files.map((f) => `${nameOf(f)}(${short(f.uuid)})`).join(", ");

		const t = await this.uploadListed(dir.uuid, "T.md", content("T", 128));
		await this.client.trash([{ uuid: t.uuid, type: "file" }]);
		const tp = await poll(
			() => this.getFileSafe(t.uuid),
			(r) => r.meta !== undefined && r.meta.status !== "EXISTS",
		);
		ev(`trashed T.md: getFile status ${tp.value.meta?.status ?? `error "${tp.value.error}"`} (${lag(tp)})`);
		ev(`listing after trash: ${await listing()}`);
		const results: string[] = [];

		const created = await this.rawCreate(dir.uuid, "T.md", content("T-new", 128));
		ev(`createFileEntry T.md over the trashed name: first response ${fmtRaw(created)}`);
		results.push(`create ${fmtRaw(created)}`);
		if (created.ok) {
			// Free the name again so the rename and move test the trashed name, not the new file.
			await this.client.trash([{ uuid: created.value.uuid, type: "file" }]);
			await poll(
				() => this.getFileSafe(created.value.uuid),
				(r) => r.meta !== undefined && r.meta.status !== "EXISTS",
			);
		}

		const u = await this.uploadListed(dir.uuid, "U.md", content("U", 128));
		const renamed = await this.rawTwice("renameFile U.md -> T.md", (api) => api.renameFile(u.uuid, "T", "md"));
		results.push(`rename ${fmtRaw(renamed)}`);
		if (renamed.ok) {
			await this.client.trash([{ uuid: u.uuid, type: "file" }]);
			await poll(
				() => this.getFileSafe(u.uuid),
				(r) => r.meta !== undefined && r.meta.status !== "EXISTS",
			);
		}

		const w = await this.uploadListed(side.uuid, "W.md", content("W", 128));
		const moved = await this.rawTwice("moveFile v11-side/W.md -> v11/T.md", (api) =>
			api.moveFile(w.uuid, dir.uuid, { plainName: "T", type: "md" }),
		);
		results.push(`move with new name ${fmtRaw(moved)}`);
		ev(`listing at the end: ${await listing()}`);

		const held = [created, renamed, moved].some((r) => !r.ok && r.status === 409);
		answer(
			"V11",
			`${results.join("; ")} -> a trashed name is ${held ? "STILL HELD (a planner case is needed)" : "free again"}`,
		);
	}

	// ---------------------------------------------------------------- V12

	private bucketHeaders(): Record<string, string> {
		const session = this.client.requireSession();
		return {
			Authorization: bucketAuthHeader(session.bridgeUser, session.userId),
			"internxt-version": NETWORK_VERSION,
			"internxt-client": CLIENT_NAME,
		};
	}

	private async bucketInfo(fileId: string): Promise<BucketFileInfo> {
		return jsonRequest<BucketFileInfo>(this.transport, {
			operation: "get bucket file info",
			method: "GET",
			url: this.client.network.endpoints.bucketFileInfo(this.client.requireSession().bucket, fileId),
			headers: this.bucketHeaders(),
		});
	}

	/** Drive entry for an already finished network object, so the probe folder's trash covers it. */
	private async entryFor(folderUuid: string, name: string, fileId: string, size: number): Promise<void> {
		const r = await this.raw.first((api) => api.createFileEntry(this.entryRequest(folderUuid, name, fileId, size)));
		ev(`createFileEntry ${name}: ${fmtRaw(r)}`);
	}

	async v12(): Promise<void> {
		header("V12", "ranged shard GETs; multipart refused below 100 MiB, single part instead (chunked transfers)");
		const dir = await this.folder("v12");
		const session = this.client.requireSession();
		const results: string[] = [];

		// a. Range on a single-part shard.
		try {
			const plain = new Uint8Array(randomBytes(64 * 1024 + 5));
			const f = await this.upload(dir.uuid, "v12a.bin", plain);
			const info = await this.bucketInfo(f.fileId ?? "");
			const shard = info.shards?.[0];
			if (!shard) throw new Error("no shard");
			const size = plain.length;
			ev(
				`v12a: info size ${String(info.size)}, X-Amz-Expires=${new URL(shard.url).searchParams.get("X-Amz-Expires") ?? "absent"}`,
			);
			const get = (range?: string) =>
				request(this.transport, {
					operation: "shard GET",
					method: "GET",
					url: shard.url,
					headers: { "internxt-client": CLIENT_NAME, ...(range ? { Range: range } : {}) },
				});
			const full = await get();
			const cipher = new Uint8Array(full.arrayBuffer);
			ev(
				`v12a: full GET ${full.status}, ${cipher.length} bytes, hash ok ${yn(computeShardHash(cipher) === shard.hash)}, accept-ranges "${full.headers["accept-ranges"] ?? "absent"}", etag on GET ${yn(Boolean(full.headers.etag))}`,
			);
			const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, info.index);
			const ctr = await createCtr(key, iv);
			let good = 0;
			const cases: [string, number, number][] = [
				["bytes=0-15", 0, 15],
				["bytes=16-1039", 16, 1039],
				["bytes=5-20", 5, 20],
				["bytes=65530-", 65530, size - 1],
			];
			for (const [range, start, end] of cases) {
				const res = await get(range);
				const body = new Uint8Array(res.arrayBuffer);
				const cr = res.headers["content-range"] ?? "absent";
				const exact = res.status === 206 && cr === `bytes ${start}-${end}/${size}`;
				const bytesOk = sameBytes(body, cipher.subarray(start, end + 1));
				const plainOk = bytesOk && sameBytes(await ctr.apply(start, body), plain.subarray(start, end + 1));
				if (exact && plainOk) good++;
				ev(
					`v12a: ${range} -> ${res.status}, content-range "${cr}", ${body.length} bytes, slice ok ${yn(bytesOk)}, decrypt at offset ok ${yn(plainOk)}`,
				);
			}
			const chunks: Uint8Array[] = [];
			await this.client.network.downloadStream(session, f.fileId ?? "", collect(chunks), 20_000);
			const streamed = sameBytes(Buffer.concat(chunks), plain);
			ev(
				`v12a: downloadStream with 20000-byte (unaligned) chunks: ${chunks.length} chunks, bytes equal ${yn(streamed)}`,
			);
			results.push(`a: ${good}/${cases.length} ranges exact, downloadStream ${streamed ? "ok" : "MISMATCH"}`);
		} catch (e) {
			ev(`v12a failed: ${failure(e)}`);
			results.push(`a: FAILED ${failure(e)}`);
		}

		// b. Multipart below 100 MiB, sent raw (the client refuses it): 11 MiB in 5 MiB parts, then 3 MiB in 1 MiB
		// parts. Expected since 2026-10-06: 400 "Multipart is not allowed for files smaller than 100MB".
		for (const [label, size, parts] of [
			["11 MiB in 3 parts", 11 * MiB, 3],
			["3 MiB in 1 MiB parts", 3 * MiB, 3],
		] as const) {
			try {
				const net = this.client.network.endpoints;
				const start = await jsonRequest<StartUploadResponse>(this.transport, {
					operation: "start upload",
					method: "POST",
					url: `${net.startUpload(session.bucket)}?multiparts=${parts}`,
					headers: this.bucketHeaders(),
					json: { uploads: [{ index: 0, size }] },
				});
				ev(`v12b: multipart start ${label}: ACCEPTED (${start.uploads.length} upload entries)`);
				results.push(`b: multipart ${label} ACCEPTED (unexpected: the client never sends it)`);
			} catch (e) {
				const status = e instanceof InternxtHttpError ? e.status : null;
				ev(`v12b: multipart start ${label}: ${failure(e)}`);
				results.push(
					`b: multipart ${label} ${status === 400 ? "refused (400, expected)" : `FAILED ${failure(e)}`}`,
				);
			}
		}

		// c. What the client does instead: uploadStream refuses below 100 MiB without a request; uploadNew of an
		// 11 MiB ByteSource sends one body (single part), downloaded back in ranged chunks.
		try {
			const guard = await this.client.network
				.uploadStream(session, bufferSource(new Uint8Array(MiB)), MiB / 2)
				.then(
					() => "SENT (the guard is missing)",
					(e: unknown) => `refused locally (${e instanceof Error ? e.message : String(e)})`,
				);
			ev(`v12c: uploadStream of 1 MiB: ${guard}`);
			const plain = new Uint8Array(randomBytes(11 * MiB));
			const src = bufferSource(plain);
			const t0 = Date.now();
			const f = await this.client.uploadNew(dir.uuid, "v12c.bin", src, MTIME);
			ev(
				`v12c: uploadNew(ByteSource, 11 MiB) single part -> entry size ${f.size}, sealed ${yn(src.sealed)} (${Date.now() - t0} ms)`,
			);
			const chunks: Uint8Array[] = [];
			await this.client.downloadTo(f, collect(chunks));
			const ok = sameBytes(Buffer.concat(chunks), plain);
			ev(`v12c: downloadTo (${DOWNLOAD_CHUNK / MiB} MiB chunks, ${chunks.length} chunks) equal ${yn(ok)}`);
			results.push(
				`c: uploadStream guard ${guard.startsWith("refused") ? "ok" : "MISSING"}, single part 11 MiB ${ok ? "ok" : "MISMATCH"}`,
			);
		} catch (e) {
			ev(`v12c failed: ${failure(e)}`);
			results.push(`c: FAILED ${failure(e)}`);
		}

		// d. finish with a wrong shard hash.
		try {
			const plain = new Uint8Array(randomBytes(1000));
			const index = generateRandomIndex();
			const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, index);
			const enc = await aesCtrEncrypt(key, iv, plain);
			const net = this.client.network.endpoints;
			const start = await jsonRequest<StartUploadResponse>(this.transport, {
				operation: "start upload",
				method: "POST",
				url: `${net.startUpload(session.bucket)}?multiparts=1`,
				headers: this.bucketHeaders(),
				json: { uploads: [{ index: 0, size: plain.length }] },
			});
			const part = start.uploads[0];
			if (!part) throw new Error("start upload: no uploads");
			await request(this.transport, {
				operation: "transfer",
				method: "PUT",
				url: part.urls?.[0] ?? part.url,
				headers: { "internxt-client": CLIENT_NAME, "Content-Type": "application/octet-stream" },
				body: enc,
			});
			let verdict: string;
			try {
				const fin = await jsonRequest<{ id?: string }>(this.transport, {
					operation: "finish upload",
					method: "POST",
					url: net.finishUpload(session.bucket),
					headers: this.bucketHeaders(),
					json: { index, shards: [{ hash: "0".repeat(40), uuid: part.uuid }] },
				});
				verdict = "ACCEPTED (the server does not check the hash: seal() is our only guard)";
				if (fin.id) {
					await this.entryFor(dir.uuid, "v12d.bin", fin.id, plain.length);
					const back = await this.client.network.downloadFile(session, fin.id).then(
						() => "downloadFile succeeded",
						(e: unknown) => `downloadFile -> ${failure(e)}`,
					);
					ev(`v12d: ${back}`);
				}
			} catch (e) {
				verdict = `REJECTED ${failure(e)}`;
			}
			ev(`v12d: finish with a wrong hash: ${verdict}`);
			results.push(`d: wrong hash ${verdict}`);
		} catch (e) {
			ev(`v12d failed: ${failure(e)}`);
			results.push(`d: FAILED ${failure(e)}`);
		}

		answer("V12", results.join("; "));
	}

	// ---------------------------------------------------------------- V13

	async getFolderSafe(uuid: string): Promise<{ meta?: FolderMeta; error?: string }> {
		try {
			return { meta: await this.client.getFolder(uuid) };
		} catch (e) {
			return { error: msg(e) };
		}
	}

	async v13(): Promise<void> {
		header("V13", "folder rename / move: updatedAt, delta, name conflicts (first response, then one retry)");
		const dir = await this.folder("v13");
		const other = await this.folder("other", dir.uuid);
		const f = await this.folder("F", dir.uuid);
		await this.uploadListed(f.uuid, "inside.md", content("inside", 128));
		const results: string[] = [];
		const folderListing = async (uuid: string) =>
			(await this.client.list(uuid)).folders.map((d) => `${d.plainName}(${short(d.uuid)})`).join(", ");

		let before =
			(
				await poll(
					() => this.getFolderSafe(f.uuid),
					(r) => !!r.meta,
				)
			).value.meta?.updatedAt ?? f.updatedAt;
		ev(`F initial updatedAt ${before}`);

		/** Like V2's observe, for folder F: raw op (first response), getFolder until done, folders delta since before+1ms. */
		const observe = async (
			label: string,
			op: (api: DriveApi) => Promise<unknown>,
			done: (m: FolderMeta) => boolean,
		) => {
			// updatedAt has second precision and a same-second rename keeps it: let the second change first.
			await sleep(1100);
			const r = await this.rawTwice(label, op);
			if (!r.ok) {
				results.push(`${label}: ${fmtRaw(r)}`);
				return;
			}
			const p = await poll(
				() => this.getFolderSafe(f.uuid),
				(g) => !!g.meta && done(g.meta),
			);
			const after = p.value.meta?.updatedAt;
			ev(`${label}: effect visible ${lag(p)}; updatedAt before ${before} after ${after ?? "(unreadable)"}`);
			const since = plus1ms(before);
			const d = await poll(
				async () => (await this.foldersDelta(since)).filter((x) => x.uuid === f.uuid),
				(m) => {
					const last = m[m.length - 1];
					return last !== undefined && done(last);
				},
			);
			const entry = d.value[d.value.length - 1];
			ev(
				`${label}: folders delta(updatedAt=${since}) ${entry ? `has it, "${entry.plainName}" parent ${short(entry.parentUuid ?? "")}, updatedAt ${entry.updatedAt}` : "does NOT contain it"} (${lag(d)})`,
			);
			const changed = after !== undefined ? after !== before : undefined;
			results.push(
				`${label}: ${fmtRaw(r)}, updatedAt changed ${changed === undefined ? "?" : yn(changed)}, in folders delta ${yn(d.ok)}`,
			);
			if (entry) before = entry.updatedAt;
			else if (after) before = after;
		};

		await observe(
			"renameFolder F -> G",
			(api) => api.renameFolder(f.uuid, "G"),
			(m) => m.plainName === "G",
		);
		await observe(
			"moveFolder G -> other/",
			(api) => api.moveFolder(f.uuid, other.uuid),
			(m) => m.parentUuid === other.uuid,
		);

		/** Raw rename of `uuid` to `name`, then the parent's listing (a duplicate shows there). */
		const conflict = async (label: string, uuid: string, name: string) => {
			const r = await this.rawTwice(label, (api) => api.renameFolder(uuid, name));
			const p = await poll(
				() => this.getFolderSafe(uuid),
				(g) => g.meta?.plainName === name,
				r.ok ? POLL_DELAYS_MS : SHORT_POLL_DELAYS_MS,
			);
			ev(
				`${label}: folder now "${p.value.meta?.plainName ?? `? ${p.value.error ?? ""}`}"; v13 folders: ${await folderListing(dir.uuid)}`,
			);
			results.push(`${label}: ${fmtRaw(r)}${r.ok ? ` (renamed ${yn(p.ok)})` : ""}`);
		};

		await this.folder("S", dir.uuid);
		const t = await this.folder("T", dir.uuid);
		await conflict("renameFolder T -> existing sibling folder S", t.uuid, "S");

		await this.uploadListed(dir.uuid, "Nf", content("Nf", 64));
		await this.uploadListed(dir.uuid, "Nx.md", content("Nx", 64));
		const u = await this.folder("U", dir.uuid);
		await conflict('renameFolder U -> "Nf" (file without extension)', u.uuid, "Nf");
		const w = await this.folder("W", dir.uuid);
		await conflict('renameFolder W -> "Nx.md" (file name with extension)', w.uuid, "Nx.md");

		const z = await this.folder("Z", dir.uuid);
		await this.client.trash([{ uuid: z.uuid, type: "folder" }]);
		const zp = await poll(
			() => this.getFolderSafe(z.uuid),
			(g) => g.meta !== undefined && g.meta.status !== "EXISTS",
		);
		ev(`trashed Z: getFolder status ${zp.value.meta?.status ?? `error "${zp.value.error}"`} (${lag(zp)})`);
		const zc = await this.rawTwice("createFolder Z over the trashed name", (api) =>
			api.createFolder(dir.uuid, "Z"),
		);
		results.push(`createFolder over a trashed folder's name: ${fmtRaw(zc)}`);

		const c = await this.folder("Case", dir.uuid);
		await conflict("case-only renameFolder Case -> case", c.uuid, "case");

		answer("V13", results.join("; "));
	}

	// ---------------------------------------------------------------- V14

	async v14(): Promise<void> {
		header("V14", "multipart upload of 101 MiB (uploadStream) then ranged download (--large)");
		const dir = await this.folder("v14");
		const session = this.client.requireSession();
		const size = 101 * MiB;
		const plain = new Uint8Array(randomBytes(size));
		const digest = createHash("sha256").update(plain).digest("hex");
		const src = bufferSource(plain);

		const t0 = Date.now();
		const { fileId } = await this.client.network.uploadStream(session, src);
		const upMs = Date.now() - t0;
		ev(
			`uploadStream ${size} bytes in ${Math.ceil(size / UPLOAD_PART)} parts of ${UPLOAD_PART / MiB} MiB: ${upMs} ms (${(size / MiB / (upMs / 1000)).toFixed(1)} MiB/s), sealed ${yn(src.sealed)}`,
		);
		await this.entryFor(dir.uuid, "v14.bin", fileId, size);

		const hash = createHash("sha256");
		let received = 0;
		let chunks = 0;
		const t1 = Date.now();
		await this.client.network.downloadStream(session, fileId, (c) => {
			hash.update(c);
			received += c.length;
			chunks++;
			return Promise.resolve();
		});
		const downMs = Date.now() - t1;
		const ok = received === size && hash.digest("hex") === digest;
		ev(
			`downloadStream: ${chunks} ranged chunks of ${DOWNLOAD_CHUNK / MiB} MiB, ${received} bytes, ${downMs} ms (${(received / MiB / (downMs / 1000)).toFixed(1)} MiB/s), sha256 equal ${yn(ok)}`,
		);
		answer(
			"V14",
			`101 MiB multipart upload ok in ${upMs} ms, ranged download in ${downMs} ms, content ${ok ? "identical (sha256)" : "MISMATCH"}`,
		);
	}

	// ---------------------------------------------------------------- V15

	async v15(): Promise<void> {
		header("V15", "rename and move of a TRASHED folder (first response, then one retry)");
		const dir = await this.folder("v15");
		const other = await this.folder("other", dir.uuid);
		const f = await this.folder("F", dir.uuid);
		const inside = await this.uploadListed(f.uuid, "inside.md", content("v15-inside", 128));
		const where = (uuid: string | null) =>
			uuid === dir.uuid ? "v15/" : uuid === other.uuid ? "other/" : uuid === f.uuid ? "F/" : short(uuid ?? "");
		const describe = (g: { meta?: FolderMeta; error?: string }) =>
			g.meta
				? `status ${g.meta.status}, "${g.meta.plainName}" in ${where(g.meta.parentUuid)}, updatedAt ${g.meta.updatedAt}`
				: `error "${g.error}"`;

		await this.client.trash([{ uuid: f.uuid, type: "folder" }]);
		const tp = await poll(
			() => this.getFolderSafe(f.uuid),
			(g) => g.meta?.status === "TRASHED",
		);
		ev(`trashed F: getFolder ${describe(tp.value)} (TRASHED ${lag(tp)})`);
		if (!tp.ok) {
			answer("V15", `INCONCLUSIVE, F never read as TRASHED (${describe(tp.value)})`);
			return;
		}
		const results: string[] = [];

		/** Raw op on trashed F (first response, one retry), then getFolder until `done` and F's status. */
		const observe = async (
			label: string,
			op: (api: DriveApi) => Promise<unknown>,
			done: (m: FolderMeta) => boolean,
		) => {
			await sleep(1100);
			const r = await this.rawTwice(label, op);
			const p = await poll(
				() => this.getFolderSafe(f.uuid),
				(g) => !!g.meta && done(g.meta),
				r.ok ? POLL_DELAYS_MS : SHORT_POLL_DELAYS_MS,
			);
			ev(
				`${label}: getFolder ${describe(p.value)} (${p.ok ? `applied ${lag(p)}` : `not applied after ${p.ms} ms`})`,
			);
			results.push(
				`${label}: ${fmtRaw(r)}, applied ${yn(p.ok)}, status after ${p.value.meta?.status ?? "unreadable"}`,
			);
		};

		await observe(
			"renameFolder trashed F -> G",
			(api) => api.renameFolder(f.uuid, "G"),
			(m) => m.plainName === "G",
		);
		await observe(
			"moveFolder trashed F -> other/",
			(api) => api.moveFolder(f.uuid, other.uuid),
			(m) => m.parentUuid === other.uuid,
		);

		const listing = async (uuid: string) => {
			try {
				return (await this.client.list(uuid)).folders
					.map((d) => `${d.plainName}(${short(d.uuid)}, ${d.status})`)
					.join(", ");
			} catch (e) {
				return `list failed (${msg(e)})`;
			}
		};
		ev(`listing v15/: ${await listing(dir.uuid)}; listing other/: ${await listing(other.uuid)}`);
		const child = await this.getFileSafe(inside.uuid);
		const childText = child.meta
			? `"${nameOf(child.meta)}" in ${where(child.meta.folderUuid)}, status ${child.meta.status}`
			: `error "${child.error}"`;
		let childListed: string;
		try {
			const files = (await this.client.list(f.uuid)).files;
			childListed = yn(files.some((x) => x.uuid === inside.uuid));
		} catch (e) {
			childListed = `list failed (${msg(e)})`;
		}
		ev(`content: getFile(inside.md) ${childText}; listed in F ${childListed}`);
		results.push(`content: inside.md ${childText}`);

		answer("V15", results.join("; "));
	}

	// ---------------------------------------------------------------- V16

	async v16(): Promise<void> {
		header("V16", "file / folder homonyms in the directions V13 did not probe (first response, then one retry)");
		const dir = await this.folder("v16");
		const src = await this.folder("src", dir.uuid);
		const dst = await this.folder("dst", dir.uuid);
		const bytes = (label: string) => content(`v16-${label}`, 64);

		// Every name a write below lands on exists, and is listed, before the first write.
		const [r1, r2] = await Promise.all([
			this.upload(dir.uuid, "r1.md", bytes("r1")),
			this.upload(dir.uuid, "r2.md", bytes("r2")),
		]);
		const [mf, mx] = await Promise.all([
			this.upload(src.uuid, "Mf", bytes("Mf")),
			this.upload(src.uuid, "Mx.md", bytes("Mx")),
		]);
		const [pf, px] = await Promise.all([this.folder("Pf", src.uuid), this.folder("Px.md", src.uuid)]);
		await Promise.all([
			this.upload(dir.uuid, "Nf", bytes("Nf")),
			this.upload(dir.uuid, "Nx.md", bytes("Nx")),
			this.folder("Ef", dir.uuid),
			this.folder("Ex.md", dir.uuid),
			this.folder("Rf", dir.uuid),
			this.folder("Rx.md", dir.uuid),
			this.folder("Mf", dst.uuid),
			this.folder("Mx.md", dst.uuid),
			this.upload(dst.uuid, "Pf", bytes("Pf")),
			this.upload(dst.uuid, "Px.md", bytes("Px")),
		]);
		await this.waitNames(
			"v16/",
			dir.uuid,
			["Nf", "Nx.md", "r1.md", "r2.md"],
			["Ef", "Ex.md", "Rf", "Rx.md", "src", "dst"],
		);
		await this.waitNames("src/", src.uuid, ["Mf", "Mx.md"], ["Pf", "Px.md"]);
		await this.waitNames("dst/", dst.uuid, ["Pf", "Px.md"], ["Mf", "Mx.md"]);

		const results: string[] = [];
		const kinds = async (parent: string, name: string) => {
			const l = await this.client.list(parent);
			return {
				files: l.files.filter((x) => nameOf(x) === name).length,
				folders: l.folders.filter((x) => x.plainName === name).length,
			};
		};
		/** Raw write that should make a file and a folder share `name` in `parent`, then that parent's listing. */
		const attempt = async (
			label: string,
			parent: string,
			name: string,
			op: (api: DriveApi) => Promise<unknown>,
		) => {
			const r = await this.rawTwice(label, op);
			const p = await poll(
				() => kinds(parent, name),
				(k) => k.files > 0 && k.folders > 0,
				r.ok ? POLL_DELAYS_MS : SHORT_POLL_DELAYS_MS,
			);
			ev(
				`${label}: listing has ${p.value.files} file(s) and ${p.value.folders} folder(s) named "${name}"${p.ok ? ` (both ${lag(p)})` : ""}`,
			);
			results.push(`${label}: ${fmtRaw(r)}, coexist ${yn(p.ok)}`);
		};
		const entry = async (label: string, name: string) => {
			const data = bytes(`entry-${name}`);
			const { fileId } = await this.client.network.uploadFile(this.client.requireSession(), data);
			await attempt(label, dir.uuid, name, (api) =>
				api.createFileEntry(this.entryRequest(dir.uuid, name, fileId, data.byteLength)),
			);
		};

		await attempt('createFolder "Nf" beside file Nf', dir.uuid, "Nf", (api) => api.createFolder(dir.uuid, "Nf"));
		await attempt('createFolder "Nx.md" beside file Nx.md', dir.uuid, "Nx.md", (api) =>
			api.createFolder(dir.uuid, "Nx.md"),
		);
		await entry('createFileEntry "Ef" (no extension) beside folder Ef', "Ef");
		await entry('createFileEntry "Ex.md" beside folder Ex.md', "Ex.md");
		await attempt('renameFile r1.md -> "Rf" beside folder Rf', dir.uuid, "Rf", (api) =>
			api.renameFile(r1.uuid, "Rf", ""),
		);
		await attempt('renameFile r2.md -> "Rx.md" beside folder Rx.md', dir.uuid, "Rx.md", (api) =>
			api.renameFile(r2.uuid, "Rx", "md"),
		);
		await attempt("moveFile src/Mf -> dst/ holding folder Mf", dst.uuid, "Mf", (api) =>
			api.moveFile(mf.uuid, dst.uuid),
		);
		await attempt("moveFile src/Mx.md -> dst/ holding folder Mx.md", dst.uuid, "Mx.md", (api) =>
			api.moveFile(mx.uuid, dst.uuid),
		);
		await attempt("moveFolder src/Pf -> dst/ holding file Pf", dst.uuid, "Pf", (api) =>
			api.moveFolder(pf.uuid, dst.uuid),
		);
		await attempt("moveFolder src/Px.md -> dst/ holding file Px.md", dst.uuid, "Px.md", (api) =>
			api.moveFolder(px.uuid, dst.uuid),
		);

		answer("V16", results.join("; "));
	}

	/** Polls `parent`'s listing until every file and folder name is there (replica lag before raw writes). */
	async waitNames(label: string, parent: string, files: string[], folders: string[]): Promise<void> {
		const p = await poll(
			() => this.client.list(parent),
			(l) =>
				files.every((n) => l.files.some((f) => nameOf(f) === n)) &&
				folders.every((n) => l.folders.some((d) => d.plainName === n)),
		);
		ev(`setup ${label}: ${files.length} file(s) and ${folders.length} folder(s) listed ${lag(p)}`);
	}
}

// -------------------------------------------------------------------- main

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const allowPermanentDelete = args.includes("--allow-permanent-delete");
	const large = args.includes("--large");
	const only = args
		.find((a) => a.startsWith("--only="))
		?.slice("--only=".length)
		.split(",")
		.map((q) => q.trim().toUpperCase());
	const transport = cliTransport();
	const client = new InternxtClient(transport);

	try {
		await login(client);
		console.log("PASS  login");
	} catch (e) {
		console.log(`FAIL  login: ${msg(e)}`);
		return 1;
	}

	const rootUuid = client.requireSession().rootFolderUuid;
	const probeFolder = await client.createFolder(rootUuid, `obsidx-probe-${Date.now()}`);
	console.log(`probe folder ${probeFolder.plainName} (${probeFolder.uuid})`);
	if (allowPermanentDelete) console.log("--allow-permanent-delete: V4 will permanently delete one throwaway file");
	if (large) console.log("--large: V14 will upload and download 101 MiB");

	const probe = new Probe(client, transport, probeFolder, allowPermanentDelete);
	let failures = 0;
	try {
		for (const [q, run] of [
			["V1", () => probe.v1()],
			["V2", () => probe.v2()],
			["V3", () => probe.v3()],
			["V4", () => probe.v4()],
			["V5", () => probe.v5()],
			["V6", () => probe.v6()],
			["V7", () => probe.v7()],
			["V9", () => probe.v9()],
			["V11", () => probe.v11()],
			["V12", () => probe.v12()],
			["V13", () => probe.v13()],
			["V14", () => probe.v14()],
			["V15", () => probe.v15()],
			["V16", () => probe.v16()],
		] as const) {
			if (only ? !only.includes(q) : q === "V14" && !large) continue;
			if (q === "V14" && !large) {
				answer(q, "skipped (needs --large)");
				continue;
			}
			try {
				await run();
			} catch (e) {
				failures++;
				answer(q, `INCONCLUSIVE, probe failed: ${msg(e)}`);
			}
		}
	} finally {
		try {
			await client.trash([{ uuid: probeFolder.uuid, type: "folder" }]);
			const p = await poll(
				() => client.list(rootUuid),
				(r) => !r.folders.some((f) => f.uuid === probeFolder.uuid && f.status === "EXISTS"),
			);
			console.log(`\ncleanup: ${probeFolder.plainName} trashed, gone from root ${lag(p)}`);
		} catch (e) {
			console.log(`\ncleanup FAILED: ${msg(e)} — trash ${probeFolder.plainName} by hand`);
		}
	}

	console.log("\n=== Summary");
	for (const line of answers) console.log(line);
	return failures === 0 ? 0 : 1;
}

main().then(
	(code) => process.exit(code),
	(e: unknown) => {
		console.error(`error: ${msg(e)}`);
		process.exit(1);
	},
);
