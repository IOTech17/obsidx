/**
 * Simulated devices and world (§10). No engine exists yet: a device runs
 * whatever {@link EngineFactory} it is given, built from the ports of
 * src/sync/types.ts. A device owns what survives a crash (vault disk,
 * IndexedDB origin, localStorage) and recreates what does not (engine
 * instance, connection, open editor buffers) on every start.
 */

import type {
	Clock,
	DeviceProfile,
	EditorHost,
	InstanceStore,
	KvStore,
	SyncRemote,
	VaultFs,
} from "../../src/sync/types";
import { BridgeGuard, type BridgeLimits, MOBILE_BRIDGE } from "./bridge";
import { FakeClock } from "./clock";
import { FakeInternxt, type FakeInternxtOptions, type FaultRates, type RemoteConnection } from "./fake-internxt";
import { FakeVault, type FakeVaultOptions, VaultUser } from "./fake-vault";
import { InMemoryInstanceStore, KvOrigin } from "./kv";
import { VersionLedger } from "./ledger";
import { IdGen, Rng } from "./rng";
import { type ActorRef, type RunOptions, Scheduler, type SchedulerOptions, type Task } from "./scheduler";

/** What the engine gets on a device. */
interface EngineDeps {
	remote: SyncRemote;
	fs: VaultFs;
	host: EditorHost;
	/**
	 * Opens an IndexedDB database of this install's origin by name
	 * (`obsidx/<linkedVaultId>/<instanceId>`, §1). src/sync/types.ts has
	 * KvStore but no factory; this is the harness's stand-in.
	 */
	openKv(name: string): KvStore;
	instance: InstanceStore;
	clock: Clock;
	device: DeviceProfile;
}

/** The engine as the harness drives it. */
export interface DeviceEngine {
	/** One sync cycle (§2). Called by the harness, never concurrently on one device. */
	cycle(): Promise<void>;
}

export type EngineFactory = (deps: EngineDeps) => DeviceEngine;

const MiB = 1024 * 1024;

/** The "maximum file size" setting's default (DEFAULT_MAX_FILE_SIZE_MIB of src/plugin/platform-info.ts). */
const LARGE_MAX = 1024 * MiB;

/**
 * Mobile profile fields when every chunked path works: deviceProfile() of
 * src/plugin/platform-info.ts with chunkedReady capabilities and the
 * default setting (checked equal by test/chunked-sim.test.ts). Downloads up
 * to 1 GiB in chunks; uploads one body up to 20 MiB and, from 100 MiB, in
 * multipart parts. A mobile vault without these capabilities keeps the
 * 20 MiB whole-file cap.
 */
export const MOBILE_CHUNKED: Pick<
	DeviceProfile,
	"maxUploadSize" | "maxSinglePartUpload" | "maxDownloadSize" | "chunkAbove" | "maxNoteSize"
> = {
	maxUploadSize: LARGE_MAX,
	maxSinglePartUpload: 20 * MiB,
	maxDownloadSize: LARGE_MAX,
	chunkAbove: 4 * MiB,
	maxNoteSize: 20 * MiB,
};

/** MOBILE_CHUNKED without a visible `etag` header: no multipart upload, so one body up to 20 MiB only. */
export const MOBILE_CHUNKED_NO_ETAG: Pick<
	DeviceProfile,
	"maxUploadSize" | "maxDownloadSize" | "chunkAbove" | "maxNoteSize"
> = {
	maxUploadSize: 20 * MiB,
	maxDownloadSize: LARGE_MAX,
	chunkAbove: 4 * MiB,
	maxNoteSize: 20 * MiB,
};

/** Desktop profile fields when every chunked path works (deviceProfile() on desktop, default setting). */
export const DESKTOP_LARGE: Pick<DeviceProfile, "maxUploadSize" | "maxDownloadSize" | "chunkAbove" | "maxNoteSize"> = {
	maxUploadSize: LARGE_MAX,
	maxDownloadSize: LARGE_MAX,
	chunkAbove: 100 * MiB - 1,
	maxNoteSize: 100 * MiB - 1,
};

/** Placeholder until the engine exists: a cycle that does nothing. */
export const idleEngine: EngineFactory = () => ({ cycle: async () => undefined });

export interface SimDeviceOptions {
	name: string;
	factory: EngineFactory;
	profile?: Partial<DeviceProfile>;
	vault?: FakeVaultOptions;
	/** Device clock − true time, ms. */
	skewMs?: number;
	/** Faults of this device's connection (default: the server's). */
	faults?: FaultRates;
	/** Share an IndexedDB origin with another device (two vaults, one install). */
	origin?: KvOrigin;
	/** Bridge payload limits (default: {@link MOBILE_BRIDGE} on a mobile vault, none elsewhere). */
	bridge?: BridgeLimits | null;
}

export class SimDevice {
	readonly vault: FakeVault;
	readonly clock: FakeClock;
	readonly instance = new InMemoryInstanceStore();
	readonly origin: KvOrigin;
	/** What the next start gives the engine (the plugin rebuilds it from the probed capabilities). */
	profile: DeviceProfile;
	/** Mobile: the guard every vault and network payload of this device goes through. */
	readonly bridge: BridgeGuard | null;
	/** Every connection this device opened (one per start), for call budgets. */
	readonly connections: RemoteConnection[] = [];
	remote: RemoteConnection | null = null;
	engine: DeviceEngine | null = null;
	/** Starts so far. */
	starts = 0;
	private app: ActorRef | null = null;
	private inflight: Task | null = null;
	private ui: ActorRef | null = null;
	private lastApp: ActorRef;

	constructor(
		readonly world: SimWorld,
		private readonly opts: SimDeviceOptions,
	) {
		const sched = world.sched;
		this.lastApp = sched.actor(`${opts.name}:boot`);
		sched.crash(this.lastApp);
		this.clock = new FakeClock(sched, () => this.appRef(), opts.skewMs ?? 0);
		this.origin = opts.origin ?? new KvOrigin(sched);
		const caseSensitive = opts.vault?.caseSensitive ?? true;
		const mobile = opts.vault?.mobile ?? false;
		this.profile = {
			platform: mobile ? "android" : "linux",
			caseSensitive,
			mobile,
			maxUploadSize: mobile ? 20 * MiB : 100 * MiB,
			maxDownloadSize: mobile ? 20 * MiB : 100 * MiB,
			name: opts.name,
			...opts.profile,
		};
		this.vault = new FakeVault(
			opts.name,
			sched,
			world.rng,
			() => this.clock.now(),
			{ engine: () => this.appRef(), ui: () => this.ui },
			world.ledger,
			opts.vault,
		);
		const limits = opts.bridge === undefined ? (mobile ? MOBILE_BRIDGE : null) : opts.bridge;
		this.bridge = limits ? new BridgeGuard(opts.name, limits) : null;
		this.vault.bridge = this.bridge;
	}

	get name(): string {
		return this.opts.name;
	}

	get running(): boolean {
		return this.app !== null && this.world.sched.isAlive(this.app);
	}

	/** Opens the app: fresh actors, connection and engine; registered for crash injection. */
	start(): void {
		if (this.running) throw new Error(`${this.name} is already running`);
		const sched = this.world.sched;
		const app = sched.actor(this.name);
		this.app = app;
		this.lastApp = app;
		this.ui = sched.actor(`${this.name}/ui`);
		this.starts++;
		const remote = this.world.server.connect(
			this.name,
			() => app,
			this.opts.faults ? { faults: this.opts.faults } : {},
		);
		remote.bridge = this.bridge;
		this.remote = remote;
		this.connections.push(remote);
		this.engine = this.opts.factory({
			remote,
			fs: this.vault,
			host: this.vault,
			openKv: (name) => this.origin.open(name, () => this.appRef()),
			instance: this.instance,
			clock: this.clock,
			device: this.profile,
		});
		sched.registerCrashable(app, () => {
			this.afterCrash();
		});
	}

	/**
	 * Runs one engine cycle as the app actor. A cycle already in flight is
	 * returned instead of starting another (the plugin's triggers coalesce the
	 * same way): one actor never runs two tasks at once.
	 */
	cycle(): Task {
		const engine = this.engine;
		if (!this.running || !engine || !this.app) throw new Error(`${this.name} is not running`);
		const inflight = this.inflight;
		if (inflight && !inflight.done && inflight.actor === this.app) return inflight;
		this.inflight = this.world.sched.spawn(this.app, () => engine.cycle());
		return this.inflight;
	}

	/** Clean quit: buffers saved, then the process ends. */
	close(): void {
		this.vault.appClosed(true);
		this.kill();
	}

	/** Process killed now (§10 "plantages"). */
	crash(): void {
		this.vault.appClosed(false);
		this.kill();
	}

	/** "IndexedDB effacée". */
	wipeIndexedDb(): void {
		this.origin.wipe();
	}

	/** "localStorage effacé". */
	wipeLocalStorage(): void {
		this.instance.clear();
	}

	/** A user (or external program) acting on this device's vault. */
	user(name = `${this.name}/user`): VaultUser {
		return this.vault.user(this.world.sched.actor(name));
	}

	private appRef(): ActorRef {
		return this.app ?? this.lastApp;
	}

	private kill(): void {
		const sched = this.world.sched;
		if (this.app) {
			sched.unregisterCrashable(this.app);
			sched.crash(this.app);
		}
		if (this.ui) sched.crash(this.ui);
		this.app = null;
		this.ui = null;
		this.engine = null;
		this.remote = null;
	}

	/** Crash injected by the scheduler: lose buffers, then maybe come back later. */
	private afterCrash(): void {
		this.vault.appClosed(false);
		if (this.ui) this.world.sched.crash(this.ui);
		this.app = null;
		this.ui = null;
		this.engine = null;
		this.remote = null;
		this.world.onDeviceCrash(this);
	}
}

export interface SimWorldOptions extends SchedulerOptions {
	seed: number;
	/** Replay of a recorded choice trace (shrinking). */
	replay?: readonly number[];
	server?: FakeInternxtOptions;
	/** After an injected crash: restart delay range, ms, and chance of never coming back. */
	restart?: { minMs: number; maxMs: number; neverRate?: number };
}

/** Scheduler, server, ledger and devices of one simulation run. */
export class SimWorld {
	readonly rng: Rng;
	readonly ids: IdGen;
	readonly sched: Scheduler;
	readonly ledger = new VersionLedger();
	readonly server: FakeInternxt;
	readonly devices: SimDevice[] = [];
	/** Devices that crashed and will never come back. */
	readonly gone = new Set<string>();

	constructor(private readonly opts: SimWorldOptions) {
		this.rng = new Rng(opts.seed, opts.replay);
		this.ids = new IdGen(opts.seed);
		this.sched = new Scheduler(this.rng, opts);
		this.server = new FakeInternxt(this.sched, this.rng, this.ids, this.ledger, opts.server);
	}

	addDevice(opts: SimDeviceOptions): SimDevice {
		const d = new SimDevice(this, opts);
		this.devices.push(d);
		return d;
	}

	/** A non-engine client (web app, other tools) acting as its own actor. */
	webClient(name = "web"): RemoteConnection {
		const actor = this.sched.actor(name);
		return this.server.connect(name, () => actor, { engine: false });
	}

	/** Runs `fn` as a new actor (user scripts, chaos). */
	spawn(name: string, fn: (actor: ActorRef) => Promise<void>): Task {
		const actor = this.sched.actor(name);
		return this.sched.spawn(actor, () => fn(actor));
	}

	run(opts?: RunOptions): Promise<"idle" | "until"> {
		return this.sched.run(opts);
	}

	/** @internal Restart policy after an injected crash. */
	onDeviceCrash(d: SimDevice): void {
		const r = this.opts.restart;
		if (!r || this.rng.chance(r.neverRate ?? 0, "never-return")) {
			this.gone.add(d.name);
			return;
		}
		const delay = this.rng.between(r.minMs, r.maxMs, "restart-delay");
		this.spawn(`${d.name}:restarter`, async (me) => {
			await this.sched.sleep(me, delay);
			if (d.running) return;
			d.start();
			d.cycle();
		});
	}
}
