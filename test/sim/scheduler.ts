/**
 * Seeded cooperative scheduler (§10 "Ordonnanceur").
 *
 * Every async method of the fakes starts with `await sched.point(actor, …)`.
 * The {@link Scheduler} parks each point and resumes exactly one at a time,
 * chosen by the {@link Rng}; so every await of a fake is an interleaving point
 * and a run is a pure function of its choice trace. Virtual time advances by
 * a random step per resumption (latency) and jumps to the next timer when
 * everyone sleeps. No real timers are involved.
 *
 * Actors are identified by an {@link ActorRef} (name + epoch). Crashing an
 * actor kills its epoch: its parked points and timers are dropped and never
 * resume, which is how "the process died here" is modelled. A restarted
 * device gets a new epoch of the same name.
 *
 * {@link ManualSched} is the trivial variant for unit tests of the fakes:
 * points resolve at once and time only moves when the test says so.
 */

import { Rng } from "./rng";

export interface ActorRef {
	readonly name: string;
	readonly epoch: number;
}

/** Thrown into an actor that awaits something else than its open KV transaction (IndexedDB auto-commit). */
export class TransactionInactiveError extends Error {
	constructor(actor: ActorRef, label: string) {
		super(`TransactionInactiveError: ${actor.name} awaited "${label}" inside a KvStore transaction`);
		this.name = "TransactionInactiveError";
	}
}

/** What the fakes need from a scheduler. */
export interface Sched {
	/** Virtual true time (epoch ms); the server clock, device clocks add a skew. */
	readonly now: number;
	/** Interleaving point. `kv` marks KvStore internals (allowed inside a transaction). */
	point(actor: ActorRef, label: string, opts?: { kv?: boolean }): Promise<void>;
	sleep(actor: ActorRef, ms: number): Promise<void>;
	isAlive(actor: ActorRef): boolean;
	/** KvStore bookkeeping for the transaction-inactive check. */
	setTxnOpen(actor: ActorRef, open: boolean): void;
	/** Records an error thrown by fire-and-forget work (event delivery, autosave). */
	reportBackground(actor: ActorRef, error: unknown): void;
}

const key = (a: ActorRef) => `${a.name}#${a.epoch}`;

/** Shared actor bookkeeping. */
abstract class SchedBase implements Sched {
	abstract readonly now: number;
	/** When true, a non-KV await inside an open transaction throws TransactionInactiveError. */
	strictTxn = true;
	/** Errors from background work and from spawned tasks. */
	readonly errors: { actor: string; error: unknown }[] = [];
	private readonly epochs = new Map<string, number>();
	private readonly dead = new Set<string>();
	private readonly openTxns = new Set<string>();

	/** A new live epoch of actor `name`. */
	actor(name: string): ActorRef {
		const epoch = (this.epochs.get(name) ?? 0) + 1;
		this.epochs.set(name, epoch);
		return { name, epoch };
	}

	isAlive(actor: ActorRef): boolean {
		return !this.dead.has(key(actor)) && this.epochs.get(actor.name) === actor.epoch;
	}

	setTxnOpen(actor: ActorRef, open: boolean): void {
		if (open) this.openTxns.add(key(actor));
		else this.openTxns.delete(key(actor));
	}

	reportBackground(actor: ActorRef, error: unknown): void {
		this.errors.push({ actor: key(actor), error });
	}

	/** Kills this epoch of the actor: nothing it awaits will ever resume. */
	crash(actor: ActorRef): void {
		this.dead.add(key(actor));
		this.openTxns.delete(key(actor));
		this.dropActor(actor);
	}

	protected abstract dropActor(actor: ActorRef): void;

	protected checkTxn(actor: ActorRef, label: string, kv: boolean): void {
		// A ref the scheduler never issued would otherwise wait forever, silently.
		if (actor.epoch > (this.epochs.get(actor.name) ?? 0))
			throw new Error(`unknown actor ${key(actor)} (use sched.actor())`);
		if (this.strictTxn && !kv && this.openTxns.has(key(actor))) throw new TransactionInactiveError(actor, label);
	}

	abstract point(actor: ActorRef, label: string, opts?: { kv?: boolean }): Promise<void>;
	abstract sleep(actor: ActorRef, ms: number): Promise<void>;
}

/** Never settles: the continuation of a dead actor. */
const forever = () => new Promise<void>(() => undefined);

interface Waiter {
	actor: ActorRef;
	label: string;
	resolve: () => void;
}

interface Timer {
	at: number;
	seq: number;
	waiter: Waiter;
}

/** A spawned actor body. */
export interface Task {
	readonly actor: ActorRef;
	readonly done: boolean;
	readonly error: unknown;
}

export interface SchedulerOptions {
	/** Virtual start time, epoch ms. Default 2026-10-01T00:00:00Z. */
	start?: number;
	/** Max virtual time added per resumption (latency), ms. Default 20. */
	maxStepMs?: number;
}

export interface RunOptions {
	/** Stop when virtual time would pass this instant. */
	until?: number;
	/** Safety cap on resumptions. Default 1e6. */
	maxSteps?: number;
	/**
	 * Crash injection: probability, at each resumption, of crashing one of
	 * the registered crashable actors (picked by the Rng).
	 */
	crashRate?: number;
}

const SIM_EPOCH = Date.UTC(2026, 9, 1);

export class Scheduler extends SchedBase {
	now: number;
	/** Number of resumptions so far. */
	steps = 0;
	private readonly maxStepMs: number;
	private ready: Waiter[] = [];
	private timers: Timer[] = [];
	private timerSeq = 0;
	private readonly crashables = new Map<string, { actor: ActorRef; onCrash: () => void }>();

	constructor(
		readonly rng: Rng,
		opts: SchedulerOptions = {},
	) {
		super();
		this.now = opts.start ?? SIM_EPOCH;
		this.maxStepMs = opts.maxStepMs ?? 20;
	}

	point(actor: ActorRef, label: string, opts?: { kv?: boolean }): Promise<void> {
		this.checkTxn(actor, label, opts?.kv ?? false);
		if (!this.isAlive(actor)) return forever();
		return new Promise((resolve) => this.ready.push({ actor, label, resolve }));
	}

	sleep(actor: ActorRef, ms: number): Promise<void> {
		this.checkTxn(actor, "sleep", false);
		if (!this.isAlive(actor)) return forever();
		return new Promise((resolve) => {
			this.timers.push({
				at: this.now + Math.max(0, ms),
				seq: this.timerSeq++,
				waiter: { actor, label: "sleep", resolve },
			});
		});
	}

	/**
	 * Runs `fn` as `actor`, starting at its first scheduled point. Errors are
	 * kept on the task and in `errors`; a crashed task simply never finishes.
	 */
	spawn(actor: ActorRef, fn: () => Promise<void>): Task {
		const task = { actor, done: false, error: undefined as unknown };
		void (async () => {
			try {
				await this.point(actor, "spawn");
				await fn();
			} catch (e) {
				task.error = e;
				this.errors.push({ actor: key(actor), error: e });
			} finally {
				task.done = true;
			}
		})();
		return task;
	}

	/** Lets crash injection kill `actor`; `onCrash` runs right after (e.g. schedules a restart). */
	registerCrashable(actor: ActorRef, onCrash: () => void): void {
		this.crashables.set(key(actor), { actor, onCrash });
	}

	unregisterCrashable(actor: ActorRef): void {
		this.crashables.delete(key(actor));
	}

	protected dropActor(actor: ActorRef): void {
		const k = key(actor);
		this.ready = this.ready.filter((w) => key(w.actor) !== k);
		this.timers = this.timers.filter((t) => key(t.waiter.actor) !== k);
		this.crashables.delete(k);
	}

	/** Crashes `actor` and runs its crash hook if it was registered. */
	crashNow(actor: ActorRef): void {
		const c = this.crashables.get(key(actor));
		this.crash(actor);
		c?.onCrash();
	}

	/**
	 * Drives the actors until nothing is runnable (returns "idle"), virtual
	 * time reaches `until` ("until"), or the step cap is hit (throws).
	 */
	async run(opts: RunOptions = {}): Promise<"idle" | "until"> {
		const maxSteps = opts.maxSteps ?? 1_000_000;
		for (let i = 0; ; i++) {
			await settle();
			this.releaseDueTimers();
			if (this.ready.length === 0) {
				const next = this.earliestTimer();
				if (next === undefined) return "idle";
				if (opts.until !== undefined && next > opts.until) {
					this.now = Math.max(this.now, opts.until);
					return "until";
				}
				this.now = Math.max(this.now, next);
				continue;
			}
			if (i >= maxSteps) throw new Error(`scheduler: step cap ${maxSteps} reached at t=${this.now}`);
			if (opts.crashRate && this.crashables.size > 0 && this.rng.chance(opts.crashRate, "crash?")) {
				const victims = [...this.crashables.values()].sort((a, b) => (key(a.actor) < key(b.actor) ? -1 : 1));
				const v = this.rng.pick(victims, "crash-who");
				this.crashNow(v.actor);
				continue;
			}
			const idx = this.rng.int(this.ready.length, "next");
			const w = this.ready.splice(idx, 1)[0] as Waiter;
			const step = this.rng.int(this.maxStepMs + 1, "dt");
			if (opts.until !== undefined && this.now + step > opts.until) {
				this.ready.splice(idx, 0, w);
				this.now = opts.until;
				return "until";
			}
			this.now += step;
			this.steps++;
			w.resolve();
		}
	}

	/** Labels of the currently parked points (debugging). */
	pending(): string[] {
		return this.ready.map((w) => `${key(w.actor)}:${w.label}`);
	}

	private earliestTimer(): number | undefined {
		let min: number | undefined;
		for (const t of this.timers) if (min === undefined || t.at < min) min = t.at;
		return min;
	}

	private releaseDueTimers(): void {
		const due = this.timers.filter((t) => t.at <= this.now).sort((a, b) => a.at - b.at || a.seq - b.seq);
		if (due.length === 0) return;
		this.timers = this.timers.filter((t) => t.at > this.now);
		for (const t of due) this.ready.push(t.waiter);
	}
}

/** Lets every pending microtask run (promise chains of the resumed actor). */
function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Scheduler for direct unit tests of the fakes: points resolve immediately;
 * sleepers wake only when the test calls {@link ManualSched.advance}.
 */
export class ManualSched extends SchedBase {
	now: number;
	/** Called at every point before it resolves; may crash the actor (crash-at-label tests). */
	onPoint?: (actor: ActorRef, label: string) => void;
	private timers: Timer[] = [];
	private timerSeq = 0;

	constructor(start: number = SIM_EPOCH) {
		super();
		this.now = start;
	}

	point(actor: ActorRef, label: string, opts?: { kv?: boolean }): Promise<void> {
		this.checkTxn(actor, label, opts?.kv ?? false);
		if (this.isAlive(actor)) this.onPoint?.(actor, label);
		return this.isAlive(actor) ? Promise.resolve() : forever();
	}

	sleep(actor: ActorRef, ms: number): Promise<void> {
		this.checkTxn(actor, "sleep", false);
		if (!this.isAlive(actor)) return forever();
		return new Promise((resolve) => {
			this.timers.push({
				at: this.now + Math.max(0, ms),
				seq: this.timerSeq++,
				waiter: { actor, label: "sleep", resolve },
			});
		});
	}

	/** Moves time forward, waking due sleepers in order and letting their continuations run. */
	async advance(ms: number): Promise<void> {
		const end = this.now + ms;
		for (;;) {
			const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
			if (!due) break;
			this.timers = this.timers.filter((t) => t !== due);
			this.now = Math.max(this.now, due.at);
			due.waiter.resolve();
			await settle();
		}
		this.now = end;
		await settle();
	}

	protected dropActor(actor: ActorRef): void {
		this.timers = this.timers.filter((t) => key(t.waiter.actor) !== key(actor));
	}
}
