/**
 * Sync controller (docs/SYNC_DESIGN.md §9, integration plan §3): turns the
 * triggers (startup, resume, local changes, manual, confirmation cycles) into
 * engine cycles, one at a time, and the cycle outcomes into a status plus
 * one-shot UI hooks (re-login, mass-delete confirmation, stopped sync,
 * conflicts, unexpected error).
 *
 * Free of `obsidian` and of the UI on purpose: the plugin injects the engine
 * opener, the cross-instance lock, timers and hooks, so every timing rule is
 * unit-tested with fake timers.
 *
 * - All triggers feed one scheduler: a single timer armed on the earliest due
 *   time. A local change re-arms its own debounce entry.
 * - Single flight: a trigger during a cycle queues exactly one rerun. Across
 *   windows and plugin reloads, each cycle runs under `withLock`; a busy lock
 *   retries in 60 s.
 * - `auth` and `stopped` block automatic triggers; a manual request still
 *   runs (after a login, or to re-check a root restored from the trash).
 * - Offline is silent: backoff 1, 5, then 15 min, or a cycle on `online`.
 * - Unexpected errors surface once through a fixed message; only the error
 *   name reaches the log (never a message that could carry a path or secret).
 * - Suspended (§9 "Suspension", v3.35), by the user or automatically on a server answer the plugin does not
 *   understand: no trigger starts a cycle, not even a manual one, until the user resumes. Persisted per device.
 *   A running cycle ends at its next safe point (`shouldStop`). Takes precedence over every other state.
 * - A server anomaly also requests a full listing (v3.36): a dropped item may sit behind the delta high-water.
 *   Persisted at once, sent with every cycle until one completes a full listing during which no anomaly came.
 */

import { classify, serverAnomaly } from "../sync/errors";
import type { RootStop } from "../sync/root-guard";
import type { DeleteConfirmation, MassDeletePause, RestoreRequest } from "../sync/types";
import { t } from "./i18n";

/** The part of SyncEngine the controller drives. */
interface CycleEngine {
	attach(): () => void;
	cycle(opts?: {
		deleteConfirmed?: readonly DeleteConfirmation[];
		restores?: readonly RestoreRequest[];
		shouldStop?: () => boolean;
		fullListing?: number;
	}): Promise<CycleReportLike>;
	status(): { state: string; done?: number; total?: number };
}

/** The fields of CycleReport the controller reads. */
interface CycleReportLike {
	executed: number;
	aborted: number;
	paused: MassDeletePause[];
	conflicts: string[];
	/** Notes auto-merged by the cycle (§5). */
	merged?: readonly string[];
	/** Archived versions written back by the cycle (§2 "Versions précédentes"). */
	restored?: readonly string[];
	/** Folder moves committed onto a key another item's row holds, found only at their commit (§2). */
	ontoStrangers?: readonly { folder: string; key: string }[];
	nextCycleInMs: number | null;
	stopped?: RootStop | "auth";
	notices?: readonly { path: string; reason: string }[];
	/** False when the cycle ended before planning (offline, stopped): its notices say nothing. */
	planned?: boolean;
	/** The cycle ended at a safe point because `shouldStop` said so (suspension). */
	interrupted?: boolean;
	/** The cycle completed a full listing of the remote vault. */
	fullListing?: boolean;
}

/** An opened, linked vault: the engine plus what the controller needs around it. */
export interface EngineHandle {
	engine: CycleEngine;
	/** `obsidx:<linkedVaultId>:<instanceId>`: one cycle at a time across windows and reloads. */
	lockName: string;
	/** The engine's scope predicate: out-of-scope changes do not arm the debounce. */
	inScope(path: string): boolean;
	/** Closes the database; called once no cycle is running. */
	close(): void;
}

export type OpenResult =
	({ ok: true } & EngineHandle) | { ok: false; reason: "signed-out" | "unlinked" | "marker-missing" };

export type ControllerStatus =
	| { state: "signed-out" }
	| { state: "unlinked" }
	/** Opened, no cycle has checked the remote yet (an offline start must not read "up to date"). */
	| { state: "starting" }
	| { state: "idle" }
	| { state: "syncing"; done: number; total: number }
	| { state: "paused"; pauses: MassDeletePause[] }
	| { state: "stopped"; reason: RootStop }
	| { state: "auth" }
	| { state: "offline" }
	| { state: "error" }
	/** Suspended by the user, or automatically on a server answer the plugin does not understand (§9). */
	| { state: "suspended"; suspension: Suspension };

/**
 * Why sync is suspended on this device (§9 "Suspension"). `anomaly`: the automatic pause; `detail` names the
 * operation and the shape reason or HTTP status (errors.ts serverAnomaly, dto.ts reasons), never a value.
 */
export type Suspension = { reason: "manual" } | { reason: "anomaly"; detail: string };

/** Per-device store of the suspension (local storage, never data.json: it may be synced, §8). */
export interface SuspensionStore {
	load(): Suspension | null;
	save(s: Suspension | null): void;
	/** The pending full-listing request (v3.36): a counter bumped by each anomaly, or null. */
	loadFullListing(): number | null;
	saveFullListing(request: number | null): void;
}

/** One-shot side effects, wired by the plugin to Notices, modals and the log view. */
export interface ControllerHooks {
	/** Entering `auth` (once per condition); the status shows it, the status bar offers to log in. */
	authRequired(): void;
	/** A new mass-delete pause (§6): open the confirmation modal. */
	massDeletePaused(pauses: readonly MassDeletePause[]): void;
	/** Entering `stopped` (§2 step 2), once per reason; the status shows it (*Recréer le marqueur* for a lost marker). */
	stopped(reason: RootStop): void;
	/** Conflict copies created by the last cycle. */
	conflicts(paths: readonly string[]): void;
	/** Notes auto-merged by the last cycle (§5): one Notice for the cycle, whatever their number. */
	merged(paths: readonly string[]): void;
	/**
	 * Empty folders found only on the Drive by the one-time folder migration, recreated here (§2
	 * "Dossiers"): one Notice, since deleting one here now deletes it on every device.
	 */
	foldersRecreated(paths: readonly string[]): void;
	/**
	 * A file and a folder of the same name on the Drive (V13), which this device cannot hold: both are skipped
	 * until the user renames one in Internxt (§2 "Fichier et dossier homonymes"). Called when the list changes.
	 */
	fileFolderCollisions(paths: readonly string[]): void;
	/**
	 * Version restores of the last cycle (§2 "Versions précédentes"): `restored` were written here (sent by the
	 * next cycle), `blocked` could not run (file not in sync, copy path taken, version gone or too large),
	 * `notRun` never reached planning (another window was syncing, the cycle failed or stopped): to request again.
	 */
	restores(restored: readonly string[], blocked: readonly string[], notRun: readonly string[]): void;
	/** Unexpected error: one Notice from a fixed message. Gets the error name only. */
	failed(errorName: string): void;
	/** Sync was suspended automatically on a server anomaly (§9): a persistent alert names the detail. */
	autoSuspended(detail: string): void;
	/** A manual sync request while suspended: tell the user, nothing runs. */
	syncSuspended(): void;
	/** One line for the in-memory sync log (op counts, error names; never secrets). */
	log(line: string): void;
}

interface ControllerTimers {
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
	now(): number;
}

export interface ControllerDeps {
	/** Restores the session and opens the linked vault (openVault + SyncEngine). May throw (offline, 401). */
	open(): Promise<OpenResult>;
	/** Runs `fn` under the named cross-instance lock, or returns "busy" (cycle-lock.ts). */
	withLock<T>(name: string, fn: () => Promise<T>): Promise<T | "busy">;
	/** Recreates the remote marker with the same vault id (link.ts recreateMarker). */
	recreateMarker(): Promise<void>;
	timers: ControllerTimers;
	isOnline(): boolean;
	/** Current debounce after the last local change (settings, default 30 s). */
	debounceMs(): number;
	/** Where the suspension of this device is kept across restarts. */
	suspension: SuspensionStore;
	hooks: ControllerHooks;
}

/** Why a cycle is asked for. `manual` runs even when sync is blocked (auth, stopped). */
export type TriggerReason = "manual" | "startup" | "change" | "resume" | "online" | "confirm" | "retry";

interface CycleRequest {
	manual: boolean;
	/** The pauses the user confirmed, exactly as shown (§6); null for any other cycle. */
	deleteConfirmed: readonly DeleteConfirmation[] | null;
	/** Archived versions the user chose to restore (§2 "Versions précédentes"); absent for any other cycle. */
	restores?: readonly RestoreRequest[];
}

const STARTUP_DELAY_MS = 10_000;
const RESUME_DELAY_MS = 2_000;
/** A resume within this time of the last cycle does not sync again. */
const RESUME_MIN_GAP_MS = 30_000;
const BUSY_RETRY_MS = 60_000;
/** Offline retry delays: 1 min, 5 min, then 15 min from the third on. */
const OFFLINE_BACKOFF_MS: readonly number[] = [60_000, 300_000];
const OFFLINE_MAX_BACKOFF_MS = 900_000;
const PROGRESS_POLL_MS = 1_000;
const OBSIDX_DIR = ".obsidx";

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** What confirming a pause covers: its folder subtrees and loose files, as shown. */
function confirmationOf(p: MassDeletePause): DeleteConfirmation {
	const folders: string[] = [];
	const files: string[] = [];
	for (const u of p.units) {
		if (u.kind === "folder") folders.push(u.path);
		else files.push(...u.paths);
	}
	return { side: p.side, folders, files };
}

export class SyncController {
	private handle: EngineHandle | null = null;
	private detach: (() => void) | null = null;
	private opening: Promise<void> | null = null;
	private current: ControllerStatus = { state: "signed-out" };
	private readonly listeners = new Set<(s: ControllerStatus) => void>();
	/** Due time per trigger kind; the single timer is armed on the earliest. */
	private readonly due = new Map<TriggerReason, number>();
	private timer: number | null = null;
	private progressTimer: number | null = null;
	private running: Promise<void> | null = null;
	private rerun: CycleRequest | null = null;
	/** Bumped by stop(): continuations of an older generation do nothing. */
	private generation = 0;
	private lastCycleEnd = -Infinity;
	private offlineStreak = 0;
	private pauses: MassDeletePause[] = [];
	private lastPauseKey = "";
	/** The auth/stopped/error condition the hooks were last told about; cleared by a normal cycle end. */
	private announced: string | null = null;
	/** Files last logged as too large for this device (logged again only when the list changes). */
	private tooLarge = "";
	/** Local files last logged as too large to upload from this device (logged again when the list changes). */
	private tooLargeUpload = "";
	/** Last logged list of paths whose name is forbidden on this platform (logged when it changes). */
	private forbidden = "";
	/** Last logged list of folders whose move waits on another move past its bound (logged when it changes). */
	private moveBlocked = "";
	/** Last logged list of ops postponed after repeated identical aborts (logged when it changes). */
	private postponed = "";
	/** Last reported file↔folder homonyms (reported again when the list changes). */
	private homonyms = "";
	/** The suspension in force (persisted), or null. */
	private suspended: Suspension | null;
	/** A server anomaly seen during the running cycle: it suspends sync when that cycle ends. */
	private anomaly: string | null = null;
	/** The pending full-listing request (persisted), or null (v3.36). */
	private fullListing: number | null;

	constructor(private readonly d: ControllerDeps) {
		this.suspended = d.suspension.load();
		this.fullListing = d.suspension.loadFullListing();
	}

	/** The suspension in force, or null. */
	suspension(): Suspension | null {
		return this.suspended;
	}

	/**
	 * Command *Suspend sync*: no trigger runs a cycle until {@link resume}; persisted across restarts. A running
	 * cycle ends at its next safe point (between two ops), as a restart would leave it (§4).
	 */
	suspend(): void {
		if (this.suspended !== null) return;
		this.enterSuspended({ reason: "manual" });
		this.d.hooks.log(t("synclog.suspended"));
	}

	/** Command *Resume sync*: lifts a manual or automatic suspension and runs one cycle. */
	resume(): void {
		if (this.suspended === null) return;
		this.suspended = null;
		this.anomaly = null;
		this.announced = null;
		this.d.suspension.save(null);
		this.d.hooks.log(t("synclog.resumed"));
		if (this.handle) this.setStatus({ state: "starting" });
		this.requestCycle("manual");
	}

	/**
	 * A server item dropped by the shape checks (dto.ts, reported by the client). An item we cannot parse may be
	 * a change we would miss: sync is suspended, at the next safe point of a running cycle (before its plan when
	 * the item came from its snapshot), at once otherwise.
	 */
	reportAnomaly(detail: string): void {
		// Before the page holding the item commits its high-water: a crash or a stop cannot lose the request.
		this.requestFullListing();
		if (this.suspended !== null) return;
		if (this.running) this.anomaly ??= detail;
		else this.autoSuspend(detail);
	}

	status(): ControllerStatus {
		return this.current;
	}

	/** Subscribes to status changes; returns the unsubscribe function. */
	onStatus(cb: (s: ControllerStatus) => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	/** Opens the vault if needed and schedules the startup cycle (10 s by default). */
	async start(delayMs = STARTUP_DELAY_MS): Promise<void> {
		// Suspended: not even the vault is opened (it reads the server); resume() starts again.
		if (this.suspended !== null) {
			this.setStatus({ state: "suspended", suspension: this.suspended });
			return;
		}
		if (!this.handle) {
			this.opening ??= this.open().finally(() => {
				this.opening = null;
			});
			await this.opening;
		}
		if (this.isOpen()) this.schedule("startup", delayMs);
	}

	/** A method, so TypeScript does not keep `handle` narrowed across an await. */
	private isOpen(): boolean {
		return this.handle !== null;
	}

	/** Stops every trigger and closes the engine once its running cycle ends. Safe to start() again. */
	async stop(state: "signed-out" | "unlinked" = "signed-out"): Promise<void> {
		await this.shutdown();
		this.setStatus({ state });
	}

	/** Rebuilds the engine (scope or merge settings changed) between cycles. */
	async rebuild(): Promise<void> {
		await this.shutdown();
		await this.start(this.d.debounceMs());
	}

	/** Manual or login request: runs as soon as possible, even when blocked; while suspended, only tells so. */
	requestCycle(reason: TriggerReason = "manual"): void {
		if (this.suspended !== null) {
			if (reason === "manual") this.d.hooks.syncSuspended();
			return;
		}
		this.schedule(reason, 0);
	}

	/**
	 * The user confirmed the paused mass deletion `pauses` (§6), as the modal showed it. Ignored when that pause
	 * is no longer the current one (a later cycle changed it, or sync stopped): the newer pause has its own modal.
	 * The engine then lets through, per side shown, the folder subtrees and loose files shown, now and in their
	 * later batches, and nothing else.
	 */
	confirmMassDelete(pauses: readonly MassDeletePause[]): void {
		if (!this.handle || this.lastPauseKey === "" || JSON.stringify(pauses) !== this.lastPauseKey) {
			this.d.hooks.log(t("synclog.mass-delete-outdated"));
			return;
		}
		this.trigger({ manual: true, deleteConfirmed: pauses.map(confirmationOf) });
	}

	/**
	 * The user chose to restore an archived version (§2 "Versions précédentes"): a cycle runs now and plans it
	 * once; its outcome reaches `hooks.restores`. False when no vault is open (nothing requested).
	 */
	restoreVersion(req: RestoreRequest): boolean {
		if (this.suspended !== null) {
			this.d.hooks.syncSuspended();
			return false;
		}
		if (!this.handle) return false;
		this.trigger({ manual: true, deleteConfirmed: null, restores: [req] });
		return true;
	}

	/** Command `review-paused-deletions`: shows the pending pause again. */
	reviewPaused(): void {
		if (this.current.state === "paused") this.d.hooks.massDeletePaused(this.pauses);
	}

	/** Command *Recréer le marqueur* (after the user confirmed): same vault id, then a cycle. */
	async recreateMarker(): Promise<void> {
		if (this.running) await this.running;
		await this.d.recreateMarker();
		if (this.suspended !== null) {
			this.d.hooks.syncSuspended();
		} else if (this.handle) {
			this.setStatus({ state: "idle" });
			this.requestCycle("manual");
		} else {
			await this.start(0);
		}
	}

	/**
	 * A vault event or an `editor-change` on `path`: re-arms the debounce. Folders count like files (§2
	 * "Dossiers"): an empty folder created, deleted or renamed is a change to sync.
	 */
	notifyChange(path: string): void {
		const h = this.handle;
		if (!h || this.blocked()) return;
		if (path === OBSIDX_DIR || path.startsWith(`${OBSIDX_DIR}/`) || !h.inScope(path)) return;
		this.schedule("change", this.d.debounceMs(), true);
	}

	/** The document became visible (mobile resume): sync if the last cycle is older than 30 s. */
	notifyVisible(): void {
		if (!this.handle || this.blocked() || this.due.has("startup")) return;
		if (this.d.timers.now() - this.lastCycleEnd <= RESUME_MIN_GAP_MS) return;
		this.schedule("resume", RESUME_DELAY_MS);
	}

	/** `online` event: an offline controller syncs now. */
	notifyOnline(): void {
		if (this.current.state === "offline") this.schedule("online", 0);
	}

	// ------------------------------------------------------------ internals

	private async open(): Promise<void> {
		const gen = this.generation;
		let r: OpenResult;
		try {
			r = await this.d.open();
		} catch (e) {
			if (gen === this.generation) this.onThrown(e);
			return;
		}
		if (gen !== this.generation) {
			if (r.ok) r.close();
			return;
		}
		if (!r.ok) {
			if (r.reason === "marker-missing") this.enterStopped("marker-missing");
			else this.setStatus({ state: r.reason });
			return;
		}
		this.handle = r;
		this.detach = r.engine.attach();
		// A rebuild from "up to date" stays so; otherwise nothing has been checked against the remote yet.
		if (this.current.state !== "idle") this.setStatus({ state: "starting" });
	}

	private async shutdown(): Promise<void> {
		this.generation++;
		if (this.timer !== null) this.d.timers.clearTimeout(this.timer);
		this.timer = null;
		this.due.clear();
		this.rerun = null;
		// A pause belongs to the engine that saw it: its confirmation must not reach a rebuilt one.
		this.pauses = [];
		this.lastPauseKey = "";
		this.detach?.();
		this.detach = null;
		const h = this.handle;
		this.handle = null;
		// Never close the database under a running cycle (a transaction may be open).
		if (this.running) await this.running;
		h?.close();
	}

	private blocked(): boolean {
		return this.current.state === "auth" || this.current.state === "stopped" || this.suspended !== null;
	}

	private setStatus(next: ControllerStatus): void {
		// Suspension takes precedence over every state but those without a vault to sync.
		const s: ControllerStatus =
			this.suspended !== null && next.state !== "signed-out" && next.state !== "unlinked"
				? { state: "suspended", suspension: this.suspended }
				: next;
		this.current = s;
		for (const cb of this.listeners) cb(s);
	}

	/** Sets the due time of `kind` (the earliest wins, unless `rearm`), then re-arms the timer. */
	private schedule(kind: TriggerReason, ms: number, rearm = false): void {
		if (this.suspended !== null) return;
		const at = this.d.timers.now() + ms;
		const prev = this.due.get(kind);
		if (rearm || prev === undefined || at < prev) this.due.set(kind, at);
		this.arm();
	}

	private arm(): void {
		if (this.timer !== null) this.d.timers.clearTimeout(this.timer);
		this.timer = null;
		if (this.due.size === 0) return;
		const next = Math.min(...this.due.values());
		this.timer = this.d.timers.setTimeout(
			() => {
				this.fire();
			},
			Math.max(0, next - this.d.timers.now()),
		);
	}

	private fire(): void {
		this.timer = null;
		const now = this.d.timers.now();
		let any = false;
		let manual = false;
		for (const [kind, at] of this.due) {
			if (at > now) continue;
			this.due.delete(kind);
			any = true;
			if (kind === "manual") manual = true;
		}
		this.arm();
		if (any) this.trigger({ manual, deleteConfirmed: null });
	}

	private trigger(req: CycleRequest): void {
		if (this.suspended !== null) {
			if (req.manual) this.d.hooks.syncSuspended();
			this.restoresNotRun(req.restores, null);
			return;
		}
		if (!this.handle) {
			// Not open yet (offline at startup, marker recreated, manual while unlinked): open, then sync.
			if (req.manual || !this.blocked()) void this.start(0);
			return;
		}
		if (!req.manual && this.blocked()) return;
		if (this.running) {
			const restores = [...(this.rerun?.restores ?? []), ...(req.restores ?? [])];
			this.rerun = {
				manual: req.manual || (this.rerun?.manual ?? false),
				deleteConfirmed: req.deleteConfirmed ?? this.rerun?.deleteConfirmed ?? null,
				...(restores.length > 0 ? { restores } : {}),
			};
			return;
		}
		const gen = this.generation;
		this.running = this.runCycle(this.handle, req).finally(() => {
			this.running = null;
			const next = this.rerun;
			this.rerun = null;
			if (next && gen === this.generation) this.trigger(next);
		});
	}

	private async runCycle(h: EngineHandle, req: CycleRequest): Promise<void> {
		const gen = this.generation;
		// The request the engine got: met by its full listing unless an anomaly renewed it meanwhile.
		let sent: number | null = null;
		try {
			const report = await this.d.withLock(h.lockName, () => {
				this.setStatus({ state: "syncing", done: 0, total: 0 });
				this.pollProgress(h);
				sent = this.fullListing;
				return h.engine.cycle({
					...(req.deleteConfirmed ? { deleteConfirmed: req.deleteConfirmed } : {}),
					...(req.restores ? { restores: req.restores } : {}),
					shouldStop: () => this.suspended !== null || this.anomaly !== null,
					...(sent !== null ? { fullListing: sent } : {}),
				});
			});
			this.stopProgress();
			// An anomaly suspends sync even when the controller was stopped meanwhile: it is about the server.
			this.settleAnomaly();
			if (report !== "busy" && report.fullListing === true) this.fullListingDone(sent);
			if (gen !== this.generation) return;
			if (report === "busy") {
				this.d.hooks.log(t("synclog.busy"));
				this.schedule("retry", BUSY_RETRY_MS);
				this.restoresNotRun(req.restores, null);
				return;
			}
			this.lastCycleEnd = this.d.timers.now();
			this.onReport(report);
			if (report.stopped !== undefined || report.interrupted === true) this.restoresNotRun(req.restores, report);
		} catch (e) {
			this.stopProgress();
			this.settleAnomaly();
			if (gen === this.generation) {
				this.onThrown(e);
				this.restoresNotRun(req.restores, null);
			}
		}
	}

	/** A server anomaly: the next cycles list the whole remote vault until one completes (v3.36). */
	private requestFullListing(): void {
		this.fullListing = (this.fullListing ?? 0) + 1;
		this.d.suspension.saveFullListing(this.fullListing);
	}

	/** A cycle sent with `sent` completed a full listing: the request is met unless an anomaly renewed it since. */
	private fullListingDone(sent: number | null): void {
		if (sent === null || this.fullListing !== sent) return;
		this.fullListing = null;
		this.d.suspension.saveFullListing(null);
	}

	/** An anomaly the cycle reported (dropped item) suspends sync now that it ended. */
	private settleAnomaly(): void {
		const detail = this.anomaly;
		this.anomaly = null;
		if (detail !== null && this.suspended === null) this.autoSuspend(detail);
	}

	/** The automatic pause (§9 "Suspension"): persisted, logged, one persistent alert. */
	private autoSuspend(detail: string): void {
		this.enterSuspended({ reason: "anomaly", detail });
		this.d.hooks.log(t("synclog.auto-suspended", { detail }));
		this.d.hooks.autoSuspended(detail);
	}

	private enterSuspended(s: Suspension): void {
		this.suspended = s;
		this.d.suspension.save(s);
		this.due.clear();
		this.arm();
		const dropped = this.rerun;
		this.rerun = null;
		this.restoresNotRun(dropped?.restores, null);
		this.setStatus({ state: "suspended", suspension: s });
	}

	/**
	 * Restores a cycle carried without planning them (busy lock, error, stop): reported once as not run, never
	 * kept for a later cycle; the user requests them again. Those the report already gave an outcome are left out.
	 */
	private restoresNotRun(asked: readonly RestoreRequest[] | undefined, r: CycleReportLike | null): void {
		const done = new Set([
			...(r?.restored ?? []),
			...(r?.notices ?? []).filter((n) => n.reason === "restore-blocked").map((n) => n.path),
		]);
		const notRun = [...new Set((asked ?? []).map((q) => (q.copyPath ?? q.path).normalize("NFC")))]
			.filter((p) => !done.has(p))
			.sort();
		if (notRun.length === 0) return;
		this.d.hooks.log(t("synclog.restore-not-run", { paths: notRun.join(", ") }));
		this.d.hooks.restores([], [], notRun);
	}

	private pollProgress(h: EngineHandle): void {
		this.progressTimer = this.d.timers.setTimeout(() => {
			const s = h.engine.status();
			const cur = this.current;
			if (s.state === "syncing" && cur.state === "syncing" && (s.done !== cur.done || s.total !== cur.total)) {
				this.setStatus({ state: "syncing", done: s.done ?? 0, total: s.total ?? 0 });
			}
			this.pollProgress(h);
		}, PROGRESS_POLL_MS);
	}

	private stopProgress(): void {
		if (this.progressTimer !== null) this.d.timers.clearTimeout(this.progressTimer);
		this.progressTimer = null;
	}

	private onReport(r: CycleReportLike): void {
		const { hooks } = this.d;
		hooks.log(t("synclog.cycle", { done: r.executed, aborted: r.aborted, conflicts: r.conflicts.length }));
		const paths = (reason: string): string[] =>
			[...new Set((r.notices ?? []).filter((n) => n.reason === reason).map((n) => n.path))].sort();
		const tooLarge = paths("too-large").join(", ");
		if (tooLarge !== this.tooLarge && tooLarge !== "") hooks.log(t("synclog.too-large", { paths: tooLarge }));
		this.tooLarge = tooLarge;
		const tooLargeUpload = paths("too-large-upload").join(", ");
		if (tooLargeUpload !== this.tooLargeUpload && tooLargeUpload !== "")
			hooks.log(t("synclog.too-large-upload", { paths: tooLargeUpload }));
		this.tooLargeUpload = tooLargeUpload;
		const forbidden = paths("forbidden-name").join(", ");
		if (forbidden !== this.forbidden && forbidden !== "")
			hooks.log(t("synclog.forbidden-name", { paths: forbidden }));
		this.forbidden = forbidden;
		const moveBlocked = paths("folder-move-blocked").join(", ");
		if (moveBlocked !== this.moveBlocked && moveBlocked !== "")
			hooks.log(t("synclog.folder-move-blocked", { paths: moveBlocked }));
		this.moveBlocked = moveBlocked;
		const postponed = paths("postponed").join(", ");
		if (postponed !== this.postponed && postponed !== "") hooks.log(t("synclog.postponed", { paths: postponed }));
		this.postponed = postponed;
		// The homonyms themselves, not every path of the folder's subtree. A cycle that never planned
		// (offline, stopped) leaves the list as it was: its empty notices are not a resolution.
		if (r.planned !== false) {
			const colliding = paths("file-folder-collision");
			const homonyms = colliding.filter((p) => !colliding.some((q) => p.startsWith(`${q}/`)));
			if (homonyms.join(", ") !== this.homonyms && homonyms.length > 0) {
				hooks.log(t("synclog.file-folder-collision", { paths: homonyms.join(", ") }));
				hooks.fileFolderCollisions(homonyms);
			}
			this.homonyms = homonyms.join(", ");
		}
		const onto = [
			...new Set((r.ontoStrangers ?? []).map((o) => t("synclog.onto-item", { folder: o.folder, key: o.key }))),
		].sort();
		if (onto.length > 0) hooks.log(t("synclog.onto-strangers", { items: onto.join(", ") }));
		const recreated = paths("folder-recreated");
		if (recreated.length > 0) {
			hooks.log(t("synclog.folders-recreated", { paths: recreated.join(", ") }));
			hooks.foldersRecreated(recreated);
		}
		if (r.conflicts.length > 0) hooks.conflicts(r.conflicts);
		const merged = [...new Set(r.merged ?? [])].sort();
		if (merged.length > 0) {
			hooks.log(t("synclog.merged", { paths: merged.join(", ") }));
			hooks.merged(merged);
		}
		const restored = [...new Set(r.restored ?? [])].sort();
		const blocked = paths("restore-blocked");
		if (restored.length > 0) hooks.log(t("synclog.restored", { paths: restored.join(", ") }));
		if (blocked.length > 0) hooks.log(t("synclog.restore-blocked", { paths: blocked.join(", ") }));
		if (restored.length > 0 || blocked.length > 0) hooks.restores(restored, blocked, []);
		if (this.suspended !== null) {
			this.setStatus({ state: "suspended", suspension: this.suspended });
			return;
		}
		if (r.stopped === "auth") {
			this.enterAuth();
			return;
		}
		if (r.stopped !== undefined) {
			this.enterStopped(r.stopped);
			return;
		}
		if (!this.d.isOnline()) {
			this.enterOffline();
			return;
		}
		this.offlineStreak = 0;
		this.announced = null;
		if (r.paused.length > 0) {
			this.pauses = r.paused;
			this.setStatus({ state: "paused", pauses: r.paused });
			const key = JSON.stringify(r.paused);
			if (key !== this.lastPauseKey) {
				this.lastPauseKey = key;
				hooks.massDeletePaused(r.paused);
			}
		} else {
			this.pauses = [];
			this.lastPauseKey = "";
			this.setStatus({ state: "idle" });
		}
		if (r.nextCycleInMs !== null) this.schedule("confirm", r.nextCycleInMs);
	}

	private onThrown(e: unknown): void {
		const anomaly = serverAnomaly(e);
		if (anomaly !== null) {
			this.requestFullListing();
			this.d.hooks.log(t("synclog.error", { name: errorName(e) }));
			if (this.suspended === null) this.autoSuspend(anomaly);
			else this.setStatus({ state: "suspended", suspension: this.suspended });
			return;
		}
		if (this.suspended !== null) {
			// Suspended during the cycle: the error is logged, the state stays suspended (resume runs a cycle).
			if (classify(e) === "fatal") this.d.hooks.log(t("synclog.error", { name: errorName(e) }));
			this.setStatus({ state: "suspended", suspension: this.suspended });
			return;
		}
		const kind = classify(e);
		if (kind === "auth") {
			this.enterAuth();
		} else if (kind === "transient" || !this.d.isOnline()) {
			this.enterOffline();
		} else {
			this.d.hooks.log(t("synclog.error", { name: errorName(e) }));
			if (this.announce("error")) this.d.hooks.failed(errorName(e));
			this.setStatus({ state: "error" });
		}
	}

	/** Whether `condition` is new since the last announcement (one Notice per condition). */
	private announce(condition: string): boolean {
		if (this.announced === condition) return false;
		this.announced = condition;
		return true;
	}

	private enterAuth(): void {
		this.due.clear();
		this.arm();
		if (this.announce("auth")) this.d.hooks.authRequired();
		this.setStatus({ state: "auth" });
	}

	private enterStopped(reason: RootStop): void {
		this.due.clear();
		this.arm();
		if (this.announce(`stopped:${reason}`)) this.d.hooks.stopped(reason);
		this.setStatus({ state: "stopped", reason });
	}

	private enterOffline(): void {
		const delay = OFFLINE_BACKOFF_MS[this.offlineStreak] ?? OFFLINE_MAX_BACKOFF_MS;
		this.offlineStreak++;
		this.setStatus({ state: "offline" });
		this.schedule("retry", delay);
	}
}
