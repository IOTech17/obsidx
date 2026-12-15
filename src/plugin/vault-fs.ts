/**
 * VaultFs over Obsidian's DataAdapter (docs/SYNC_DESIGN.md §2 "Écritures
 * locales sûres" 2b-2c). Used for binaries, non-indexed files, temporaries
 * and `.obsidx/`; indexed notes go through ObsidianEditorHost.
 *
 * Every adapter failure is rethrown as an {@link FsError} with a Node-style
 * string `code`, which `classify()` (src/sync/errors.ts) reads as `local-io`.
 * Desktop errors already carry that code; mobile (Capacitor) errors are plain
 * `Error`s, so the code is derived from the message. The raw message is
 * dropped: it never reaches the UI or the log.
 *
 * Large binaries on mobile (chunked-plan §4) never cross the Capacitor bridge
 * whole: `readRange` fetches the WebView URL of the file (getResourcePath)
 * with a Range header, or streams it, and `append` adds one chunk with
 * appendBinary (API 1.12.3). Which of these work is probed once per session
 * ({@link probeLocalCaps}) and injected through the constructor.
 */
import { type DataAdapter, requireApiVersion } from "obsidian";

import type { LocalStat, VaultFs } from "../sync/types";

/** A local file-system failure with a Node-style code (`ENOENT`, `EEXIST`…). */
export class FsError extends Error {
	override readonly name = "FsError";
	constructor(
		readonly code: string,
		readonly path: string,
	) {
		super(`${code}: ${path}`);
	}
}

const CODE_IN_MESSAGE = /\b(ENOENT|EEXIST|ENOTEMPTY|EACCES|EPERM|EISDIR|ENOTDIR|EBUSY|ENOSPC)\b/;

/** Maps a mobile error message to a code; the order matters ("does not exist" before "exists"). */
const MESSAGE_CODES: readonly (readonly [RegExp, string])[] = [
	[/not exist|not found|no such/i, "ENOENT"],
	[/exist/i, "EEXIST"],
	[/not empty/i, "ENOTEMPTY"],
	[/denied|permission/i, "EACCES"],
];

/** Any thrown value as an FsError for `path`; `EIO` when nothing is recognised. */
export function toFsError(e: unknown, path: string): FsError {
	if (e instanceof FsError) return e;
	if (e instanceof Error) {
		if ("code" in e && typeof e.code === "string" && /^E[A-Z]+$/.test(e.code)) return new FsError(e.code, path);
		const inMessage = CODE_IN_MESSAGE.exec(e.message);
		if (inMessage?.[1] !== undefined) return new FsError(inMessage[1], path);
		for (const [re, code] of MESSAGE_CODES) if (re.test(e.message)) return new FsError(code, path);
	}
	return new FsError("EIO", path);
}

const parentOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const fold = (p: string): string => p.toLowerCase();
/** The vault root is "" for the engine and "/" for the adapter (normalizePath("") === "/"). */
const ap = (p: string): string => (p === "" ? "/" : p);

/** The exact bytes of a view, without the rest of a shared buffer. */
function exactBuffer(bytes: Uint8Array): ArrayBuffer {
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer)
		return bytes.buffer;
	return bytes.slice().buffer;
}

const CASE_PROBE = ".obsidx/case-probe";

/** How the WebView serves a vault file: honours Range, streams the whole body, or neither. */
export type LocalRead = "range" | "stream" | "none";

/** What this device can do for chunked local IO (chunked-plan §4). */
export interface LocalCaps {
	appendBinary: boolean;
	localRead: LocalRead;
}

/** Whole-file mode only, as before chunked transfers. */
const NO_LOCAL_CAPS: LocalCaps = { appendBinary: false, localRead: "none" };

/**
 * The only `fetch` in src/ (the bare global is banned there in favour of
 * requestUrl): it reads a vault file through its WebView URL (`app://…`,
 * `capacitor://…`), which requestUrl cannot load, and never touches the
 * network. `no-store` keeps the WebView from serving bytes of an earlier
 * version of the file.
 */
async function fetchLocal(url: string, headers?: Record<string, string>): Promise<Response> {
	return window.fetch(url, { headers, cache: "no-store" });
}

/** The parts as one array of `total` bytes. */
function concat(parts: Uint8Array[], total: number): Uint8Array {
	if (parts.length === 1 && parts[0]?.byteLength === total) return parts[0];
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}

/**
 * The body of a response, read with its stream reader until its end or until
 * more than `max` bytes came (then the stream is cancelled: a server that
 * ignored Range never has the rest of the file pulled). The result holds
 * more than `max` bytes only in that case.
 */
async function readAtMost(res: Response, max: number): Promise<Uint8Array> {
	const reader = res.body?.getReader();
	if (reader === undefined) return new Uint8Array(0);
	const parts: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const r = await reader.read();
		if (r.done) return concat(parts, total);
		parts.push(r.value);
		total += r.value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => undefined);
			return concat(parts, total);
		}
	}
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
	a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

/**
 * How the WebView serves `path`, whose bytes are `content`: "range" when a
 * request for bytes [start, end] answers exactly those bytes, with a 206 or
 * with a 200 (the Electron desktop app, P8 2026-10-07: 200 without
 * Content-Range but the range as body), "stream" when a 200 answers the
 * whole of `content` or when the answer is wrong but a plain GET streams `content`
 * (Android: 206 with every byte from `start` to the end), "none" otherwise
 * (a failed fetch included). Reads at most one byte more than the range of
 * the ranged answer. Used by the capability probe and the on-device probe P8.
 */
export async function localReadMode(
	adapter: DataAdapter,
	path: string,
	content: Uint8Array,
	start: number,
	end: number,
): Promise<LocalRead> {
	try {
		const res = await fetchLocal(adapter.getResourcePath(path), { Range: `bytes=${start}-${end}` });
		if (res.status !== 206 && res.status !== 200) {
			await res.body?.cancel();
			return "none";
		}
		const want = content.subarray(start, end + 1);
		if (sameBytes(await readAtMost(res, want.byteLength), want)) {
			// A 200 for a range covering the whole file proves nothing about Range: it reads as streamed.
			return res.status === 200 && want.byteLength === content.byteLength ? "stream" : "range";
		}
		return await streamMode(adapter, path, content);
	} catch {
		return "none";
	}
}

/** "stream" when a plain GET of `path` answers 200 with exactly `content`, else "none". */
async function streamMode(adapter: DataAdapter, path: string, content: Uint8Array): Promise<LocalRead> {
	const res = await fetchLocal(adapter.getResourcePath(path));
	if (res.status === 200) return sameBytes(await readAtMost(res, content.byteLength), content) ? "stream" : "none";
	await res.body?.cancel();
	return "none";
}

const capsPath = (): string => {
	const tag = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
	return `.obsidx/caps-${tag}`;
};

/** Writes `bytes` to a fresh `.obsidx/caps-*` file, runs `fn` on it and always removes it. */
async function withCapsFile<T>(adapter: DataAdapter, bytes: Uint8Array, fn: (path: string) => Promise<T>): Promise<T> {
	const fs = new ObsidianVaultFs(adapter);
	const path = capsPath();
	await fs.writeNew(path, bytes);
	try {
		return await fn(path);
	} finally {
		await fs.remove(path).catch(() => undefined);
	}
}

type AppendBinary = (path: string, data: ArrayBuffer, options?: { mtime?: number }) => Promise<void>;

/** The adapter's appendBinary, or undefined before API 1.12.3. */
export function appendBinaryOf(adapter: DataAdapter): AppendBinary | undefined {
	if (requireApiVersion("1.12.3") && typeof adapter.appendBinary === "function")
		return adapter.appendBinary.bind(adapter);
	return undefined;
}

/** appendBinary exists and appends exactly. */
async function probeAppend(adapter: DataAdapter): Promise<boolean> {
	const appendBinary = appendBinaryOf(adapter);
	if (appendBinary === undefined) return false;
	return withCapsFile(adapter, new Uint8Array([1, 2, 3]), async (path) => {
		await appendBinary(path, new Uint8Array([4, 5]).buffer);
		return sameBytes(new Uint8Array(await adapter.readBinary(path)), new Uint8Array([1, 2, 3, 4, 5]));
	});
}

/** Size of the probe file for the local read mode: several stream chunks, a range inside. */
const READ_PROBE_SIZE = 64 * 1024;

/**
 * Probes the chunked local IO of this device (chunked-plan §4), with
 * throwaway files under `.obsidx/`. A failure of any kind reads as "not
 * available": the device then stays in whole-file mode.
 */
export async function probeLocalCaps(adapter: DataAdapter): Promise<LocalCaps> {
	const appendBinary = await probeAppend(adapter).catch(() => false);
	const content = crypto.getRandomValues(new Uint8Array(READ_PROBE_SIZE));
	const localRead = await withCapsFile(adapter, content, (path) =>
		localReadMode(adapter, path, content, 1000, 1999),
	).catch((): LocalRead => "none");
	return { appendBinary, localRead };
}

/** The reader of the file being streamed; `pos` is the file offset of `head[0]`. */
interface OpenStream {
	path: string;
	reader: ReadableStreamDefaultReader<Uint8Array>;
	pos: number;
	head: Uint8Array;
	done: boolean;
}

export class ObsidianVaultFs implements VaultFs {
	/** "stream" mode: the one file being read in order, kept open between calls. */
	private open: OpenStream | undefined;

	constructor(
		private readonly adapter: DataAdapter,
		private readonly caps: LocalCaps = NO_LOCAL_CAPS,
	) {}

	/** Runs an adapter call, rethrowing its failure as an FsError. */
	private async io<T>(path: string, fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (e) {
			throw toFsError(e, path);
		}
	}

	async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
		const listed = await this.io(dir, () => this.adapter.list(ap(dir)));
		return { files: listed.files.map(baseName), folders: listed.folders.map(baseName) };
	}

	async stat(path: string): Promise<LocalStat | null> {
		try {
			const st = await this.adapter.stat(ap(path));
			return st === null ? null : { kind: st.type, mtime: st.mtime, size: st.type === "file" ? st.size : 0 };
		} catch (e) {
			const err = toFsError(e, path);
			if (err.code === "ENOENT") return null;
			throw err;
		}
	}

	async read(path: string): Promise<Uint8Array> {
		return new Uint8Array(await this.io(path, () => this.adapter.readBinary(path)));
	}

	/**
	 * Bytes [offset, offset + length) of `path`, fewer only at end of file,
	 * without moving the whole file through the bridge. ENOTSUP when this
	 * device has no ranged or streamed local read.
	 */
	async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
		if (length <= 0) return new Uint8Array(0);
		if (this.caps.localRead === "range") return this.io(path, () => this.fetchRange(path, offset, length));
		if (this.caps.localRead === "stream") {
			try {
				return await this.streamRange(path, offset, length);
			} catch (e) {
				await this.closeStream();
				throw toFsError(e, path);
			}
		}
		throw new FsError("ENOTSUP", path);
	}

	private async fetchRange(path: string, offset: number, length: number): Promise<Uint8Array> {
		const res = await fetchLocal(this.adapter.getResourcePath(path), {
			Range: `bytes=${offset}-${offset + length - 1}`,
		});
		// Past the end of the file.
		if (res.status === 416) return new Uint8Array(0);
		if (res.status === 404) throw new FsError("ENOENT", path);
		// 206, or a 200 carrying only the range (Electron desktop, P8 2026-10-07).
		if (res.status !== 206 && res.status !== 200) {
			await res.body?.cancel();
			throw new FsError("EIO", path);
		}
		const bytes = await readAtMost(res, length);
		// More than asked: Range ignored (a whole-file 200 or a 206 to the end); the rest was never pulled.
		if (bytes.byteLength > length) throw new FsError("EIO", path);
		return bytes;
	}

	/** Continues the open reader of `path`, or reopens it from the start for any other path or an earlier offset. */
	private async streamRange(path: string, offset: number, length: number): Promise<Uint8Array> {
		let s = this.open;
		if (s !== undefined && (s.path !== path || offset < s.pos)) {
			await this.closeStream();
			s = undefined;
		}
		if (s === undefined) {
			const res = await fetchLocal(this.adapter.getResourcePath(path));
			if (res.status === 404) throw new FsError("ENOENT", path);
			const reader = res.body?.getReader();
			if (res.status !== 200 || reader === undefined) {
				await res.body?.cancel();
				throw new FsError("EIO", path);
			}
			s = { path, reader, pos: 0, head: new Uint8Array(0), done: false };
			this.open = s;
		}
		const out: Uint8Array[] = [];
		let need = length;
		while (need > 0) {
			if (s.head.byteLength === 0) {
				if (s.done) break;
				const r = await s.reader.read();
				if (r.done) s.done = true;
				else s.head = r.value;
				continue;
			}
			const skip = Math.min(Math.max(0, offset - s.pos), s.head.byteLength);
			const take = skip > 0 ? 0 : Math.min(need, s.head.byteLength);
			if (take > 0) out.push(s.head.subarray(0, take));
			s.head = s.head.subarray(skip + take);
			s.pos += skip + take;
			need -= take;
		}
		if (s.done && s.head.byteLength === 0) await this.closeStream();
		return concat(out, length - need);
	}

	private async closeStream(): Promise<void> {
		const s = this.open;
		this.open = undefined;
		if (s !== undefined && !s.done) await s.reader.cancel().catch(() => undefined);
	}

	/**
	 * Appends `bytes` to `path` with appendBinary; `mtime` is asked on the
	 * last append. ENOTSUP when appendBinary was not probed as working.
	 */
	async append(path: string, bytes: Uint8Array, mtime?: number): Promise<void> {
		const appendBinary = this.caps.appendBinary ? appendBinaryOf(this.adapter) : undefined;
		if (appendBinary === undefined) throw new FsError("ENOTSUP", path);
		const options = mtime === undefined ? undefined : { mtime };
		await this.io(path, () => appendBinary(path, exactBuffer(bytes), options));
	}

	async writeNew(path: string, bytes: Uint8Array, mtime?: number): Promise<void> {
		const dir = parentOf(path);
		if (dir !== "") await this.mkdir(dir);
		if (await this.exists(path, false)) throw new FsError("EEXIST", path);
		const options = mtime === undefined ? undefined : { mtime };
		await this.io(path, () => this.adapter.writeBinary(path, exactBuffer(bytes), options));
	}

	/**
	 * Never overwrites, whatever the platform does (V10): an existing target
	 * fails with EEXIST. A case-only change of the same entry is let through.
	 */
	async rename(from: string, to: string): Promise<void> {
		if (fold(from) !== fold(to) && (await this.exists(to, false))) throw new FsError("EEXIST", to);
		await this.io(from, () => this.adapter.rename(from, to));
	}

	async exists(path: string, caseSensitive?: boolean): Promise<boolean> {
		return this.io(path, () => this.adapter.exists(ap(path), caseSensitive));
	}

	/**
	 * Creates `path` and its missing ancestors, one level at a time (mobile mkdir is not recursive). Idempotent on
	 * an existing folder (crash recovery of a local folder creation, §2 "Dossiers"); EEXIST when a file holds
	 * `path` or one of its ancestors, so a folder is never reported created where a file is.
	 */
	async mkdir(path: string): Promise<void> {
		const parts = path.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const p = parts.slice(0, i).join("/");
			const st = await this.stat(p);
			if (st?.kind === "file") throw new FsError("EEXIST", p);
			if (st === null) await this.io(p, () => this.adapter.mkdir(p));
		}
	}

	async remove(path: string): Promise<void> {
		const st = await this.stat(path);
		if (st === null) throw new FsError("ENOENT", path);
		if (st.kind === "folder") await this.io(path, () => this.adapter.rmdir(path, false));
		else await this.io(path, () => this.adapter.remove(path));
	}

	/**
	 * `adapter.rmdir(path, false)`: refused by the platform when the folder is not empty (§2 "Dossiers"), so a
	 * note created meanwhile is never carried away. Not `vault.delete`: whether it recurses is not documented.
	 * The folder is listed first: ENOTEMPTY without relying on every mobile adapter honouring `recursive: false`.
	 */
	async rmdir(path: string): Promise<void> {
		const st = await this.stat(path);
		if (st?.kind !== "folder") throw new FsError("ENOENT", path);
		const { files, folders } = await this.list(path);
		if (files.length > 0 || folders.length > 0) throw new FsError("ENOTEMPTY", path);
		await this.io(path, () => this.adapter.rmdir(path, false));
	}

	/** System trash when allowed, else the vault's `.trash/` folder (§2 2c). */
	async trash(path: string): Promise<void> {
		if (!(await this.exists(path))) throw new FsError("ENOENT", path);
		const moved = await this.io(path, () => this.adapter.trashSystem(path));
		if (!moved) await this.io(path, () => this.adapter.trashLocal(path));
	}

	async probeCaseSensitive(): Promise<boolean> {
		if (await this.exists(CASE_PROBE, true)) await this.remove(CASE_PROBE);
		await this.writeNew(CASE_PROBE, new Uint8Array(0));
		const insensitive = await this.exists(".obsidx/CASE-PROBE");
		await this.remove(CASE_PROBE);
		return !insensitive;
	}
}
