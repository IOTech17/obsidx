/**
 * Runtime stand-in for the `obsidian` module, which ships types only. Aliased
 * in vitest.config.ts, so src/plugin code imports it as "obsidian"; tests
 * import it directly (`./mocks/obsidian`) for the helpers, and both get
 * the same module instance (`instanceof TFile`/`TextFileView` hold).
 * Typecheck still uses the real obsidian.d.ts for src/.
 *
 * Shared by every plugin test: extend it with additive exports only.
 *
 * Model: `MemAdapter` is the disk. A `Vault` indexes its non-hidden entries
 * and fires events; like the desktop file watcher, adapter-level writes reach
 * the index too unless `watch` is off (mobile P7 case). `Workspace` holds
 * leaves with `MarkdownView`s whose unsaved buffer is `data`.
 */

// ================================================================ helpers

const NBSP = new RegExp(`[${String.fromCharCode(0xa0, 0x202f)}]`, "g");

/** Obsidian's normalizePath: slashes collapsed and trimmed, NBSP to space, NFC, "" → "/". */
export function normalizePath(path: string): string {
	let p = path.replace(/\\/g, "/").replace(NBSP, " ");
	p = p.replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
	return (p === "" ? "/" : p).normalize("NFC");
}

const parentOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
/** The adapter takes "/" (and "") for the vault root. */
const rootless = (p: string): string => (p === "/" ? "" : p);
/** Obsidian does not index dotfiles and dot folders. */
const indexable = (p: string): boolean => p !== "" && !p.split("/").some((s) => s.startsWith("."));
const enc = new TextEncoder();
const dec = new TextDecoder();

// ================================================================ events

export interface EventRef {
	readonly name: string;
	readonly fn: (...args: never[]) => unknown;
	/** The emitter, so Component.registerEvent can detach it. */
	readonly source: Events;
}

export class Events {
	private handlers = new Map<string, Set<EventRef>>();

	on(name: string, fn: (...args: never[]) => unknown): EventRef {
		const ref: EventRef = { name, fn, source: this };
		let set = this.handlers.get(name);
		if (set === undefined) this.handlers.set(name, (set = new Set()));
		set.add(ref);
		return ref;
	}

	off(name: string, fn: (...args: never[]) => unknown): void {
		for (const ref of this.handlers.get(name) ?? []) if (ref.fn === fn) this.offref(ref);
	}

	offref(ref: EventRef): void {
		this.handlers.get(ref.name)?.delete(ref);
	}

	trigger(name: string, ...args: unknown[]): void {
		for (const ref of [...(this.handlers.get(name) ?? [])]) (ref.fn as (...a: unknown[]) => unknown)(...args);
	}

	/** Number of live handlers for `name` (test helper). */
	listenerCount(name: string): number {
		return this.handlers.get(name)?.size ?? 0;
	}
}

// ================================================================ adapter (the disk)

export interface MemAdapterOptions {
	/** false: lookups fold case, like Windows/macOS/Android shared storage. Default true. */
	caseSensitive?: boolean;
	/** V10: what `rename` onto an existing file does. Default false (throws EEXIST). */
	renameOverwrites?: boolean;
	/** Throw code-less `Error`s with Capacitor-like messages, as on mobile. Default false. */
	mobileErrors?: boolean;
	/** Whether `trashSystem` succeeds. Default true. */
	systemTrash?: boolean;
	/** Whether `writeBinary` honours `options.mtime`. Default true. */
	honoursMtime?: boolean;
	/** Device time for mtimes. Default Date.now. */
	now?: () => number;
	/** Whether the adapter has `appendBinary` (API 1.12.3). Default true. */
	appendBinary?: boolean;
}

interface Entry {
	kind: "file" | "folder";
	bytes: Uint8Array;
	ctime: number;
	mtime: number;
}

export interface AdapterChange {
	type: "create" | "modify" | "delete" | "rename";
	path: string;
	oldPath?: string;
}

const MOBILE_MESSAGES: Record<string, string> = {
	ENOENT: "File does not exist.",
	EEXIST: "File already exists.",
	ENOTEMPTY: "Folder is not empty.",
	EACCES: "Permission denied.",
	EIO: "Unexpected I/O failure.",
};

export class MemAdapter {
	readonly opts: Required<MemAdapterOptions>;
	readonly entries = new Map<string, Entry>();
	/** Paths moved to the OS trash, in order. */
	readonly systemTrashBin: string[] = [];
	/** Calls made, as "method path" (test helper). */
	readonly calls: string[] = [];
	/** Next calls to fail: method name → error code (consumed once). */
	readonly failNext = new Map<string, string>();
	/** Notified after every change, like a file watcher. */
	onChange: ((change: AdapterChange) => void) | undefined;

	constructor(
		private readonly name = "vault",
		opts: MemAdapterOptions = {},
	) {
		this.opts = {
			caseSensitive: opts.caseSensitive ?? true,
			renameOverwrites: opts.renameOverwrites ?? false,
			mobileErrors: opts.mobileErrors ?? false,
			systemTrash: opts.systemTrash ?? true,
			honoursMtime: opts.honoursMtime ?? true,
			now: opts.now ?? (() => Date.now()),
			appendBinary: opts.appendBinary ?? true,
		};
		// An Obsidian older than 1.12.3: the method does not exist.
		if (!this.opts.appendBinary) Object.defineProperty(this, "appendBinary", { value: undefined });
	}

	/** An error the way the platform throws it. */
	error(code: string, path: string): Error {
		if (this.opts.mobileErrors) return new Error(MOBILE_MESSAGES[code] ?? "Unknown error.");
		return Object.assign(new Error(`${code}: ${path}`), { code });
	}

	private enter(method: string, path: string): void {
		this.calls.push(`${method} ${path}`);
		const code = this.failNext.get(method);
		if (code !== undefined) {
			this.failNext.delete(method);
			throw this.error(code, path);
		}
	}

	/** Exact stored key for `path` under the platform's case rule. */
	resolve(path: string): string | undefined {
		const p = rootless(path);
		if (p === "") return "";
		if (this.entries.has(p)) return p;
		if (this.opts.caseSensitive) return undefined;
		const f = p.toLowerCase();
		for (const k of this.entries.keys()) if (k.toLowerCase() === f) return k;
		return undefined;
	}

	private need(path: string): string {
		const k = this.resolve(path);
		if (k === undefined) throw this.error("ENOENT", path);
		return k;
	}

	private notify(change: AdapterChange): void {
		this.onChange?.(change);
	}

	/** Puts a file on disk directly, parents included (test setup; no change notification). */
	seed(path: string, content: string | Uint8Array, mtime = this.opts.now()): void {
		const dir = parentOf(path);
		if (dir !== "") this.mkdirp(dir);
		const bytes = typeof content === "string" ? enc.encode(content) : content.slice();
		this.entries.set(path, { kind: "file", bytes, ctime: mtime, mtime });
	}

	/** Text of a file (test helper). */
	text(path: string): string {
		const e = this.entries.get(this.need(path));
		return dec.decode(e?.bytes);
	}

	private mkdirp(path: string): void {
		const parts = path.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const p = parts.slice(0, i).join("/");
			const k = this.resolve(p);
			if (k !== undefined && this.entries.get(k)?.kind === "file") throw this.error("EEXIST", p);
			if (k === undefined) {
				const t = this.opts.now();
				this.entries.set(p, { kind: "folder", bytes: new Uint8Array(0), ctime: t, mtime: t });
				this.notify({ type: "create", path: p });
			}
		}
	}

	private children(dir: string): string[] {
		return [...this.entries.keys()].filter((k) => parentOf(k) === dir);
	}

	getName(): string {
		return this.name;
	}

	async exists(path: string, sensitive?: boolean): Promise<boolean> {
		this.enter("exists", path);
		const p = rootless(path);
		if (p === "") return true;
		return sensitive === true ? this.entries.has(p) : this.resolve(p) !== undefined;
	}

	async stat(path: string): Promise<{ type: "file" | "folder"; ctime: number; mtime: number; size: number } | null> {
		this.enter("stat", path);
		const k = this.resolve(path);
		if (k === undefined) return null;
		const e = this.entries.get(k);
		if (e === undefined) return { type: "folder", ctime: 0, mtime: 0, size: 0 };
		return { type: e.kind, ctime: e.ctime, mtime: e.mtime, size: e.bytes.byteLength };
	}

	async list(path: string): Promise<{ files: string[]; folders: string[] }> {
		this.enter("list", path);
		const k = this.need(path);
		if (k !== "" && this.entries.get(k)?.kind !== "folder") throw this.error("ENOENT", path);
		const files: string[] = [];
		const folders: string[] = [];
		for (const c of this.children(k)) (this.entries.get(c)?.kind === "file" ? files : folders).push(c);
		return { files: files.sort(), folders: folders.sort() };
	}

	async read(path: string): Promise<string> {
		return dec.decode(await this.readBinary(path));
	}

	async readBinary(path: string): Promise<ArrayBuffer> {
		this.enter("readBinary", path);
		const e = this.entries.get(this.need(path));
		if (e?.kind !== "file") throw this.error("EISDIR", path);
		return e.bytes.slice().buffer;
	}

	async write(path: string, data: string, options?: { ctime?: number; mtime?: number }): Promise<void> {
		await this.writeBinary(path, enc.encode(data).buffer, options);
	}

	async writeBinary(path: string, data: ArrayBuffer, options?: { ctime?: number; mtime?: number }): Promise<void> {
		this.enter("writeBinary", path);
		const dir = parentOf(path);
		if (dir !== "" && this.entries.get(this.resolve(dir) ?? "")?.kind !== "folder")
			throw this.error("ENOENT", path);
		const k = this.resolve(path) ?? path;
		const old = this.entries.get(k);
		if (old?.kind === "folder") throw this.error("EISDIR", path);
		const now = this.opts.now();
		const mtime = this.opts.honoursMtime ? (options?.mtime ?? now) : now;
		this.entries.set(k, { kind: "file", bytes: new Uint8Array(data.slice(0)), ctime: old?.ctime ?? now, mtime });
		this.notify({ type: old === undefined ? "create" : "modify", path: k });
	}

	/** Appends to a file, creating it when missing (like Node appendFile). */
	async appendBinary(path: string, data: ArrayBuffer, options?: { ctime?: number; mtime?: number }): Promise<void> {
		this.enter("appendBinary", path);
		const k = this.resolve(path);
		const old = k === undefined ? undefined : this.entries.get(k);
		if (old === undefined) return this.writeBinary(path, data, options);
		if (old.kind === "folder") throw this.error("EISDIR", path);
		const bytes = new Uint8Array(old.bytes.byteLength + data.byteLength);
		bytes.set(old.bytes);
		bytes.set(new Uint8Array(data), old.bytes.byteLength);
		const now = this.opts.now();
		const mtime = this.opts.honoursMtime ? (options?.mtime ?? now) : now;
		this.entries.set(k ?? path, { ...old, bytes, mtime });
		this.notify({ type: "modify", path: k ?? path });
	}

	async process(path: string, fn: (data: string) => string, options?: { mtime?: number }): Promise<string> {
		const next = fn(await this.read(path));
		await this.write(path, next, options);
		return next;
	}

	getResourcePath(path: string): string {
		return `app://local/${path}`;
	}

	async mkdir(path: string): Promise<void> {
		this.enter("mkdir", path);
		this.mkdirp(rootless(path));
	}

	async trashSystem(path: string): Promise<boolean> {
		this.enter("trashSystem", path);
		if (!this.opts.systemTrash) return false;
		const k = this.need(path);
		this.drop(k);
		this.systemTrashBin.push(k);
		return true;
	}

	async trashLocal(path: string): Promise<void> {
		this.enter("trashLocal", path);
		const k = this.need(path);
		if (this.resolve(".trash") === undefined) this.mkdirp(".trash");
		let target = `.trash/${baseName(k)}`;
		for (let i = 1; this.resolve(target) !== undefined; i++) target = `.trash/${baseName(k)} ${i}`;
		this.move(k, target);
	}

	async rmdir(path: string, recursive: boolean): Promise<void> {
		this.enter("rmdir", path);
		const k = this.need(path);
		if (this.entries.get(k)?.kind !== "folder") throw this.error("ENOTDIR", path);
		if (!recursive && this.children(k).length > 0) throw this.error("ENOTEMPTY", path);
		this.drop(k);
	}

	async remove(path: string): Promise<void> {
		this.enter("remove", path);
		const k = this.need(path);
		if (this.entries.get(k)?.kind !== "file") throw this.error("EISDIR", path);
		this.drop(k);
	}

	async rename(path: string, newPath: string): Promise<void> {
		this.enter("rename", path);
		const src = this.need(path);
		const dst = this.resolve(newPath);
		if (dst !== undefined && dst !== src) {
			if (!this.opts.renameOverwrites || this.entries.get(dst)?.kind !== "file")
				throw this.error("EEXIST", newPath);
			this.drop(dst);
		}
		const dir = parentOf(newPath);
		if (dir !== "" && this.resolve(dir) === undefined) throw this.error("ENOENT", newPath);
		this.move(src, newPath);
	}

	async copy(path: string, newPath: string): Promise<void> {
		this.enter("copy", path);
		const e = this.entries.get(this.need(path));
		if (this.resolve(newPath) !== undefined) throw this.error("EEXIST", newPath);
		if (e !== undefined) this.entries.set(newPath, { ...e, bytes: e.bytes.slice() });
		this.notify({ type: "create", path: newPath });
	}

	private drop(k: string): void {
		for (const key of [...this.entries.keys()]) if (key === k || key.startsWith(`${k}/`)) this.entries.delete(key);
		this.notify({ type: "delete", path: k });
	}

	private move(from: string, to: string): void {
		for (const [key, e] of [...this.entries]) {
			if (key !== from && !key.startsWith(`${from}/`)) continue;
			this.entries.delete(key);
			this.entries.set(to + key.slice(from.length), e);
		}
		this.notify({ type: "rename", path: to, oldPath: from });
	}
}

// ================================================================ WebView fetch of vault files

/**
 * How the WebView answers a fetch of `getResourcePath(p)`: "range" honours
 * Range (206, 416 past the end), "stream" ignores it (200, whole body),
 * "fail" rejects like a blocked URL scheme.
 */
/**
 * "android": the Android WebView (Obsidian 1.14.4, an Android phone) answers a Range request 206 with the right
 * Content-Range but sends every byte from the range start to the end of the file; a plain GET is a correct 200.
 * "electron": the Linux desktop app (Obsidian 1.14.4, P8 2026-10-07) answers a Range request 200 without
 * Content-Range and exactly the range as body (here an empty 200 past the end); a plain GET is a correct 200.
 */
export type LocalFetchMode = "range" | "stream" | "android" | "electron" | "fail";

export interface LocalFetchRequest {
	path: string;
	range: string | undefined;
	cache: RequestCache | undefined;
	/** Body bytes the reader has pulled from the stream so far. */
	pulled: number;
}

/**
 * A `fetch` stand-in serving `adapter`'s files at their resource URL
 * (src/ calls `window.fetch`: install with `vi.stubGlobal("window", { fetch: stub.fetch })`). Bodies stream in
 * `chunk`-byte pieces; `requests` records every call.
 */
export function localFetch(adapter: MemAdapter, mode: LocalFetchMode, chunk = 64 * 1024) {
	const requests: LocalFetchRequest[] = [];
	const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
		const prefix = adapter.getResourcePath("");
		if (!url.startsWith(prefix)) throw new TypeError("not a vault URL");
		const path = decodeURI(url.slice(prefix.length).replace(/\?.*$/, ""));
		const headers = new Headers(init?.headers);
		const req: LocalFetchRequest = {
			path,
			range: headers.get("Range") ?? undefined,
			cache: init?.cache,
			pulled: 0,
		};
		requests.push(req);
		const body = (bytes: Uint8Array) => chunked(bytes, chunk, (n) => (req.pulled += n));
		if (mode === "fail") throw new TypeError("Failed to fetch");
		const k = adapter.resolve(path);
		const e = k === undefined ? undefined : adapter.entries.get(k);
		if (e?.kind !== "file") return new Response(null, { status: 404 });
		const all = e.bytes.slice();
		const m = /^bytes=(\d+)-(\d*)$/.exec(headers.get("Range") ?? "");
		if (mode === "stream" || m === null) return new Response(body(all), { status: 200 });
		const start = Number(m[1]);
		const end = Math.min(m[2] === "" ? all.byteLength - 1 : Number(m[2]), all.byteLength - 1);
		if (mode === "electron") return new Response(body(all.slice(start, end + 1)), { status: 200 });
		if (start >= all.byteLength) return new Response(null, { status: 416 });
		return new Response(body(all.slice(start, mode === "android" ? undefined : end + 1)), {
			status: 206,
			headers: { "content-range": `bytes ${start}-${end}/${all.byteLength}` },
		});
	};
	return { fetch, requests };
}

function chunked(bytes: Uint8Array, size: number, onPull?: (n: number) => void): ReadableStream<Uint8Array> {
	let at = 0;
	return new ReadableStream({
		pull(c) {
			if (at >= bytes.byteLength) {
				c.close();
				return;
			}
			const part = bytes.slice(at, at + size);
			c.enqueue(part);
			onPull?.(part.byteLength);
			at += size;
		},
	});
}

// ================================================================ vault index

export abstract class TAbstractFile {
	vault: Vault;
	path: string;
	name: string;
	parent: TFolder | null = null;

	constructor(vault: Vault, path: string) {
		this.vault = vault;
		this.path = path;
		this.name = baseName(path);
	}

	/** @internal Updates the derived names after a rename. */
	setPath(path: string): void {
		this.path = path;
		this.name = baseName(path);
	}
}

export class TFile extends TAbstractFile {
	stat = { ctime: 0, mtime: 0, size: 0 };
	get basename(): string {
		return this.name.includes(".") ? this.name.slice(0, this.name.lastIndexOf(".")) : this.name;
	}
	get extension(): string {
		return this.name.includes(".") ? this.name.slice(this.name.lastIndexOf(".") + 1) : "";
	}
}

export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];
	isRoot(): boolean {
		return this.path === "/";
	}
}

export interface VaultOptions extends MemAdapterOptions {
	/** Adapter writes reach the index, like the desktop watcher. Default true; false emulates mobile P7. */
	watch?: boolean;
	/** Default ".obsidian". */
	configDir?: string;
}

export class Vault extends Events {
	readonly adapter: MemAdapter;
	configDir: string;
	watch: boolean;
	private readonly index = new Map<string, TAbstractFile>();
	private readonly root: TFolder;
	/** Set while a Vault method runs, so its own adapter change is indexed once, by the method. */
	private muted = 0;

	constructor(name = "vault", opts: VaultOptions = {}) {
		super();
		this.adapter = new MemAdapter(name, opts);
		this.configDir = opts.configDir ?? ".obsidian";
		this.watch = opts.watch ?? true;
		this.root = new TFolder(this, "/");
		this.adapter.onChange = (c) => {
			if (this.watch && this.muted === 0) this.apply(c);
		};
	}

	getName(): string {
		return this.adapter.getName();
	}

	getRoot(): TFolder {
		return this.root;
	}

	getAbstractFileByPath(path: string): TAbstractFile | null {
		const p = rootless(normalizePath(path));
		return p === "" ? this.root : (this.index.get(p) ?? null);
	}

	getFileByPath(path: string): TFile | null {
		const f = this.getAbstractFileByPath(path);
		return f instanceof TFile ? f : null;
	}

	getFolderByPath(path: string): TFolder | null {
		const f = this.getAbstractFileByPath(path);
		return f instanceof TFolder ? f : null;
	}

	getFiles(): TFile[] {
		return [...this.index.values()].filter((f): f is TFile => f instanceof TFile);
	}

	getMarkdownFiles(): TFile[] {
		return this.getFiles().filter((f) => f.extension === "md");
	}

	/** Indexes everything on disk (test setup, as at vault load; no events). */
	load(): void {
		for (const k of [...this.adapter.entries.keys()].sort()) this.add(k, false);
	}

	/** Reflects one disk change into the index and fires the vault event (the watcher's job). */
	apply(c: AdapterChange): void {
		if (c.type === "delete") this.remove(c.path);
		else if (c.type === "rename" && c.oldPath !== undefined) this.moved(c.oldPath, c.path);
		else if (c.type === "modify") {
			const f = this.index.get(c.path);
			if (f instanceof TFile) {
				this.refreshStat(f);
				this.trigger("modify", f);
			} else this.add(c.path, true);
		} else this.add(c.path, true);
	}

	private add(path: string, emit: boolean): TAbstractFile | undefined {
		if (!indexable(path) || this.index.has(path)) return this.index.get(path);
		const e = this.adapter.entries.get(path);
		if (e === undefined) return undefined;
		const dir = parentOf(path);
		const parent = dir === "" ? this.root : this.add(dir, emit);
		const f = e.kind === "file" ? new TFile(this, path) : new TFolder(this, path);
		if (parent instanceof TFolder) {
			f.parent = parent;
			parent.children.push(f);
		}
		this.index.set(path, f);
		if (f instanceof TFile) this.refreshStat(f);
		if (emit) this.trigger("create", f);
		return f;
	}

	private remove(path: string): void {
		const f = this.index.get(path);
		if (f === undefined) return;
		for (const k of [...this.index.keys()]) if (k.startsWith(`${path}/`)) this.index.delete(k);
		this.index.delete(path);
		if (f.parent !== null) f.parent.children = f.parent.children.filter((c) => c !== f);
		this.trigger("delete", f);
	}

	private moved(from: string, to: string): void {
		const f = this.index.get(from);
		if (f === undefined) {
			this.add(to, true);
			return;
		}
		const moving = [...this.index].filter(([k]) => k === from || k.startsWith(`${from}/`));
		for (const [k] of moving) this.index.delete(k);
		for (const [k, item] of moving) {
			item.setPath(to + k.slice(from.length));
			this.index.set(item.path, item);
		}
		if (f.parent !== null) f.parent.children = f.parent.children.filter((c) => c !== f);
		const dir = parentOf(to);
		const parent = dir === "" ? this.root : this.add(dir, true);
		f.parent = parent instanceof TFolder ? parent : null;
		f.parent?.children.push(f);
		this.trigger("rename", f, from);
		for (const [k, item] of moving) if (item !== f) this.trigger("rename", item, k);
	}

	private refreshStat(f: TFile): void {
		const e = this.adapter.entries.get(f.path);
		if (e !== undefined) f.stat = { ctime: e.ctime, mtime: e.mtime, size: e.bytes.byteLength };
	}

	/** Runs a Vault-level change: the adapter's notifications are applied right after, once. */
	private async own<T>(fn: () => Promise<T>): Promise<T> {
		const changes: AdapterChange[] = [];
		const prev = this.adapter.onChange;
		this.muted++;
		this.adapter.onChange = (c) => changes.push(c);
		try {
			return await fn();
		} finally {
			this.adapter.onChange = prev;
			this.muted--;
			for (const c of changes) this.apply(c);
		}
	}

	/** Sync read of a file's text (test helper, used by views). */
	textOf(file: TFile): string {
		return this.adapter.text(file.path);
	}

	async read(file: TFile): Promise<string> {
		return this.adapter.read(file.path);
	}

	async cachedRead(file: TFile): Promise<string> {
		return this.read(file);
	}

	async readBinary(file: TFile): Promise<ArrayBuffer> {
		return this.adapter.readBinary(file.path);
	}

	async create(path: string, data: string, options?: { mtime?: number }): Promise<TFile> {
		return this.createBinary(path, enc.encode(data).buffer, options);
	}

	async createBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }): Promise<TFile> {
		if (this.adapter.resolve(path) !== undefined) throw new Error("File already exists.");
		await this.own(() => this.adapter.writeBinary(path, data, options));
		const f = this.getFileByPath(path);
		if (f === null) throw new Error("File was not indexed.");
		return f;
	}

	async createFolder(path: string): Promise<TFolder> {
		if (this.adapter.resolve(path) !== undefined) throw new Error("Folder already exists.");
		await this.own(() => this.adapter.mkdir(path));
		const f = this.getFolderByPath(path);
		if (f === null) throw new Error("Folder was not indexed.");
		return f;
	}

	async modify(file: TFile, data: string, options?: { mtime?: number }): Promise<void> {
		await this.own(() => this.adapter.write(file.path, data, options));
	}

	async modifyBinary(file: TFile, data: ArrayBuffer, options?: { mtime?: number }): Promise<void> {
		await this.own(() => this.adapter.writeBinary(file.path, data, options));
	}

	async process(file: TFile, fn: (data: string) => string, options?: { mtime?: number }): Promise<string> {
		const next = fn(await this.read(file));
		await this.modify(file, next, options);
		return next;
	}

	async rename(file: TAbstractFile, newPath: string): Promise<void> {
		const dst = this.adapter.resolve(newPath);
		if (dst !== undefined && dst !== file.path) throw new Error("Destination file already exists!");
		await this.own(() => this.adapter.rename(file.path, newPath));
	}

	async delete(file: TAbstractFile): Promise<void> {
		await this.own(() =>
			file instanceof TFolder ? this.adapter.rmdir(file.path, true) : this.adapter.remove(file.path),
		);
	}

	async trash(file: TAbstractFile, system: boolean): Promise<void> {
		await this.own(async () => {
			if (system && (await this.adapter.trashSystem(file.path))) return;
			await this.adapter.trashLocal(file.path);
		});
	}
}

// ================================================================ workspace and views

/** A DOM-free element: records text and children (enough for settings tabs and modals in tests). */
export class FakeEl {
	readonly children: FakeEl[] = [];
	readonly classes = new Set<string>();
	readonly attrs = new Map<string, string>();
	text = "";

	constructor(readonly tag = "div") {}

	empty(): void {
		this.children.length = 0;
		this.text = "";
	}
	createEl(tag: string, o?: { text?: string; cls?: string | string[] }): FakeEl {
		const el = new FakeEl(tag);
		if (o?.text !== undefined) el.text = o.text;
		for (const c of typeof o?.cls === "string" ? [o.cls] : (o?.cls ?? [])) el.classes.add(c);
		this.children.push(el);
		return el;
	}
	createDiv(o?: { text?: string; cls?: string | string[] }): FakeEl {
		return this.createEl("div", o);
	}
	createSpan(o?: { text?: string; cls?: string | string[] }): FakeEl {
		return this.createEl("span", o);
	}
	setText(text: string): void {
		this.text = text;
	}
	addClass(...cls: string[]): void {
		for (const c of cls) this.classes.add(c);
	}
	removeClass(...cls: string[]): void {
		for (const c of cls) this.classes.delete(c);
	}
	toggleClass(cls: string, on: boolean): void {
		if (on) this.classes.add(cls);
		else this.classes.delete(cls);
	}
	private readonly handlers = new Map<string, (() => unknown)[]>();
	addEventListener(type: string, fn: () => unknown): void {
		this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
	}
	/** Fires the `click` listeners (test helper). */
	click(): void {
		this.dispatch("click");
	}
	/** Fires the listeners of `type` (test helper). */
	dispatch(type: string): void {
		for (const fn of this.handlers.get(type) ?? []) fn();
	}
	setAttr(name: string, value: string | number | boolean | null): void {
		if (value === null) this.attrs.delete(name);
		else this.attrs.set(name, String(value));
	}
	remove(): void {
		this.children.length = 0;
	}
	/** All text below this element, depth first (test helper). */
	allText(): string {
		return [this.text, ...this.children.map((c) => c.allText())].filter((t) => t !== "").join("\n");
	}
}

export class View extends Events {
	app: App;
	leaf: WorkspaceLeaf;
	containerEl = new FakeEl();
	/** Component.registerEvent: detached when the view closes (here: never, test views are dropped). */
	registerEvent(): void {
		/* nothing to detach in tests */
	}
	constructor(leaf: WorkspaceLeaf) {
		super();
		this.leaf = leaf;
		this.app = leaf.app;
	}
	getViewType(): string {
		return "empty";
	}
	getDisplayText(): string {
		return "";
	}
	async onOpen(): Promise<void> {
		/* overridden */
	}
	async onClose(): Promise<void> {
		/* overridden */
	}
}

export class ItemView extends View {
	contentEl = new FakeEl();
}

export class FileView extends ItemView {
	file: TFile | null = null;
}

/** Concrete in the mock: `data` is the editor buffer, `dirty` marks unsaved keystrokes. */
export class TextFileView extends FileView {
	data = "";
	dirty = false;
	/** Number of save() calls (test helper). */
	saves = 0;
	requestSave = (): void => {
		void this.save();
	};
	getViewData(): string {
		return this.data;
	}
	setViewData(data: string): void {
		this.data = data;
	}
	clear(): void {
		this.data = "";
	}
	async save(): Promise<void> {
		this.saves++;
		if (!this.dirty || this.file === null) return;
		this.dirty = false;
		await this.app.vault.modify(this.file, this.data);
	}
}

export class MarkdownView extends TextFileView {
	editor = {};
	override getViewType(): string {
		return "markdown";
	}
}

export class WorkspaceLeaf {
	view: View;
	constructor(
		readonly app: App,
		readonly workspace: Workspace,
	) {
		this.view = new View(this);
	}
	detach(): void {
		this.workspace.leaves = this.workspace.leaves.filter((l) => l !== this);
	}
	/** Builds the view from the factory the plugin registered for `type`. */
	async setViewState(state: { type: string; active?: boolean }): Promise<void> {
		const factory = viewFactories.get(state.type);
		if (factory === undefined) throw new Error(`no view registered for ${state.type}`);
		this.view = factory(this);
		await this.view.onOpen();
	}
}

/** View factories registered by `Plugin.registerView`, by type. */
const viewFactories = new Map<string, (leaf: WorkspaceLeaf) => View>();

export class Workspace extends Events {
	leaves: WorkspaceLeaf[] = [];
	layoutReady = false;
	/** File of the active leaf (test helper: set it directly). */
	activeFile: TFile | null = null;
	private readyQueue: (() => unknown)[] = [];

	constructor(readonly app: App) {
		super();
		// Clean views reload from disk after a write, as in Obsidian.
		app.vault.on("modify", (f: TFile) => {
			for (const v of this.textViews(f.path)) if (!v.dirty) v.data = app.vault.textOf(f);
		});
	}

	onLayoutReady(cb: () => unknown): void {
		if (this.layoutReady) cb();
		else this.readyQueue.push(cb);
	}

	/** Fires the queued onLayoutReady callbacks (test helper). */
	setLayoutReady(): void {
		this.layoutReady = true;
		for (const cb of this.readyQueue.splice(0)) cb();
	}

	getActiveFile(): TFile | null {
		return this.activeFile;
	}

	/** A new leaf in the right sidebar. */
	getRightLeaf(): WorkspaceLeaf {
		const leaf = new WorkspaceLeaf(this.app, this);
		this.leaves.push(leaf);
		return leaf;
	}

	async revealLeaf(): Promise<void> {
		/* nothing to reveal */
	}

	iterateAllLeaves(cb: (leaf: WorkspaceLeaf) => unknown): void {
		for (const l of [...this.leaves]) cb(l);
	}

	getLeavesOfType(type: string): WorkspaceLeaf[] {
		return this.leaves.filter((l) => l.view.getViewType() === type);
	}

	/** Opens `file` in a new MarkdownView with its disk text (test helper). */
	openText(file: TFile): MarkdownView {
		const leaf = new WorkspaceLeaf(this.app, this);
		const view = new MarkdownView(leaf);
		view.file = file;
		view.data = this.app.vault.textOf(file);
		leaf.view = view;
		this.leaves.push(leaf);
		return view;
	}

	/** User typing: replaces the buffer, marks it dirty, fires `editor-change` (test helper). */
	type(view: MarkdownView, data: string): void {
		view.data = data;
		view.dirty = true;
		this.trigger("editor-change", view.editor, view);
	}

	private textViews(path: string): TextFileView[] {
		return this.leaves
			.map((l) => l.view)
			.filter((v): v is TextFileView => v instanceof TextFileView && v.file?.path === path);
	}
}

export class FileManager {
	/** The user's "Deleted files" setting. */
	trashOption: "system" | "local" = "system";
	constructor(private readonly app: App) {}

	/** Closes the views on the file, then trashes it per the user's setting. */
	async trashFile(file: TAbstractFile): Promise<void> {
		for (const l of [...this.app.workspace.leaves])
			if (l.view instanceof FileView && l.view.file?.path === file.path) l.detach();
		await this.app.vault.trash(file, this.trashOption === "system");
	}

	async renameFile(file: TAbstractFile, newPath: string): Promise<void> {
		await this.app.vault.rename(file, newPath);
	}
}

export class SecretStorage extends Events {
	readonly secrets = new Map<string, string>();
	setSecret(id: string, secret: string): void {
		this.secrets.set(id, secret);
	}
	getSecret(id: string): string | null {
		return this.secrets.get(id) ?? null;
	}
	listSecrets(): string[] {
		return [...this.secrets.keys()];
	}
}

export class App {
	vault: Vault;
	workspace: Workspace;
	fileManager: FileManager;
	/** Absent on Obsidian before 1.11.4: a test deletes it to simulate such a device. */
	secretStorage = new SecretStorage();
	metadataCache = new Events();
	readonly localStorage = new Map<string, unknown>();

	constructor(name = "vault", opts: VaultOptions = {}) {
		this.vault = new Vault(name, opts);
		this.workspace = new Workspace(this);
		this.fileManager = new FileManager(this);
	}

	loadLocalStorage(key: string): unknown {
		return this.localStorage.get(key) ?? null;
	}

	saveLocalStorage(key: string, data: unknown): void {
		if (data === null || data === undefined) this.localStorage.delete(key);
		else this.localStorage.set(key, data);
	}
}

// ================================================================ plugin surface

export const apiVersion = "1.13.1";

export const Platform = {
	isDesktop: true,
	isMobile: false,
	isDesktopApp: true,
	isMobileApp: false,
	isIosApp: false,
	isAndroidApp: false,
	isPhone: false,
	isTablet: false,
	isMacOS: false,
	isWin: false,
	isLinux: true,
	isSafari: false,
	resourcePathPrefix: "app://local/",
};

/** Mutable state of the module-level functions (test helper). */
export const mockState = { language: "en", apiVersion };

/** Same comparison as Obsidian: true when the running app (mockState.apiVersion) is `version` or later. */
export function requireApiVersion(version: string): boolean {
	const have = mockState.apiVersion.split(".").map(Number);
	const want = version.split(".").map(Number);
	for (let i = 0; i < Math.max(have.length, want.length); i++) {
		const d = (have[i] ?? 0) - (want[i] ?? 0);
		if (d !== 0) return d > 0;
	}
	return true;
}

export function getLanguage(): string {
	return mockState.language;
}

export class Notice {
	/** Every message shown, in order (test helper). */
	static readonly messages: string[] = [];
	/** Every notice created, in order (test helper). */
	static readonly all: Notice[] = [];
	message: string;
	readonly containerEl = new FakeEl("div");
	readonly messageEl = new FakeEl("div");
	readonly noticeEl = this.messageEl;
	/** Set by hide() (test helper). */
	hidden = false;
	constructor(
		message: string,
		readonly duration?: number,
	) {
		this.message = message;
		Notice.messages.push(message);
		Notice.all.push(this);
	}
	setMessage(message: string): this {
		this.message = message;
		Notice.messages.push(message);
		return this;
	}
	hide(): void {
		this.hidden = true;
	}
}

export interface RequestUrlParam {
	url: string;
	method?: string;
	contentType?: string;
	body?: string | ArrayBuffer;
	headers?: Record<string, string>;
	throw?: boolean;
}

/** Replace `mockRequest.handler` in a test; the default refuses (no network in tests). */
export const mockRequest: { handler: (p: RequestUrlParam | string) => Promise<unknown> } = {
	handler: async () => {
		throw new Error("requestUrl is not mocked in this test");
	},
};

export async function requestUrl(p: RequestUrlParam | string): Promise<unknown> {
	return mockRequest.handler(p);
}

export interface Command {
	id: string;
	name: string;
	callback?: () => unknown;
	checkCallback?: (checking: boolean) => boolean | undefined;
}

export class Component {
	private readonly cleanups: (() => unknown)[] = [];
	register(cb: () => unknown): void {
		this.cleanups.push(cb);
	}
	registerEvent(ref: EventRef): void {
		this.cleanups.push(() => {
			ref.source.offref(ref);
		});
	}
	registerInterval(id: number): number {
		this.cleanups.push(() => {
			clearInterval(id);
		});
		return id;
	}
	registerDomEvent(
		target: {
			addEventListener: (t: string, f: () => unknown) => void;
			removeEventListener: (t: string, f: () => unknown) => void;
		},
		type: string,
		fn: () => unknown,
	): void {
		target.addEventListener(type, fn);
		this.cleanups.push(() => {
			target.removeEventListener(type, fn);
		});
	}
	unload(): void {
		for (const cb of this.cleanups.splice(0).reverse()) cb();
	}
}

export class Plugin extends Component {
	readonly commands: Command[] = [];
	readonly settingTabs: PluginSettingTab[] = [];
	/** data.json content (test helper). */
	data: unknown = null;
	constructor(
		readonly app: App,
		readonly manifest: { id: string; name: string; version: string; dir?: string } = {
			id: "obsidx",
			name: "Internxt Drive Sync",
			version: "0.0.0",
		},
	) {
		super();
	}
	addCommand(c: Command): Command {
		this.commands.push(c);
		return c;
	}
	addSettingTab(tab: PluginSettingTab): void {
		this.settingTabs.push(tab);
	}
	/** Callbacks of the ribbon icons, in order (test helper). */
	readonly ribbonActions: (() => unknown)[] = [];
	/** Ribbon icon elements, in order (test helper). */
	readonly ribbonIcons: FakeEl[] = [];
	addRibbonIcon(_icon: string, title: string, callback?: () => unknown): FakeEl {
		const el = new FakeEl("div");
		el.setAttr("aria-label", title);
		if (callback !== undefined) this.ribbonActions.push(callback);
		this.ribbonIcons.push(el);
		return el;
	}
	/** Status bar items created, in order (test helper). */
	readonly statusBarItems: FakeEl[] = [];
	addStatusBarItem(): FakeEl {
		const el = new FakeEl("div");
		this.statusBarItems.push(el);
		return el;
	}
	registerView(type?: string, factory?: (leaf: WorkspaceLeaf) => View): void {
		if (type !== undefined && factory !== undefined) viewFactories.set(type, factory);
	}
	async loadData(): Promise<unknown> {
		return this.data;
	}
	async saveData(data: unknown): Promise<void> {
		this.data = structuredClone(data);
	}
}

export class PluginSettingTab {
	containerEl = new FakeEl();
	constructor(
		readonly app: App,
		readonly plugin: Plugin,
	) {}
	display(): void {
		/* overridden */
	}
	hide(): void {
		/* overridden */
	}
}

export class Modal {
	contentEl = new FakeEl();
	titleEl = new FakeEl();
	isOpen = false;
	constructor(readonly app: App) {}
	open(): void {
		this.isOpen = true;
		this.onOpen();
	}
	close(): void {
		this.isOpen = false;
		this.onClose();
	}
	setTitle(title: string): this {
		this.titleEl.setText(title);
		return this;
	}
	onOpen(): void {
		/* overridden */
	}
	onClose(): void {
		/* overridden */
	}
}

/** Chainable; records its name and each control (test helper: `controls`). */
export class Setting {
	/** Every setting created, in order (test helper: find a row by name). */
	static readonly all: Setting[] = [];
	name = "";
	desc = "";
	readonly controls: { kind: string; component: Record<string, unknown> }[] = [];
	constructor(readonly containerEl: FakeEl) {
		Setting.all.push(this);
	}
	setName(name: string): this {
		this.name = name;
		return this;
	}
	setDesc(desc: string): this {
		this.desc = desc;
		return this;
	}
	setHeading(): this {
		return this;
	}
	/** Css class of the row (ignored here). */
	setClass(): this {
		return this;
	}
	private control(kind: string, cb: (c: Record<string, unknown>) => unknown): this {
		const component: Record<string, unknown> = {};
		if (kind === "text" || kind === "textarea") {
			// A text field: an input element (blur listeners) and a value, as the settings tab uses them.
			component.inputEl = new FakeEl("input");
			component.getValue = () => component.value ?? "";
		}
		const chain = new Proxy(component, {
			get: (target, prop) =>
				typeof prop === "string" && prop in target
					? target[prop]
					: (...args: unknown[]) => {
							target[String(prop)] = args.length === 1 ? args[0] : args;
							return chain;
						},
		});
		if (kind === "text" || kind === "textarea") {
			component.setValue = (v: unknown) => {
				component.value = v;
				return chain;
			};
		}
		this.controls.push({ kind, component });
		cb(chain);
		return this;
	}
	addText(cb: (c: never) => unknown): this {
		return this.control("text", cb as (c: Record<string, unknown>) => unknown);
	}
	addTextArea(cb: (c: never) => unknown): this {
		return this.control("textarea", cb as (c: Record<string, unknown>) => unknown);
	}
	addToggle(cb: (c: never) => unknown): this {
		return this.control("toggle", cb as (c: Record<string, unknown>) => unknown);
	}
	addButton(cb: (c: never) => unknown): this {
		return this.control("button", cb as (c: Record<string, unknown>) => unknown);
	}
	addDropdown(cb: (c: never) => unknown): this {
		return this.control("dropdown", cb as (c: Record<string, unknown>) => unknown);
	}
	addExtraButton(cb: (c: never) => unknown): this {
		return this.control("extra-button", cb as (c: Record<string, unknown>) => unknown);
	}
}

export function setIcon(): void {
	/* no icons in tests */
}

export function setTooltip(el: FakeEl, tooltip: string): void {
	el.setAttr("aria-label", tooltip);
}

/** Obsidian's debounce, run through the global setTimeout (so fake timers drive it). */
export function debounce<A extends unknown[]>(
	fn: (...args: A) => unknown,
	wait = 0,
): ((...args: A) => void) & { cancel(): void } {
	let id: ReturnType<typeof setTimeout> | undefined;
	const run = (...args: A): void => {
		if (id !== undefined) clearTimeout(id);
		id = setTimeout(() => {
			id = undefined;
			fn(...args);
		}, wait);
	};
	return Object.assign(run, {
		cancel: () => {
			if (id !== undefined) clearTimeout(id);
			id = undefined;
		},
	});
}
