/**
 * Device runner for the real engine (§10): a simulated device links its vault
 * (src/sync/link.ts) on its first cycle after each start, then runs real
 * {@link SyncEngine} cycles against FakeInternxt, FakeVault (VaultFs and
 * EditorHost) and the in-memory IndexedDB of its origin, on its own skewed
 * clock. Crashes come from the scheduler (SimWorld restart policy or
 * `device.crash()`): the next start builds a fresh engine on the same disk
 * and stores, so only committed transactions survive.
 *
 * Randomness of the engine (opIds, instanceId, vaultId) comes from a
 * per-device counter generator, independent of the choice trace, so shrinking
 * never makes two opIds collide.
 */

import { type CycleOptions, type CycleReport, SyncEngine } from "../../src/sync/engine";
import { classify } from "../../src/sync/errors";
import { type LinkResult, openVault } from "../../src/sync/link";
import { CONFIG_SYNC_NONE, makeInScope, type ScopeSettings } from "../../src/sync/scope";
import type { MassDeleteLimits } from "../../src/sync/types";
import type { DeviceEngine, EngineFactory } from "./device";
import { IdGen } from "./rng";

export interface RealEngineOptions {
	/** Vault name, so the root is `/Obsidian/<vaultName>`. Default "V". */
	vaultName?: string;
	/** Scope settings per device name (default: nothing of `.obsidian/`, no exclusion). */
	scope?: (device: string) => ScopeSettings;
	/** Mass-delete guard per device name (default: off, as the setting). */
	massDelete?: (device: string) => MassDeleteLimits | undefined;
	/** Deletion proof delay (the setting; default: the engine's, 15 s). */
	proofDelayMs?: number;
}

/** The engine side of a running device, as scenarios inspect it. */
export interface EngineHandle extends DeviceEngine {
	/** Null until the first cycle linked the vault. */
	engine: SyncEngine | null;
	/** Reports of the cycles of this start, in order. */
	readonly reports: CycleReport[];
	/** Set when linking refused to proceed (a lost marker is never recreated). */
	linkStop: string | null;
	/** The next cycle runs with these options (e.g. the user confirmed a mass deletion). */
	nextOptions: CycleOptions;
}

const DEFAULT_SCOPE: ScopeSettings = { configDir: ".obsidian", config: CONFIG_SYNC_NONE, exclude: [] };

/** Small stable hash of a device name, to seed its generator. */
function nameSeed(name: string): number {
	let h = 2166136261;
	for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619);
	return h >>> 0;
}

/**
 * An EngineFactory running the real engine. `accountRoot` is the
 * FakeInternxt account root (Session.rootFolderUuid).
 */
export function realEngine(accountRoot: string, opts: RealEngineOptions = {}): EngineFactory {
	const gens = new Map<string, IdGen>();
	const detach = new Map<string, () => void>();
	return (deps) => {
		const name = deps.device.name;
		let gen = gens.get(name);
		if (!gen) {
			gen = new IdGen(nameSeed(name));
			gens.set(name, gen);
		}
		const g = gen;
		const randomBytes = (n: number): Uint8Array => {
			const hex = g.hex(Math.min(32, 2 * n)).padEnd(2 * n, "0");
			return Uint8Array.from({ length: n }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
		};
		// The previous start's listener belongs to a dead engine.
		detach.get(name)?.();
		detach.delete(name);
		const settings = opts.scope?.(name) ?? DEFAULT_SCOPE;
		const scopeHash = JSON.stringify(settings);
		const inScope = makeInScope(settings);
		const massDelete = opts.massDelete?.(name);
		/** Cycles of one start run one after the other (the restarter and a driver may both ask). */
		let chain: Promise<void> = Promise.resolve();
		const handle: EngineHandle = {
			engine: null,
			reports: [],
			linkStop: null,
			nextOptions: {},
			cycle() {
				const next = chain.then(run, run);
				chain = next.catch(() => undefined);
				return next;
			},
		};
		/**
		 * Links the vault; a remote error worth retrying (lagging replica 404,
		 * concurrent 409, transient, 401) leaves it for the next cycle, as the
		 * plugin's next trigger would.
		 */
		async function link(): Promise<LinkResult | null> {
			try {
				return await openVault({
					remote: deps.remote,
					fs: deps.fs,
					instance: deps.instance,
					openKv: (db) => deps.openKv(db),
					clock: deps.clock,
					randomBytes,
					accountRootUuid: accountRoot,
					vaultName: opts.vaultName ?? "V",
					scopeHash,
				});
			} catch (e) {
				if (classify(e) === "fatal" || classify(e) === "local-io") throw e;
				return null;
			}
		}
		async function run(): Promise<void> {
			if (!handle.engine) {
				const linked = await link();
				if (linked === null) return;
				if (!linked.ok) {
					handle.linkStop = linked.reason;
					return;
				}
				handle.linkStop = null;
				handle.engine = new SyncEngine({
					remote: deps.remote,
					fs: deps.fs,
					host: deps.host,
					kv: linked.kv,
					clock: deps.clock,
					device: deps.device,
					inScope,
					scopeHash,
					randomBytes,
					mirrorText: linked.mirrorText,
					configDir: settings.configDir,
					...(massDelete ? { massDelete } : {}),
					...(opts.proofDelayMs === undefined ? {} : { proofDelayMs: opts.proofDelayMs }),
				});
				detach.set(name, handle.engine.attach());
			}
			const options = handle.nextOptions;
			handle.nextOptions = {};
			handle.reports.push(await handle.engine.cycle(options));
		}
		return handle;
	};
}
