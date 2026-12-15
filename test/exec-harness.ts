/**
 * Test world for the executor and recovery tests: one device on a
 * {@link ManualSched} (every point resolves at once), a linked vault root on a
 * {@link FakeInternxt} without lag or faults, and helpers to seed synced files,
 * run one journaled op, crash the device at a chosen interleaving point and
 * restart it (fresh connection, same disk and IndexedDB), then check I1/I6.
 */

import type { FileMeta } from "../src/internxt/types";
import { type ExecCtx, execute, type OpOutcome } from "../src/sync/executor";
import { recordPlan } from "../src/sync/journal";
import { baseNameOf, parentOf } from "../src/sync/paths";
import { type LocalOrphans, recover, type RecoveryReport } from "../src/sync/recovery";
import type {
	BaseRow,
	ConsumedProof,
	DeviceProfile,
	ExecSnapshot,
	JournalOp,
	LocalEntry,
	Meta,
	PlanOp,
	StoreName,
	StoreRows,
} from "../src/sync/types";
import { FakeClock } from "./sim/clock";
import { FakeInternxt, type FakeInternxtOptions, type RemoteConnection } from "./sim/fake-internxt";
import { FakeVault, type FakeVaultOptions } from "./sim/fake-vault";
import { checkNoLoss, checkNoResidue, collectRecoverable } from "./sim/invariants";
import { InMemoryKvStore } from "./sim/kv";
import { sha256hex, VersionLedger } from "./sim/ledger";
import { IdGen, Rng } from "./sim/rng";
import { type ActorRef, ManualSched } from "./sim/scheduler";

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
export const sha = (s: string | Uint8Array): string => sha256hex(typeof s === "string" ? enc(s) : s);
export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export interface WorldOptions {
	vault?: FakeVaultOptions;
	server?: FakeInternxtOptions;
	device?: Partial<DeviceProfile>;
}

/**
 * A crash trigger: the device dies at the `nth` point matching `label`
 * (before it resolves), or with `after` at the point that follows it (the
 * matched step completed).
 */
export interface CrashAt {
	label: RegExp;
	nth?: number;
	after?: boolean;
}

export class World {
	readonly sched = new ManualSched();
	readonly rng = new Rng(7);
	readonly ledger = new VersionLedger();
	readonly server: FakeInternxt;
	readonly vault: FakeVault;
	readonly kv: InMemoryKvStore;
	readonly clock: FakeClock;
	readonly device: DeviceProfile;
	readonly rootUuid: string;
	readonly obsidxUuid: string;
	/** Ops queued by `enqueue` during the last run. */
	readonly queued: PlanOp[] = [];
	/** Folder moves reported committed onto another uuid's key (`ExecCtx.strangers`). */
	readonly ontoStrangers: { folder: string; key: string }[] = [];
	/** Folder moves the server refused (`ExecCtx.refused`). */
	readonly refused: { uuid: string; toPath: string }[] = [];
	/** Aborts on the editor's text (`ExecCtx.uncounted`). */
	uncounted = 0;
	/** Aborts on a blocker the plan's input does not show but that may last: 404, local IO (`ExecCtx.hidden`). */
	hidden = 0;
	/** Labels seen by the scheduler, in order (crash-point discovery in tests). */
	readonly labels: string[] = [];
	app: ActorRef;
	ui: ActorRef;
	readonly tester: ActorRef;
	remote: RemoteConnection;
	private crash: (CrashAt & { seen: number }) | null = null;
	private crashNext = false;
	private hooks: { label: RegExp; fn: () => void; nth: number }[] = [];
	private randomCounter = 0;

	constructor(opts: WorldOptions = {}) {
		this.app = this.sched.actor("A");
		this.ui = this.sched.actor("A/ui");
		this.tester = this.sched.actor("test");
		this.server = new FakeInternxt(this.sched, this.rng, new IdGen(3), this.ledger, {
			maxLagMs: 0,
			instanceSkewMs: 0,
			...opts.server,
		});
		this.vault = new FakeVault(
			"A",
			this.sched,
			this.rng,
			() => this.sched.now,
			{ engine: () => this.app, ui: () => this.ui },
			this.ledger,
			opts.vault,
		);
		this.kv = new InMemoryKvStore(this.sched, () => this.app);
		this.clock = new FakeClock(this.sched, () => this.app);
		this.remote = this.server.connect("A", () => this.app);
		const caseSensitive = opts.vault?.caseSensitive ?? true;
		this.device = {
			platform: "linux",
			caseSensitive,
			mobile: false,
			maxUploadSize: 100 * 1024 * 1024,
			maxDownloadSize: 100 * 1024 * 1024,
			name: "A",
			...opts.device,
		};
		this.rootUuid = this.server.admin.mkdirp("Obsidian/V");
		this.obsidxUuid = this.server.admin.mkdir(this.rootUuid, ".obsidx").uuid;
		const root = this.rootUuid;
		this.server.confineFolderMoves(() => root);
		const marker = this.server.admin.upload(this.obsidxUuid, "vault.json", enc("{}"));
		const meta: Meta = {
			rootUuid: this.rootUuid,
			obsidxUuid: this.obsidxUuid,
			vaultJsonUuid: marker.uuid,
			linkedVaultId: "vault",
			instanceId: "inst",
			caseSensitive,
			deltaHighWater: { files: null, folders: null },
			lastFullReconcile: null,
			pendingDeletes: {},
			deleteWindow: [],
			scopeHash: "",
		};
		this.seedRows("meta", "meta", meta);
		this.seedRemote(marker);
		this.sched.onPoint = (actor, label) => {
			this.onPoint(actor, label);
		};
	}

	// ------------------------------------------------------------ seeding

	/** Writes rows directly, as a test actor (safe from hooks running inside the device's points). */
	seedRows<S extends StoreName>(store: S, key: string, value: StoreRows[S]): void {
		void this.kv.as(() => this.tester).transact((tx) => tx.put(store, key, value));
	}

	seedRemote(meta: FileMeta): void {
		this.seedRows("remote", meta.uuid, { meta, firstSeenAt: this.sched.now, observations: 1, unconfirmed: false });
	}

	/** Remote folder of a vault folder path (created, with its rows, as needed). */
	folder(dir: string): string {
		let cur = this.rootUuid;
		for (const seg of dir.split("/").filter(Boolean)) {
			const found = this.server
				.allFolders()
				.find((f) => f.parentUuid === cur && f.plainName === seg && f.status === "EXISTS");
			const f = found ?? this.server.admin.mkdir(cur, seg);
			this.seedRows("folders", f.uuid, {
				parentUuid: cur,
				name: seg,
				status: "EXISTS",
				updatedAt: f.updatedAt,
				unconfirmed: false,
			});
			cur = f.uuid;
		}
		return cur;
	}

	/** A remote file at `path` (another device's upload), known to the snapshot. */
	remoteFile(path: string, content: string | Uint8Array, known = true): FileMeta {
		const meta = this.server.admin.upload(
			this.folder(parentOf(path)),
			baseNameOf(path),
			typeof content === "string" ? enc(content) : content,
		);
		if (known) this.seedRemote(meta);
		return meta;
	}

	/** A file synced on both sides with its base row. */
	synced(path: string, content: string | Uint8Array): { meta: FileMeta; base: BaseRow } {
		const bytes = typeof content === "string" ? enc(content) : content;
		const meta = this.remoteFile(path, bytes);
		this.vault.seed(path, bytes, this.sched.now);
		const base: BaseRow = {
			uuid: meta.uuid,
			folderUuid: meta.folderUuid,
			fileId: meta.fileId,
			size: meta.size,
			rMtime: meta.modificationTime,
			updatedAt: meta.updatedAt,
			sha256: sha(bytes),
			lMtime: this.sched.now,
			lSize: bytes.byteLength,
			verifyOnce: false,
		};
		this.seedRows("base", path, base);
		return { meta, base };
	}

	/** Another client replaces the content of `path` remotely (new uuid; the old one leaves the vault root). */
	remoteNewVersion(path: string, old: FileMeta, content: string): FileMeta {
		this.server.admin.move(old.uuid, this.server.accountRoot, `${old.uuid}-${baseNameOf(path)}`);
		return this.remoteFile(path, content);
	}

	// ------------------------------------------------------------ running

	randomBytes = (n: number): Uint8Array => {
		const out = new Uint8Array(n);
		for (let i = 0; i < n; i++) out[i] = (this.randomCounter++ * 37 + i * 11) % 251;
		return out;
	};

	/** Plan input from the committed store and the disk (everything in scope, nothing quiet). */
	async snapshot(): Promise<ExecSnapshot> {
		const rows = await this.kv.read(async (tx) => ({
			base: new Map(await tx.getAll("base")),
			remote: new Map(await tx.getAll("remote")),
			folders: new Map(await tx.getAll("folders")),
			journal: (await tx.getAll("journal")).map(([, op]) => op),
			engineWrites: new Map(await tx.getAll("engineWrites")),
			meta: (await tx.get("meta", "meta")) as Meta,
		}));
		const local = new Map<string, LocalEntry>();
		for (const path of this.vault.files().keys()) {
			if (path.startsWith(".obsidx/") || path.includes(".obsidx-tmp")) continue;
			const mtime = this.vault.mtimeOf(path) ?? 0;
			const bytes = enc(this.vault.text(path) ?? "");
			local.set(path, { path, diskName: baseNameOf(path), mtime, size: bytes.byteLength, quiet: false });
		}
		return {
			...rows,
			local,
			localRenames: [],
			inScope: () => true,
			device: this.device,
			now: this.clock.now(),
			serverNow: this.remote.lastServerDate(),
			directReads: new Set(),
		};
	}

	async ctx(): Promise<ExecCtx> {
		return {
			remote: this.remote,
			fs: this.vault,
			host: this.vault,
			kv: this.kv,
			clock: this.clock,
			device: this.device,
			snapshot: await this.snapshot(),
			randomBytes: this.randomBytes,
			enqueue: (op) => this.queued.push(op),
			strangers: (folder, key) => this.ontoStrangers.push({ folder, key }),
			refused: (uuid, toPath) => this.refused.push({ uuid, toPath }),
			uncounted: () => {
				this.uncounted++;
			},
			hidden: () => {
				this.hidden++;
			},
		};
	}

	/** Journals `op` as planned and returns its row. */
	async plan(op: PlanOp): Promise<JournalOp> {
		const [row] = await recordPlan(this.kv, [op], this.clock.now(), this.randomBytes);
		if (!row) throw new Error("not journaled");
		return row;
	}

	/** Plans and executes one op to completion; `proof` is the deletion proof the plan gave it. */
	async run(op: PlanOp, proof?: ConsumedProof): Promise<OpOutcome> {
		const row = await this.plan(op);
		return execute(row, { ...(await this.ctx()), ...(proof ? { proof } : {}) });
	}

	/** Arms a crash at the `nth` point whose label matches. */
	crashAt(at: CrashAt): void {
		this.crash = { ...at, seen: 0 };
	}

	/** Runs `fn` synchronously at the `nth` point matching `label` (a user acting mid-op). */
	when(label: RegExp, fn: () => void, nth = 1): void {
		this.hooks.push({ label, fn, nth });
	}

	/**
	 * Plans and executes `op` with a crash armed at `at`. Asserts the device
	 * died (the op never settled) and restarts it.
	 */
	async runAndCrash(op: PlanOp, at: CrashAt): Promise<JournalOp> {
		const row = await this.plan(op);
		const ctx = await this.ctx();
		this.crashAt(at);
		const state = { settled: false };
		execute(row, ctx).then(
			() => (state.settled = true),
			() => (state.settled = true),
		);
		for (let i = 0; i < 200 && !state.settled; i++) await flush();
		if (state.settled) throw new Error(`the op did not reach the crash point ${String(at.label)}`);
		this.restart();
		return row;
	}

	/** New app epoch: fresh connection; disk, IndexedDB and server survive. */
	restart(): void {
		this.crash = null;
		this.crashNext = false;
		this.app = this.sched.actor("A");
		this.ui = this.sched.actor("A/ui");
		this.remote = this.server.connect("A", () => this.app);
		this.queued.length = 0;
	}

	/** Recovery as at the start of the next cycle. */
	async recover(local?: LocalOrphans): Promise<RecoveryReport> {
		return recover(
			{
				remote: this.remote,
				fs: this.vault,
				host: this.vault,
				kv: this.kv,
				clock: this.clock,
				device: this.device,
				randomBytes: this.randomBytes,
				enqueue: (op) => this.queued.push(op),
			},
			local,
		);
	}

	/** Local temporaries, set-aside and partial files on disk, as the scan reports them. */
	localOrphans(): LocalOrphans {
		const paths = [...this.vault.files().keys()];
		return {
			localTemps: paths.filter((p) => p.includes(".obsidx-tmp")),
			displaced: paths.filter((p) => p.startsWith(".obsidx/displaced/")),
			partials: paths.filter((p) => p.startsWith(".obsidx/partial/")),
		};
	}

	advance(ms: number): Promise<void> {
		return this.sched.advance(ms);
	}

	// ------------------------------------------------------------ inspection

	rows<S extends StoreName>(store: S): Map<string, StoreRows[S]> {
		return new Map(this.kv.dump(store));
	}

	journal(): JournalOp[] {
		return [...this.rows("journal").values()];
	}

	/** Path → text of every remote file under the root (`.obsidx/` included). */
	remoteTree(): Map<string, string> {
		const out = new Map<string, string>();
		for (const [path, f] of this.server.tree(this.rootUuid)) {
			const bytes = this.server.blob(f.fileId) ?? new Uint8Array(0);
			out.set(path, new TextDecoder().decode(bytes));
		}
		return out;
	}

	/** Remote user paths (outside `.obsidx/`) → text. */
	remoteFiles(): Map<string, string> {
		return new Map([...this.remoteTree()].filter(([p]) => !p.startsWith(".obsidx/")));
	}

	/** Archived names (under `.obsidx/archive/`) → text. */
	archive(): Map<string, string> {
		const out = new Map<string, string>();
		for (const [p, t] of this.remoteTree()) if (p.startsWith(".obsidx/archive/")) out.set(baseNameOf(p), t);
		return out;
	}

	/** Local user files (outside `.obsidx/`) → text. */
	localFiles(): Map<string, string> {
		const out = new Map<string, string>();
		for (const p of this.vault.files().keys()) if (!p.startsWith(".obsidx/")) out.set(p, this.vault.text(p) ?? "");
		return out;
	}

	/** I1 (no loss) and I6 (no residue) on this device: the violations (empty = hold). */
	violations(): string[] {
		const lost = checkNoLoss(this.ledger, collectRecoverable(this.server, [this.vault]));
		const residue = checkNoResidue({
			remotePaths: this.server.tree(this.rootUuid).keys(),
			devices: [{ name: "A", paths: this.vault.files().keys(), journal: this.journal() }],
		});
		return [...lost, ...residue];
	}

	/** Labels of the device's points, for crash-point tests. */
	private onPoint(actor: ActorRef, label: string): void {
		if (actor.name !== "A") return;
		this.labels.push(label);
		for (const h of [...this.hooks]) {
			if (!h.label.test(label) || --h.nth > 0) continue;
			this.hooks.splice(this.hooks.indexOf(h), 1);
			h.fn();
		}
		if (this.crashNext) {
			this.crashNext = false;
			this.sched.crash(actor);
			return;
		}
		const c = this.crash;
		if (!c?.label.test(label)) return;
		c.seen++;
		if (c.seen !== (c.nth ?? 1)) return;
		this.crash = null;
		if (c.after === true) this.crashNext = true;
		else this.sched.crash(actor);
	}
}
