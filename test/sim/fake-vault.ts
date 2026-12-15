/**
 * In-memory vault: VaultFs (DataAdapter) plus EditorHost (Obsidian vault,
 * workspace and editor), with the platform behaviours listed in §10:
 *
 *  - case-sensitive (Linux) or case-insensitive, case-preserving disks
 *    (Windows, macOS, Android): lookups by folded key, `list` returns the
 *    exact on-disk names;
 *  - Windows-forbidden names (`<>:"\|?*`, control chars, trailing dot or
 *    space, reserved device names) rejected with EINVAL;
 *  - `rename` onto an existing file overwrites (POSIX `fs.rename`) or fails
 *    (EEXIST), V10;
 *  - mtime: exact, requested mtime ignored (write time used), or 2 s
 *    granularity; `user.touchAll` resets every mtime (§12.4);
 *  - writes are not atomic: writeNew and processNote leave a truncated file
 *    if the process dies between their two interleaving points (§4);
 *  - vault events delivered asynchronously on the app's UI actor, dropped
 *    with `dropEventRate`, never delivered while the app is closed;
 *  - simulated editor: one buffer per open view, autosave 2 s after the
 *    last keystroke, `flushOpenViews` saves at once; desktop views reload a
 *    clean buffer when the disk changes, mobile views never do (stale
 *    buffer then overwrites the engine's write: the engineWrites case);
 *    `trashFile` closes the views without saving;
 *  - Obsidian's deleted-files setting: system trash, `.trash/`, or
 *    permanent delete.
 *
 * Ledger (I1): every completed write is recorded; a user action retires the
 * content it supersedes. When the engine destroys content that was written
 * after the engine last looked at that path (exists/stat/read), the content
 * is excused as §0 loss source n°3 (the residual check-then-act window);
 * content the engine never looked at is not excused, so a blind overwrite
 * still fails I1.
 */

import type { EditorHost, LocalStat, VaultEvent, VaultFs } from "../../src/sync/types";
import type { BridgeGuard } from "./bridge";
import { sha256hex, type VersionLedger } from "./ledger";
import type { Rng } from "./rng";
import type { ActorRef, Sched } from "./scheduler";

export interface FakeVaultOptions {
	/** Default true (Linux). */
	caseSensitive?: boolean;
	/** Reject names Windows cannot store. Default false. */
	windowsNames?: boolean;
	/** Default "exact". */
	mtime?: "exact" | "ignore-requested" | "coarse-2s";
	/** `rename` onto an existing file: true overwrites (POSIX), false throws EEXIST. Default true. */
	renameOverwrites?: boolean;
	/** Obsidian "Deleted files" setting used by trashFile and user deletes. Default "system". */
	trashMode?: "system" | "local" | "permanent";
	/** VaultFs.trash: a system trash exists (else `.trash/`). Default true. */
	systemTrash?: boolean;
	/** Mobile: open views never reload from disk; adapter writes fire no events. Default false. */
	mobile?: boolean;
	/** Probability that a vault event is lost. Default 0. */
	dropEventRate?: number;
	/** Editor autosave delay, ms. Default 2000. */
	autosaveMs?: number;
	/** `readRange` works (ObsidianVaultFs "range"/"stream"); false throws ENOTSUP like its "none" mode. Default true. */
	readRange?: boolean;
	/** `append` works (appendBinary, Obsidian 1.12.3+); false throws ENOTSUP. Default true. */
	appendBinary?: boolean;
}

export interface VaultActors {
	/** Actor of the engine calls (the device's app process). */
	engine: () => ActorRef;
	/** Actor of the app's UI loop (events, autosave), or null while the app is closed. */
	ui: () => ActorRef | null;
}

interface FileNode {
	kind: "file";
	bytes: Uint8Array;
	mtime: number;
	/** Global write sequence number of the content. */
	seq: number;
	/** Ledger record of the content (absent for a torn write). */
	rec?: number;
}

interface FolderNode {
	kind: "folder";
	mtime: number;
}

type Node = FileNode | FolderNode;

interface View {
	path: string;
	data: string;
	dirty: boolean;
}

/** A Node-style fs error (`code` like ENOENT, EEXIST, EINVAL). */
export class FsError extends Error {
	constructor(
		readonly code: string,
		path: string,
	) {
		super(`${code}: ${path}`);
		this.name = "FsError";
	}
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const join = (dir: string, name: string) => (dir === "" ? name : `${dir}/${name}`);
const fold = (p: string) => p.toLowerCase();
// eslint-disable-next-line no-control-regex -- Windows forbids control characters in names.
const WIN_BAD = /[<>:"\\|?*\u0000-\u001f]/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Whether Windows can store this name. */
function windowsSafeName(name: string): boolean {
	return !WIN_BAD.test(name) && !/[. ]$/.test(name) && !WIN_RESERVED.test(name);
}

export class FakeVault implements VaultFs, EditorHost {
	readonly opts: Required<FakeVaultOptions>;
	/** Counters of engine-side calls, for I3 and budgets. */
	readonly stats = { writes: 0, reads: [] as string[], droppedEvents: 0 };
	/** Contents moved to the OS trash (by VaultFs.trash or trashFile in "system" mode). */
	readonly systemTrashBin: { path: string; bytes: Uint8Array; rec?: number }[] = [];
	private nodes = new Map<string, Node>();
	private foldIndex = new Map<string, string>();
	private views: View[] = [];
	private keystrokes = new Map<string, number>();
	private listeners = new Set<(e: VaultEvent) => void>();
	/** Mobile: every engine payload is checked against the bridge limits (set by SimDevice). */
	bridge: BridgeGuard | null = null;
	/** Folded path → write seq at the engine's last look (exists/stat/read). */
	private checked = new Map<string, number>();
	private seq = 0;

	constructor(
		readonly name: string,
		private readonly sched: Sched,
		private readonly rng: Rng,
		/** Device time (FakeClock.now). */
		private readonly now: () => number,
		private readonly actors: VaultActors,
		private readonly ledger?: VersionLedger,
		opts: FakeVaultOptions = {},
	) {
		this.opts = {
			caseSensitive: opts.caseSensitive ?? true,
			windowsNames: opts.windowsNames ?? false,
			mtime: opts.mtime ?? "exact",
			renameOverwrites: opts.renameOverwrites ?? true,
			trashMode: opts.trashMode ?? "system",
			systemTrash: opts.systemTrash ?? true,
			mobile: opts.mobile ?? false,
			dropEventRate: opts.dropEventRate ?? 0,
			autosaveMs: opts.autosaveMs ?? 2000,
			readRange: opts.readRange ?? true,
			appendBinary: opts.appendBinary ?? true,
		};
	}

	// ================================================================ VaultFs (engine)

	async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
		await this.point("fs:list");
		const exact = this.resolve(dir);
		if (exact === undefined || this.nodeKind(exact) !== "folder") throw new FsError("ENOENT", dir);
		const files: string[] = [];
		const folders: string[] = [];
		for (const [p, n] of this.nodes) {
			if (dirname(p) !== exact) continue;
			(n.kind === "file" ? files : folders).push(basename(p));
		}
		return { files: files.sort(), folders: folders.sort() };
	}

	async stat(path: string): Promise<LocalStat | null> {
		await this.point("fs:stat");
		this.look(path);
		const exact = this.resolve(path);
		if (exact === undefined || exact === "") return null;
		const n = this.nodes.get(exact) as Node;
		return { kind: n.kind, mtime: n.mtime, size: n.kind === "file" ? n.bytes.byteLength : 0 };
	}

	async read(path: string): Promise<Uint8Array> {
		await this.point("fs:read");
		this.stats.reads.push(path);
		this.look(path);
		const bytes = this.fileAt(path).bytes;
		this.bridge?.check("fs:read", path, bytes.byteLength, bytes.byteLength);
		return bytes.slice();
	}

	async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
		await this.point("fs:readRange");
		if (!this.opts.readRange) throw new FsError("ENOTSUP", path);
		this.stats.reads.push(path);
		this.look(path);
		const bytes = this.fileAt(path).bytes;
		const out = bytes.slice(offset, offset + length);
		this.bridge?.checkChunk("fs:readRange", path, out.byteLength);
		return out;
	}

	/** Not atomic either: a crash between its two points leaves half the chunk appended. */
	async append(path: string, bytes: Uint8Array, mtime?: number): Promise<void> {
		await this.point("fs:append");
		if (!this.opts.appendBinary) throw new FsError("ENOTSUP", path);
		this.stats.writes++;
		const exact = this.resolve(path);
		const prev = this.fileAt(path).bytes;
		if (exact === undefined) throw new FsError("ENOENT", path);
		this.bridge?.checkChunk("fs:append", path, bytes.byteLength);
		const joined = (n: number) => {
			const out = new Uint8Array(prev.byteLength + n);
			out.set(prev);
			out.set(bytes.subarray(0, n), prev.byteLength);
			return out;
		};
		if (bytes.byteLength > 1) {
			this.setFile(exact, joined(bytes.byteLength >> 1), mtime, "engine", true);
			await this.point("fs:append:rest");
		}
		this.setFile(exact, joined(bytes.byteLength), mtime, "engine");
		this.emitAdapter({ type: "modify", path: exact });
	}

	async writeNew(path: string, bytes: Uint8Array, mtime?: number): Promise<void> {
		await this.point("fs:writeNew");
		this.stats.writes++;
		const exact = this.creatable(path);
		const existed = this.nodes.has(exact);
		this.bridge?.check("fs:writeNew", path, bytes.byteLength, bytes.byteLength);
		const data = bytes.slice();
		if (data.byteLength > 1) {
			// Not atomic: a crash here leaves a truncated file.
			this.setFile(exact, data.slice(0, data.byteLength >> 1), mtime, "engine", true);
			await this.point("fs:writeNew:rest");
		}
		this.setFile(exact, data, mtime, "engine");
		this.emitAdapter({ type: existed ? "modify" : "create", path: exact });
	}

	async rename(from: string, to: string): Promise<void> {
		await this.point("fs:rename");
		this.stats.writes++;
		const src = this.resolve(from);
		if (src === undefined || src === "") throw new FsError("ENOENT", from);
		this.checkName(to);
		const dst = this.resolve(to);
		if (dst !== undefined && dst !== src) {
			const target = this.nodes.get(dst) as Node;
			const source = this.nodes.get(src) as Node;
			if (!this.opts.renameOverwrites || target.kind !== "file" || source.kind !== "file")
				throw new FsError("EEXIST", to);
			this.destroy(dst, "engine");
		}
		const newExact = this.creatable(to, src);
		this.moveTree(src, newExact);
		for (const e of this.renameEvents(src, newExact)) this.emitAdapter(e);
	}

	async exists(path: string, caseSensitive?: boolean): Promise<boolean> {
		await this.point("fs:exists");
		this.look(path);
		if (path === "") return true;
		return caseSensitive === true ? this.nodes.has(path) : this.resolve(path) !== undefined;
	}

	async mkdir(path: string): Promise<void> {
		await this.point("fs:mkdir");
		this.stats.writes++;
		this.mkdirp(path);
	}

	async remove(path: string): Promise<void> {
		await this.point("fs:remove");
		this.stats.writes++;
		const exact = this.resolve(path);
		if (exact === undefined || exact === "") throw new FsError("ENOENT", path);
		const n = this.nodes.get(exact) as Node;
		if (n.kind === "folder" && [...this.nodes.keys()].some((p) => dirname(p) === exact))
			throw new FsError("ENOTEMPTY", path);
		this.destroy(exact, "engine");
		this.emitAdapter({ type: "delete", path: exact });
	}

	/** Non-recursive: ENOTEMPTY when the folder holds anything (§2 "Dossiers vides"). */
	async rmdir(path: string): Promise<void> {
		await this.point("fs:rmdir");
		this.stats.writes++;
		const exact = this.resolve(path);
		if (exact === undefined || exact === "") throw new FsError("ENOENT", path);
		if (this.nodes.get(exact)?.kind !== "folder") throw new FsError("ENOTDIR", path);
		if ([...this.nodes.keys()].some((p) => dirname(p) === exact)) throw new FsError("ENOTEMPTY", path);
		this.removeNode(exact);
		this.emitAdapter({ type: "delete", path: exact });
	}

	async trash(path: string): Promise<void> {
		await this.point("fs:trash");
		this.stats.writes++;
		const exact = this.resolve(path);
		if (exact === undefined || exact === "") throw new FsError("ENOENT", path);
		this.trashNode(exact, this.opts.systemTrash ? "system" : "local");
		this.emitAdapter({ type: "delete", path: exact });
	}

	async probeCaseSensitive(): Promise<boolean> {
		if (!(await this.exists(".obsidx"))) await this.mkdir(".obsidx");
		if (await this.exists(".obsidx/case-probe", true)) await this.remove(".obsidx/case-probe");
		await this.writeNew(".obsidx/case-probe", new Uint8Array(0));
		const insensitive = await this.exists(".obsidx/CASE-PROBE");
		await this.remove(".obsidx/case-probe");
		return !insensitive;
	}

	// ================================================================ EditorHost (engine)

	isIndexed(path: string): boolean {
		const exact = this.resolve(path);
		return exact !== undefined && this.nodeKind(exact) === "file" && indexable(exact);
	}

	async flushOpenViews(path: string): Promise<void> {
		await this.point("host:flush");
		for (const v of this.viewsOn(path)) if (v.dirty) this.saveView(v);
	}

	openViewData(path: string): string[] {
		return this.viewsOn(path).map((v) => v.data);
	}

	lastKeystroke(path: string): number | undefined {
		return this.keystrokes.get(this.k(path));
	}

	async readNote(path: string): Promise<string> {
		await this.point("host:readNote");
		this.stats.reads.push(path);
		this.look(path);
		const bytes = this.fileAt(path).bytes;
		this.bridge?.check("host:readNote", path, bytes.byteLength, bytes.byteLength);
		return dec.decode(bytes);
	}

	async processNote(path: string, expected: string, next: string, mtime?: number): Promise<"written" | "aborted"> {
		await this.point("host:process");
		this.look(path);
		const node = this.fileAt(path);
		const exact = this.resolve(path) as string;
		if (dec.decode(node.bytes) !== expected) return "aborted";
		this.stats.writes++;
		const data = enc.encode(next);
		this.bridge?.check("host:process", path, data.byteLength, data.byteLength);
		if (data.byteLength > 1) {
			// In place, not crash-atomic (§2 2a, §4).
			this.setFile(exact, data.slice(0, data.byteLength >> 1), mtime, "engine", true);
			await this.point("host:process:rest");
		}
		this.setFile(exact, data, mtime, "engine");
		this.reloadViews(exact);
		this.emit({ type: "modify", path: exact });
		return "written";
	}

	async renameIndexed(from: string, to: string): Promise<void> {
		await this.point("host:rename");
		this.stats.writes++;
		this.vaultRename(from, to);
	}

	async trashFile(path: string): Promise<void> {
		await this.point("host:trashFile");
		this.stats.writes++;
		const exact = this.resolve(path);
		if (exact === undefined || exact === "") throw new FsError("ENOENT", path);
		this.views = this.views.filter((v) => this.k(v.path) !== this.k(exact));
		this.trashNode(exact, this.opts.trashMode, "engine");
		this.emit({ type: "delete", path: exact });
	}

	onVaultEvent(listener: (event: VaultEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	// ================================================================ user actors

	/** Actions of a user (or another program) on this device, as `actor`. */
	user(actor: ActorRef): VaultUser {
		return new VaultUser(this, actor);
	}

	/** @internal */
	async userPoint(actor: ActorRef, label: string): Promise<void> {
		await this.sched.point(actor, label);
	}

	/** @internal Typing in the editor (opens a view if needed); autosave follows. */
	userEdit(path: string, text: string): void {
		const ui = this.requireUi("edit");
		const view = this.viewsOn(path)[0] ?? this.userOpen(path);
		view.data = text;
		view.dirty = true;
		const at = this.now();
		this.keystrokes.set(this.k(view.path), at);
		const v = view;
		this.sched
			.sleep(ui, this.opts.autosaveMs)
			.then(() => {
				if (this.views.includes(v) && v.dirty && (this.keystrokes.get(this.k(v.path)) ?? 0) <= at)
					this.saveView(v);
			})
			.catch((e: unknown) => {
				this.sched.reportBackground(ui, e);
			});
	}

	/** @internal */
	userOpen(path: string): View {
		this.requireUi("open");
		const exact = this.resolve(path);
		const data =
			exact !== undefined && this.nodeKind(exact) === "file"
				? dec.decode((this.nodes.get(exact) as FileNode).bytes)
				: "";
		const view: View = { path: exact ?? path, data, dirty: false };
		this.views.push(view);
		return view;
	}

	/** @internal Closing a view saves it first. */
	userClose(path: string): void {
		for (const v of this.viewsOn(path)) if (v.dirty) this.saveView(v);
		this.views = this.views.filter((v) => this.k(v.path) !== this.k(path));
	}

	/** @internal */
	userSave(path: string): void {
		for (const v of this.viewsOn(path)) if (v.dirty) this.saveView(v);
	}

	/** @internal Another program writes the file (no event on mobile or while the app is closed). */
	userWrite(path: string, bytes: Uint8Array, mtime?: number): void {
		const exact = this.creatable(path, undefined, true);
		const existed = this.nodes.has(exact);
		this.setFile(exact, bytes.slice(), mtime, "user");
		this.reloadViews(exact);
		this.emitAdapter({ type: existed ? "modify" : "create", path: exact });
	}

	/** @internal `vault.create` from Obsidian. */
	userCreate(path: string, text: string): void {
		this.requireUi("create");
		if (this.resolve(path) !== undefined) throw new FsError("EEXIST", path);
		const exact = this.creatable(path, undefined, true);
		this.setFile(exact, enc.encode(text), undefined, "user");
		this.emit({ type: "create", path: exact });
	}

	/** @internal "New folder" from Obsidian. */
	userMkdir(path: string): void {
		this.requireUi("mkdir");
		if (this.resolve(path) !== undefined) throw new FsError("EEXIST", path);
		this.mkdirp(path);
	}

	/** @internal Delete from Obsidian (follows the deleted-files setting). */
	userDelete(path: string): void {
		const exact = this.resolve(path);
		if (exact === undefined || exact === "") throw new FsError("ENOENT", path);
		this.views = this.views.filter((v) => this.k(v.path) !== this.k(exact));
		this.trashNode(exact, this.opts.trashMode, "user");
		this.emit({ type: "delete", path: exact });
	}

	/** @internal Rename from Obsidian (views follow). */
	userRename(from: string, to: string): void {
		this.vaultRename(from, to);
	}

	/**
	 * The app goes away: a clean quit saves the open buffers first, a crash
	 * loses them (unsaved keystrokes never counted for I1).
	 */
	appClosed(saveViews: boolean): void {
		if (saveViews) for (const v of this.views) if (v.dirty) this.saveView(v);
		this.views = [];
	}

	/** @internal Every file's mtime set to `mtime` (default: now), e.g. after a restore or copy. */
	userTouchAll(mtime?: number): void {
		const t = mtime ?? this.now();
		for (const n of this.nodes.values()) n.mtime = t;
	}

	// ================================================================ inspection (no interleaving)

	/** Exact path → sha256 of every file on disk (dot folders, .trash and temporaries included). */
	/** Exact paths of every folder on disk (the vault root excluded). */
	folders(): string[] {
		return [...this.nodes].filter(([, n]) => n.kind === "folder").map(([p]) => p);
	}

	files(): Map<string, string> {
		const out = new Map<string, string>();
		for (const [p, n] of this.nodes) if (n.kind === "file") out.set(p, sha256hex(n.bytes));
		return out;
	}

	/** sha256 of everything recoverable on this device: disk (incl. .trash/, displaced) and OS trash. */
	recoverableShas(): Set<string> {
		const out = new Set(this.files().values());
		for (const t of this.systemTrashBin) out.add(sha256hex(t.bytes));
		return out;
	}

	text(path: string): string | undefined {
		const exact = this.resolve(path);
		if (exact === undefined || this.nodeKind(exact) !== "file") return undefined;
		return dec.decode((this.nodes.get(exact) as FileNode).bytes);
	}

	/** Size in bytes of the file at `path`, or undefined. */
	sizeOf(path: string): number | undefined {
		const exact = this.resolve(path);
		return exact === undefined || this.nodeKind(exact) !== "file"
			? undefined
			: (this.nodes.get(exact) as FileNode).bytes.byteLength;
	}

	mtimeOf(path: string): number | undefined {
		const exact = this.resolve(path);
		return exact === undefined || exact === "" ? undefined : (this.nodes.get(exact) as Node).mtime;
	}

	/** Exact on-disk path for a lookup path (case-insensitive disks), or undefined. */
	diskPath(path: string): string | undefined {
		return this.resolve(path);
	}

	/** Copy of the disk content into `other` (vault copied to another folder, §6). */
	copyDiskTo(other: FakeVault): void {
		for (const [p, n] of [...this.nodes].sort(([a], [b]) => a.length - b.length)) {
			if (n.kind === "folder") other.mkdirp(p);
			else other.setFile(p, n.bytes.slice(), n.mtime, "user");
		}
	}

	/** @internal Seeds a file directly (fixtures): parents created, user origin, no event. */
	seed(path: string, content: string | Uint8Array, mtime?: number): void {
		const exact = this.creatable(path, undefined, true);
		this.setFile(exact, typeof content === "string" ? enc.encode(content) : content.slice(), mtime, "user");
	}

	// ================================================================ internals

	private async point(label: string): Promise<void> {
		await this.sched.point(this.actors.engine(), `${this.name}:${label}`);
	}

	private requireUi(what: string): ActorRef {
		const ui = this.actors.ui();
		if (!ui || !this.sched.isAlive(ui)) throw new Error(`${this.name}: cannot ${what} while the app is closed`);
		return ui;
	}

	/** Identity key of a path for views, keystrokes and checks: folded on case-insensitive disks. */
	private k(path: string): string {
		return this.opts.caseSensitive ? path : fold(path);
	}

	private resolve(path: string): string | undefined {
		if (path === "") return "";
		if (this.opts.caseSensitive) return this.nodes.has(path) ? path : undefined;
		return this.foldIndex.get(fold(path));
	}

	private nodeKind(exact: string): "file" | "folder" | undefined {
		return exact === "" ? "folder" : this.nodes.get(exact)?.kind;
	}

	private fileAt(path: string): FileNode {
		const exact = this.resolve(path);
		const n = exact === undefined ? undefined : this.nodes.get(exact);
		if (n?.kind !== "file") throw new FsError("ENOENT", path);
		return n;
	}

	private look(path: string): void {
		const exact = this.resolve(path);
		const n = exact === undefined ? undefined : this.nodes.get(exact);
		this.checked.set(this.k(path), n?.kind === "file" ? n.seq : this.seq);
	}

	private checkName(path: string): void {
		if (!this.opts.windowsNames) return;
		for (const seg of path.split("/")) if (!windowsSafeName(seg)) throw new FsError("EINVAL", path);
	}

	/**
	 * Exact path at which `path` would be created: the parent must exist
	 * (keeps its on-disk case), the last segment is taken as given. An
	 * existing entry (other than `self`) is returned as is (overwrite).
	 */
	private creatable(path: string, self?: string, mkParents = false): string {
		this.checkName(path);
		const existing = this.resolve(path);
		if (existing !== undefined && existing !== self && existing !== "") {
			if (this.nodeKind(existing) === "folder") throw new FsError("EISDIR", path);
			return existing;
		}
		if (mkParents) this.mkdirp(dirname(path));
		const parent = this.resolve(dirname(path));
		if (parent === undefined || this.nodeKind(parent) !== "folder") throw new FsError("ENOENT", path);
		return join(parent, basename(path));
	}

	private mkdirp(path: string): void {
		let cur = "";
		for (const seg of path.split("/").filter(Boolean)) {
			const want = join(cur, seg);
			this.checkName(want);
			const exact = this.resolve(want);
			if (exact === undefined) {
				this.addNode(want, { kind: "folder", mtime: this.now() });
				cur = want;
			} else if (this.nodeKind(exact) !== "folder") {
				throw new FsError("ENOTDIR", want);
			} else {
				cur = exact;
			}
		}
	}

	private addNode(exact: string, n: Node): void {
		this.nodes.set(exact, n);
		this.foldIndex.set(fold(exact), exact);
	}

	private removeNode(exact: string): void {
		this.nodes.delete(exact);
		if (this.foldIndex.get(fold(exact)) === exact) this.foldIndex.delete(fold(exact));
	}

	private mtimeFor(requested: number | undefined): number {
		const now = this.now();
		switch (this.opts.mtime) {
			case "exact":
				return requested ?? now;
			case "ignore-requested":
				return now;
			case "coarse-2s":
				return Math.floor((requested ?? now) / 2000) * 2000;
		}
	}

	/** Replaces or creates a file's content, keeping the ledger in step. */
	private setFile(
		exact: string,
		bytes: Uint8Array,
		mtime: number | undefined,
		origin: "user" | "engine",
		torn = false,
	): void {
		const prev = this.nodes.get(exact);
		if (prev?.kind === "file") this.supersede(exact, prev, origin);
		const node: FileNode = { kind: "file", bytes, mtime: this.mtimeFor(mtime), seq: ++this.seq };
		if (!torn) node.rec = this.ledger?.record(sha256hex(bytes), `${this.name}:${exact}`, this.sched.now);
		this.addNode(exact, node);
	}

	/** Bookkeeping when the content of `exact` is about to disappear from that location. */
	private supersede(exact: string, prev: FileNode, origin: "user" | "engine"): void {
		if (origin === "user") {
			this.ledger?.retire(prev.rec);
			return;
		}
		const lookedAt = this.checked.get(this.k(exact));
		if (lookedAt !== undefined && prev.seq > lookedAt)
			this.ledger?.excuse(prev.rec, `${this.name}:${exact} written after the engine's last check (§0 source 3)`);
	}

	private destroy(exact: string, origin: "user" | "engine"): void {
		const n = this.nodes.get(exact);
		if (n?.kind === "file") this.supersede(exact, n, origin);
		this.removeNode(exact);
	}

	private trashNode(
		exact: string,
		mode: "system" | "local" | "permanent",
		origin: "user" | "engine" = "engine",
	): void {
		const n = this.nodes.get(exact) as Node;
		if (mode === "permanent" || n.kind === "folder") {
			// Folders are only removed when empty here; their files go one by one.
			for (const p of [...this.nodes.keys()]
				.filter((p) => p.startsWith(`${exact}/`))
				.sort()
				.reverse())
				this.trashNode(p, mode, origin);
			if (mode === "permanent") this.destroy(exact, origin);
			else this.removeNode(exact);
			return;
		}
		if (origin === "user") this.ledger?.retire(n.rec);
		if (mode === "system") {
			this.systemTrashBin.push({ path: exact, bytes: n.bytes, ...(n.rec !== undefined ? { rec: n.rec } : {}) });
			this.removeNode(exact);
		} else {
			this.mkdirp(".trash");
			let target = join(".trash", basename(exact));
			for (let i = 1; this.resolve(target) !== undefined; i++) target = join(".trash", `${basename(exact)} ${i}`);
			this.moveTree(exact, target);
		}
	}

	private moveTree(from: string, to: string): void {
		// A folder cannot move into its own subtree (EINVAL on every platform).
		if (this.k(to).startsWith(`${this.k(from)}/`)) throw new FsError("EINVAL", to);
		const moved = [...this.nodes].filter(([p]) => p === from || p.startsWith(`${from}/`));
		for (const [p] of moved) this.removeNode(p);
		for (const [p, n] of moved) this.addNode(to + p.slice(from.length), n);
		for (const v of this.views)
			if (v.path === from || v.path.startsWith(`${from}/`)) v.path = to + v.path.slice(from.length);
	}

	/** `app.vault.rename`: fails on an existing target (except a case-only rename of the same file). */
	private vaultRename(from: string, to: string): void {
		const src = this.resolve(from);
		if (src === undefined || src === "") throw new FsError("ENOENT", from);
		const dst = this.resolve(to);
		if (dst !== undefined && dst !== src) throw new FsError("EEXIST", to);
		const newExact = this.creatable(to, src);
		const keyAt = this.keystrokes.get(this.k(src));
		this.moveTree(src, newExact);
		if (keyAt !== undefined) this.keystrokes.set(this.k(newExact), keyAt);
		for (const e of this.renameEvents(src, newExact)) this.emit(e);
	}

	/**
	 * Events of a rename already applied (`from` moved to `to`), as Obsidian fires them: the entry itself, then
	 * for a folder (`kind: "folder"`) every descendant, each with its own event.
	 */
	private renameEvents(from: string, to: string): VaultEvent[] {
		return [...this.nodes]
			.filter(([p]) => p === to || p.startsWith(`${to}/`))
			.sort(([a], [b]) => (a === to ? -1 : b === to ? 1 : a < b ? -1 : 1))
			.map(([p, n]) => ({
				type: "rename",
				path: p,
				oldPath: from + p.slice(to.length),
				...(n.kind === "folder" ? { kind: "folder" } : {}),
			}));
	}

	private viewsOn(path: string): View[] {
		return this.views.filter((v) => this.k(v.path) === this.k(path));
	}

	private saveView(v: View): void {
		const exact = this.creatable(v.path, undefined, true);
		const existed = this.nodes.has(exact);
		this.setFile(exact, enc.encode(v.data), undefined, "user");
		v.dirty = false;
		for (const o of this.viewsOn(exact)) if (o !== v && !o.dirty && !this.opts.mobile) o.data = v.data;
		this.emit({ type: existed ? "modify" : "create", path: exact });
	}

	/** Desktop views with a clean buffer follow the disk; mobile views never do. */
	private reloadViews(exact: string): void {
		if (this.opts.mobile) return;
		const n = this.nodes.get(exact);
		if (n?.kind !== "file") return;
		for (const v of this.viewsOn(exact)) if (!v.dirty) v.data = dec.decode(n.bytes);
	}

	/** Event from a DataAdapter change: only the desktop watcher sees it. */
	private emitAdapter(e: VaultEvent): void {
		if (!this.opts.mobile) this.emit(e);
	}

	/** Asynchronous delivery on the UI actor; dropped while closed or by `dropEventRate`. */
	private emit(e: VaultEvent): void {
		if (!indexable(e.path) && !(e.type === "rename" && indexable(e.oldPath))) return;
		const ui = this.actors.ui();
		if (!ui || !this.sched.isAlive(ui)) return;
		if (this.rng.chance(this.opts.dropEventRate, "drop-event")) {
			this.stats.droppedEvents++;
			return;
		}
		this.sched
			.point(ui, `${this.name}:event`)
			.then(() => {
				for (const l of [...this.listeners]) l(e);
			})
			.catch((err: unknown) => {
				this.sched.reportBackground(ui, err);
			});
	}
}

/** Obsidian indexes every file outside dot-folders. */
function indexable(path: string): boolean {
	return path.split("/").every((s) => !s.startsWith("."));
}

/** User actions on a device, each an interleaving point of the user actor. */
export class VaultUser {
	constructor(
		private readonly vault: FakeVault,
		private readonly actor: ActorRef,
	) {}

	/** Types `text` as the new buffer of `path` (opens a view if needed); autosave in 2 s. */
	async edit(path: string, text: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:edit:${path}`);
		this.vault.userEdit(path, text);
	}

	async open(path: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:open:${path}`);
		this.vault.userOpen(path);
	}

	async close(path: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:close:${path}`);
		this.vault.userClose(path);
	}

	/** Ctrl+S. */
	async save(path: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:save:${path}`);
		this.vault.userSave(path);
	}

	/** New note from Obsidian. */
	async create(path: string, text: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:create:${path}`);
		this.vault.userCreate(path, text);
	}

	/** Another program (or the user while the app is closed) writes the file. */
	async write(path: string, content: string | Uint8Array, mtime?: number): Promise<void> {
		await this.vault.userPoint(this.actor, `user:write:${path}`);
		this.vault.userWrite(path, typeof content === "string" ? enc.encode(content) : content, mtime);
	}

	/** New empty folder. */
	async mkdir(path: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:mkdir:${path}`);
		this.vault.userMkdir(path);
	}

	async delete(path: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:delete:${path}`);
		this.vault.userDelete(path);
	}

	async rename(from: string, to: string): Promise<void> {
		await this.vault.userPoint(this.actor, `user:rename:${from}`);
		this.vault.userRename(from, to);
	}

	async touchAll(mtime?: number): Promise<void> {
		await this.vault.userPoint(this.actor, "user:touchAll");
		this.vault.userTouchAll(mtime);
	}
}
