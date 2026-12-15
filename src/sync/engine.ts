/**
 * Sync engine: one cycle at a time per device (§2), orchestrating the pure
 * modules. Timers live in src/plugin (§9): a cycle only reports when the next
 * one is due (`nextCycleInMs`).
 *
 * Cycle order (executor-plan §1, doc §2): scope change → remote snapshot
 * (reads only) → root guard (before any write, recovery included) → recovery
 * of `started` ops → local scan (+ local leftovers, then a rescan) → direct
 * reads (unconfirmed rows, previous `reread`, matured pending deletes) →
 * plan → pending deletes + `adopt`/`forget` in one transaction → journal the
 * plan → execute op by op (follow-ups such as a conflict's download run right
 * after) → end of cycle: purge `done`, drop leftover `planned`, mirror.
 *
 * Errors: a 401 stops the cycle with status `auth`; a transient error stops
 * it (an op may stay `started`, recovery resolves it) and asks for a
 * confirmation cycle; anything else is a bug and propagates.
 */

import { AbortBackoff, opFingerprint, opIdentity } from "./backoff";
import { classify } from "./errors";
import { type ExecCtx, execute, putBackProofs } from "./executor";
import { ingest, rereadForPlan, resolveUnconfirmed } from "./ingest";
import { drop, dropPlanned, newOpId, purgeDone, type RandomBytes, recordPlan, startedOps } from "./journal";
import { baseFromMeta, type CycleCtx, reliableStat } from "./kv-rows";
import { serializeMirror, writeMirror } from "./mirror";
import { nfc, pathKey } from "./paths";
import { DEFAULT_PROOF_DELAY_MS, plan } from "./planner";
import { recover, recoverLocalOrphans, type RecoveryCtx } from "./recovery";
import { FreshFolders } from "./remote-folders";
import { checkRoot, type RootStop } from "./root-guard";
import { type HashMemo, scanLocal, type ScanResult } from "./scan";
import type {
	BaseRow,
	Clock,
	DeleteConfirmation,
	DeviceProfile,
	EditorHost,
	JournalOp,
	KvStore,
	KvTx,
	LocalEntry,
	LocalFolder,
	MassDeleteLimits,
	MassDeletePause,
	Meta,
	PlanInput,
	PlanNotice,
	PlanOp,
	PlanResult,
	RestoreRequest,
	SyncRemote,
	VaultFs,
} from "./types";

/**
 * Margin added to a confirmation delay (§9), so the
 * second read of a proof recorded this cycle is mature when it runs.
 */
const CONFIRMATION_MARGIN_MS = 1_000;
/**
 * Confirmation delay when no proof is waiting (§9): a path in transition or
 * quiet, a transient error, an op aborted or deferred, a recovery waiting out
 * ABSENCE_DELAY_MS (§4). Fixed, so a short proof delay does not poll them faster.
 */
const RETRY_DELAY_MS = 60_000;
/** Plans per cycle: a plan moving folders is followed by a replan, nested moves by another (§2 "Dossiers"). */
const MAX_PLAN_PASSES = 4;

/** The sooner of two confirmation delays (null: none). */
function sooner(a: number | null, b: number | null): number | null {
	return a === null ? b : b === null ? a : Math.min(a, b);
}

export interface EngineDeps {
	remote: SyncRemote;
	fs: VaultFs;
	host: EditorHost;
	kv: KvStore;
	clock: Clock;
	device: DeviceProfile;
	/** Single exclusion predicate (§8). */
	inScope: (path: string) => boolean;
	/** Hash of the scope settings; a change forgets the rows that left the scope (§6). */
	scopeHash: string;
	randomBytes: RandomBytes;
	/** Text of the mirror on disk when the engine starts (from link), so an equal base is not rewritten. */
	mirrorText?: string | null;
	/** 3-way merge of `.md` edited on both sides (§5); false = conflict copy instead. Default true. */
	mergeMarkdown?: boolean;
	/** Mass-delete guard thresholds (§6); absent = off, the default setting. */
	massDelete?: MassDeleteLimits;
	/** Deletion proof delay (§2 "D*", a setting); default {@link DEFAULT_PROOF_DELAY_MS}. */
	proofDelayMs?: number;
	/** `app.vault.configDir`: no folder under it is a synced entity (§2 "Dossiers"). Default ".obsidian". */
	configDir?: string;
}

/** Why sync is stopped. */
type StopReason = RootStop | "auth";

/** What one cycle did, for the status bar and the plugin's timers (§9). */
export interface CycleReport {
	/** Ops committed (journaled ops plus adopt/forget). */
	executed: number;
	/** Ops aborted (replanned next cycle). */
	aborted: number;
	notices: PlanNotice[];
	/** Sides withheld by the mass-delete guard (§6). */
	paused: MassDeletePause[];
	/** Conflict copies created this cycle. */
	conflicts: string[];
	/** Notes auto-merged this cycle (3-way merges committed, recovered ones included), by path (§5). */
	merged: string[];
	/** Archived versions written back this cycle (§2 "Versions précédentes"), by the path written. */
	restored: string[];
	/**
	 * Folder moves committed onto a folded key a row of another uuid holds, found only at their commit (§2
	 * "Casse", "Dossiers"): the move's target and the contested key. The next plan decides the key.
	 */
	ontoStrangers: { folder: string; key: string }[];
	/** Schedule the next cycle in this many ms (confirmation cycle), or null. */
	nextCycleInMs: number | null;
	/** Set when the cycle stopped before writing anything (root guard or 401). */
	stopped?: StopReason;
	/** Whether a plan ran: without one (offline, stopped), `notices` says nothing about the vault. */
	planned: boolean;
	/**
	 * Set when `shouldStop` ended the cycle at a safe point (§9 "Suspension"): before recovery, before a plan,
	 * or between two ops. The ops it did not run were dropped like skipped ones; no op is left `started`.
	 */
	interrupted?: boolean;
	/** Set when this cycle completed a full listing of the remote vault (§2 step 1), forced or due. */
	fullListing?: boolean;
}

export type EngineStatus =
	| { state: "idle" }
	| { state: "syncing"; done: number; total: number }
	| { state: "paused"; pauses: MassDeletePause[] }
	| { state: "stopped"; reason: RootStop }
	| { state: "auth" };

export interface CycleOptions {
	/**
	 * The paused mass deletions the user confirmed (§6), as shown: the folder subtrees and loose files of each
	 * side run, now and in their later batches for 24 h, and that side's window restarts. Anything else is
	 * checked as usual.
	 */
	deleteConfirmed?: readonly DeleteConfirmation[];
	/**
	 * Archived versions the user chose to restore (§2 "Versions précédentes"), planned by the first plan of the
	 * cycle only: one not possible then is reported (`restore-blocked`), never retried.
	 */
	restores?: readonly RestoreRequest[];
	/**
	 * Asked at each safe point of the cycle (§9 "Suspension"): after the remote snapshot, before each plan and
	 * between two ops. True ends the cycle there (`interrupted`): recovery, the plan or the remaining ops wait
	 * for a later cycle, exactly as after a restart (§4), and the end of the cycle runs as usual.
	 */
	shouldStop?: () => boolean;
	/**
	 * A full listing is requested (§9 "Suspension", v3.36): this cycle lists the whole remote vault instead of
	 * walking the delta. The value identifies the request: a listing in progress started for another request (or
	 * for none) starts over, since it may have passed the folder of the item that raised it.
	 */
	fullListing?: number;
}

/** Ops that act on a slot's local path and commit their base row there. */
const LOCAL_PATH_OPS = new Set<PlanOp["kind"]>([
	"download",
	"merge",
	"new-version",
	"upload",
	"conflict",
	"local-trash",
]);

/**
 * On a case-insensitive device a slot's local path may differ from its base
 * path by case only (a local case rename), and the planner then plans the op
 * on the local path. The base row follows the rename without any content
 * change (§2 "Casse"): it is moved to the op's path before the op runs, with
 * its `engineWrites` row, so the op commits over it instead of leaving a
 * second row on the same folded key, which would read as a case collision
 * forever. `base` (the executor's snapshot) is updated alike.
 */
async function rekeyCaseVariants(tx: KvTx, ops: readonly PlanOp[], base: Map<string, BaseRow>): Promise<void> {
	for (const op of ops) {
		if (!LOCAL_PATH_OPS.has(op.kind) || !("path" in op) || base.has(op.path)) continue;
		const key = pathKey(op.path, false);
		const from = [...base.keys()].find((p) => pathKey(p, false) === key);
		const row = from === undefined ? undefined : base.get(from);
		if (from === undefined || !row) continue;
		base.delete(from);
		base.set(op.path, row);
		await tx.delete("base", from);
		await tx.put("base", op.path, row);
		const written = await tx.get("engineWrites", from);
		if (written) {
			await tx.delete("engineWrites", from);
			await tx.put("engineWrites", op.path, written);
		}
	}
}

type LocalRename = PlanInput["localRenames"][number];

/** Folder ops that never rename a local entry (§2 "Dossiers"): their paths are not own for rename events. */
const FOLDER_ROW_OPS: ReadonlySet<PlanOp["kind"]> = new Set([
	"adopt-folder",
	"forget-folder",
	"create-folder",
	"remove-folder",
]);

/** Paths an op touches (its own renames are not user renames). */
function opPaths(op: JournalOp): string[] {
	const o = op.op;
	const out: string[] = [];
	if ("path" in o) out.push(o.path);
	if ("toPath" in o) out.push(o.toPath);
	if (o.kind === "move-folder" && o.basePath !== undefined) out.push(o.basePath);
	if (o.kind === "conflict") out.push(o.conflictPath);
	if (op.chosenPath !== undefined) out.push(op.chosenPath);
	return out;
}

/**
 * The local folder renames that planned folder moves did not carry out (aborted, skipped, or the cycle
 * failed): kept for the next plan, which then applies the rename rules again (§2 "Dossiers": a move that
 * lost to another device's rename follows the server's name instead of falling back to file moves).
 */
function unfinishedFolderRenames(ops: readonly JournalOp[], finished: ReadonlySet<string>): LocalRename[] {
	const out: LocalRename[] = [];
	for (const { opId, op } of ops) {
		if (op.kind !== "move-folder" || finished.has(opId)) continue;
		// A local move follows a local rename only with `basePath`; without it, it follows a remote move.
		if (op.side === "remote") out.push({ from: op.path, to: op.toPath, kind: "folder" });
		else if (op.basePath !== undefined) out.push({ from: op.basePath, to: op.path, kind: "folder" });
	}
	return out;
}

/**
 * The renames a plan held (§2 "Dossiers"), at the paths the finished folder moves gave them: the base
 * rows below a move's base path now sit below its target, and a local move carried the vault folder too
 * (a `from` still at a vault path below the moved folder, as after a local rename of it, follows that).
 */
function followMoves(held: readonly LocalRename[], ops: readonly JournalOp[], finished: ReadonlySet<string>) {
	const under = (path: string, dir: string, to: string): string =>
		path === dir || path.startsWith(`${dir}/`) ? to + path.slice(dir.length) : path;
	return held.map((ev) => {
		let { from, to } = ev;
		for (const { opId, op } of ops) {
			if (op.kind !== "move-folder" || !finished.has(opId)) continue;
			const fromBase = under(from, op.basePath ?? op.path, op.toPath);
			// A local move with a base path moved the vault folder from `path`: a vault `from` below it follows.
			from = fromBase === from && op.side === "local" ? under(from, op.path, op.toPath) : fromBase;
			if (op.side === "local") to = under(to, op.path, op.toPath);
		}
		return { ...ev, from, to };
	});
}

/**
 * Whether the plan's confirmation cycle is only for the files under the folder moves this pass postponed:
 * they wait as in transition (§2 "Dossiers") for the move, whose retry the postponement schedules itself.
 */
function heldOnlyByPostponed(result: PlanResult, postponed: ReadonlyMap<PlanOp, number>, cs: boolean): boolean {
	if (result.awaitsProof) return false;
	const tops = [...postponed.keys()]
		.flatMap((op) => (op.kind === "move-folder" ? [op.path, op.toPath, op.basePath ?? op.path] : []))
		.map((p) => pathKey(p, cs));
	if (tops.length === 0) return false;
	return result.notices.every((n) => {
		if (n.reason !== "quiet" && n.reason !== "transition") return true;
		const k = pathKey(n.path, cs);
		return tops.some((t) => k === t || k.startsWith(`${t}/`));
	});
}

export class SyncEngine {
	private current: Promise<CycleReport> | null = null;
	private queued: { promise: Promise<CycleReport>; opts: CycleOptions } | null = null;
	private state: EngineStatus = { state: "idle" };
	/** Local renames since the last plan (§2 "Renommages"); `kind` "folder" for a folder (§2 "Dossiers"). */
	private readonly localRenames: LocalRename[] = [];
	/** Uuids the last plan asked to read before the next one (§2 "Renommage distant"). */
	private reread: string[] = [];
	/**
	 * Consecutive plans the folder moves following the server waited for their target's chain, by uuid (§2
	 * "Dossiers"): kept in memory, a restart only lets them ask for replans again up to the bound.
	 */
	private moveWaits = new Map<string, number>();
	/**
	 * Folder moves the server refused (409), by folder uuid: the refused target (§2 "Dossiers"). The next plans
	 * move the files one by one instead; each plan returns the ones still pending. In memory only: after a
	 * restart the move is tried once more.
	 */
	private refusedMoves = new Map<string, string>();
	/** Consecutive aborts of each op on the same inputs: postponed past a bound (§2 étape 6). */
	private readonly backoff = new AbortBackoff();
	/** The running cycle's report of folder moves committed onto another uuid's key (its `ontoStrangers`). */
	private ontoStrangers: CycleReport["ontoStrangers"] = [];
	/** Path keys touched by the engine this cycle and the previous one: their rename events are ours. */
	private ownPaths = new Set<string>();
	/** Folder keys the engine moved this cycle and the previous one: every event in their subtrees is ours. */
	private ownTrees = new Set<string>();
	private prevOwnTrees = new Set<string>();
	/** Paths of `modify`/`create` vault events since the last scan: hashed by the next one. */
	private readonly modified = new Set<string>();
	private prevOwnPaths = new Set<string>();
	private mirrorText: string | null;
	/** Hashes of earlier scans not covered by the base cache (I3). */
	private readonly hashMemo: HashMemo = new Map();

	private readonly proofDelayMs: number;

	constructor(private readonly d: EngineDeps) {
		this.mirrorText = d.mirrorText ?? null;
		this.proofDelayMs = d.proofDelayMs ?? DEFAULT_PROOF_DELAY_MS;
	}

	/** Subscribes to vault events (renames, modified files); returns the unsubscribe function. */
	attach(): () => void {
		return this.d.host.onVaultEvent((e) => {
			// Events mark files modified (§7): a same-size write within the mtime granularity of our
			// own write leaves the stat unchanged. Ours too, since the user may have written just after.
			if (e.type === "modify" || e.type === "create") this.modified.add(nfc(e.path));
			if (e.type !== "rename") return;
			if (this.isOwn(e.path) || this.isOwn(e.oldPath)) return;
			this.localRenames.push({ from: e.oldPath, to: e.path, ...(e.kind === "folder" ? { kind: e.kind } : {}) });
		});
	}

	status(): EngineStatus {
		return this.state;
	}

	/**
	 * Runs one cycle. Single-flight: a call during a run queues exactly one
	 * rerun (shared by every caller meanwhile) and returns its report.
	 */
	cycle(opts: CycleOptions = {}): Promise<CycleReport> {
		if (!this.current) return this.begin(opts);
		if (this.queued) {
			if (opts.deleteConfirmed !== undefined) this.queued.opts.deleteConfirmed = opts.deleteConfirmed;
			if (opts.restores !== undefined)
				this.queued.opts.restores = [...(this.queued.opts.restores ?? []), ...opts.restores];
			if (opts.shouldStop !== undefined) this.queued.opts.shouldStop = opts.shouldStop;
			if (opts.fullListing !== undefined) this.queued.opts.fullListing = opts.fullListing;
			return this.queued.promise;
		}
		// Later callers may still raise `deleteConfirmed` on this same object.
		const rerunOpts: CycleOptions = { ...opts };
		const promise = this.current
			.catch(() => undefined)
			.then(() => {
				this.queued = null;
				return this.begin(rerunOpts);
			});
		this.queued = { promise, opts: rerunOpts };
		return promise;
	}

	private begin(opts: CycleOptions): Promise<CycleReport> {
		const run = this.run(opts).finally(() => {
			if (this.current === run) this.current = null;
		});
		this.current = run;
		return run;
	}

	private isOwn(path: string): boolean {
		const k = pathKey(path, this.d.device.caseSensitive);
		if (this.ownPaths.has(k) || this.prevOwnPaths.has(k)) return true;
		const inTree = (trees: Set<string>): boolean => [...trees].some((t) => k === t || k.startsWith(`${t}/`));
		return inTree(this.ownTrees) || inTree(this.prevOwnTrees);
	}

	private markOwn(op: JournalOp): void {
		// Folder row ops rename nothing on disk: a user rename of that folder right after is the user's.
		if (FOLDER_ROW_OPS.has(op.op.kind)) return;
		const keys = opPaths(op).map((p) => pathKey(p, this.d.device.caseSensitive));
		// A folder move renames its whole subtree: the events of every descendant are ours (§2 "Dossiers").
		for (const k of keys) (op.op.kind === "move-folder" ? this.ownTrees : this.ownPaths).add(k);
	}

	// ------------------------------------------------------------ the cycle

	private async run(opts: CycleOptions): Promise<CycleReport> {
		const report: CycleReport = {
			executed: 0,
			aborted: 0,
			notices: [],
			paused: [],
			conflicts: [],
			merged: [],
			restored: [],
			ontoStrangers: [],
			nextCycleInMs: null,
			planned: false,
		};
		this.ontoStrangers = report.ontoStrangers;
		this.prevOwnPaths = this.ownPaths;
		this.ownPaths = new Set();
		this.prevOwnTrees = this.ownTrees;
		this.ownTrees = new Set();
		this.state = { state: "syncing", done: 0, total: 0 };
		let confirm: number | null = null;
		try {
			confirm = await this.body(opts, report);
		} catch (e) {
			const kind = classify(e);
			if (kind === "auth") {
				report.stopped = "auth";
			} else if (kind === "transient") {
				confirm = RETRY_DELAY_MS;
			} else {
				this.state = { state: "idle" };
				throw e;
			}
		}
		try {
			await this.endOfCycle(report);
		} catch (e) {
			this.state = { state: "idle" };
			throw e;
		}
		if (confirm !== null) report.nextCycleInMs = confirm + CONFIRMATION_MARGIN_MS;
		this.state = this.statusAfter(report);
		return report;
	}

	private statusAfter(report: CycleReport): EngineStatus {
		if (report.stopped === "auth") return { state: "auth" };
		if (report.stopped !== undefined) return { state: "stopped", reason: report.stopped };
		if (report.paused.length > 0) return { state: "paused", pauses: report.paused };
		return { state: "idle" };
	}

	/** Steps up to the execution; returns the confirmation cycle's delay, or null when none is needed. */
	private async body(opts: CycleOptions, report: CycleReport): Promise<number | null> {
		const { remote, kv, clock } = this.d;
		const ctx: CycleCtx = { observed: new Set(), now: () => clock.now() };
		await this.applyScopeChange();
		if ((await ingest(remote, kv, clock, ctx, opts.fullListing)).fullListingDone) report.fullListing = true;
		const guard = await checkRoot(remote, kv, clock);
		if (!guard.ok) {
			report.stopped = guard.reason;
			return null;
		}
		if (this.stopAt(opts, report)) return null;
		// Recovery may write local files: their memoized hashes would be stale.
		if ((await kv.read((tx) => startedOps(tx))).length > 0) this.hashMemo.clear();
		let confirm = (await recover(this.recoveryCtx())).deferred ? RETRY_DELAY_MS : null;
		this.backoff.beginCycle();
		// Folders the cycle's ops create or adopt (§11): recovery above keeps none, so it never retries.
		const fresh = new FreshFolders(clock);
		// A plan that moves folders skipped their subtrees: replan right after it ran (§2 "Dossiers").
		let replan = true;
		for (let pass = 0; replan && pass < MAX_PLAN_PASSES && report.interrupted !== true; pass++) {
			// Restores are planned once: a replan sees the restored file as a local edit.
			const step = await this.planAndExecute(pass === 0 ? opts : { ...opts, restores: [] }, report, ctx, fresh);
			confirm = sooner(confirm, step.confirm);
			replan = step.replan;
		}
		// Still moving after the last pass: the next cycle goes on.
		if (replan && report.interrupted !== true) confirm = sooner(confirm, RETRY_DELAY_MS);
		this.backoff.endCycle();
		return confirm;
	}

	/** A safe point (§9 "Suspension"): whether the cycle must end here; marks the report `interrupted`. */
	private stopAt(opts: CycleOptions, report: CycleReport): boolean {
		if (report.interrupted !== true && opts.shouldStop?.() !== true) return false;
		report.interrupted = true;
		return true;
	}

	/** Scan, direct reads, plan, plan rows, journal and execution: one pass of the cycle. */
	private async planAndExecute(
		opts: CycleOptions,
		report: CycleReport,
		ctx: CycleCtx,
		fresh: FreshFolders,
	): Promise<{ confirm: number | null; replan: boolean }> {
		const { remote, kv, clock } = this.d;
		let confirm: number | null = null;
		const modified = [...this.modified];
		this.modified.clear();
		await this.verifyOnce([...this.localRenames.map((r) => nfc(r.to)), ...modified]);
		const scan = await this.scan();
		await resolveUnconfirmed(remote, kv, clock, ctx);
		const pendingDeletes = (await this.meta()).pendingDeletes;
		const directReads = await rereadForPlan(remote, kv, clock, ctx, this.reread, pendingDeletes, this.proofDelayMs);
		// Nothing consumed yet but the scan's: the modified paths are flagged `verifyOnce` above.
		if (this.stopAt(opts, report)) return { confirm: null, replan: false };
		const renames = this.localRenames.slice();
		const snap = await this.snapshot(scan.local, scan.folders, renames, opts.deleteConfirmed, directReads);
		const restores = opts.restores ?? [];
		const input: PlanInput = restores.length > 0 ? { ...snap, restores } : snap;
		const result = plan({
			...input,
			...(this.moveWaits.size > 0 ? { moveWaits: this.moveWaits } : {}),
			...(this.refusedMoves.size > 0 ? { refusedMoves: this.refusedMoves } : {}),
		});
		this.reread = result.reread;
		this.moveWaits = result.moveWaits ?? new Map<string, number>();
		this.refusedMoves = result.refusedMoves ?? new Map<string, string>();
		report.planned = true;
		const seen = new Set(report.notices.map((n) => `${n.reason}:${n.path}`));
		report.notices.push(...result.notices.filter((n) => !seen.has(`${n.reason}:${n.path}`)));
		report.paused = result.paused;
		const planConfirm = !result.needsConfirmationCycle
			? null
			: result.awaitsProof
				? this.proofDelayMs
				: RETRY_DELAY_MS;
		const rows = await this.commitPlanRows(input, result);
		report.executed += rows.applied;
		this.localRenames.splice(0, renames.length);
		let journaled: JournalOp[] = [];
		const finished = new Set<string>();
		const postponed = new Map<PlanOp, number>();
		try {
			journaled = await recordPlan(kv, result.ops, clock.now(), this.d.randomBytes);
			if (
				await this.executeAll(
					journaled,
					{ ...input, base: rows.base },
					report,
					finished,
					result.consumedProofs,
					fresh,
					postponed,
					() => this.stopAt(opts, report),
				)
			) {
				confirm = sooner(confirm, RETRY_DELAY_MS);
			}
			// The postponed ops' retry is a cycle of its own: nothing else would run it while the vault is quiet.
			for (const at of postponed.values()) confirm = sooner(confirm, Math.max(0, at - clock.now()));
			// The files under a postponed folder move wait for it, not for a confirmation cycle.
			if (!heldOnlyByPostponed(result, postponed, this.d.device.caseSensitive))
				confirm = sooner(confirm, planConfirm);
		} finally {
			this.localRenames.unshift(
				...unfinishedFolderRenames(journaled, finished),
				...followMoves(result.heldRenames ?? [], journaled, finished),
			);
		}
		// A replan sees the same state when every folder move of the plan was postponed: none is asked.
		const moves = result.ops.filter((o) => o.kind === "move-folder");
		const stalled = moves.length > 0 && moves.every((o) => postponed.has(o));
		return { confirm, replan: result.replan === true && !stalled };
	}

	private async meta(tx?: KvTx): Promise<Meta> {
		const meta = tx ? await tx.get("meta", "meta") : await this.d.kv.read(async (t) => t.get("meta", "meta"));
		if (!meta) throw new Error("obsidx: the vault is not linked (no meta row)");
		return meta;
	}

	/** Scope settings changed: forget the base rows that left the scope (§6), never delete. */
	private async applyScopeChange(): Promise<void> {
		const { kv, inScope, scopeHash } = this.d;
		const meta = await this.meta();
		if (meta.scopeHash === scopeHash) return;
		await kv.transact(async (tx) => {
			for (const [path] of await tx.getAll("base")) {
				if (inScope(path)) continue;
				await tx.delete("base", path);
				await tx.delete("engineWrites", path);
			}
			await tx.put("meta", "meta", { ...(await this.meta(tx)), scopeHash });
		});
	}

	private recoveryCtx(): RecoveryCtx {
		const { remote, fs, host, kv, clock, device, randomBytes } = this.d;
		// Follow-ups of recovered ops are left to the next plan (it sees the same state).
		const strangers = (folder: string, key: string): void => {
			this.ontoStrangers.push({ folder, key });
		};
		return { remote, fs, host, kv, clock, device, randomBytes, enqueue: () => undefined, strangers };
	}

	/**
	 * Local snapshot, skipping the paths of ops still `started`. Leftover
	 * temporaries and set-aside files are resolved (§4), then the vault is
	 * scanned again: they may have become user files.
	 */
	private async scan(): Promise<ScanResult> {
		const { fs, host, kv, clock, inScope, device } = this.d;
		const active = new Set((await kv.read((tx) => startedOps(tx))).flatMap(opPaths));
		const first = await scanLocal(fs, host, kv, inScope, clock.now(), active, this.hashMemo, device);
		const { localTemps, displaced, partials } = first;
		if (localTemps.length === 0 && displaced.length === 0 && partials.length === 0) return first;
		await recoverLocalOrphans(this.recoveryCtx(), { localTemps, displaced, partials });
		this.hashMemo.clear();
		return scanLocal(fs, host, kv, inScope, clock.now(), active, this.hashMemo, device);
	}

	private async snapshot(
		local: ReadonlyMap<string, LocalEntry>,
		localFolders: ReadonlyMap<string, LocalFolder>,
		localRenames: PlanInput["localRenames"],
		deleteConfirmed: readonly DeleteConfirmation[] | undefined,
		directReads: ReadonlySet<string>,
	): Promise<PlanInput> {
		const { kv, clock, remote, device, inScope } = this.d;
		return kv.read(async (tx) => ({
			base: new Map(await tx.getAll("base")),
			remote: new Map(await tx.getAll("remote")),
			folders: new Map(await tx.getAll("folders")),
			journal: (await tx.getAll("journal")).map(([, op]) => op),
			engineWrites: new Map(await tx.getAll("engineWrites")),
			folderBase: new Map(await tx.getAll("folderBase")),
			...(this.d.configDir === undefined ? {} : { configDir: this.d.configDir }),
			meta: await this.meta(tx),
			local,
			localFolders,
			localRenames,
			inScope,
			device,
			now: clock.now(),
			serverNow: remote.lastServerDate(),
			...(deleteConfirmed === undefined ? {} : { deleteConfirmed }),
			mergeMarkdown: this.d.mergeMarkdown ?? true,
			...(this.d.massDelete ? { massDelete: this.d.massDelete } : {}),
			directReads,
			proofDelayMs: this.proofDelayMs,
		}));
	}

	/**
	 * One transaction: the plan's pending deletes, the window emptied for the
	 * sides a confirmation released and the confirmations kept (§6), the known
	 * folders (§2 "Dossiers vides"), the I/O-free `adopt`/`forget` ops, and the base rows
	 * that follow a local case-only rename (see {@link rekeyCaseVariants}).
	 * Returns how many `adopt`/`forget` ops were applied, and the base the ops
	 * now run against.
	 */
	private async commitPlanRows(
		input: PlanInput,
		result: PlanResult,
	): Promise<{ applied: number; base: Map<string, BaseRow> }> {
		const { ops, pendingDeletes, released, approvals, knownFolders, folderSyncMigrated, folderRetirements } =
			result;
		let applied = 0;
		const base = new Map(input.base);
		await this.d.kv.transact(async (tx) => {
			const meta = await this.meta(tx);
			const migrated = folderSyncMigrated === true || meta.folderSyncMigrated === true;
			const next: Meta = {
				...meta,
				pendingDeletes,
				deleteWindow: meta.deleteWindow.filter((e) => !released.includes(e.side)),
				deleteApprovals: approvals,
				// Once migrated, folder rows replace the legacy known folders (§2 "Dossiers").
				...(migrated ? { folderSyncMigrated: true as const } : { knownFolders }),
			};
			if (migrated) delete next.knownFolders;
			// Settled folder retirements dropped (§2 "Dossiers"); the ops of this plan record new ones as they commit.
			if (folderRetirements !== undefined) next.folderRetirements = folderRetirements;
			if (next.folderRetirements?.length === 0) delete next.folderRetirements;
			await tx.put("meta", "meta", next);
			for (const op of ops) {
				if (op.kind === "forget") {
					await tx.delete("base", op.path);
					await tx.delete("engineWrites", op.path);
					base.delete(op.path);
					applied++;
				} else if (op.kind === "adopt") {
					const row = input.remote.get(op.uuid);
					if (!row) continue;
					const entry = input.local.get(op.path);
					// The scan's stat is cached only when the scan hashed this very content.
					const stat = reliableStat(
						entry?.sha256 === op.sha256
							? { kind: "file", mtime: entry.mtime, size: entry.size }
							: undefined,
						input.now,
					);
					const adopted = baseFromMeta(row.meta, op.sha256, stat, stat === undefined);
					await tx.put("base", op.path, adopted);
					base.set(op.path, adopted);
					applied++;
				}
			}
			if (!this.d.device.caseSensitive) await rekeyCaseVariants(tx, ops, base);
		});
		return { applied, base };
	}

	/**
	 * Runs the journaled ops in plan order, one at a time (§2 step 6). A path
	 * whose op aborted or was deferred is skipped for the rest of the cycle.
	 * `proofs` are the deletion proofs the plan's ops consumed: an op that
	 * aborts before any change puts its proof back (§2 "D*"), and so do the
	 * planned ops a failing cycle never ran (the failing op itself, `started`,
	 * is left to recovery). `fresh`: the cycle's fresh folders, shared by its
	 * ops (§2 "Dossiers implicites"). An op that aborted on the same inputs in too many consecutive cycles is
	 * postponed (see {@link AbortBackoff}): dropped like a skipped one, reported, and added to `postponed`
	 * with the time it may run again. Ops that consumed a deletion proof are never postponed: their proof
	 * goes back at an abort as before, and the planner's proof rules decide alone.
	 * Returns whether a confirmation cycle is needed.
	 */
	private async executeAll(
		ops: JournalOp[],
		input: PlanInput,
		report: CycleReport,
		finished: Set<string>,
		proofs: PlanResult["consumedProofs"],
		fresh: FreshFolders,
		postponed: Map<PlanOp, number>,
		stop: () => boolean,
	): Promise<boolean> {
		const { kv, clock, randomBytes, device } = this.d;
		const queue = [...ops];
		const skipped = new Set<string>();
		const followUps: PlanOp[] = [];
		let snapshot = input;
		let confirm = false;
		const executedBefore = report.executed;
		let done = 0;
		let total = queue.length;
		this.state = { state: "syncing", done, total };
		try {
			for (let op = queue.shift(); op; op = queue.shift()) {
				// A safe point: no op is running. The ones left are dropped (end of cycle) and give their proofs back.
				if (stop()) {
					queue.unshift(op);
					const unrun = queue.flatMap((o) => proofs.get(o.op) ?? []);
					if (unrun.length > 0) await kv.transact((tx) => putBackProofs(tx, unrun));
					return confirm;
				}
				const keys = opPaths(op).map((p) => pathKey(p, device.caseSensitive));
				const proof = proofs.get(op.op);
				const id = opIdentity(op.op);
				const plannedOp = op.op;
				const fingerprint = (): string => opFingerprint(plannedOp, input);
				const until = proof ? null : this.backoff.postponedUntil(id, fingerprint, clock.now());
				if (keys.some((k) => skipped.has(k)) || until !== null) {
					const opId = op.opId;
					await kv.transact((tx) => drop(tx, opId));
					if (until !== null) {
						postponed.set(op.op, until);
						const path = "path" in op.op ? op.op.path : op.op.uuid;
						if (!report.notices.some((n) => n.reason === "postponed" && n.path === path))
							report.notices.push({ path, reason: "postponed" });
						for (const k of keys) skipped.add(k);
					}
					continue;
				}
				this.markOwn(op);
				const abortSeen = { uncounted: false, hidden: false };
				const x: ExecCtx = {
					...this.recoveryCtx(),
					snapshot,
					enqueue: (next) => followUps.push(next),
					refused: (uuid, toPath) => this.refusedMoves.set(uuid, toPath),
					uncounted: () => {
						abortSeen.uncounted = true;
					},
					hidden: () => {
						abortSeen.hidden = true;
					},
					fresh,
					...(proof ? { proof } : {}),
				};
				const outcome = await execute(op, x);
				// An abort on the editor's text breaks the run of identical aborts, as a deferral does; one on a
				// blocker no input shows but that may last (404, local IO) counts toward the longer threshold.
				if (!proof) {
					const counted = outcome !== "aborted" ? outcome : abortSeen.hidden ? "aborted-hidden" : "aborted";
					this.backoff.record(id, abortSeen.uncounted ? "deferred" : counted, fingerprint, clock.now());
				}
				this.forgetHashes(opPaths(op));
				done++;
				if (outcome === "done") {
					finished.add(op.opId);
					report.executed++;
				} else {
					if (outcome === "aborted") report.aborted++;
					confirm = true;
					for (const k of keys) skipped.add(k);
					await this.verifyOnce(opPaths(op));
				}
				if (followUps.length > 0) {
					const rows = await recordPlan(kv, followUps.splice(0), clock.now(), randomBytes);
					queue.unshift(...rows);
					total += rows.length;
					snapshot = await this.snapshot(
						input.local,
						input.localFolders ?? new Map(),
						input.localRenames,
						input.deleteConfirmed,
						input.directReads,
					);
				}
				this.state = { state: "syncing", done, total };
			}
		} catch (e) {
			// The ops the cycle never ran changed nothing: their consumed proofs go back (§2 "D*").
			const unrun = queue.flatMap((o) => proofs.get(o.op) ?? []);
			if (unrun.length > 0) await kv.transact((tx) => putBackProofs(tx, unrun));
			throw e;
		}
		// The postponed ops were checked against the plan's inputs: an op of this pass that committed may have
		// cleared their blocker, and only the next cycle's fresh inputs show it.
		if (postponed.size > 0 && report.executed > executedBefore) confirm = true;
		return confirm;
	}

	/**
	 * Makes the next scan rehash these paths even if their (mtime, size) match
	 * the cached stat. After an abort (the content was not what the plan saw)
	 * and on a rename target, the cache may describe another file: a file
	 * renamed onto `p` with the same mtime and size would otherwise read as
	 * unchanged, and its op would abort on every cycle.
	 */
	private async verifyOnce(paths: readonly string[]): Promise<void> {
		if (paths.length === 0) return;
		this.forgetHashes(paths);
		await this.d.kv.transact(async (tx) => {
			for (const p of paths) {
				const row = await tx.get("base", p);
				if (row && !row.verifyOnce) await tx.put("base", p, { ...row, verifyOnce: true });
			}
		});
	}

	/** Drops the scan memo of paths the engine wrote or flagged: their next scan hashes them. */
	private forgetHashes(paths: readonly string[]): void {
		for (const p of paths) this.hashMemo.delete(nfc(p));
	}

	/** Purges `done` ops (collecting conflict copies and merged notes), drops unexecuted `planned` ones, writes the mirror. */
	private async endOfCycle(report: CycleReport): Promise<void> {
		const { kv, fs, randomBytes } = this.d;
		await kv.transact(async (tx) => {
			for (const [, op] of await tx.getAll("journal")) {
				if (op.phase !== "done") continue;
				// A merge that fell back to a conflict or a download was converted: its kind is no longer "merge".
				if (op.op.kind === "merge") report.merged.push(op.op.path);
				if (op.op.kind === "download" && op.op.restore === true) report.restored.push(op.op.path);
				if (op.chosenPath === undefined) continue;
				if (op.op.kind === "conflict" || op.op.kind === "new-version") report.conflicts.push(op.chosenPath);
			}
			await purgeDone(tx);
			await dropPlanned(tx);
		});
		const { meta, base, folders } = await kv.read(async (tx) => ({
			meta: await this.meta(tx),
			base: await tx.getAll("base"),
			folders: await tx.getAll("folderBase"),
		}));
		const text = serializeMirror(meta, base, folders);
		if (text === this.mirrorText) return;
		await writeMirror(fs, text, newOpId(randomBytes));
		this.mirrorText = text;
	}
}
