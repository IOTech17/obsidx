/**
 * SyncController (src/plugin/sync-controller.ts) with fake timers: startup
 * delay, debounce, resume, single flight, lock contention, confirmation
 * cycles, and how each cycle outcome maps to a status and UI hooks.
 */

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import { NameConflictError, PaymentRequiredError, UnauthorizedError } from "../src/internxt/api";
import { SessionRequiredError } from "../src/internxt/client";
import { InvalidResponseError } from "../src/internxt/dto";
import { InternxtHttpError, NetworkError } from "../src/internxt/http";
import { initI18n } from "../src/plugin/i18n";
import {
	type ControllerHooks,
	type ControllerStatus,
	type OpenResult,
	type Suspension,
	SyncController,
} from "../src/plugin/sync-controller";
import type { DeleteConfirmation, MassDeletePause, RestoreRequest } from "../src/sync/types";

interface Report {
	executed: number;
	aborted: number;
	paused: MassDeletePause[];
	conflicts: string[];
	merged?: string[];
	restored?: string[];
	ontoStrangers?: { folder: string; key: string }[];
	nextCycleInMs: number | null;
	stopped?: "auth" | "root-missing" | "obsidx-missing" | "marker-missing" | "root-emptied";
	notices?: { path: string; reason: string }[];
	planned?: boolean;
	interrupted?: boolean;
	fullListing?: boolean;
}

const report = (over: Partial<Report> = {}): Report => ({
	executed: 0,
	aborted: 0,
	paused: [],
	conflicts: [],
	nextCycleInMs: null,
	...over,
});

const PAUSE: MassDeletePause = {
	side: "remote",
	recent: 0,
	planned: 40,
	threshold: 20,
	units: [
		{ kind: "folder", path: "ITNotes", count: 38 },
		{ kind: "files", paths: ["a.md", "b.md"] },
	],
};

/** A later pause of the same cycle stream: one more folder. */
const GROWN: MassDeletePause = {
	...PAUSE,
	planned: 41,
	units: [{ kind: "folder", path: "Old", count: 1 }, ...PAUSE.units],
};

class FakeEngine {
	calls: {
		deleteConfirmed?: readonly DeleteConfirmation[];
		restores?: readonly RestoreRequest[];
		fullListing?: number;
	}[] = [];
	/** The `shouldStop` of each call (suspension safe points). */
	stops: ((() => boolean) | undefined)[] = [];
	/** Next outcomes, in order; when empty, an empty report. */
	outcomes: (Report | Error | (() => Promise<Report>))[] = [];
	attached = 0;
	detached = 0;
	progress: { state: string; done?: number; total?: number } = { state: "idle" };

	attach(): () => void {
		this.attached++;
		return () => {
			this.detached++;
		};
	}

	async cycle(
		opts: {
			deleteConfirmed?: readonly DeleteConfirmation[];
			restores?: readonly RestoreRequest[];
			shouldStop?: () => boolean;
			fullListing?: number;
		} = {},
	): Promise<Report> {
		const { shouldStop, ...rest } = opts;
		this.calls.push(rest);
		this.stops.push(shouldStop);
		const next = this.outcomes.shift() ?? report();
		if (next instanceof Error) throw next;
		if (typeof next === "function") return next();
		return next;
	}

	status(): { state: string; done?: number; total?: number } {
		return this.progress;
	}
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

interface Rig {
	c: SyncController;
	engine: FakeEngine;
	hooks: { [K in keyof ControllerHooks]: Mock<ControllerHooks[K]> };
	statuses: ControllerStatus[];
	opens: number;
	closes: number;
	online: boolean;
	lockBusy: boolean;
	openResult: () => Promise<OpenResult>;
	recreated: number;
	/** The per-device suspension store (local storage in the plugin), with the full-listing request. */
	stored: Stored;
}

interface Stored {
	value: Suspension | null;
	fullListing?: number | null;
}

function rig(stored: Stored = { value: null }): Rig {
	const engine = new FakeEngine();
	const hooks: Rig["hooks"] = {
		authRequired: vi.fn<ControllerHooks["authRequired"]>(),
		massDeletePaused: vi.fn<ControllerHooks["massDeletePaused"]>(),
		stopped: vi.fn<ControllerHooks["stopped"]>(),
		conflicts: vi.fn<ControllerHooks["conflicts"]>(),
		merged: vi.fn<ControllerHooks["merged"]>(),
		foldersRecreated: vi.fn<ControllerHooks["foldersRecreated"]>(),
		fileFolderCollisions: vi.fn<ControllerHooks["fileFolderCollisions"]>(),
		restores: vi.fn<ControllerHooks["restores"]>(),
		failed: vi.fn<ControllerHooks["failed"]>(),
		autoSuspended: vi.fn<ControllerHooks["autoSuspended"]>(),
		syncSuspended: vi.fn<ControllerHooks["syncSuspended"]>(),
		log: vi.fn<ControllerHooks["log"]>(),
	};
	const r: Rig = {
		engine,
		hooks,
		statuses: [],
		opens: 0,
		closes: 0,
		online: true,
		lockBusy: false,
		recreated: 0,
		stored,
		openResult: async () => ({
			ok: true,
			engine,
			lockName: "obsidx:v:i",
			inScope: (p) => !p.startsWith("excluded/"),
			close: () => {
				r.closes++;
			},
		}),
		c: undefined as unknown as SyncController,
	};
	r.c = new SyncController({
		open: () => {
			r.opens++;
			return r.openResult();
		},
		withLock: async (_name, fn) => (r.lockBusy ? "busy" : fn()),
		recreateMarker: async () => {
			r.recreated++;
		},
		timers: {
			setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as number,
			clearTimeout: (id) => {
				clearTimeout(id);
			},
			now: () => Date.now(),
		},
		isOnline: () => r.online,
		debounceMs: () => 30_000,
		suspension: {
			load: () => stored.value,
			save: (s) => {
				stored.value = s;
			},
			loadFullListing: () => stored.fullListing ?? null,
			saveFullListing: (n) => {
				stored.fullListing = n;
			},
		},
		hooks,
	});
	r.c.onStatus((s) => r.statuses.push(s));
	return r;
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("triggers", () => {
	it("runs the startup cycle 10 s after start", async () => {
		const r = rig();
		await r.c.start();
		expect(r.engine.attached).toBe(1);
		// Nothing was checked against the remote yet: never "up to date" before the first cycle.
		expect(r.c.status()).toEqual({ state: "starting" });
		await tick(9_999);
		expect(r.engine.calls).toHaveLength(0);
		await tick(1);
		expect(r.engine.calls).toHaveLength(1);
		expect(r.c.status()).toEqual({ state: "idle" });
		await tick(600_000);
		expect(r.engine.calls).toHaveLength(1);
	});

	it("re-arms the debounce on every in-scope change and ignores .obsidx/ and excluded paths", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		expect(r.engine.calls).toHaveLength(1);
		r.c.notifyChange("a.md");
		await tick(20_000);
		r.c.notifyChange("b.md");
		await tick(29_999);
		expect(r.engine.calls).toHaveLength(1);
		await tick(1);
		expect(r.engine.calls).toHaveLength(2);
		r.c.notifyChange(".obsidx/base.json");
		r.c.notifyChange(".obsidx");
		r.c.notifyChange("excluded/x.md");
		await tick(120_000);
		expect(r.engine.calls).toHaveLength(2);
	});

	it("arms the debounce on a folder event (empty folder created, deleted or renamed) like a file", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		r.c.notifyChange("CR");
		await tick(29_999);
		expect(r.engine.calls).toHaveLength(1);
		await tick(1);
		expect(r.engine.calls).toHaveLength(2);
		r.c.notifyChange("excluded/sub");
		await tick(120_000);
		expect(r.engine.calls).toHaveLength(2);
	});

	it("syncs 2 s after a resume when the last cycle is older than 30 s", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		r.c.notifyVisible();
		await tick(10_000);
		expect(r.engine.calls).toHaveLength(1);
		await tick(21_000);
		r.c.notifyVisible();
		await tick(1_999);
		expect(r.engine.calls).toHaveLength(1);
		await tick(1);
		expect(r.engine.calls).toHaveLength(2);
	});

	it("does not let a resume pre-empt the pending startup cycle", async () => {
		const r = rig();
		await r.c.start();
		r.c.notifyVisible();
		await tick(5_000);
		expect(r.engine.calls).toHaveLength(0);
		await tick(5_000);
		expect(r.engine.calls).toHaveLength(1);
	});

	it("schedules the confirmation cycle the engine asks for", async () => {
		const r = rig();
		r.engine.outcomes.push(report({ nextCycleInMs: 60_000 }));
		await r.c.start(0);
		await tick(59_999);
		expect(r.engine.calls).toHaveLength(1);
		await tick(1);
		expect(r.engine.calls).toHaveLength(2);
	});

	it("keeps the earliest due time when several triggers are pending", async () => {
		const r = rig();
		await r.c.start();
		r.c.requestCycle();
		await tick(0);
		expect(r.engine.calls).toHaveLength(1);
		await tick(10_000);
		expect(r.engine.calls).toHaveLength(2);
	});
});

describe("single flight", () => {
	it("queues exactly one rerun for any number of triggers during a cycle", async () => {
		const r = rig();
		const gate = deferred<Report>();
		r.engine.outcomes.push(report({ paused: [PAUSE] }), () => gate.promise);
		await r.c.start(0);
		await tick(0);
		r.c.requestCycle();
		await tick(0);
		expect(r.engine.calls).toHaveLength(2);
		r.c.requestCycle();
		r.c.requestCycle();
		await tick(0);
		r.c.confirmMassDelete([PAUSE]);
		expect(r.engine.calls).toHaveLength(2);
		gate.resolve(report({ paused: [PAUSE] }));
		await tick(0);
		expect(r.engine.calls).toHaveLength(3);
		// The confirmation covers exactly the subtrees and files shown.
		expect(r.engine.calls[2]).toEqual({
			deleteConfirmed: [{ side: "remote", folders: ["ITNotes"], files: ["a.md", "b.md"] }],
		});
		await tick(600_000);
		expect(r.engine.calls).toHaveLength(3);
	});

	it("retries in 60 s when another instance holds the lock", async () => {
		const r = rig();
		r.lockBusy = true;
		await r.c.start(0);
		await tick(0);
		expect(r.engine.calls).toHaveLength(0);
		expect(r.c.status()).toEqual({ state: "starting" });
		r.lockBusy = false;
		await tick(59_999);
		expect(r.engine.calls).toHaveLength(0);
		await tick(1);
		expect(r.engine.calls).toHaveLength(1);
	});

	it("reports progress while a cycle runs", async () => {
		const r = rig();
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "syncing", done: 0, total: 0 });
		r.engine.progress = { state: "syncing", done: 2, total: 5 };
		await tick(1_000);
		expect(r.c.status()).toEqual({ state: "syncing", done: 2, total: 5 });
		const before = r.statuses.length;
		await tick(3_000);
		expect(r.statuses).toHaveLength(before);
		gate.resolve(report({ executed: 5 }));
		await tick(0);
		expect(r.c.status()).toEqual({ state: "idle" });
	});
});

describe("outcomes", () => {
	it("auth: one hook, automatic triggers blocked, a manual request still runs", async () => {
		const r = rig();
		r.engine.outcomes.push(report({ stopped: "auth" }), report({ stopped: "auth" }));
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "auth" });
		expect(r.hooks.authRequired).toHaveBeenCalledTimes(1);
		r.c.notifyChange("a.md");
		r.c.notifyVisible();
		await tick(600_000);
		expect(r.engine.calls).toHaveLength(1);
		r.c.requestCycle();
		await tick(0);
		expect(r.engine.calls).toHaveLength(2);
		expect(r.hooks.authRequired).toHaveBeenCalledTimes(1);
		r.c.requestCycle();
		await tick(0);
		expect(r.c.status()).toEqual({ state: "idle" });
	});

	it("a thrown SessionRequiredError means auth too", async () => {
		const r = rig();
		r.engine.outcomes.push(new SessionRequiredError("no session"));
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "auth" });
	});

	it("paused: the hook fires once per distinct pause; confirming runs a confirmed cycle", async () => {
		const r = rig();
		r.engine.outcomes.push(report({ paused: [PAUSE] }), report({ paused: [PAUSE] }), report({ paused: [GROWN] }));
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "paused", pauses: [PAUSE] });
		expect(r.hooks.massDeletePaused).toHaveBeenCalledTimes(1);
		r.c.requestCycle();
		await tick(0);
		expect(r.hooks.massDeletePaused).toHaveBeenCalledTimes(1);
		r.c.reviewPaused();
		expect(r.hooks.massDeletePaused).toHaveBeenCalledTimes(2);
		r.c.requestCycle();
		await tick(0);
		expect(r.hooks.massDeletePaused).toHaveBeenCalledTimes(3);
		// The modal of the first pause (40) is outdated: confirming it does nothing.
		const calls = r.engine.calls.length;
		r.c.confirmMassDelete([PAUSE]);
		await tick(0);
		expect(r.engine.calls).toHaveLength(calls);
		r.c.confirmMassDelete([GROWN]);
		await tick(0);
		expect(r.engine.calls[r.engine.calls.length - 1]).toEqual({
			deleteConfirmed: [{ side: "remote", folders: ["Old", "ITNotes"], files: ["a.md", "b.md"] }],
		});
		expect(r.c.status()).toEqual({ state: "idle" });
		r.c.reviewPaused();
		expect(r.hooks.massDeletePaused).toHaveBeenCalledTimes(3);
		// Nothing is paused any more: a late confirmation is ignored too.
		r.c.confirmMassDelete([GROWN]);
		await tick(0);
		expect(r.engine.calls).toHaveLength(calls + 1);
	});

	it("drops a pause on rebuild: its confirmation never reaches the new engine", async () => {
		const r = rig();
		r.engine.outcomes.push(report({ paused: [PAUSE] }));
		await r.c.start(0);
		await tick(0);
		expect(r.c.status().state).toBe("paused");
		await r.c.rebuild();
		expect(r.c.status()).toEqual({ state: "starting" });
		r.c.confirmMassDelete([PAUSE]);
		await tick(0);
		expect(r.engine.calls).toHaveLength(1);
	});

	it("stopped: one hook, triggers off, recreateMarker resumes", async () => {
		const r = rig();
		r.engine.outcomes.push(report({ stopped: "marker-missing" }), report({ stopped: "marker-missing" }));
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "stopped", reason: "marker-missing" });
		expect(r.hooks.stopped).toHaveBeenCalledWith("marker-missing");
		r.c.notifyChange("a.md");
		await tick(600_000);
		expect(r.engine.calls).toHaveLength(1);
		r.c.requestCycle();
		await tick(0);
		expect(r.hooks.stopped).toHaveBeenCalledTimes(1);
		await r.c.recreateMarker();
		expect(r.recreated).toBe(1);
		await tick(0);
		expect(r.engine.calls).toHaveLength(3);
		expect(r.c.status()).toEqual({ state: "idle" });
	});

	it("a vault whose marker is gone at open stops, and recreateMarker opens it", async () => {
		const r = rig();
		const real = r.openResult;
		r.openResult = async () => ({ ok: false, reason: "marker-missing" });
		await r.c.start(0);
		expect(r.c.status()).toEqual({ state: "stopped", reason: "marker-missing" });
		expect(r.hooks.stopped).toHaveBeenCalledTimes(1);
		r.openResult = real;
		await r.c.recreateMarker();
		await tick(0);
		expect(r.engine.calls).toHaveLength(1);
	});

	it("signed-out and unlinked opens only set the status", async () => {
		const r = rig();
		r.openResult = async () => ({ ok: false, reason: "unlinked" });
		await r.c.start();
		expect(r.c.status()).toEqual({ state: "unlinked" });
		r.c.notifyChange("a.md");
		r.c.notifyVisible();
		await tick(600_000);
		expect(r.opens).toBe(1);
		r.c.requestCycle();
		await tick(0);
		expect(r.opens).toBe(2);
	});

	it("reports conflict copies", async () => {
		const r = rig();
		r.engine.outcomes.push(report({ conflicts: ["n (conflict).md"] }));
		await r.c.start(0);
		await tick(0);
		expect(r.hooks.conflicts).toHaveBeenCalledWith(["n (conflict).md"]);
	});

	it("reports the notes merged by a cycle in one call, sorted, and logs them; nothing when none", async () => {
		const r = rig();
		r.engine.outcomes.push(report({ merged: ["b.md", "a.md", "b.md"] }), report());
		await r.c.start(0);
		await tick(0);
		expect(r.hooks.merged).toHaveBeenCalledTimes(1);
		expect(r.hooks.merged).toHaveBeenCalledWith(["a.md", "b.md"]);
		expect(r.hooks.log).toHaveBeenCalledWith("merged with changes from another device: a.md, b.md");
		r.c.requestCycle();
		await tick(0);
		expect(r.engine.calls).toHaveLength(2);
		expect(r.hooks.merged).toHaveBeenCalledTimes(1);
	});

	it('restoreVersion runs a cycle with the request once, merged into a queued rerun (§2 "Versions précédentes")', async () => {
		const r = rig();
		const a: RestoreRequest = { uuid: "ua", path: "a.md" };
		const b: RestoreRequest = { uuid: "ub", path: "b.md", copyPath: "b (version du 2026-10-01 1200).md" };
		expect(r.c.restoreVersion(a)).toBe(false);
		await r.c.start(0);
		await tick(0);
		expect(r.engine.calls).toEqual([{}]);
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		expect(r.c.restoreVersion(a)).toBe(true);
		await tick(0);
		expect(r.engine.calls[1]).toEqual({ restores: [a] });
		// During the cycle: queued, then both requests join one rerun.
		r.c.restoreVersion(b);
		r.c.restoreVersion(a);
		gate.resolve(report());
		await tick(0);
		expect(r.engine.calls[2]).toEqual({ restores: [b, a] });
		await tick(0);
		expect(r.engine.calls).toHaveLength(3);
	});

	it("reports a restore whose cycle never planned it (busy, thrown, stopped) once as not run", async () => {
		const r = rig();
		const a: RestoreRequest = { uuid: "ua", path: "a.md" };
		const b: RestoreRequest = { uuid: "ub", path: "b.md", copyPath: "b (copy).md" };
		await r.c.start(0);
		await tick(0);
		// Another window holds the lock.
		r.lockBusy = true;
		r.c.restoreVersion(a);
		await tick(0);
		expect(r.hooks.restores).toHaveBeenLastCalledWith([], [], ["a.md"]);
		expect(r.hooks.log).toHaveBeenCalledWith("previous versions not restored, the sync did not run: a.md");
		r.lockBusy = false;
		// The cycle throws (offline, bug).
		r.engine.outcomes.push(() => Promise.reject(new Error("boom")));
		r.c.restoreVersion(b);
		await tick(0);
		expect(r.hooks.restores).toHaveBeenLastCalledWith([], [], ["b (copy).md"]);
		// The root guard stops the cycle before planning.
		r.engine.outcomes.push(report({ stopped: "marker-missing" }));
		r.c.restoreVersion(a);
		await tick(0);
		expect(r.hooks.restores).toHaveBeenLastCalledWith([], [], ["a.md"]);
		// Stopped after planning: the outcome the report gave is not repeated as not run.
		r.engine.outcomes.push(
			report({ stopped: "auth", notices: [{ path: "b (copy).md", reason: "restore-blocked" }] }),
		);
		r.c.restoreVersion(b);
		await tick(0);
		expect(r.hooks.restores).toHaveBeenLastCalledWith([], ["b (copy).md"], []);
		expect(r.hooks.restores).toHaveBeenCalledTimes(4);
	});

	it("reports restored and blocked versions in one call, and logs them; nothing when none", async () => {
		const r = rig();
		r.engine.outcomes.push(
			report({
				restored: ["b.md", "a.md"],
				notices: [
					{ path: "c.md", reason: "restore-blocked" },
					{ path: "c.md", reason: "restore-blocked" },
				],
			}),
			report({ notices: [{ path: "d.md", reason: "restore-blocked" }] }),
			report(),
		);
		await r.c.start(0);
		await tick(0);
		expect(r.hooks.restores).toHaveBeenCalledWith(["a.md", "b.md"], ["c.md"], []);
		expect(r.hooks.log).toHaveBeenCalledWith("previous versions restored: a.md, b.md");
		expect(r.hooks.log).toHaveBeenCalledWith("previous versions not restored: c.md");
		r.c.requestCycle();
		await tick(0);
		expect(r.hooks.restores).toHaveBeenLastCalledWith([], ["d.md"], []);
		r.c.requestCycle();
		await tick(0);
		expect(r.hooks.restores).toHaveBeenCalledTimes(2);
	});

	it('reports recreated folders once per cycle, logs forbidden names, blocked folder moves and postponed ops when the list changes (§2 "Dossiers")', async () => {
		const r = rig();
		const notices = [
			{ path: "Docker", reason: "folder-recreated" },
			{ path: "CR", reason: "folder-recreated" },
			{ path: "a:b", reason: "forbidden-name" },
			{ path: "x", reason: "folder-move-blocked" },
			{ path: "n.md", reason: "postponed" },
		];
		r.engine.outcomes.push(report({ notices }), report({ notices: notices.slice(2) }));
		await r.c.start(0);
		await tick(0);
		expect(r.hooks.foldersRecreated).toHaveBeenCalledWith(["CR", "Docker"]);
		r.c.requestCycle();
		await tick(60_000);
		expect(r.engine.calls).toHaveLength(2);
		expect(r.hooks.foldersRecreated).toHaveBeenCalledTimes(1);
		const lines = r.hooks.log.mock.calls.map(([l]) => l);
		expect(lines.filter((l) => l.startsWith("name not allowed"))).toEqual([
			"name not allowed on this device, not synced: a:b",
		]);
		expect(lines.filter((l) => l.startsWith("folder move waiting"))).toEqual([
			"folder move waiting for another move, its content is not synced meanwhile: x",
		]);
		expect(lines.filter((l) => l.startsWith("failed the same way"))).toEqual([
			"failed the same way several times, postponed (retried later or when it changes): n.md",
		]);
		expect(lines).toContain("empty folders only on the Drive, recreated here: CR, Docker");
	});

	it('logs the folder moves committed onto another item\'s key, with the key, in the cycle that did it (§2 "Casse")', async () => {
		const r = rig();
		const ontoStrangers = [
			{ folder: "d", key: "d/e.md" },
			{ folder: "d", key: "d/e.md" },
			{ folder: "a/B", key: "a/b" },
		];
		r.engine.outcomes.push(report({ ontoStrangers }), report());
		await r.c.start(0);
		await tick(0);
		r.c.requestCycle();
		await tick(60_000);
		expect(r.engine.calls).toHaveLength(2);
		const lines = r.hooks.log.mock.calls.map(([l]) => l);
		expect(lines.filter((l) => l.startsWith("folder moved onto"))).toEqual([
			"folder moved onto a name another item holds, decided next cycle: a/B (on a/b), d (on d/e.md)",
		]);
	});

	it("writes the log lines in Obsidian's language: French when it is French, paths verbatim", async () => {
		initI18n("fr");
		try {
			const r = rig();
			const bug = new TypeError("secret-looking message /path/x.md");
			r.engine.outcomes.push(
				report({
					executed: 2,
					merged: ["a.md"],
					notices: [{ path: "a:b", reason: "forbidden-name" }],
					ontoStrangers: [{ folder: "a/B", key: "a/b" }],
				}),
				bug,
			);
			await r.c.start(0);
			await tick(0);
			r.c.requestCycle();
			await tick(0);
			const lines = r.hooks.log.mock.calls.map(([l]) => l);
			expect(lines).toEqual([
				"cycle : 2 faites, 0 interrompues, 0 conflits",
				"nom interdit sur cet appareil, non synchronisé : a:b",
				"dossier déplacé sur un nom qu'occupe un autre élément, décision au prochain cycle : a/B (sur a/b)",
				"fusionné avec les modifications d'un autre appareil : a.md",
				"erreur : TypeError",
			]);
		} finally {
			initI18n("en");
		}
	});

	it("writes the log lines in English for any other language", async () => {
		initI18n("de");
		try {
			const r = rig();
			r.engine.outcomes.push(report({ executed: 2, merged: ["a.md"] }));
			await r.c.start(0);
			await tick(0);
			expect(r.hooks.log.mock.calls.map(([l]) => l)).toEqual([
				"cycle: 2 done, 0 aborted, 0 conflicts",
				"merged with changes from another device: a.md",
			]);
		} finally {
			initI18n("en");
		}
	});

	it('reports file↔folder homonyms once per change, without their subtrees (V13, §2 "Fichier et dossier homonymes")', async () => {
		const r = rig();
		const notices = [
			{ path: "X.md", reason: "file-folder-collision" },
			{ path: "X.md/in.md", reason: "file-folder-collision" },
			{ path: "X.md/sub/deep.md", reason: "file-folder-collision" },
			{ path: "a/n", reason: "file-folder-collision" },
		];
		r.engine.outcomes.push(
			report({ notices }),
			report({ notices }),
			report({ notices: notices.slice(0, 2) }),
			// Offline or stopped before planning: no notices, but nothing was resolved.
			report({ planned: false, nextCycleInMs: 61_000 }),
			report({ stopped: "root-missing", planned: false }),
			report({ notices: notices.slice(0, 2) }),
			// Resolved: a planned cycle without the homonym.
			report(),
			report({ notices: notices.slice(0, 2) }),
		);
		await r.c.start(0);
		await tick(0);
		for (let i = 0; i < 7; i++) {
			r.c.requestCycle();
			await tick(60_000);
		}
		expect(r.engine.calls).toHaveLength(8);
		expect(r.hooks.fileFolderCollisions.mock.calls).toEqual([[["X.md", "a/n"]], [["X.md"]], [["X.md"]]]);
		const lines = r.hooks.log.mock.calls.map(([l]) => l);
		expect(lines).toContain("file and folder with the same name on the Drive, both skipped: X.md, a/n");
	});

	it("offline is silent, backs off 1, 5, 15 min, and syncs on online", async () => {
		const r = rig();
		const net = () => new NetworkError("delta", new Error("down"));
		r.engine.outcomes.push(net(), net(), net(), net());
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "offline" });
		await tick(60_000);
		expect(r.engine.calls).toHaveLength(2);
		await tick(299_999);
		expect(r.engine.calls).toHaveLength(2);
		await tick(1);
		expect(r.engine.calls).toHaveLength(3);
		await tick(900_000);
		expect(r.engine.calls).toHaveLength(4);
		r.c.notifyOnline();
		await tick(0);
		expect(r.engine.calls).toHaveLength(5);
		expect(r.c.status()).toEqual({ state: "idle" });
		r.c.notifyOnline();
		await tick(0);
		expect(r.engine.calls).toHaveLength(5);
		expect(r.hooks.failed).not.toHaveBeenCalled();
	});

	it("a report while the browser is offline means offline", async () => {
		const r = rig();
		r.online = false;
		r.engine.outcomes.push(report({ nextCycleInMs: 60_000 }));
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "offline" });
	});

	it("an unexpected error: one hook with the error name only", async () => {
		const r = rig();
		const bug = new TypeError("secret-looking message /path/x.md");
		r.engine.outcomes.push(bug, bug);
		await r.c.start(0);
		await tick(0);
		expect(r.c.status()).toEqual({ state: "error" });
		expect(r.hooks.failed).toHaveBeenCalledWith("TypeError");
		r.c.requestCycle();
		await tick(0);
		expect(r.hooks.failed).toHaveBeenCalledTimes(1);
		const logged = r.hooks.log.mock.calls.map((c) => c[0]).join("\n");
		expect(logged).not.toContain("secret-looking");
		r.c.notifyChange("a.md");
		await tick(30_000);
		expect(r.c.status()).toEqual({ state: "idle" });
	});

	it("a non-Error throw is named by its type", async () => {
		const r = rig();
		r.openResult = async () => {
			throw "boom" as unknown as Error;
		};
		await r.c.start(0);
		expect(r.hooks.failed).toHaveBeenCalledWith("string");
	});

	it("opening offline retries the open later", async () => {
		const r = rig();
		const real = r.openResult;
		r.openResult = async () => {
			throw new NetworkError("open", new Error("down"));
		};
		await r.c.start();
		expect(r.c.status()).toEqual({ state: "offline" });
		r.openResult = real;
		await tick(60_000);
		expect(r.opens).toBe(2);
		// A 0 ms timer set during a fake-timer tick is due 1 ms later.
		await tick(1);
		expect(r.engine.calls).toHaveLength(1);
	});
});

describe("stop and rebuild", () => {
	it("no cycle after stop; the database closes once the running cycle ends", async () => {
		const r = rig();
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		await r.c.start(0);
		await tick(0);
		r.c.notifyChange("a.md");
		const stopped = r.c.stop();
		expect(r.engine.detached).toBe(1);
		expect(r.closes).toBe(0);
		gate.resolve(report({ stopped: "auth", nextCycleInMs: 1 }));
		await stopped;
		expect(r.closes).toBe(1);
		expect(r.c.status()).toEqual({ state: "signed-out" });
		expect(r.hooks.authRequired).not.toHaveBeenCalled();
		r.c.notifyChange("a.md");
		r.c.notifyVisible();
		r.c.notifyOnline();
		await tick(600_000);
		expect(r.engine.calls).toHaveLength(1);
	});

	it("an open that finishes after stop is closed at once", async () => {
		const r = rig();
		const gate = deferred<undefined>();
		const real = r.openResult;
		r.openResult = async () => {
			await gate.promise;
			return real();
		};
		const starting = r.c.start(0);
		await r.c.stop("unlinked");
		gate.resolve(undefined);
		await starting;
		expect(r.closes).toBe(1);
		expect(r.c.status()).toEqual({ state: "unlinked" });
		await tick(60_000);
		expect(r.engine.calls).toHaveLength(0);
	});

	it("concurrent starts open once", async () => {
		const r = rig();
		await Promise.all([r.c.start(), r.c.start()]);
		expect(r.opens).toBe(1);
	});

	it("rebuild reopens the engine and syncs after the debounce", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		await r.c.rebuild();
		// Rebuilt from "up to date": stays so (the scope changed, not what the last cycle checked).
		expect(r.c.status()).toEqual({ state: "idle" });
		expect(r.closes).toBe(1);
		expect(r.opens).toBe(2);
		expect(r.engine.attached).toBe(2);
		await tick(30_000);
		expect(r.engine.calls).toHaveLength(2);
	});

	it("unsubscribes status listeners", async () => {
		const r = rig();
		const seen: string[] = [];
		const off = r.c.onStatus((s) => seen.push(s.state));
		await r.c.start();
		off();
		await r.c.stop();
		expect(seen).toEqual(["starting"]);
	});
});

describe('suspension (§9 "Suspension", v3.35)', () => {
	it("a manual suspension blocks every trigger; Sync now only tells the user; persisted for this device", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		expect(r.engine.calls).toHaveLength(1);
		// A confirmation cycle due later, and a pending debounce, die with the suspension.
		r.engine.outcomes.push(report({ nextCycleInMs: 15_000 }));
		r.c.requestCycle();
		await tick(0);
		r.c.notifyChange("a.md");
		r.c.suspend();
		expect(r.c.status()).toEqual({ state: "suspended", suspension: { reason: "manual" } });
		expect(r.stored.value).toEqual({ reason: "manual" });
		expect(r.c.suspension()).toEqual({ reason: "manual" });
		r.c.notifyChange("b.md");
		r.c.notifyVisible();
		r.c.notifyOnline();
		r.c.requestCycle("retry");
		r.c.requestCycle("confirm");
		r.c.requestCycle("startup");
		expect(r.hooks.syncSuspended).not.toHaveBeenCalled();
		r.c.requestCycle("manual");
		expect(r.hooks.syncSuspended).toHaveBeenCalledTimes(1);
		r.c.confirmMassDelete([]);
		expect(r.c.restoreVersion({ uuid: "u", path: "n.md" })).toBe(false);
		expect(r.hooks.syncSuspended).toHaveBeenCalledTimes(2);
		await tick(3_600_000);
		expect(r.engine.calls).toHaveLength(2);
		expect(r.c.status().state).toBe("suspended");
		// A rebuild (settings changed) keeps it, and does not even open the vault.
		const opens = r.opens;
		await r.c.rebuild();
		expect(r.opens).toBe(opens);
		expect(r.c.status().state).toBe("suspended");
		await tick(3_600_000);
		expect(r.engine.calls).toHaveLength(2);
	});

	it("survives a restart: nothing opens or runs until resume, which runs exactly one cycle", async () => {
		const stored: { value: Suspension | null } = { value: { reason: "manual" } };
		const r = rig(stored);
		await r.c.start();
		expect(r.opens).toBe(0);
		expect(r.c.status()).toEqual({ state: "suspended", suspension: { reason: "manual" } });
		r.c.requestCycle("manual");
		expect(r.hooks.syncSuspended).toHaveBeenCalledTimes(1);
		// Not opened, a restore still says the sync is suspended (not silently "no vault").
		expect(r.c.restoreVersion({ uuid: "u", path: "n.md" })).toBe(false);
		expect(r.hooks.syncSuspended).toHaveBeenCalledTimes(2);
		await tick(3_600_000);
		expect(r.engine.calls).toHaveLength(0);
		r.c.resume();
		expect(stored.value).toBeNull();
		await tick(100);
		expect(r.opens).toBe(1);
		expect(r.engine.calls).toHaveLength(1);
		expect(r.c.status()).toEqual({ state: "idle" });
		await tick(3_600_000);
		expect(r.engine.calls).toHaveLength(1);
		expect(r.hooks.log.mock.calls.map(([l]) => l)).toContain("sync resumed");
	});

	it("resume with the vault open runs one cycle at once", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		r.c.suspend();
		expect(r.hooks.log.mock.calls.map(([l]) => l)).toContain("sync suspended on this device");
		r.c.resume();
		expect(r.c.status()).toEqual({ state: "starting" });
		await tick(0);
		expect(r.engine.calls).toHaveLength(2);
		expect(r.c.status()).toEqual({ state: "idle" });
		// Resuming twice does nothing more.
		r.c.resume();
		await tick(60_000);
		expect(r.engine.calls).toHaveLength(2);
	});

	it("suspending during a cycle asks the engine to stop at its next safe point and drops its follow-ups", async () => {
		const r = rig();
		await r.c.start(0);
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		await tick(0);
		const stop = r.engine.stops[0];
		expect(stop?.()).toBe(false);
		r.c.notifyChange("a.md");
		r.c.suspend();
		expect(stop?.()).toBe(true);
		// The interrupted cycle still reports what it did; its confirmation request is ignored.
		gate.resolve(report({ executed: 1, conflicts: ["a (conflict).md"], interrupted: true, nextCycleInMs: 1_000 }));
		await tick(0);
		expect(r.hooks.conflicts).toHaveBeenCalledWith(["a (conflict).md"]);
		expect(r.c.status()).toEqual({ state: "suspended", suspension: { reason: "manual" } });
		await tick(3_600_000);
		expect(r.engine.calls).toHaveLength(1);
		r.c.resume();
		await tick(0);
		expect(r.engine.calls).toHaveLength(2);
		expect(r.engine.stops[1]?.()).toBe(false);
	});

	it("a version restore asked before the suspension is reported as not run", async () => {
		const r = rig();
		await r.c.start(0);
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		await tick(0);
		r.c.restoreVersion({ uuid: "u", path: "n.md" });
		r.c.suspend();
		expect(r.hooks.restores).toHaveBeenCalledWith([], [], ["n.md"]);
		gate.resolve(report({ interrupted: true }));
		await tick(0);
		expect(r.engine.calls).toHaveLength(1);
	});
});

describe('automatic pause on a server anomaly (§9 "Suspension", v3.35)', () => {
	const anomalies: [string, Error, string][] = [
		["an invalid single-item response", new InvalidResponseError("create folder", "uuid"), "create folder: uuid"],
		[
			"a listing without its array",
			new InvalidResponseError("list files", "missing the files array"),
			"list files: missing the files array",
		],
		["HTTP 400", new InternxtHttpError("move file", 400, "{}", undefined), "HTTP 400 move file"],
		["HTTP 403", new InternxtHttpError("move folder", 403, "{}", undefined), "HTTP 403 move folder"],
		[
			"HTTP 402",
			new PaymentRequiredError(new InternxtHttpError("replace file", 402, "{}", undefined)),
			"HTTP 402 replace file",
		],
		["HTTP 422", new InternxtHttpError("create meta", 422, "{}", undefined), "HTTP 422 create meta"],
	];

	for (const [what, error, detail] of anomalies) {
		it(`pauses on ${what}, persists, alerts once, and pauses again when it recurs after resume`, async () => {
			const r = rig();
			await r.c.start(0);
			r.engine.outcomes.push(error);
			await tick(0);
			const paused = { state: "suspended", suspension: { reason: "anomaly", detail } };
			expect(r.c.status()).toEqual(paused);
			expect(r.stored.value).toEqual({ reason: "anomaly", detail });
			expect(r.hooks.autoSuspended).toHaveBeenCalledWith(detail);
			expect(r.hooks.failed).not.toHaveBeenCalled();
			expect(r.hooks.log.mock.calls.map(([l]) => l)).toContain(
				`sync paused: unexpected server answer (${detail}); resume it once checked`,
			);
			r.c.notifyChange("a.md");
			r.c.notifyOnline();
			await tick(3_600_000);
			expect(r.engine.calls).toHaveLength(1);
			r.c.resume();
			r.engine.outcomes.push(error);
			await tick(0);
			expect(r.engine.calls).toHaveLength(2);
			expect(r.c.status()).toEqual(paused);
			expect(r.hooks.autoSuspended).toHaveBeenCalledTimes(2);
			// Once the server answers as expected again, a resume syncs normally.
			r.c.resume();
			await tick(0);
			expect(r.c.status()).toEqual({ state: "idle" });
		});
	}

	it("pauses when opening the vault meets an anomaly", async () => {
		const r = rig();
		r.openResult = () => Promise.reject(new InvalidResponseError("get folder meta", "status"));
		await r.c.start(0);
		expect(r.c.status()).toEqual({
			state: "suspended",
			suspension: { reason: "anomaly", detail: "get folder meta: status" },
		});
	});

	const handled: [string, Error, ControllerStatus["state"]][] = [
		["a network failure", new NetworkError("files delta", new TypeError("fetch failed")), "offline"],
		["a retried 503", new InternxtHttpError("files delta", 503, "{}", undefined), "offline"],
		["a retried 429", new InternxtHttpError("files delta", 429, "{}", undefined), "offline"],
		["a 401", new UnauthorizedError(new InternxtHttpError("files delta", 401, "{}", undefined)), "auth"],
		["a 404", new InternxtHttpError("get file meta", 404, "{}", undefined), "error"],
		["a 409", new NameConflictError(new InternxtHttpError("move file", 409, "{}", undefined)), "error"],
		["a plain 409", new InternxtHttpError("replace file", 409, "{}", undefined), "error"],
		["a storage 403 on an upload part", new InternxtHttpError("transfer", 403, "{}", undefined), "error"],
		["a storage 403 on a shard download", new InternxtHttpError("shard download", 403, "{}", undefined), "error"],
		["a local IO error", Object.assign(new Error("locked"), { code: "EACCES" }), "error"],
		["a bug", new TypeError("x is undefined"), "error"],
	];

	for (const [what, error, state] of handled) {
		it(`does not pause on ${what}`, async () => {
			const r = rig();
			await r.c.start(0);
			r.engine.outcomes.push(error);
			await tick(0);
			expect(r.c.status().state).toBe(state);
			expect(r.c.suspension()).toBeNull();
			expect(r.stored.value).toBeNull();
			expect(r.hooks.autoSuspended).not.toHaveBeenCalled();
		});
	}

	it("an item dropped during a cycle stops it at the next safe point and pauses once the cycle ends", async () => {
		const r = rig();
		await r.c.start(0);
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		await tick(0);
		const stop = r.engine.stops[0];
		expect(stop?.()).toBe(false);
		r.c.reportAnomaly("files delta: status");
		r.c.reportAnomaly("files delta: uuid");
		expect(stop?.()).toBe(true);
		// Not before the cycle ended: the engine finishes at a safe point first.
		expect(r.c.suspension()).toBeNull();
		gate.resolve(report({ interrupted: true, planned: false, nextCycleInMs: 61_000 }));
		await tick(0);
		expect(r.c.status()).toEqual({
			state: "suspended",
			suspension: { reason: "anomaly", detail: "files delta: status" },
		});
		expect(r.hooks.autoSuspended).toHaveBeenCalledTimes(1);
		await tick(3_600_000);
		expect(r.engine.calls).toHaveLength(1);
	});

	it("an item dropped between cycles pauses at once; a manual suspension keeps its reason", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		r.c.reportAnomaly("list folders: plainName (legacy item without a plain name)");
		expect(r.c.suspension()).toEqual({
			reason: "anomaly",
			detail: "list folders: plainName (legacy item without a plain name)",
		});
		const m = rig();
		await m.c.start(0);
		await tick(0);
		m.c.suspend();
		m.c.reportAnomaly("files delta: status");
		expect(m.c.suspension()).toEqual({ reason: "manual" });
		expect(m.hooks.autoSuspended).not.toHaveBeenCalled();
	});

	it("an anomaly during a cycle that a stop interrupts still pauses", async () => {
		const r = rig();
		await r.c.start(0);
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		await tick(0);
		r.c.reportAnomaly("files delta: status");
		const stopping = r.c.stop("signed-out");
		gate.resolve(report({ interrupted: true }));
		await stopping;
		expect(r.c.suspension()).toEqual({ reason: "anomaly", detail: "files delta: status" });
		expect(r.c.status()).toEqual({ state: "signed-out" });
	});
});

describe('full listing after an automatic pause (§9 "Suspension", v3.36)', () => {
	it("the first cycle after resuming an automatic pause lists the whole vault; the request ends with that listing", async () => {
		const r = rig();
		await r.c.start(0);
		r.engine.outcomes.push(new InvalidResponseError("files delta", "missing the data array"));
		await tick(0);
		expect(r.c.suspension()?.reason).toBe("anomaly");
		expect(r.stored.fullListing).toBe(1);
		r.c.resume();
		r.engine.outcomes.push(report({ fullListing: true }));
		await tick(0);
		expect(r.engine.calls[1]).toEqual({ fullListing: 1 });
		expect(r.stored.fullListing).toBeNull();
		r.c.requestCycle("manual");
		await tick(0);
		expect(r.engine.calls[2]).toEqual({});
	});

	it("a manual suspension and resume keep walking the delta", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		r.c.suspend();
		r.c.resume();
		await tick(0);
		expect(r.engine.calls).toEqual([{}, {}]);
		expect(r.stored.fullListing ?? null).toBeNull();
	});

	it("the request survives a restart between the pause and the resume", async () => {
		const r = rig({ value: { reason: "anomaly", detail: "files delta: status" }, fullListing: 3 });
		await r.c.start(0);
		await tick(0);
		expect(r.engine.calls).toHaveLength(0);
		r.c.resume();
		await tick(100);
		expect(r.engine.calls).toEqual([{ fullListing: 3 }]);
	});

	it("a cycle that fails, is interrupted or ends without completing a listing keeps the request", async () => {
		const r = rig({ value: { reason: "anomaly", detail: "files delta: status" }, fullListing: 1 });
		await r.c.start(0);
		r.c.resume();
		// Offline in the middle of the listing (the engine reports a transient error as a retry), then a bug.
		r.engine.outcomes.push(report({ nextCycleInMs: 61_000 }), new TypeError("x is undefined"));
		await tick(100);
		r.c.requestCycle("manual");
		await tick(0);
		r.c.requestCycle("manual");
		r.engine.outcomes.push(report({ fullListing: true }));
		await tick(0);
		expect(r.engine.calls).toEqual([{ fullListing: 1 }, { fullListing: 1 }, { fullListing: 1 }]);
		expect(r.stored.fullListing).toBeNull();
	});

	it("an item dropped during a cycle is recorded at once, before that cycle ends or the app quits", async () => {
		const r = rig();
		await r.c.start(0);
		const gate = deferred<Report>();
		r.engine.outcomes.push(() => gate.promise);
		await tick(0);
		r.c.reportAnomaly("files delta: status");
		expect(r.stored.fullListing).toBe(1);
		expect(r.stored.value).toBeNull();
		// The device quits here: the next start finds the request, even without the pause record.
		const after = rig({ value: null, fullListing: r.stored.fullListing });
		await after.c.start(0);
		await tick(0);
		expect(after.engine.calls).toEqual([{ fullListing: 1 }]);
		gate.resolve(report({ interrupted: true }));
		await tick(0);
	});

	it("an anomaly raised by the full listing itself pauses again and keeps the request", async () => {
		const r = rig({ value: { reason: "anomaly", detail: "files delta: status" }, fullListing: 1 });
		await r.c.start(0);
		r.c.resume();
		r.engine.outcomes.push(async () => {
			r.c.reportAnomaly("list folder: status");
			return report({ fullListing: true, interrupted: true });
		});
		await tick(100);
		expect(r.c.suspension()).toEqual({ reason: "anomaly", detail: "list folder: status" });
		expect(r.stored.fullListing).toBe(2);
		r.c.resume();
		r.engine.outcomes.push(report({ fullListing: true }));
		await tick(0);
		expect(r.engine.calls).toEqual([{ fullListing: 1 }, { fullListing: 2 }]);
		expect(r.stored.fullListing).toBeNull();
	});

	it("an item dropped during a manual suspension still requests a full listing", async () => {
		const r = rig();
		await r.c.start(0);
		await tick(0);
		r.c.suspend();
		r.c.reportAnomaly("list folder: status");
		expect(r.c.suspension()).toEqual({ reason: "manual" });
		r.c.resume();
		await tick(0);
		expect(r.engine.calls).toEqual([{}, { fullListing: 1 }]);
	});
});
