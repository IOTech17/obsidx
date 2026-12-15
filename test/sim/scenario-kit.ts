/**
 * Small driver over SimWorld for the engine scenarios (§10): devices running
 * the real engine, user scripts, sync rounds with time advancing past the
 * confirmation delays, and the invariant checks I1–I7 on the final state.
 */

import type { CycleReport } from "../../src/sync/engine";
import { ancestorsOf, baseNameOf, hasForbiddenName, parseArchiveName } from "../../src/sync/paths";
import { DEFAULT_PROOF_DELAY_MS } from "../../src/sync/planner";
import { downloadCap, readCap, uploadable } from "../../src/sync/stream";
import type { BaseRow, FolderBaseRow, JournalOp } from "../../src/sync/types";
import { type SimDevice, type SimDeviceOptions, SimWorld, type SimWorldOptions } from "./device";
import { type EngineHandle, realEngine, type RealEngineOptions } from "./engine-runner";
import type { FakeInternxtOptions } from "./fake-internxt";
import type { FakeVaultOptions, VaultUser } from "./fake-vault";
import {
	checkConvergence,
	checkForbiddenCalls,
	checkIdempotence,
	checkIntents,
	checkNoLoss,
	checkNoResidue,
	collectJournal,
	collectRecoverable,
	collectRemote,
	type CycleStats,
	cycleStats,
	type DeviceView,
	type Intent,
	snapshotCounters,
	type Violations,
} from "./invariants";
import type { ActorRef } from "./scheduler";

export interface KitDevice {
	name: string;
	vault?: FakeVaultOptions;
	profile?: SimDeviceOptions["profile"];
	skewMs?: number;
	/** Payload limits checked on this device (default: the mobile ones on a mobile vault, none otherwise). */
	bridge?: SimDeviceOptions["bridge"];
}

export interface KitOptions {
	seed?: number;
	devices: KitDevice[];
	server?: FakeInternxtOptions;
	engine?: RealEngineOptions;
	restart?: SimWorldOptions["restart"];
	/** Replay of a recorded choice trace (shrinking). */
	replay?: readonly number[];
}

function asError(e: unknown): Error {
	return e instanceof Error ? e : new Error(JSON.stringify(e));
}

/** Margin added to the deletion proof delay between rounds (§9). */
const ROUND_MARGIN_MS = 1_000;

export class Kit {
	readonly world: SimWorld;
	readonly devices: SimDevice[];
	readonly vaultName: string;
	/** Gap between rounds: the confirmation delay, i.e. the deletion proof delay plus a margin (§9). */
	readonly roundGapMs: number;

	constructor(opts: KitOptions) {
		this.world = new SimWorld({
			seed: opts.seed ?? 1,
			server: { maxLagMs: 0, instanceSkewMs: 0, ...opts.server },
			...(opts.restart ? { restart: opts.restart } : {}),
			...(opts.replay ? { replay: opts.replay } : {}),
		});
		this.vaultName = opts.engine?.vaultName ?? "V";
		this.world.server.confineFolderMoves(() => this.rootUuid());
		this.roundGapMs = (opts.engine?.proofDelayMs ?? DEFAULT_PROOF_DELAY_MS) + ROUND_MARGIN_MS;
		const factory = realEngine(this.world.server.accountRoot, opts.engine);
		this.devices = opts.devices.map((d) => {
			const o: SimDeviceOptions = { name: d.name, factory };
			if (d.vault) o.vault = d.vault;
			if (d.profile) o.profile = d.profile;
			if (d.skewMs !== undefined) o.skewMs = d.skewMs;
			if (d.bridge !== undefined) o.bridge = d.bridge;
			return this.world.addDevice(o);
		});
	}

	dev(name: string): SimDevice {
		const d = this.devices.find((x) => x.name === name);
		if (!d) throw new Error(`no device ${name}`);
		return d;
	}

	handle(d: SimDevice | string): EngineHandle {
		const dev = typeof d === "string" ? this.dev(d) : d;
		if (!dev.engine) throw new Error(`${dev.name} is not running`);
		return dev.engine as EngineHandle;
	}

	startAll(): void {
		for (const d of this.devices) if (!d.running) d.start();
	}

	/** One engine cycle of `d`, run to completion; throws the cycle's error. */
	async cycle(d: SimDevice | string): Promise<CycleReport | null> {
		const dev = typeof d === "string" ? this.dev(d) : d;
		const task = dev.cycle();
		await this.world.run();
		if (task.error !== undefined) throw asError(task.error);
		if (!task.done || !dev.running) return null;
		const reports = this.handle(dev).reports;
		return reports[reports.length - 1] ?? null;
	}

	/** One cycle on each named device, all at once (interleaved by the scheduler). */
	async concurrent(names: readonly string[]): Promise<void> {
		const tasks = names.map((n) => this.dev(n).cycle());
		await this.world.run();
		for (const t of tasks) if (t.error !== undefined) throw asError(t.error);
	}

	/** Advances virtual time by `ms` (timers, autosaves and delays fire). */
	async wait(ms: number): Promise<void> {
		this.world.spawn("kit:wait", (me: ActorRef) => this.world.sched.sleep(me, ms));
		await this.world.run();
	}

	/** Runs a user script as its own actor, to completion. */
	async act(name: string, fn: () => Promise<void>): Promise<void> {
		const task = this.world.spawn(name, fn);
		await this.world.run();
		if (task.error !== undefined) throw asError(task.error);
	}

	user(d: SimDevice | string): VaultUser {
		return (typeof d === "string" ? this.dev(d) : d).user();
	}

	/** `n` rounds: every running device cycles once, then time moves past the confirmation delay. */
	async rounds(n: number, names?: readonly string[]): Promise<void> {
		for (let i = 0; i < n; i++) {
			for (const d of this.devices) {
				if (names && !names.includes(d.name)) continue;
				if (d.running) await this.cycle(d);
			}
			await this.wait(this.roundGapMs);
		}
	}

	/** Uuid of `/Obsidian/<vault>`, or undefined before the first link. */
	rootUuid(): string | undefined {
		const s = this.world.server;
		const obsidian = s
			.allFolders()
			.find((f) => f.parentUuid === s.accountRoot && f.plainName === "Obsidian" && f.status === "EXISTS");
		return s
			.allFolders()
			.find((f) => f.parentUuid === obsidian?.uuid && f.plainName === this.vaultName && f.status === "EXISTS")
			?.uuid;
	}

	/** Remote `path → sha` (outside `.obsidx/`). */
	remote(): Map<string, string | undefined> {
		const root = this.rootUuid();
		return root ? collectRemote(this.world.server, root) : new Map<string, string | undefined>();
	}

	/**
	 * Device views for I2/I5. Suspended paths are out of a device's scope
	 * (§6 "Lignes suspendues"): on a case-insensitive device, remote paths
	 * that differ only by case (§2 "Occupant") and the subtrees of remote
	 * folders that differ only by case (§2 "Casse"); a name forbidden on the
	 * device's platform (§2 "Autres cas"); and a local path whose base uuid
	 * was renamed remotely onto such a path ("renommage distant vers un
	 * chemin exclu ici"), or into `.obsidx/` under a name that is not an
	 * archive name, a name excluded everywhere (§2 "Devenir de u0", 1). A
	 * remote file and a remote folder of the same path (V13; same folded path
	 * on a case-insensitive device) are suspended with the folder's subtree
	 * (§2 "Fichier et dossier homonymes"). A
	 * remote file above the device's download limit, or a local one above
	 * its upload limit that differs from the remote, is too large there (§7,
	 * suspended, reported).
	 */
	views(): DeviceView[] {
		const root = this.rootUuid();
		const tree = root
			? this.world.server.tree(root)
			: new Map<string, { uuid: string; size: number; sha: string | undefined }>();
		const folded = new Map<string, number>();
		for (const p of tree.keys()) folded.set(p.toLowerCase(), (folded.get(p.toLowerCase()) ?? 0) + 1);
		const collides = (p: string): boolean => (folded.get(p.toLowerCase()) ?? 0) > 1;
		// Folders differing only by case: their whole subtrees are suspended there (§2 "Casse").
		const remoteDirs = this.remoteFolders();
		const foldedDirs = new Map<string, number>();
		for (const p of remoteDirs) foldedDirs.set(p.toLowerCase(), (foldedDirs.get(p.toLowerCase()) ?? 0) + 1);
		const collidedDirs = new Set([...foldedDirs].filter(([, n]) => n > 1).map(([p]) => p));
		const underCollidedDir = (p: string): boolean =>
			[...ancestorsOf(p), p].some((dir) => collidedDirs.has(dir.toLowerCase()));
		return this.devices
			.filter((d) => !this.world.gone.has(d.name))
			.map((d) => {
				const view: DeviceView = {
					name: d.name,
					files: d.vault.files(),
					caseInsensitive: !d.profile.caseSensitive,
					folders: d.vault.folders(),
				};
				const key = (p: string): string => (d.profile.caseSensitive ? p : p.toLowerCase());
				// A file and a folder at one key (V13): both suspended here, the folder with its subtree.
				const dirKeys = new Set([...remoteDirs].map(key));
				const homonyms = new Set([...tree.keys()].map(key).filter((p) => dirKeys.has(p)));
				const underHomonym = (p: string): boolean =>
					[...ancestorsOf(p), p].some((dir) => homonyms.has(key(dir)));
				// The remote file at a local path: by folded key on a case-insensitive device.
				const remoteSize = new Map<string, number>();
				for (const [p, f] of tree) remoteSize.set(key(p), Math.max(remoteSize.get(key(p)) ?? 0, f.size));
				// Too large here (§7): a remote file above the download limit, a local one above the read limit, or a
				// local one this device cannot upload that differs from the remote (kept here, reported, never sent).
				const remoteSha = new Map<string, string | undefined>();
				for (const [p, f] of tree) remoteSha.set(key(p), f.sha);
				const tooLarge = (p: string): boolean => {
					const local = d.vault.sizeOf(p) ?? 0;
					if ((remoteSize.get(key(p)) ?? 0) > downloadCap(d.profile, p)) return true;
					if (local > readCap(d.profile, p)) return true;
					return !uploadable(d.profile, p, local) && view.files.get(p) !== remoteSha.get(key(p));
				};
				const excluded = (p: string): boolean =>
					hasForbiddenName(p, d.profile.platform) ||
					(!d.profile.caseSensitive && (collides(p) || underCollidedDir(p))) ||
					underHomonym(p) ||
					tooLarge(p);
				const unarchived = (p: string): boolean =>
					p.startsWith(".obsidx/") && parseArchiveName(baseNameOf(p)) === null;
				const excludedUuids = new Set(
					[...tree].filter(([p]) => excluded(p) || unarchived(p)).map(([, f]) => f.uuid),
				);
				const renamedAway = new Set(
					this.base(d)
						.filter(([, row]) => excludedUuids.has(row.uuid))
						.map(([p]) => key(p)),
				);
				// A folder renamed or moved remotely onto a path suspended here cannot follow (§2 "Dossiers"): it
				// stays at its old path with its subtree, out of this device's scope like a file renamed away.
				const folderPaths = root ? this.world.server.folderPaths(root) : new Map<string, string>();
				const awayFolders = this.folderBase(d)
					.filter((row) => {
						const now = folderPaths.get(row.uuid);
						return now !== undefined && key(now) !== key(row.path) && excluded(now);
					})
					.map((row) => key(row.path));
				const awayFolder = (p: string): boolean =>
					awayFolders.some((f) => key(p) === f || key(p).startsWith(`${f}/`));
				if (excludedUuids.size > 0 || homonyms.size > 0 || (!d.profile.caseSensitive && collidedDirs.size > 0))
					view.inScope = (p) => !excluded(p) && !renamedAway.has(key(p)) && !awayFolder(p);
				return view;
			});
	}

	/** Remote folder paths under the vault root, `.obsidx/` excluded. */
	remoteFolders(): Set<string> {
		const root = this.rootUuid();
		if (!root) return new Set();
		return new Set(
			[...this.world.server.folderTree(root)].filter((p) => p !== ".obsidx" && !p.startsWith(".obsidx/")),
		);
	}

	/** Committed folder rows (store `folderBase`, §2 "Dossiers") of every database of a device's origin. */
	folderBase(d: SimDevice): FolderBaseRow[] {
		return d.origin.names().flatMap((n) => (d.origin.db(n)?.dump("folderBase") ?? []).map(([, r]) => r));
	}

	/** Paths of the committed folder rows of a device (see {@link folderBase}). */
	folderRows(d: SimDevice): Set<string> {
		return new Set(this.folderBase(d).map((r) => r.path));
	}

	/** Committed base rows of every database of a device's origin. */
	base(d: SimDevice): [string, BaseRow][] {
		return d.origin.names().flatMap((n) => d.origin.db(n)?.dump("base") ?? []);
	}

	journal(d: SimDevice): JournalOp[] {
		return collectJournal(
			d.origin
				.names()
				.map((n) => d.origin.db(n))
				.filter((db) => db !== undefined),
		);
	}

	/** I3 on every running device: two more cycles, zero writes, nothing rehashed twice in a row. */
	async idempotence(): Promise<Violations> {
		const out: Violations = [];
		for (const d of this.devices) {
			if (!d.running) continue;
			const stats: CycleStats[] = [];
			for (let i = 0; i < 2; i++) {
				const before = snapshotCounters(d.remote?.writes ?? 0, d.vault);
				await this.cycle(d);
				stats.push(cycleStats(before, snapshotCounters(d.remote?.writes ?? 0, d.vault), d.vault));
				await this.wait(this.roundGapMs);
			}
			out.push(...checkIdempotence(stats).map((v) => `${d.name}: ${v}`));
		}
		return out;
	}

	/** I1, I2, I6, forbidden calls, bridge payloads over the mobile limits and background errors on the current state. */
	baseline(opts: { converge?: boolean; ignore?: (path: string) => boolean } = {}): Violations {
		const s = this.world.server;
		const root = this.rootUuid();
		const out: Violations = [
			...this.world.sched.errors.map((e) => `error in ${e.actor}: ${String(e.error)}`),
			...checkNoLoss(
				this.world.ledger,
				collectRecoverable(
					s,
					this.devices.map((d) => d.vault),
				),
			),
			...checkForbiddenCalls(s),
			...this.devices.flatMap((d) => d.bridge?.violations ?? []),
		];
		if (opts.converge !== false)
			out.push(...checkConvergence(this.remote(), this.views(), opts.ignore, this.remoteFolders()));
		out.push(
			...checkNoResidue({
				remotePaths: root ? s.tree(root).keys() : [],
				devices: this.devices
					.filter((d) => !this.world.gone.has(d.name))
					.map((d) => ({ name: d.name, paths: d.vault.files().keys(), journal: this.journal(d) })),
			}),
		);
		return out;
	}

	intents(intents: readonly Intent[]): Violations {
		return checkIntents(intents, this.remote(), this.views());
	}
}
