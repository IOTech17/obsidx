/**
 * Mass-delete guard over a sliding 24 h window (§6). Off by default (a
 * setting); when on, deletions are grouped into units, each deleted folder
 * subtree being one unit and the loose files another, and one confirmation
 * covers its units for 24 h, including their later batches (remote deletion
 * proofs arrive over several cycles). A confirmation never covers a deletion
 * outside the subtrees and files it showed.
 */

import type {
	DeleteApproval,
	DeleteConfirmation,
	DeleteUnit,
	DeleteWindowEntry,
	MassDeleteLimits,
	MassDeletePause,
	PlanOp,
} from "./types";

/** Length of the sliding window, and lifetime of a confirmation. */
export const DELETE_WINDOW_MS = 24 * 60 * 60 * 1000;

type Side = "local" | "remote";
type DeletionOp = Extract<PlanOp, { kind: "retire" | "local-trash" }>;

/**
 * Side whose deletion an op counts as: `~d~` retirements and `D*` local
 * trashes only. `D,D`, `~e~`, temporaries, empty folders and the old path of
 * a remote rename do not count (§6).
 */
function deletionSide(op: PlanOp): Side | null {
	if (op.kind === "retire" && op.reason === "d") return "remote";
	if (op.kind === "local-trash" && op.cause === "delete") return "local";
	return null;
}

/** Pause threshold: above every limit set (none set: never). */
function massDeleteThreshold(limits: MassDeleteLimits, baseSize: number): number {
	const bounds = [limits.count, limits.percent === null ? null : (limits.percent / 100) * baseSize].filter(
		(b): b is number => b !== null,
	);
	return bounds.length === 0 ? Infinity : Math.max(...bounds);
}

export interface GuardInput {
	ops: readonly PlanOp[];
	window: readonly DeleteWindowEntry[];
	baseSize: number;
	now: number;
	/** Thresholds; absent = guard off. */
	limits?: MassDeleteLimits;
	/** Confirmations of earlier cycles (`meta.deleteApprovals`). */
	approvals: readonly DeleteApproval[];
	/** Confirmations given for this cycle (the pauses as shown). */
	confirmed: readonly DeleteConfirmation[];
	/** Topmost folder of the op's path gone on the side the deletion comes from, or null (loose file). */
	unitFolder: (op: DeletionOp, side: Side) => string | null;
	/** Lookup key of a path on this device (case folding). */
	key: (path: string) => string;
}

/** Result of the guard: ops to run, ops withheld, the paused sides, the sides a confirmation released, approvals to keep. */
export interface GuardResult {
	ops: PlanOp[];
	withheld: PlanOp[];
	paused: MassDeletePause[];
	released: Side[];
	approvals: DeleteApproval[];
}

/**
 * Withholds the uncovered deletions of each side where the window's deletions
 * plus the plan's uncovered ones exceed the threshold. A deletion is covered
 * when an unexpired confirmation of its side showed its folder subtree or its
 * exact path: it runs, marked `confirmed` so the window does not count it.
 * Other ops run.
 */
export function applyMassDeleteGuard(g: GuardInput): GuardResult {
	if (!g.limits) return { ops: [...g.ops], withheld: [], paused: [], released: [], approvals: [] };
	const approvals = [
		...g.approvals.filter((a) => g.now - a.at < DELETE_WINDOW_MS),
		...g.confirmed.map((c) => ({ side: c.side, folders: [...c.folders], files: [...c.files], at: g.now })),
	];
	const covered = (op: DeletionOp, side: Side): boolean => {
		const k = g.key(op.path);
		return approvals.some(
			(a) =>
				a.side === side &&
				(a.files.some((f) => g.key(f) === k) || a.folders.some((f) => k.startsWith(`${g.key(f)}/`))),
		);
	};
	const threshold = massDeleteThreshold(g.limits, g.baseSize);
	const paused: MassDeletePause[] = [];
	const stopped = new Set<Side>();
	const kept: PlanOp[] = [];
	const uncovered: Record<Side, DeletionOp[]> = { local: [], remote: [] };
	for (const op of g.ops) {
		const side = deletionSide(op);
		if (side === null || (op.kind !== "retire" && op.kind !== "local-trash")) kept.push(op);
		else if (covered(op, side)) kept.push({ ...op, confirmed: true });
		else uncovered[side].push(op);
	}
	for (const side of ["local", "remote"] as const) {
		const planned = uncovered[side].length;
		if (planned === 0) continue;
		const recent = g.window
			.filter((e) => e.side === side && g.now - e.at < DELETE_WINDOW_MS)
			.reduce((n, e) => n + e.count, 0);
		if (recent + planned <= threshold) continue;
		stopped.add(side);
		paused.push({ side, recent, planned, threshold, units: unitsOf(uncovered[side], side, g.unitFolder) });
	}
	const withheld: PlanOp[] = [];
	for (const side of ["local", "remote"] as const) {
		(stopped.has(side) ? withheld : kept).push(...uncovered[side]);
	}
	const released = [...new Set(g.confirmed.map((c) => c.side))];
	return { ops: kept, withheld, paused, released, approvals };
}

/** Groups withheld deletions: one unit per deleted folder subtree, then the loose files. */
function unitsOf(ops: readonly DeletionOp[], side: Side, unitFolder: GuardInput["unitFolder"]): DeleteUnit[] {
	const folders = new Map<string, number>();
	const loose: string[] = [];
	for (const op of ops) {
		const folder = unitFolder(op, side);
		if (folder === null) loose.push(op.path);
		else folders.set(folder, (folders.get(folder) ?? 0) + 1);
	}
	const units: DeleteUnit[] = [...folders]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([path, count]) => ({ kind: "folder", path, count }));
	if (loose.length > 0) units.push({ kind: "files", paths: loose.sort() });
	return units;
}
