/**
 * Plugin end to end (integration plan §5): the real ObsidxPlugin (src/plugin/main.ts) on the obsidian mock,
 * with real engine cycles against one shared FakeInternxt, each simulated device having its own vault, its own
 * fake IndexedDB and its own client. Timers and Date are faked (fake IndexedDB runs on setImmediate, left real).
 */
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnauthorizedError } from "../src/internxt/api";
import { InternxtClient } from "../src/internxt/client";
import { InternxtHttpError } from "../src/internxt/http";
import type {
	ByteSink,
	ByteSource,
	FileMeta,
	FolderMeta,
	Page,
	Session,
	SyncQuery,
	TrashItem,
} from "../src/internxt/types";
import ObsidxPlugin from "../src/plugin/main";
import {
	ConfirmModal,
	LinkModal,
	type LinkModalDeps,
	type LoginRequest,
	type LoginResult,
	MassDeleteModal,
	ReportModal,
} from "../src/plugin/ui/modals";
import type { ObsidxSettingTab, SettingsHost } from "../src/plugin/ui/settings-tab";
import { VersionsModal } from "../src/plugin/ui/versions-modal";
import type { VersionsHost } from "../src/plugin/versions";
import type { MassDeletePause } from "../src/sync/types";
import {
	App,
	type FakeEl,
	localFetch,
	type MarkdownView,
	mockState,
	Notice,
	Platform,
	Setting,
	TFile,
} from "./mocks/obsidian";
import { BridgeGuard } from "./sim/bridge";
import { FakeInternxt, type RemoteConnection } from "./sim/fake-internxt";
import { sha256hex } from "./sim/ledger";
import { IdGen, pseudoRandomBytes, Rng } from "./sim/rng";
import type { ActorRef, Sched } from "./sim/scheduler";

const T0 = Date.UTC(2026, 9, 1, 8, 0, 0);
const PASSWORD = "correct horse";
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ROOT = ["Obsidian", "Notes"];
const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const TOKEN = `${b64url({ alg: "HS256" })}.${b64url({ iat: T0 / 1000, exp: T0 / 1000 + 10 * 365 * 86400 })}.sig`;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** FakeInternxt scheduler on the (faked) wall clock: every interleaving point passes at once. */
class ClockSched implements Sched {
	readonly errors: unknown[] = [];
	get now(): number {
		return Date.now();
	}
	point(): Promise<void> {
		return Promise.resolve();
	}
	sleep(_actor: ActorRef, ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}
	isAlive(): boolean {
		return true;
	}
	setTxnOpen(): void {
		/* no transaction check here: the real IndexedDB code runs */
	}
	reportBackground(_actor: ActorRef, error: unknown): void {
		this.errors.push(error);
	}
}

/** InternxtClient whose login checks a fixed password and whose Drive calls go to FakeInternxt. */
class SimClient extends InternxtClient {
	logins = 0;
	private readonly subs = new Set<(s: Session | null) => void>();

	constructor(
		private readonly conn: RemoteConnection,
		private readonly account: Session,
	) {
		super(() => Promise.reject(new Error("no network in tests")));
	}

	override onSessionChange(cb: (s: Session | null) => void): () => void {
		this.subs.add(cb);
		return () => this.subs.delete(cb);
	}

	/** Set to make the next logins fail with this error. */
	loginError: Error | null = null;

	override login(email: string, password: string): Promise<void> {
		if (this.loginError !== null) return Promise.reject(this.loginError);
		if (password !== PASSWORD) return Promise.reject(new Error("bad password"));
		this.logins++;
		this.restore({ ...this.account, email });
		for (const cb of this.subs) cb({ ...this.account, email });
		return Promise.resolve();
	}

	override logout(): void {
		const had = this.isLoggedIn;
		super.logout();
		if (had) for (const cb of this.subs) cb(null);
	}

	/** Set to make the background refresh fail. */
	refreshError: Error | null = null;

	override refreshToken(): Promise<void> {
		return this.refreshError ? Promise.reject(this.refreshError) : Promise.resolve();
	}

	/** A refreshed token as the real client reports it: the listeners get the session. */
	emitRefresh(): void {
		const session = this.requireSession();
		for (const cb of this.subs) cb({ ...session });
	}

	private on<T>(fn: (c: RemoteConnection) => Promise<T>): Promise<T> {
		this.requireSession();
		return fn(this.conn);
	}

	override lastServerDate(): string | null {
		return this.conn.lastServerDate();
	}
	override list(u: string): Promise<{ files: FileMeta[]; folders: FolderMeta[]; dropped: number }> {
		return this.on(async (c) => ({ dropped: 0, ...(await c.list(u)) }));
	}
	override getFile(u: string): Promise<FileMeta> {
		return this.on((c) => c.getFile(u));
	}
	override getFolder(u: string): Promise<FolderMeta> {
		return this.on((c) => c.getFolder(u));
	}
	override createFolder(p: string, n: string): Promise<FolderMeta> {
		return this.on((c) => c.createFolder(p, n));
	}
	override uploadNew(
		f: string,
		n: string,
		b: Uint8Array | ByteSource,
		m: Date,
		retry?: (create: () => Promise<FileMeta>) => Promise<FileMeta>,
	): Promise<FileMeta> {
		return this.on((c) => c.uploadNew(f, n, b, m, retry));
	}
	override download(f: Pick<FileMeta, "fileId" | "size">): Promise<Uint8Array> {
		return this.on((c) => c.download(f));
	}
	override downloadTo(f: Pick<FileMeta, "fileId" | "size">, sink: ByteSink): Promise<void> {
		return this.on((c) => c.downloadTo(f, sink));
	}
	override probeRangedDownload(fileId: string): Promise<{ ranged: boolean; etag: boolean }> {
		return this.on((c) => c.probeRangedDownload(fileId));
	}
	override renameFile(u: string, n: string): Promise<void> {
		return this.on((c) => c.renameFile(u, n));
	}
	override moveFile(u: string, d: string, n?: string): Promise<void> {
		return this.on((c) => c.moveFile(u, d, n));
	}
	override trash(items: TrashItem[]): Promise<void> {
		return this.on((c) => c.trash(items));
	}
	override filesDelta(q: SyncQuery): Promise<Page<FileMeta>> {
		return this.on((c) => c.filesDelta(q));
	}
	override foldersDelta(q: SyncQuery): Promise<Page<FolderMeta>> {
		return this.on((c) => c.foldersDelta(q));
	}
}

/** One simulated device: its app (vault, workspace, secret and local storage), database and connection. */
class Device {
	readonly app = new App("Notes");
	readonly idb = new IDBFactory();
	readonly conn: RemoteConnection;
	plugin: TestPlugin;
	client!: SimClient;

	constructor(
		readonly name: string,
		readonly world: World,
	) {
		const actor = world.sched.actor(name);
		this.conn = world.server.connect(name, () => actor);
		this.plugin = new TestPlugin(this);
	}

	/** Applied to every new client (restart). */
	refreshError: Error | null = null;

	newClient(): SimClient {
		this.client = new SimClient(this.conn, this.world.session);
		this.client.refreshError = this.refreshError;
		return this.client;
	}

	seed(files: Record<string, string>): void {
		for (const [p, text] of Object.entries(files)) this.app.vault.adapter.seed(p, text, Date.now() - 60_000);
		this.app.vault.load();
	}

	async start(): Promise<void> {
		await this.plugin.onload();
		this.app.workspace.setLayoutReady();
		await quiesce(this.plugin);
	}

	/** Unloads the plugin and loads a new instance on the same app, data.json and stores. */
	async restart(): Promise<void> {
		const data = this.plugin.data;
		this.plugin.onunload();
		this.plugin.unload();
		await quiesce(this.plugin);
		this.plugin = new TestPlugin(this);
		this.plugin.data = data;
		await this.plugin.onload();
		await quiesce(this.plugin);
	}

	async login(rememberMe = true): Promise<void> {
		const { outcome, detail } = await this.plugin.login({
			email: "me@example.com",
			password: PASSWORD,
			tfa: "",
			rememberMe,
		});
		if (outcome !== "ok") throw new Error(`login: ${outcome} ${detail ?? ""}`);
		await vi.advanceTimersByTimeAsync(0);
		await quiesce(this.plugin);
	}

	async link(): Promise<void> {
		if (!(await this.plugin.link(ROOT))) throw new Error("link failed");
		await vi.advanceTimersByTimeAsync(0);
		await quiesce(this.plugin);
	}

	/** Runs one manual cycle to its end (and whatever reruns it queued). */
	async sync(): Promise<void> {
		const before = cycles(this.plugin);
		this.plugin.controller.requestCycle("manual");
		await vi.advanceTimersByTimeAsync(0);
		await until(() => cycles(this.plugin) > before, `${this.name} cycle`);
		await quiesce(this.plugin);
	}

	text(path: string): string {
		return this.app.vault.adapter.text(path);
	}

	file(path: string): TFile {
		const f = this.app.vault.getFileByPath(path);
		if (!(f instanceof TFile)) throw new Error(`${this.name}: no ${path}`);
		return f;
	}

	command(id: string): () => unknown {
		const c = this.plugin.commands.find((x) => x.id === id);
		if (!c?.callback) throw new Error(`no command ${id}`);
		return c.callback;
	}

	statusText(): string {
		return (this.plugin.statusBarItems[0] as FakeEl).text;
	}

	statusBarItems(): FakeEl[] {
		return this.plugin.statusBarItems;
	}
}

class TestPlugin extends ObsidxPlugin {
	declare data: unknown;
	declare commands: { id: string; callback?: () => unknown; checkCallback?: (checking: boolean) => unknown }[];
	declare statusBarItems: FakeEl[];
	declare settingTabs: unknown[];
	declare ribbonIcons: FakeEl[];
	declare unload: () => void;

	constructor(private readonly dev: Device) {
		super(dev.app as never, { id: "obsidx", name: "Internxt Drive Sync", version: "0.0.1" } as never);
	}

	protected override createClient(): InternxtClient {
		return this.dev.newClient();
	}

	protected override indexedDb(): IDBFactory {
		return this.dev.idb;
	}

	override login(r: LoginRequest): Promise<LoginResult> {
		return super.login(r);
	}

	override setRememberMe(value: boolean): Promise<void> {
		return super.setRememberMe(value);
	}
}

interface World {
	sched: ClockSched & { actor(name: string): ActorRef };
	server: FakeInternxt;
	session: Session;
}

function makeWorld(): World {
	let epoch = 0;
	const sched = Object.assign(new ClockSched(), { actor: (name: string): ActorRef => ({ name, epoch: ++epoch }) });
	const server = new FakeInternxt(sched, new Rng(1), new IdGen(7), undefined, { maxLagMs: 0, instanceSkewMs: 0 });
	const session: Session = {
		token: TOKEN,
		email: "me@example.com",
		userId: "user-1",
		bridgeUser: "bridge-1",
		bucket: server.bucket,
		rootFolderUuid: server.accountRoot,
		mnemonic: MNEMONIC,
	};
	return { sched, server, session };
}

const tick = (): Promise<void> =>
	new Promise((resolve) => {
		setImmediate(resolve);
	});

async function until(cond: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 20_000; i++) {
		if (cond()) return;
		// Zero-delay timers (a manual request) are due now.
		if (i % 50 === 49) await vi.advanceTimersByTimeAsync(0);
		await tick();
	}
	throw new Error(`timed out waiting for ${what}`);
}

const lastNotice = (): string | undefined => Notice.messages[Notice.messages.length - 1];

function cycles(p: ObsidxPlugin): number {
	return p.syncLog.lines().filter((l) => l.includes(" cycle: ")).length;
}

/** Lets running work finish: no new cycle and not syncing for a while. */
async function quiesce(p: ObsidxPlugin): Promise<void> {
	for (let round = 0; round < 50; round++) {
		const n = cycles(p);
		for (let i = 0; i < 100; i++) await tick();
		if (cycles(p) === n && p.controller.status().state !== "syncing") return;
	}
	throw new Error("plugin never went quiet");
}

/** Advances the faked clock (timers fire), then lets every device settle. */
async function wait(ms: number, ...devices: Device[]): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	for (const d of devices) await quiesce(d.plugin);
}

function remoteRoot(w: World): string {
	const f = w.server.allFolders().find((x) => x.plainName === "Notes" && x.status === "EXISTS");
	if (!f) throw new Error("no remote root");
	return f.uuid;
}

function remoteText(w: World, path: string): string | undefined {
	const f = w.server.tree(remoteRoot(w)).get(path);
	const bytes = f?.fileId ? w.server.blob(f.fileId) : undefined;
	return bytes && new TextDecoder().decode(bytes);
}

/** Every string a device showed or stored outside secret storage. */
function exposed(d: Device): string {
	return [JSON.stringify(d.plugin.data), ...Notice.messages, ...d.plugin.syncLog.lines(), d.statusText()].join("\n");
}

let world: World;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	vi.setSystemTime(T0);
	const win = Object.assign(new EventTarget(), {
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		clearTimeout: (id: number) => {
			clearTimeout(id);
		},
	});
	vi.stubGlobal("window", win);
	vi.stubGlobal("activeDocument", Object.assign(new EventTarget(), { visibilityState: "visible" }));
	Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
	Notice.messages.length = 0;
	Notice.all.length = 0;
	world = makeWorld();
});

afterEach(() => {
	mockState.apiVersion = "1.13.1";
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** A logged-in, linked device A with `files`, after its first sync. */
async function deviceA(files: Record<string, string> = { "a.md": "alpha\n" }): Promise<Device> {
	const a = new Device("A", world);
	a.seed(files);
	await a.start();
	await a.login();
	await a.link();
	return a;
}

async function deviceB(files: Record<string, string> = {}): Promise<Device> {
	const b = new Device("B", world);
	b.seed(files);
	await b.start();
	await b.login();
	await b.link();
	return b;
}

describe("plugin end to end", () => {
	it("fresh link uploads the vault; a second device joins and downloads it", async () => {
		const a = await deviceA({ "a.md": "alpha\n", "sub/b.md": "beta\n" });
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		expect(remoteText(world, "sub/b.md")).toBe("beta\n");
		expect(world.server.tree(remoteRoot(world)).has(".obsidx/vault.json")).toBe(true);
		expect(a.statusText()).toContain("up to date");

		const b = await deviceB({ "mine.md": "from B\n" });
		expect(b.text("a.md")).toBe("alpha\n");
		expect(b.text("sub/b.md")).toBe("beta\n");
		expect(b.app.vault.getFileByPath("a.md")).not.toBeNull();
		expect(remoteText(world, "mine.md")).toBe("from B\n");
		await a.sync();
		expect(a.text("mine.md")).toBe("from B\n");
		expect(world.server.forbidden).toEqual([]);
	});

	it("an edit syncs once the debounce after the last change elapses", async () => {
		const a = await deviceA();
		const n = cycles(a.plugin);
		const view: MarkdownView = a.app.workspace.openText(a.file("a.md"));
		a.app.workspace.type(view, "alpha edited\n");
		await view.save();
		await wait(20_000, a);
		a.app.workspace.type(view, "alpha edited twice\n");
		await view.save();
		await wait(29_000, a);
		expect(cycles(a.plugin)).toBe(n);
		await wait(2_000, a);
		expect(cycles(a.plugin)).toBeGreaterThan(n);
		expect(remoteText(world, "a.md")).toBe("alpha edited twice\n");
	});

	it("merges a note edited on two devices", async () => {
		const a = await deviceA({ "n.md": "one\ntwo\nthree\n" });
		const b = await deviceB();
		expect(b.text("n.md")).toBe("one\ntwo\nthree\n");
		await a.app.vault.modify(a.file("n.md"), "ONE\ntwo\nthree\n");
		await b.app.vault.modify(b.file("n.md"), "one\ntwo\nTHREE\n");
		await wait(6_000, a, b);
		for (let i = 0; i < 4; i++) {
			await a.sync();
			await b.sync();
			await wait(61_000, a, b);
		}
		expect(a.text("n.md")).toBe("ONE\ntwo\nTHREE\n");
		expect(b.text("n.md")).toBe("ONE\ntwo\nTHREE\n");
		expect(a.app.vault.getFiles().filter((f) => f.path.includes("conflit"))).toEqual([]);
		// One device merged: one Notice naming the note, and a log line.
		expect(Notice.messages.filter((m) => m.includes("merged changes from another device"))).toEqual([
			"Internxt Drive Sync: merged changes from another device into n.md.",
		]);
		const logged = [...a.plugin.syncLog.lines(), ...b.plugin.syncLog.lines()];
		expect(logged.filter((l) => l.includes("merged with changes from another device: n.md"))).toHaveLength(1);
	});

	it("merging several notes in one cycle shows one aggregated Notice", async () => {
		const a = await deviceA({ "m.md": "one\ntwo\nthree\n", "n.md": "one\ntwo\nthree\n" });
		const b = await deviceB();
		for (const p of ["m.md", "n.md"]) {
			await a.app.vault.modify(a.file(p), "ONE\ntwo\nthree\n");
			await b.app.vault.modify(b.file(p), "one\ntwo\nTHREE\n");
		}
		await wait(6_000, a, b);
		for (let i = 0; i < 4; i++) {
			await a.sync();
			await b.sync();
			await wait(61_000, a, b);
		}
		for (const p of ["m.md", "n.md"]) expect(b.text(p)).toBe("ONE\ntwo\nTHREE\n");
		const merged = Notice.messages.filter((m) => m.includes("merged"));
		expect(merged).toEqual([
			"Internxt Drive Sync: 2 notes merged with changes from another device. See the sync log.",
		]);
	});

	it('previous versions: command and file menu open the modal, whose host lists, previews and restores (§2 "Versions précédentes")', async () => {
		const a = await deviceA({ "n.md": "one\n" });
		await a.app.vault.modify(a.file("n.md"), "two\n");
		await wait(6_000, a);
		await a.sync();
		await wait(61_000, a);
		await a.sync();
		const opened: VersionsModal[] = [];
		vi.spyOn(VersionsModal.prototype, "onOpen").mockImplementation(function (this: VersionsModal) {
			opened.push(this);
		});
		const cmd = a.plugin.commands.find((c) => c.id === "previous-versions");
		expect(cmd?.checkCallback?.(true)).toBe(false);
		a.app.workspace.activeFile = a.file("n.md");
		expect(cmd?.checkCallback?.(true)).toBe(true);
		expect(opened).toHaveLength(0);
		cmd?.checkCallback?.(false);
		expect(opened).toHaveLength(1);

		// File menu: an entry for files only.
		const items: { title: string; click: () => unknown }[] = [];
		const menu = {
			addItem(cb: (item: unknown) => unknown) {
				const item = {
					title: "",
					click: (): unknown => undefined,
					setTitle(title: string) {
						this.title = title;
						return this;
					},
					setIcon() {
						return this;
					},
					onClick(fn: () => unknown) {
						this.click = fn;
						return this;
					},
				};
				cb(item);
				items.push(item);
				return menu;
			},
		};
		a.app.workspace.trigger("file-menu", menu, { path: "folder" });
		expect(items).toEqual([]);
		a.app.workspace.trigger("file-menu", menu, a.file("n.md"));
		expect(items.map((i) => i.title)).toEqual(["Previous versions (Internxt Drive Sync)"]);
		items[0]?.click();
		expect(opened).toHaveLength(2);

		const host = (opened[0] as unknown as { host: VersionsHost }).host;
		const [v] = await host.list("n.md");
		if (!v) throw new Error("no version");
		expect(v).toMatchObject({ match: "exact", reason: "e", size: 4 });
		expect(await host.preview("n.md", v)).toBe("one\n");
		expect([host.exists("n.md"), host.exists("x.md")]).toEqual([true, false]);

		// Restore: written by the next cycle, a Notice; an impossible one is reported.
		let n = cycles(a.plugin);
		expect(host.restore({ uuid: v.uuid, path: "n.md" })).toBe(true);
		await until(() => cycles(a.plugin) > n, "restore cycle");
		await quiesce(a.plugin);
		expect(a.text("n.md")).toBe("one\n");
		expect(Notice.messages).toContain(
			"Internxt Drive Sync: previous version restored (n.md). It is sent at the next sync.",
		);
		n = cycles(a.plugin);
		expect(host.restore({ uuid: "missing", path: "n.md" })).toBe(true);
		await until(() => cycles(a.plugin) > n, "blocked cycle");
		await quiesce(a.plugin);
		expect(Notice.messages).toContain(
			"Internxt Drive Sync: not restored (n.md). Let the file sync first, or the version is no longer in the archive.",
		);

		// Without a session: a Notice, no modal.
		await (a.plugin.settingTabs[0] as { host: SettingsHost }).host.logout();
		cmd?.checkCallback?.(false);
		expect(opened).toHaveLength(2);
		expect(lastNotice()).toBe(
			"Internxt Drive Sync: previous versions need a linked vault and an Internxt session.",
		);
	});

	it("makes a conflict copy instead of merging when merge is turned off", async () => {
		const a = await deviceA({ "n.md": "one\ntwo\nthree\n" });
		const b = await deviceB();
		b.plugin.settings.mergeMarkdown = false;
		await b.plugin.saveSettings();
		await quiesce(b.plugin);
		await a.app.vault.modify(a.file("n.md"), "ONE\ntwo\nthree\n");
		await b.app.vault.modify(b.file("n.md"), "one\ntwo\nTHREE\n");
		await wait(6_000, a, b);
		for (let i = 0; i < 3; i++) {
			await a.sync();
			await b.sync();
			await wait(61_000, a, b);
		}
		const copies = b.app.vault.getFiles().filter((f) => f.path.startsWith("n (conflit "));
		expect(copies).toHaveLength(1);
		expect(b.text("n.md")).toBe("ONE\ntwo\nthree\n");
		expect(b.statusText()).toContain("1 conflict");
	});

	it("trashes a note deleted on another device even while it is open here", async () => {
		const a = await deviceA({ "gone.md": "bye\n", "keep.md": "stay\n" });
		const b = await deviceB();
		const view = b.app.workspace.openText(b.file("gone.md"));
		expect(b.app.workspace.leaves.map((l) => l.view)).toContain(view);
		await a.app.fileManager.trashFile(a.file("gone.md"));
		await wait(6_000, a, b);
		await a.sync();
		for (let i = 0; i < 3 && b.app.vault.getFileByPath("gone.md"); i++) {
			await b.sync();
			await wait(61_000, a, b);
		}
		expect(b.app.vault.getFileByPath("gone.md")).toBeNull();
		expect(b.app.vault.adapter.systemTrashBin).toContain("gone.md");
		expect(b.app.workspace.leaves.map((l) => l.view)).not.toContain(view);
		expect(b.text("keep.md")).toBe("stay\n");
	});

	it("deletes a large folder at once with the mass-delete guard off (the default), folders included", async () => {
		const files = Object.fromEntries(
			Array.from({ length: 30 }, (_, i) => [`ITNotes/s${i % 3}/n${i}.md`, `n ${i}\n`]),
		);
		const a = await deviceA({ ...files, "keep.md": "keep\n" });
		const b = await deviceB();
		expect(b.text("ITNotes/s1/n1.md")).toBe("n 1\n");
		const folder = a.app.vault.getFolderByPath("ITNotes");
		if (!folder) throw new Error("no folder");
		await a.app.fileManager.trashFile(folder);
		await wait(6_000, a);
		await a.sync();
		expect(a.plugin.controller.status().state).toBe("idle");
		expect(remoteText(world, "ITNotes/s0/n0.md")).toBeUndefined();
		expect([...world.server.folderTree(remoteRoot(world))].filter((p) => p.startsWith("ITNotes"))).toEqual([]);
		// B: the deletion proof needs a second read 60 s later; then the files and their folders go.
		await b.sync();
		await wait(61_000, a, b);
		await b.sync();
		expect(b.app.vault.adapter.entries.has("ITNotes/s0/n0.md")).toBe(false);
		expect(b.app.vault.getFolderByPath("ITNotes")).toBeNull();
		expect(b.text("keep.md")).toBe("keep\n");
	});

	it("the deletion confirmation delay follows the setting: 15 s by default, 60 s once set in the tab", async () => {
		const a = await deviceA({ "x.md": "x\n", "y.md": "y\n" });
		const b = await deviceB();
		expect(b.plugin.settings.proofDelaySec).toBe(15);
		const trashOnA = async (path: string): Promise<void> => {
			await a.app.fileManager.trashFile(a.file(path));
			await wait(6_000, a);
			await a.sync();
			expect(remoteText(world, path)).toBeUndefined();
			// First proof on B; its confirmation cycle is scheduled by the controller.
			await b.sync();
			expect(b.app.vault.adapter.entries.has(path)).toBe(true);
		};
		await trashOnA("x.md");
		await wait(14_000, a, b);
		expect(b.app.vault.adapter.entries.has("x.md")).toBe(true);
		await wait(2_000, a, b);
		expect(b.app.vault.adapter.entries.has("x.md")).toBe(false);

		const tab = b.plugin.settingTabs[0] as ObsidxSettingTab;
		Setting.all.length = 0;
		// eslint-disable-next-line @typescript-eslint/no-deprecated -- the entry point Obsidian before 1.13 calls, as the tab is drawn there
		tab.display();
		const field = Setting.all.filter((x) => x.name === "Deletion confirmation delay").pop()?.controls[0]?.component;
		expect(field?.value).toBe("15");
		(field?.setValue as (v: string) => unknown)("60");
		tab.hide();
		expect(b.plugin.data).toMatchObject({ proofDelaySec: 60 });
		await quiesce(b.plugin);

		await trashOnA("y.md");
		await wait(16_000, a, b);
		expect(b.app.vault.adapter.entries.has("y.md")).toBe(true);
		await wait(45_000, a, b);
		expect(b.app.vault.adapter.entries.has("y.md")).toBe(false);
	});

	it("the settings tab sets the maximum file size: 1024 MiB by default, whole MiB clamped to [100, 4096]", async () => {
		const a = await deviceA();
		const tab = a.plugin.settingTabs[0] as ObsidxSettingTab;
		const field = () => {
			Setting.all.length = 0;
			// eslint-disable-next-line @typescript-eslint/no-deprecated -- the entry point Obsidian before 1.13 calls, as the tab is drawn there
			tab.display();
			return Setting.all.filter((x) => x.name === "Maximum file size").pop()?.controls[0]?.component;
		};
		expect(field()?.value).toBe("1024");
		for (const [typed, kept] of [
			["2048", 2048],
			["50", 100],
			["abc", 100],
			["9000", 4096],
		] as const) {
			const f = field();
			(f?.setValue as (v: string) => unknown)(typed);
			tab.hide();
			expect(a.plugin.data, typed).toMatchObject({ maxFileSizeMiB: kept });
			expect(field()?.value, typed).toBe(String(kept));
		}
		await quiesce(a.plugin);
	});

	it("the settings tab turns the guard on; a deleted folder then pauses once and one confirmation covers it", async () => {
		const files = Object.fromEntries(
			Array.from({ length: 25 }, (_, i) => [`ITNotes/s${i % 3}/n${i}.md`, `n ${i}\n`]),
		);
		const a = await deviceA({ ...files, "keep.md": "keep\n" });
		const tab = a.plugin.settingTabs[0] as ObsidxSettingTab;
		Setting.all.length = 0;
		// eslint-disable-next-line @typescript-eslint/no-deprecated -- the entry point Obsidian before 1.13 calls, as the tab is drawn there
		tab.display();
		const row = (name: string): Setting | undefined => Setting.all.filter((x) => x.name === name).pop();
		expect(row("File limit")).toBeUndefined();
		const toggle = row("Pause large deletions")?.controls[0]?.component;
		await (toggle?.onChange as (v: boolean) => Promise<void>)(true);
		// Shown once on: the two limits, committed on blur (here: when the tab closes).
		const count = row("File limit")?.controls[0]?.component;
		expect(count?.value).toBe("20");
		expect(row("Percentage limit")?.controls[0]?.component.value).toBe("5");
		(count?.setValue as (v: string) => unknown)("10");
		tab.hide();
		expect(a.plugin.data).toMatchObject({ massDelete: { enabled: true, count: 10, percent: 5 } });

		const opened: { pauses: readonly MassDeletePause[]; onConfirm: () => void }[] = [];
		vi.spyOn(MassDeleteModal.prototype, "onOpen").mockImplementation(function (this: MassDeleteModal) {
			opened.push(this as unknown as (typeof opened)[number]);
		});
		const folder = a.app.vault.getFolderByPath("ITNotes");
		if (!folder) throw new Error("no folder");
		await a.app.fileManager.trashFile(folder);
		await wait(6_000, a);
		await a.sync();
		expect(a.plugin.controller.status().state).toBe("paused");
		expect(a.statusText()).toContain("paused");
		expect(opened).toHaveLength(1);
		expect(opened[0]?.pauses).toEqual([
			expect.objectContaining({
				side: "remote",
				planned: 25,
				units: [{ kind: "folder", path: "ITNotes", count: 25 }],
			}),
		]);
		expect(remoteText(world, "ITNotes/s0/n0.md")).toBe("n 0\n");

		const before = cycles(a.plugin);
		opened[0]?.onConfirm();
		await vi.advanceTimersByTimeAsync(0);
		await until(() => cycles(a.plugin) > before, "confirmed cycle");
		await quiesce(a.plugin);
		expect(remoteText(world, "ITNotes/s0/n0.md")).toBeUndefined();
		expect(remoteText(world, "keep.md")).toBe("keep\n");
		expect([...world.server.folderTree(remoteRoot(world))].filter((p) => p.startsWith("ITNotes"))).toEqual([]);
		expect(a.plugin.controller.status().state).toBe("idle");
		expect(opened).toHaveLength(1);
	});

	it("stops when the remote marker is removed, and the command recreates it with the same vault id", async () => {
		const a = await deviceA();
		const marker = world.server.tree(remoteRoot(world)).get(".obsidx/vault.json");
		if (!marker) throw new Error("no marker");
		const vaultIdOf = (): unknown =>
			(JSON.parse(remoteText(world, ".obsidx/vault.json") ?? "{}") as { vaultId?: unknown }).vaultId;
		const vaultId = vaultIdOf();
		expect(vaultId).toEqual(expect.any(String));
		world.server.admin.trash([{ type: "file", uuid: marker.uuid }]);
		await wait(1_000, a);
		await a.sync();
		expect(a.plugin.controller.status()).toEqual({ state: "stopped", reason: "marker-missing" });
		expect(Notice.messages.some((m) => m.includes("Recreate the marker"))).toBe(true);

		vi.spyOn(ConfirmModal, "ask").mockResolvedValue(true);
		const before = cycles(a.plugin);
		a.command("recreate-marker")();
		await until(() => cycles(a.plugin) > before, "cycle after the marker");
		await quiesce(a.plugin);
		expect(vaultIdOf()).toBe(vaultId);
		expect(a.plugin.controller.status().state).toBe("idle");
		await a.app.vault.modify(a.file("a.md"), "after\n");
		await wait(6_000, a);
		await a.sync();
		expect(remoteText(world, "a.md")).toBe("after\n");
	});

	it("keeps the session in secret storage: a restart resumes without the password, logout wipes it", async () => {
		const a = await deviceA();
		const secrets = a.app.secretStorage.secrets;
		const stored = [...secrets.entries()].filter(([, v]) => v !== "");
		expect(stored).toHaveLength(1);
		expect(stored[0]?.[0]).toMatch(/^obsidx-session-[0-9a-z]+$/);
		expect(stored[0]?.[1]).toContain(MNEMONIC);

		await a.restart();
		expect(a.client.isLoggedIn).toBe(true);
		expect(a.client.logins).toBe(0);
		await a.app.vault.modify(a.file("a.md"), "after restart\n");
		await wait(6_000, a);
		await a.sync();
		expect(remoteText(world, "a.md")).toBe("after restart\n");

		a.command("logout")();
		await quiesce(a.plugin);
		expect(a.client.isLoggedIn).toBe(false);
		expect([...secrets.values()].every((v) => v === "")).toBe(true);
		expect(a.plugin.controller.status().state).toBe("signed-out");
		await a.restart();
		expect(a.client.isLoggedIn).toBe(false);
	});

	it("without secretStorage (Obsidian 1.10): the session survives a restart in encrypted IndexedDB, logout wipes it", async () => {
		mockState.apiVersion = "1.10.3";
		const a = new Device("A", world);
		delete (a.app as { secretStorage?: unknown }).secretStorage;
		a.seed({ "a.md": "alpha\n" });
		await a.start();
		await a.login();
		await a.link();
		const dbName = (await a.idb.databases()).map((d) => d.name).find((n) => n?.startsWith("obsidx-session-"));
		expect(dbName).toMatch(/^obsidx-session-[0-9a-z]+$/);
		expect(exposed(a)).not.toContain("abandon");

		await a.restart();
		await until(() => a.client.isLoggedIn, "session restored");
		expect(a.client.logins).toBe(0);
		await a.app.vault.modify(a.file("a.md"), "after restart\n");
		await wait(6_000, a);
		await a.sync();
		expect(remoteText(world, "a.md")).toBe("after restart\n");

		a.command("logout")();
		await quiesce(a.plugin);
		expect((await a.idb.databases()).some((d) => d.name === dbName)).toBe(false);
		await a.restart();
		expect(a.client.isLoggedIn).toBe(false);
	});

	it("a logout made on Obsidian 1.10 stays a logout after upgrading, despite the older secretStorage session", async () => {
		const a = await deviceA();
		const secrets = a.app.secretStorage.secrets;
		expect([...secrets.values()].some((v) => v.includes(MNEMONIC))).toBe(true);

		mockState.apiVersion = "1.10.3";
		await a.restart();
		expect(a.client.isLoggedIn).toBe(false);
		await a.login();
		a.command("logout")();
		await quiesce(a.plugin);
		expect([...secrets.values()].some((v) => v.includes(MNEMONIC))).toBe(true);
		expect(JSON.stringify([...a.app.localStorage.values()])).not.toContain("abandon");

		mockState.apiVersion = "1.13.1";
		await a.restart();
		expect(a.client.isLoggedIn).toBe(false);
		expect(a.client.logins).toBe(0);
		expect([...secrets.values()].every((v) => v === "")).toBe(true);
		expect(a.plugin.controller.status().state).toBe("signed-out");
	});

	it("never puts a secret in data.json, Notices, the log or the status", async () => {
		const a = await deviceA();
		a.plugin.settings.debounceSec = 45;
		await a.plugin.saveSettings();
		expect(Object.keys(a.plugin.data as object).sort()).toEqual([
			"config",
			"debounceSec",
			"email",
			"exclude",
			"massDelete",
			"maxFileSizeMiB",
			"mergeMarkdown",
			"proofDelaySec",
		]);
		const text = exposed(a);
		for (const secret of [MNEMONIC, TOKEN, PASSWORD, "abandon"]) expect(text).not.toContain(secret);
		expect(JSON.stringify(a.app.localStorage.get("obsidx-device") ?? null)).not.toContain("abandon");
	});

	it("leaves secret storage alone when remember me is off", async () => {
		const a = new Device("A", world);
		a.seed({ "a.md": "alpha\n" });
		await a.start();
		await a.login(false);
		expect([...a.app.secretStorage.secrets.values()].every((v) => v === "")).toBe(true);
		expect(a.client.isLoggedIn).toBe(true);
	});

	it("unlink forgets the link here and leaves the remote untouched", async () => {
		const a = await deviceA();
		vi.spyOn(ConfirmModal, "ask").mockResolvedValue(true);
		a.command("unlink")();
		await quiesce(a.plugin);
		await until(() => a.plugin.controller.status().state === "unlinked", "unlinked");
		expect(await a.app.vault.adapter.exists(".obsidx/vault-id")).toBe(false);
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		expect(a.text("a.md")).toBe("alpha\n");
		expect(sha256hex(enc("alpha\n"))).toBe(world.server.tree(remoteRoot(world)).get("a.md")?.sha);
	});
});

describe("plugin wiring", () => {
	const hostOf = (d: Device): SettingsHost => (d.plugin.settingTabs[0] as { host: SettingsHost }).host;

	it("asks for a new login when the stored session expired, and when the server rejects the refresh", async () => {
		const a = new Device("A", world);
		a.app.saveLocalStorage("obsidx-instance", "inst1");
		const expired = `${b64url({ alg: "HS256" })}.${b64url({ iat: T0 / 1000 - 7200, exp: T0 / 1000 - 3600 })}.sig`;
		a.app.secretStorage.setSecret(
			"obsidx-session-inst1",
			JSON.stringify({ v: 1, ...world.session, token: expired }),
		);
		await a.start();
		expect(a.statusText()).toContain("reconnect");
		expect(lastNotice()).toContain("session expired");
		expect(a.app.secretStorage.getSecret("obsidx-session-inst1")).toBe("");
		a.statusBarItems()[0]?.click();

		await a.login();
		a.refreshError = new InternxtHttpError("refresh", 401, "{}", undefined);
		Notice.messages.length = 0;
		await a.restart();
		await quiesce(a.plugin);
		expect(a.client.isLoggedIn).toBe(false);
		expect(a.statusText()).toContain("reconnect");
		expect(Notice.messages).toContain("⚠ Internxt Drive Sync: your Internxt session expired. Tap to log in again.");
	});

	it("reports wrong credentials only on a 401, and shows the type of any other login failure", async () => {
		const a = new Device("A", world);
		await a.start();
		const attempt = (): Promise<LoginResult> =>
			a.plugin.login({ email: "me@example.com", password: PASSWORD, tfa: "", rememberMe: true });

		a.client.loginError = new UnauthorizedError(new InternxtHttpError("login access", 401, "{}", undefined));
		expect(await attempt()).toEqual({ outcome: "bad-credentials", detail: "UnauthorizedError 401 login access" });

		a.client.loginError = new Error("login: failed to decrypt mnemonic");
		expect(await attempt()).toEqual({ outcome: "failed", detail: "Error: login: failed to decrypt mnemonic" });

		// A JavaScript engine error names a property: its message is shown to diagnose platform differences.
		a.client.loginError = new TypeError("Cannot read properties of undefined (reading 'setSecret')");
		expect(await attempt()).toEqual({
			outcome: "failed",
			detail: "TypeError: Cannot read properties of undefined (reading 'setSecret')",
		});

		// Any other error: only its type is shown, never its message.
		a.client.loginError = new SyntaxError("secret-looking text");
		const r = await attempt();
		expect(r).toEqual({ outcome: "failed", detail: "SyntaxError" });
		expect(a.client.isLoggedIn).toBe(false);
	});

	it("links and relinks through the link modal, with the chosen device name", async () => {
		const a = await deviceA();
		const b = new Device("B", world);
		await b.start();
		expect(b.statusText()).toContain("logged out");
		await hostOf(b).link();
		expect(lastNotice()).toContain("log in");
		await b.login();
		expect(b.plugin.controller.status().state).toBe("unlinked");
		const modals: LinkModal[] = [];
		vi.spyOn(LinkModal.prototype, "onOpen").mockImplementation(function (this: LinkModal) {
			modals.push(this);
		});
		const deps = (m: LinkModal | undefined): LinkModalDeps => (m as unknown as { deps: LinkModalDeps }).deps;
		const linking = hostOf(b).link();
		await until(() => modals.length === 1, "link modal");
		expect(deps(modals[0]).vaultName).toBe("Notes");
		expect(await deps(modals[0]).inspect(ROOT)).toBe("linked");
		expect(await deps(modals[0]).inspect(["Elsewhere"])).toBe("absent");
		expect(await deps(modals[0]).link({ deviceName: "Phone", rootPath: ROOT })).toBe(true);
		modals[0]?.close();
		await linking;
		await vi.advanceTimersByTimeAsync(0);
		await quiesce(b.plugin);
		expect(hostOf(b).getDeviceName()).toBe("Phone");
		expect(hostOf(b).linkedRoot()).toEqual(ROOT);
		expect(b.text("a.md")).toBe("alpha\n");

		vi.spyOn(ConfirmModal, "ask").mockResolvedValue(true);
		const relinking = hostOf(b).relink();
		await until(() => modals.length === 2, "second link modal");
		expect(hostOf(b).linkedRoot()).toBeNull();
		expect(await b.app.vault.adapter.exists(".obsidx/vault-id")).toBe(false);
		expect(await deps(modals[1]).link({ deviceName: "Phone", rootPath: ROOT })).toBe(true);
		modals[1]?.close();
		await relinking;
		await vi.advanceTimersByTimeAsync(0);
		await quiesce(b.plugin);
		expect(b.plugin.controller.status().state).toBe("idle");
		expect(b.text("a.md")).toBe("alpha\n");
		await a.sync();
		expect(a.app.vault.getFiles().map((f) => f.path)).toEqual(["a.md"]);
	});

	it("arms the debounce when a note moves out of the scope", async () => {
		const a = new Device("A", world);
		a.plugin.data = { exclude: ["private"] };
		a.seed({ "notes/a.md": "alpha\n" });
		await a.start();
		await a.login();
		await a.link();
		expect(remoteText(world, "notes/a.md")).toBe("alpha\n");
		const n = cycles(a.plugin);
		await a.app.vault.createFolder("private");
		await a.app.vault.rename(a.file("notes/a.md"), "private/a.md");
		await wait(31_000, a);
		expect(cycles(a.plugin)).toBeGreaterThan(n);
		expect(remoteText(world, "notes/a.md")).toBeUndefined();
		expect(remoteText(world, "private/a.md")).toBeUndefined();
	});

	it("arms the debounce when an empty folder is created, renamed or deleted", async () => {
		const a = await deviceA();
		for (const act of [
			() => a.app.vault.createFolder("CR"),
			() => a.app.vault.rename(a.app.vault.getFolderByPath("CR")!, "Docker"),
			() => a.app.vault.delete(a.app.vault.getFolderByPath("Docker")!),
		]) {
			const n = cycles(a.plugin);
			await act();
			await wait(29_000, a);
			expect(cycles(a.plugin)).toBe(n);
			await wait(2_000, a);
			expect(cycles(a.plugin)).toBeGreaterThan(n);
		}
	});

	it("never syncs plugin code from a data.json box alone; this device's confirmation enables it", async () => {
		const a = new Device("A", world);
		a.plugin.data = { config: { plugins: true } };
		a.seed({ "a.md": "alpha\n", ".obsidian/plugins/x/main.js": "code()\n" });
		await a.start();
		await a.login();
		await a.link();
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		expect(remoteText(world, ".obsidian/plugins/x/main.js")).toBeUndefined();
		const host = hostOf(a);
		expect(host.getPluginCodeConsent()).toBe(false);
		host.setPluginCodeConsent(true);
		await host.saveSettings();
		await quiesce(a.plugin);
		await a.sync();
		expect(remoteText(world, ".obsidian/plugins/x/main.js")).toBe("code()\n");
		expect(a.app.localStorage.get("obsidx-device")).toMatchObject({ pluginCodeConsent: true });
		expect(JSON.stringify(a.plugin.data)).not.toContain("Consent");
	});

	it("refuses to link an already linked vault elsewhere: the link command goes through relink", async () => {
		const a = await deviceA();
		expect(await a.plugin.link(["Elsewhere"])).toBe(false);
		const ask = vi.spyOn(ConfirmModal, "ask").mockResolvedValue(false);
		a.command("link")();
		await until(() => ask.mock.calls.length === 1, "relink confirmation");
		await quiesce(a.plugin);
		expect(hostOf(a).linkedRoot()).toEqual(ROOT);
		expect(world.server.allFolders().some((f) => f.plainName === "Elsewhere")).toBe(false);
		await a.app.vault.create("new.md", "new\n");
		await wait(6_000, a);
		await a.sync();
		expect(remoteText(world, "new.md")).toBe("new\n");
	});

	it("relinking A -> elsewhere -> A starts from a fresh state and never deletes remote files", async () => {
		const a = await deviceA({ "keep.md": "stay\n", "a.md": "alpha\n" });
		const modals: LinkModal[] = [];
		vi.spyOn(LinkModal.prototype, "onOpen").mockImplementation(function (this: LinkModal) {
			modals.push(this);
		});
		vi.spyOn(ConfirmModal, "ask").mockResolvedValue(true);
		const deps = (m: LinkModal | undefined): LinkModalDeps => (m as unknown as { deps: LinkModalDeps }).deps;
		const relinkTo = async (root: string[]): Promise<void> => {
			const count = modals.length;
			const relinking = hostOf(a).relink();
			await until(() => modals.length === count + 1, "link modal");
			expect(await deps(modals[count]).link({ deviceName: "Laptop", rootPath: root })).toBe(true);
			modals[count]?.close();
			await relinking;
			await vi.advanceTimersByTimeAsync(0);
			await quiesce(a.plugin);
		};
		await relinkTo(["Other"]);
		await a.app.fileManager.trashFile(a.file("keep.md"));
		await wait(6_000, a);
		await a.sync();
		await relinkTo(ROOT);
		await a.sync();
		expect(remoteText(world, "keep.md")).toBe("stay\n");
		expect(a.text("keep.md")).toBe("stay\n");
		expect(hostOf(a).linkedRoot()).toEqual(ROOT);
	});

	it("does not unlink on 'Link again' while logged out, and reads 'waiting' until a cycle ran", async () => {
		const a = await deviceA();
		await a.restart();
		expect(a.statusText()).toContain("waiting for the first sync");
		await wait(11_000, a);
		expect(a.statusText()).toContain("up to date");
		const ask = vi.spyOn(ConfirmModal, "ask").mockResolvedValue(true);
		await hostOf(a).logout();
		await hostOf(a).relink();
		expect(ask).not.toHaveBeenCalled();
		expect(lastNotice()).toBe("Internxt Drive Sync: log in to Internxt first.");
		expect(hostOf(a).linkedRoot()).toEqual(ROOT);
		expect(await a.app.vault.adapter.exists(".obsidx/vault-id")).toBe(true);
	});

	it("wires commands, views, the status bar and the window events", async () => {
		const a = await deviceA();
		await a.command("open-log")();
		await a.command("open-conflicts")();
		await a.command("open-conflicts")();
		const types = a.app.workspace.leaves.map((l) => l.view.getViewType());
		expect(types.filter((t) => t === "obsidx-log")).toHaveLength(1);
		expect(types.filter((t) => t === "obsidx-conflicts")).toHaveLength(1);
		a.command("review-paused-deletions")();

		// Status bar and ribbon ask for a cycle when there is nothing to fix.
		let n = cycles(a.plugin);
		a.statusBarItems()[0]?.click();
		await until(() => cycles(a.plugin) > n, "status bar cycle");
		await quiesce(a.plugin);
		n = cycles(a.plugin);
		a.command("sync-now")();
		await until(() => cycles(a.plugin) > n, "command cycle");
		await quiesce(a.plugin);

		// Resume after more than 30 s: a cycle 2 s later.
		await wait(31_000, a);
		n = cycles(a.plugin);
		activeDocument.dispatchEvent(new Event("visibilitychange"));
		await wait(2_000, a);
		expect(cycles(a.plugin)).toBeGreaterThan(n);

		// Offline: silent, then the `online` event syncs at once.
		Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
		await a.sync();
		expect(a.plugin.controller.status().state).toBe("offline");
		Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
		n = cycles(a.plugin);
		window.dispatchEvent(new Event("online"));
		await wait(0, a);
		expect(cycles(a.plugin)).toBeGreaterThan(n);
		expect(a.plugin.controller.status().state).toBe("idle");

		// Probe and self-test refuse cleanly without a session.
		const reports: string[] = [];
		vi.spyOn(ReportModal.prototype, "onOpen").mockImplementation(function (this: ReportModal) {
			reports.push((this as unknown as { text: string }).text);
		});
		await hostOf(a).logout();
		await a.command("self-test")();
		expect(lastNotice()).toBe("Internxt Drive Sync: log in to Internxt first.");
		a.command("recreate-marker")();
		expect(lastNotice()).toBe("Internxt Drive Sync: log in to Internxt first.");
		expect(hostOf(a).isLoggedIn()).toBe(false);
	});

	it("a token refresh while remember me turns off is not written back to the wiped backend", async () => {
		// The refresh lands while each backend is being wiped.
		const a = await deviceA();
		const setSecret = a.app.secretStorage.setSecret.bind(a.app.secretStorage);
		vi.spyOn(a.app.secretStorage, "setSecret").mockImplementation((id: string, value: string) => {
			setSecret(id, value);
			if (value === "") a.client.emitRefresh();
		});
		await hostOf(a).setRememberMe(false);
		await quiesce(a.plugin);
		expect([...a.app.secretStorage.secrets.values()].every((v) => v === "")).toBe(true);

		mockState.apiVersion = "1.10.3";
		const b = new Device("B", world);
		delete (b.app as { secretStorage?: unknown }).secretStorage;
		await b.start();
		await b.login();
		const sessionDbs = async (): Promise<number> =>
			(await b.idb.databases()).filter((d) => d.name?.startsWith("obsidx-session-")).length;
		expect(await sessionDbs()).toBe(1);
		const deleteDatabase = b.idb.deleteDatabase.bind(b.idb);
		vi.spyOn(b.idb, "deleteDatabase").mockImplementation((name: string) => {
			const req = deleteDatabase(name);
			b.client.emitRefresh();
			return req;
		});
		await hostOf(b).setRememberMe(false);
		await quiesce(b.plugin);
		expect(await sessionDbs()).toBe(0);
		expect(b.client.isLoggedIn).toBe(true);
	});

	it("rebuilds the engine when the device name or the scope changes, and keeps remember me per device", async () => {
		const a = await deviceA({ "a.md": "alpha\n", "private/s.md": "secret\n" });
		expect(remoteText(world, "private/s.md")).toBe("secret\n");
		await hostOf(a).setDeviceName("Laptop");
		await hostOf(a).setDeviceName("Laptop");
		a.plugin.settings.exclude = ["private"];
		await hostOf(a).saveSettings();
		await quiesce(a.plugin);
		await a.sync();
		expect(a.plugin.controller.status().state).toBe("idle");
		expect(hostOf(a).getRememberMe()).toBe(true);
		await hostOf(a).setRememberMe(false);
		expect([...a.app.secretStorage.secrets.values()].every((v) => v === "")).toBe(true);
		await hostOf(a).setRememberMe(true);
		expect([...a.app.secretStorage.secrets.values()].some((v) => v.includes("me@example.com"))).toBe(true);
		expect(a.app.localStorage.get("obsidx-device")).toEqual({
			deviceName: "Laptop",
			rememberMe: true,
			pluginCodeConsent: false,
		});
		hostOf(a).syncNow();
	});
});

describe("plugin end to end: large files on a phone", () => {
	const MiB = 1024 * 1024;
	const bin = pseudoRandomBytes;

	/** Every payload B's adapter moved, in bytes (one readBinary, writeBinary or appendBinary each). */
	function adapterPayloads(d: Device): () => Promise<number[]> {
		const a = d.app.vault.adapter;
		const writes = [vi.spyOn(a, "writeBinary"), vi.spyOn(a, "appendBinary")];
		const reads = vi.spyOn(a, "readBinary");
		return async () => [
			...writes.flatMap((w) => w.mock.calls.map((c) => c[1].byteLength)),
			...(await Promise.all(reads.mock.results.map(async (r) => ((await r.value) as ArrayBuffer).byteLength))),
		];
	}

	/**
	 * A (desktop) holds big.bin, B (Android, Obsidian `apiVersion`) holds m.bin; B's requestUrl and adapter
	 * payloads are recorded. The capability probe and the profile are the plugin's own.
	 */
	async function phone(apiVersion: string, extra: Record<string, Uint8Array> = {}) {
		const a = new Device("A", world);
		const big = bin(30 * MiB, 1);
		a.app.vault.adapter.seed("big.bin", big, Date.now() - 60_000);
		a.seed({ "a.md": "alpha\n" });
		await a.start();
		await a.login();
		await a.link();
		Object.assign(Platform, {
			isDesktop: false,
			isDesktopApp: false,
			isMobile: true,
			isMobileApp: true,
			isAndroidApp: true,
			isLinux: false,
		});
		mockState.apiVersion = apiVersion;
		const b = new Device("B", world);
		const mine = bin(25 * MiB, 2);
		b.app.vault.adapter.seed("m.bin", mine, Date.now() - 60_000);
		for (const [path, bytes] of Object.entries(extra)) b.app.vault.adapter.seed(path, bytes, Date.now() - 60_000);
		b.seed({ "b.md": "beta\n" });
		const local = localFetch(b.app.vault.adapter, "range", 256 * 1024);
		Object.assign(window, { fetch: local.fetch });
		const bridge = new BridgeGuard("B");
		b.conn.bridge = bridge;
		const payloads = adapterPayloads(b);
		await b.start();
		await b.login();
		await b.link();
		return { a, b, big, mine, bridge, payloads, local };
	}

	const saved = { ...Platform };
	afterEach(() => {
		Object.assign(Platform, saved);
	});

	it("mobile: a paused deletion shows as a persistent notice and a ribbon badge, again on resume, until confirmed", async () => {
		const files = Object.fromEntries(
			Array.from({ length: 12 }, (_, i) => [`ITNotes/s${i % 3}/n${i}.md`, `n ${i}\n`]),
		);
		const a = await deviceA({ ...files, "keep.md": "keep\n" });
		Object.assign(Platform, {
			isDesktop: false,
			isDesktopApp: false,
			isMobile: true,
			isMobileApp: true,
			isAndroidApp: true,
			isLinux: false,
		});
		const b = new Device("B", world);
		// data.json with the guard turned on in the settings (a limit of 5 files).
		b.plugin.data = { massDelete: { enabled: true, count: 5, percent: null } };
		await b.start();
		await b.login();
		await b.link();
		expect(b.text("ITNotes/s1/n1.md")).toBe("n 1\n");
		const opened: { onConfirm: () => void }[] = [];
		vi.spyOn(MassDeleteModal.prototype, "onOpen").mockImplementation(function (this: MassDeleteModal) {
			opened.push(this as unknown as (typeof opened)[number]);
		});
		const folder = a.app.vault.getFolderByPath("ITNotes");
		if (!folder) throw new Error("no folder");
		await a.app.fileManager.trashFile(folder);
		await wait(6_000, a);
		await a.sync();
		await b.sync();
		await wait(61_000, a, b);
		await b.sync();
		expect(b.plugin.controller.status().state).toBe("paused");

		const alertText = "⚠ Internxt Drive Sync: deletions are waiting for your confirmation. Tap to review them.";
		const alerts = (): Notice[] => Notice.all.filter((n) => n.message === alertText);
		const ribbon = b.plugin.ribbonIcons[0];
		expect(ribbon?.classes.has("obsidx-attention")).toBe(true);
		expect(alerts()).toHaveLength(1);
		expect(alerts()[0]?.duration).toBe(0);
		// A tap opens the review (the modal was also opened by the pause itself).
		alerts()[0]?.containerEl.click();
		expect(opened).toHaveLength(2);
		// Another cycle with the same pause: no new notice.
		await b.sync();
		expect(alerts()).toHaveLength(1);
		// The app comes back to the foreground: shown again while unresolved.
		activeDocument.dispatchEvent(new Event("visibilitychange"));
		expect(alerts()).toHaveLength(2);
		expect(alerts().filter((n) => !n.hidden)).toHaveLength(1);

		const before = cycles(b.plugin);
		opened[opened.length - 1]?.onConfirm();
		await vi.advanceTimersByTimeAsync(0);
		await until(() => cycles(b.plugin) > before, "confirmed cycle");
		await quiesce(b.plugin);
		expect(b.plugin.controller.status().state).toBe("idle");
		expect(alerts().filter((n) => !n.hidden)).toEqual([]);
		expect(ribbon?.classes.has("obsidx-attention")).toBe(false);
		expect(b.app.vault.getFolderByPath("ITNotes")).toBeNull();
		// Resolved: a resume shows nothing.
		activeDocument.dispatchEvent(new Event("visibilitychange"));
		expect(alerts()).toHaveLength(2);
	});

	it("every capability present: 30 MiB downloads in chunks, 12 MiB uploads in one body, 25 MiB is kept and reported", async () => {
		const small = bin(12 * MiB, 3);
		const { a, b, big, mine, bridge, payloads, local } = await phone("1.13.1", { "s.bin": small });
		await a.sync();
		expect(sha256hex(b.app.vault.adapter.entries.get("big.bin")?.bytes ?? new Uint8Array())).toBe(sha256hex(big));
		expect(sha256hex(a.app.vault.adapter.entries.get("s.bin")?.bytes ?? new Uint8Array())).toBe(sha256hex(small));
		// Above the 20 MiB upload limit (multipart is refused below 100 MiB, §11 V12): kept on the phone, reported.
		expect(a.app.vault.adapter.entries.has("m.bin")).toBe(false);
		expect(sha256hex(b.app.vault.adapter.entries.get("m.bin")?.bytes ?? new Uint8Array())).toBe(sha256hex(mine));
		const log = b.plugin.syncLog.lines().join("\n");
		expect(log).toContain('"appendBinary":true,"localRead":"range","rangedDownload":true,"etag":true');
		expect(log).toContain("too large to upload from this device, kept here: m.bin");
		expect(bridge.violations).toEqual([]);
		// One body for the upload, chunks for the rest.
		expect(bridge.maxPayload).toBe(12 * MiB);
		expect(bridge.counts.get("net:part") ?? 0).toBe(0);
		expect(Math.max(...(await payloads()))).toBeLessThanOrEqual(5 * MiB);
		expect(local.requests.filter((r) => r.path === "m.bin").every((r) => r.range !== undefined)).toBe(true);
		expect(world.server.forbidden).toEqual([]);
	});

	it("Obsidian 1.12.2 (no appendBinary): the 20 MiB cap, both large files skipped and logged, none read or fetched", async () => {
		const { a, b, bridge, payloads } = await phone("1.12.2");
		await a.sync();
		expect(b.app.vault.adapter.entries.has("big.bin")).toBe(false);
		expect(a.app.vault.adapter.entries.has("m.bin")).toBe(false);
		expect(b.text("a.md")).toBe("alpha\n");
		expect(a.text("b.md")).toBe("beta\n");
		const log = b.plugin.syncLog.lines().join("\n");
		expect(log).toContain('"appendBinary":false');
		expect(log).toContain("too large for this device, not synced: big.bin, m.bin");
		expect(bridge.violations).toEqual([]);
		expect(bridge.maxPayload).toBeLessThan(MiB);
		expect(Math.max(...(await payloads()))).toBeLessThan(MiB);
	});
});

describe('plugin: suspend and automatic pause (§9 "Suspension", v3.35)', () => {
	const hostOf = (d: Device): SettingsHost => (d.plugin.settingTabs[0] as { host: SettingsHost }).host;
	const run = (d: Device, id: string): unknown => {
		const c = d.plugin.commands.find((x) => x.id === id);
		if (!c?.checkCallback) throw new Error(`no command ${id}`);
		return c.checkCallback(false);
	};
	const offered = (d: Device, id: string): unknown =>
		d.plugin.commands.find((x) => x.id === id)?.checkCallback?.(true);

	it("suspends from the command, per device and across a restart; Sync now tells so; resume sends the edit", async () => {
		const a = await deviceA();
		expect(offered(a, "resume-sync")).toBe(false);
		run(a, "suspend-sync");
		expect(a.statusText()).toBe("⏸ Internxt Drive Sync: sync suspended");
		expect(offered(a, "suspend-sync")).toBe(false);
		expect(hostOf(a).getSuspension()).toEqual({ reason: "manual" });
		// Per device: local storage, never data.json (which may be synced to the other devices).
		expect(a.app.loadLocalStorage("obsidx-suspended")).toEqual({ reason: "manual" });
		expect(JSON.stringify(a.plugin.data)).not.toContain("suspend");
		await a.app.vault.modify(a.file("a.md"), "edited\n");
		await wait(600_000, a);
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		await a.restart();
		await wait(600_000, a);
		expect(a.statusText()).toBe("⏸ Internxt Drive Sync: sync suspended");
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		Notice.messages.length = 0;
		a.command("sync-now")();
		await wait(0, a);
		expect(Notice.messages).toEqual([
			"Internxt Drive Sync: sync is suspended on this device. Use Resume sync to sync again.",
		]);
		// Previous versions, suspended since startup (vault never opened): the same notice, no modal.
		const opened = vi.spyOn(VersionsModal.prototype, "open");
		a.app.workspace.activeFile = a.file("a.md");
		run(a, "previous-versions");
		expect(opened).not.toHaveBeenCalled();
		expect(lastNotice()).toBe(
			"Internxt Drive Sync: sync is suspended on this device. Use Resume sync to sync again.",
		);
		opened.mockRestore();
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		hostOf(a).setSuspended(false);
		// Restarted suspended, the vault was never opened: resume opens it, then syncs.
		await wait(0, a);
		await wait(0, a);
		expect(a.app.loadLocalStorage("obsidx-suspended")).toBeNull();
		expect(remoteText(world, "a.md")).toBe("edited\n");
		expect(a.statusText()).toBe("Internxt Drive Sync: up to date");
	});

	it("pauses on an item the server sends unparsable, alerts, and resumes from the status bar after a confirmation", async () => {
		const a = await deviceA();
		const api = a.client.api;
		const delta = a.client.filesDelta.bind(a.client);
		let malformed = true;
		a.client.filesDelta = async (q) => {
			if (malformed) api.onInvalidItem({ operation: "files delta", uuid: "u-1", reason: "status" });
			return delta(q);
		};
		await a.app.vault.modify(a.file("a.md"), "edited\n");
		Notice.messages.length = 0;
		await a.sync();
		// Stopped before its plan: the edit was not sent on a snapshot that misses an item.
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		expect(a.statusText()).toBe("⚠ Internxt Drive Sync: paused (unexpected server answer)");
		expect(a.app.loadLocalStorage("obsidx-suspended")).toEqual({
			reason: "anomaly",
			detail: "files delta: status",
		});
		expect(Notice.messages).toContain(
			"⚠ Sync paused automatically: the Internxt server answered in a way this version does not understand (files delta: status). Nothing more was changed after that answer. Check for a plugin update, then tap to resume.",
		);
		expect(a.plugin.syncLog.lines().join("\n")).toContain(
			"sync paused: unexpected server answer (files delta: status); resume it once checked",
		);
		await wait(600_000, a);
		expect(remoteText(world, "a.md")).toBe("alpha\n");
		malformed = false;
		const ask = vi.spyOn(ConfirmModal, "ask").mockResolvedValue(true);
		a.statusBarItems()[0]?.click();
		await wait(0, a);
		expect(ask).toHaveBeenCalledTimes(1);
		expect(remoteText(world, "a.md")).toBe("edited\n");
		expect(a.statusText()).toBe("Internxt Drive Sync: up to date");
	});
});
