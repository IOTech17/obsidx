/**
 * Backoff of ops that abort the same way every cycle (§2 étape 6, « Op qui échoue en boucle »): a move whose
 * target the server refuses, for instance, is planned again by every cycle, each time with its remote calls
 * and a confirmation cycle. After {@link POSTPONE_AFTER} consecutive cycles whose run of the same op aborted
 * on the same inputs, the op is postponed: not run, reported (`postponed`), tried again after an increasing
 * delay, or as soon as its inputs change. A run that commits, or is deferred, forgets the count. An abort on
 * a blocker no input shows but that may last (a 404 before any remote write, a local IO error before any
 * local change: v3.33) counts toward {@link POSTPONE_AFTER_HIDDEN} instead, so that a lagging replica or a
 * short lock clears first.
 *
 * In memory only: a restart lets the op run again, at most {@link POSTPONE_AFTER_HIDDEN} more times before
 * the backoff resumes. Nothing persisted, so nothing to migrate or to clean up.
 */

import { pathKey } from "./paths";
import type { ExecSnapshot, PlanOp } from "./types";

/** Consecutive cycles whose run of an op aborted on the same inputs before it is postponed. */
export const POSTPONE_AFTER = 3;
/**
 * Same, for aborts on a blocker no input shows (a 404 the next cycle checks again, a local IO error): each
 * abort brings a confirmation cycle 61 s later, so 5 gives a lagging replica or a lock about 4 min to clear.
 */
export const POSTPONE_AFTER_HIDDEN = 5;
/** First postponement; each further abort on the same inputs doubles it, up to {@link POSTPONE_MAX_MS}. */
export const POSTPONE_FIRST_MS = 15 * 60_000;
export const POSTPONE_MAX_MS = 60 * 60_000;

interface Entry {
	fingerprint: string;
	/** Consecutive cycles whose run aborted on `fingerprint`. */
	aborts: number;
	/** The aborts were on a blocker no input shows: the threshold is {@link POSTPONE_AFTER_HIDDEN}. */
	hidden: boolean;
	/** Device time before which the op is not run (set from the threshold's abort on). */
	retryAt?: number;
}

/** The op itself: kind, uuid, paths and expected contents (a different op starts from zero). */
export function opIdentity(op: PlanOp): string {
	return JSON.stringify(op);
}

/** Paths an op reads: the slot paths, the move targets and sources. */
function pathsOf(op: PlanOp): string[] {
	const out: string[] = [];
	if ("path" in op) out.push(op.path);
	if ("toPath" in op) out.push(op.toPath);
	if (op.kind === "move-folder" && op.basePath !== undefined) out.push(op.basePath);
	if (op.kind === "conflict") out.push(op.conflictPath);
	return out;
}

/**
 * What an op's outcome depends on, as the plan saw it: the base, folder and local rows at, below and above
 * its paths (folded keys on a case-insensitive device; below covers a folder move's subtree and the rows
 * under its target, above the parents a move or a creation needs: a local file still in a parent's place
 * aborts it until it goes, seed 682704672), the ops still `started` on those paths (the scan skips their
 * paths: one that ends changes the disk where the plan saw nothing), and a stamp of the whole remote
 * snapshot. Any remote change resets the count: conservative, the op only runs once more. Cached local
 * stats and `verifyOnce` are left out (the engine sets them itself after an abort); the local entries'
 * (mtime, size) stand for the local content. The remote stamp counts the rows that are not EXISTS: a direct
 * read that finds a row deleted (404 → DELETED, same `updatedAt`) changes it, so a real deletion is never
 * hidden behind a postponement. The editor's unsaved text is not counted at all (`ExecCtx.uncounted`); a 404
 * or a local IO error counts toward {@link POSTPONE_AFTER_HIDDEN} (`ExecCtx.hidden`).
 */
export function opFingerprint(op: PlanOp, input: ExecSnapshot): string {
	const cs = input.device.caseSensitive;
	const keys = pathsOf(op).map((p) => pathKey(p, cs));
	const near = (path: string): boolean => {
		const k = pathKey(path, cs);
		return keys.some((t) => k === t || k.startsWith(`${t}/`) || t.startsWith(`${k}/`));
	};
	const parts: string[] = [];
	for (const [p, b] of input.base) {
		if (near(p)) parts.push(`b:${p}:${b.uuid}:${b.folderUuid}:${b.fileId}:${b.size}:${b.rMtime}:${b.sha256}`);
	}
	for (const [k, f] of input.folderBase ?? []) if (near(f.path)) parts.push(`f:${k}:${f.path}:${f.uuid}`);
	for (const [p, l] of input.local) if (near(p)) parts.push(`l:${p}:${l.diskName}:${l.mtime}:${l.size}`);
	for (const [p, d] of input.localFolders ?? []) if (near(p)) parts.push(`d:${p}:${d.foreign}`);
	for (const row of input.journal) {
		const paths = [...pathsOf(row.op), ...(row.chosenPath === undefined ? [] : [row.chosenPath])];
		if (row.phase === "started" && paths.some(near)) parts.push(`j:${opIdentity(row.op)}:${row.chosenPath ?? ""}`);
	}
	let last = "";
	let unconfirmed = 0;
	let gone = 0;
	for (const row of input.remote.values()) {
		if (row.meta.updatedAt > last) last = row.meta.updatedAt;
		if (row.unconfirmed) unconfirmed++;
		if (row.meta.status !== "EXISTS") gone++;
	}
	for (const f of input.folders.values()) {
		if (f.updatedAt > last) last = f.updatedAt;
		if (f.unconfirmed) unconfirmed++;
		if (f.status !== "EXISTS") gone++;
	}
	parts.push(`r:${input.remote.size}:${input.folders.size}:${unconfirmed}:${gone}:${last}`);
	return parts.sort().join("\n");
}

/** Delay of the postponement that follows the `aborts`-th consecutive abort (≥ `after`, the threshold). */
function delayAfter(aborts: number, after: number): number {
	return Math.min(POSTPONE_FIRST_MS * 2 ** (aborts - after), POSTPONE_MAX_MS);
}

/** The engine's counts of consecutive aborts, by op identity. */
export class AbortBackoff {
	private readonly entries = new Map<string, Entry>();
	/** Identities whose abort this cycle was counted: a replan running it again in the same cycle adds none. */
	private readonly counted = new Set<string>();
	/** Identities planned this cycle: the others are dropped at its end (consecutive cycles only). */
	private readonly seen = new Set<string>();

	beginCycle(): void {
		this.counted.clear();
		this.seen.clear();
	}

	/**
	 * When the op may run again (device time), or null to run it now. Inputs that differ from those of its
	 * aborts forget the count. `fingerprint` is computed only when a count exists.
	 */
	postponedUntil(id: string, fingerprint: () => string, now: number): number | null {
		this.seen.add(id);
		const e = this.entries.get(id);
		if (!e) return null;
		if (e.fingerprint !== fingerprint()) {
			this.entries.delete(id);
			return null;
		}
		return e.retryAt !== undefined && now < e.retryAt ? e.retryAt : null;
	}

	/**
	 * Records a run's outcome: an abort counts once per cycle, anything else forgets the count. `hidden`: an
	 * abort on a blocker no input shows (threshold {@link POSTPONE_AFTER_HIDDEN}); an abort of the other
	 * kind than the previous ones starts the count again.
	 */
	record(
		id: string,
		outcome: "done" | "aborted" | "aborted-hidden" | "deferred",
		fingerprint: () => string,
		now: number,
	): void {
		if (outcome !== "aborted" && outcome !== "aborted-hidden") {
			this.entries.delete(id);
			return;
		}
		if (this.counted.has(id)) return;
		this.counted.add(id);
		const fp = fingerprint();
		const hidden = outcome === "aborted-hidden";
		const prev = this.entries.get(id);
		const aborts = (prev?.fingerprint === fp && prev.hidden === hidden ? prev.aborts : 0) + 1;
		const after = hidden ? POSTPONE_AFTER_HIDDEN : POSTPONE_AFTER;
		this.entries.set(id, {
			fingerprint: fp,
			aborts,
			hidden,
			...(aborts >= after ? { retryAt: now + delayAfter(aborts, after) } : {}),
		});
	}

	/** End of a cycle that planned: the ops it did not plan lose their count. */
	endCycle(): void {
		for (const id of [...this.entries.keys()]) if (!this.seen.has(id)) this.entries.delete(id);
	}
}
