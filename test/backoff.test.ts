/**
 * Backoff of ops that abort the same way every cycle (src/sync/backoff.ts, §2 étape 6): the count, its reset
 * on changed inputs, on a run that commits or is deferred, and on a cycle that does not plan the op; the
 * growing delay; the fingerprint's inputs.
 */

import { describe, expect, it } from "vitest";

import type { FileMeta } from "../src/internxt/types";
import {
	AbortBackoff,
	opFingerprint,
	opIdentity,
	POSTPONE_AFTER,
	POSTPONE_AFTER_HIDDEN,
	POSTPONE_FIRST_MS,
	POSTPONE_MAX_MS,
} from "../src/sync/backoff";
import type {
	BaseRow,
	DeviceProfile,
	ExecSnapshot,
	FolderRow,
	JournalOp,
	LocalEntry,
	PlanOp,
	RemoteRow,
} from "../src/sync/types";

const MOVE: PlanOp = { kind: "remote-move", path: "a.md", toPath: "b.md", uuid: "u1" };
const T0 = 1_000_000;

/** One cycle that plans the op and runs it with `outcome`; returns whether it was postponed instead. */
function cycle(
	b: AbortBackoff,
	now: number,
	outcome: "done" | "aborted" | "aborted-hidden" | "deferred" = "aborted",
	fp = "fp",
	id = "op",
): number | null {
	b.beginCycle();
	const until = b.postponedUntil(id, () => fp, now);
	if (until === null) b.record(id, outcome, () => fp, now);
	b.endCycle();
	return until;
}

describe("AbortBackoff", () => {
	it("postpones an op after POSTPONE_AFTER cycles of identical aborts, then retries with a growing delay", () => {
		const b = new AbortBackoff();
		for (let i = 0; i < POSTPONE_AFTER; i++) expect(cycle(b, T0)).toBeNull();
		// Postponed by the next cycles, until the delay runs out.
		expect(cycle(b, T0 + 1)).toBe(T0 + POSTPONE_FIRST_MS);
		expect(cycle(b, T0 + POSTPONE_FIRST_MS - 1)).toBe(T0 + POSTPONE_FIRST_MS);
		// Run again at the delay; a further identical abort doubles it, up to the cap.
		const t1 = T0 + POSTPONE_FIRST_MS;
		expect(cycle(b, t1)).toBeNull();
		expect(cycle(b, t1 + 1)).toBe(t1 + 2 * POSTPONE_FIRST_MS);
		const t2 = t1 + 2 * POSTPONE_FIRST_MS;
		expect(cycle(b, t2)).toBeNull();
		expect(cycle(b, t2 + 1)).toBe(t2 + POSTPONE_MAX_MS);
		const t3 = t2 + POSTPONE_MAX_MS;
		expect(cycle(b, t3)).toBeNull();
		expect(cycle(b, t3 + 1)).toBe(t3 + POSTPONE_MAX_MS);
	});

	it("counts one abort per cycle: the replans of a cycle running the op again add none", () => {
		const b = new AbortBackoff();
		b.beginCycle();
		for (let pass = 0; pass < 4; pass++) {
			expect(b.postponedUntil("op", () => "fp", T0)).toBeNull();
			b.record("op", "aborted", () => "fp", T0);
		}
		b.endCycle();
		expect(cycle(b, T0)).toBeNull();
		// The third cycle's abort postpones it.
		expect(cycle(b, T0)).toBeNull();
		expect(cycle(b, T0)).toBe(T0 + POSTPONE_FIRST_MS);
	});

	it("runs a postponed op at once when its inputs change, and counts from zero again", () => {
		const b = new AbortBackoff();
		for (let i = 0; i < POSTPONE_AFTER; i++) cycle(b, T0);
		expect(cycle(b, T0)).not.toBeNull();
		// Changed inputs: run now; its abort counts as the first on them.
		expect(cycle(b, T0, "aborted", "fp2")).toBeNull();
		expect(cycle(b, T0, "aborted", "fp2")).toBeNull();
		expect(cycle(b, T0, "aborted", "fp2")).toBeNull();
		expect(cycle(b, T0, "aborted", "fp2")).toBe(T0 + POSTPONE_FIRST_MS);
	});

	it("forgets the count when a run commits or is deferred", () => {
		for (const outcome of ["done", "deferred"] as const) {
			const b = new AbortBackoff();
			cycle(b, T0);
			cycle(b, T0);
			cycle(b, T0, outcome);
			// Two more aborts are not enough: the count restarted.
			expect(cycle(b, T0)).toBeNull();
			expect(cycle(b, T0)).toBeNull();
			expect(cycle(b, T0)).toBeNull();
			expect(cycle(b, T0)).not.toBeNull();
		}
	});

	it("postpones an abort on a hidden blocker (404, local IO) after POSTPONE_AFTER_HIDDEN cycles, same schedule (v3.33)", () => {
		expect(POSTPONE_AFTER_HIDDEN).toBeGreaterThan(POSTPONE_AFTER);
		const b = new AbortBackoff();
		for (let i = 0; i < POSTPONE_AFTER_HIDDEN; i++) expect(cycle(b, T0, "aborted-hidden")).toBeNull();
		expect(cycle(b, T0 + 1, "aborted-hidden")).toBe(T0 + POSTPONE_FIRST_MS);
		const t1 = T0 + POSTPONE_FIRST_MS;
		expect(cycle(b, t1, "aborted-hidden")).toBeNull();
		expect(cycle(b, t1 + 1, "aborted-hidden")).toBe(t1 + 2 * POSTPONE_FIRST_MS);
		const t2 = t1 + 2 * POSTPONE_FIRST_MS;
		expect(cycle(b, t2, "aborted-hidden")).toBeNull();
		expect(cycle(b, t2 + 1, "aborted-hidden")).toBe(t2 + POSTPONE_MAX_MS);
		// Changed inputs run it at once and count from zero.
		expect(cycle(b, t2 + 2, "aborted-hidden", "fp2")).toBeNull();
		for (let i = 1; i < POSTPONE_AFTER_HIDDEN; i++) expect(cycle(b, t2 + 2, "aborted-hidden", "fp2")).toBeNull();
		expect(cycle(b, t2 + 2, "aborted-hidden", "fp2")).toBe(t2 + 2 + POSTPONE_FIRST_MS);
	});

	it("starts the count again when the kind of abort changes, and forgets it on a deferral (the editor's text)", () => {
		const b = new AbortBackoff();
		for (let i = 0; i < POSTPONE_AFTER_HIDDEN - 1; i++) cycle(b, T0, "aborted-hidden");
		// An abort the inputs explain (409) after hidden ones: a new run of POSTPONE_AFTER.
		for (let i = 0; i < POSTPONE_AFTER; i++) expect(cycle(b, T0)).toBeNull();
		expect(cycle(b, T0)).not.toBeNull();
		const c = new AbortBackoff();
		for (let i = 0; i < POSTPONE_AFTER_HIDDEN - 1; i++) cycle(c, T0, "aborted-hidden");
		cycle(c, T0, "deferred");
		for (let i = 0; i < POSTPONE_AFTER_HIDDEN; i++) expect(cycle(c, T0, "aborted-hidden")).toBeNull();
		expect(cycle(c, T0, "aborted-hidden")).not.toBeNull();
	});

	it("counts consecutive cycles only: a cycle that does not plan the op forgets it", () => {
		const b = new AbortBackoff();
		cycle(b, T0);
		cycle(b, T0);
		cycle(b, T0, "aborted", "fp", "other");
		expect(cycle(b, T0)).toBeNull();
		expect(cycle(b, T0)).toBeNull();
		expect(cycle(b, T0)).toBeNull();
		expect(cycle(b, T0)).not.toBeNull();
	});
});

describe("opIdentity and opFingerprint", () => {
	const meta = (uuid: string, updatedAt: string): FileMeta => ({
		uuid,
		fileId: "f",
		plainName: uuid,
		type: "md",
		size: 3,
		bucket: "b",
		folderUuid: "root",
		creationTime: updatedAt,
		modificationTime: updatedAt,
		updatedAt,
		status: "EXISTS",
	});
	const row: BaseRow = {
		uuid: "u1",
		folderUuid: "root",
		fileId: "f1",
		size: 3,
		rMtime: "2026-10-01T00:00:00.000Z",
		updatedAt: "2026-10-01T00:00:00.000Z",
		sha256: "s1",
		lMtime: 5,
		lSize: 3,
		verifyOnce: false,
	};
	const local: LocalEntry = { path: "b.md", diskName: "b.md", mtime: 10, size: 3, quiet: false };
	const input = (over: Partial<ExecSnapshot> = {}): ExecSnapshot =>
		({
			base: new Map([["a.md", row]]),
			local: new Map([["b.md", local]]),
			remote: new Map([
				[
					"u1",
					{
						meta: meta("u1", "2026-10-01T00:00:00.000Z"),
						firstSeenAt: 0,
						observations: 2,
						unconfirmed: false,
					},
				],
			]),
			folders: new Map(),
			journal: [],
			device: { platform: "linux", caseSensitive: true, mobile: false },
			...over,
		}) as unknown as ExecSnapshot;

	it("tells ops apart by kind, uuid and paths", () => {
		expect(opIdentity(MOVE)).toBe(opIdentity({ ...MOVE }));
		expect(opIdentity(MOVE)).not.toBe(opIdentity({ ...MOVE, toPath: "c.md" }));
		expect(opIdentity(MOVE)).not.toBe(opIdentity({ ...MOVE, uuid: "u2" }));
	});

	it("changes with the op's base row, its local stat and any remote change, not with the engine's own flags", () => {
		const fp = opFingerprint(MOVE, input());
		// The cache and verifyOnce the engine sets after an abort, and the observation count, are not inputs.
		const flagged = { ...row, verifyOnce: true, lMtime: 99 };
		expect(opFingerprint(MOVE, input({ base: new Map([["a.md", flagged]]) }))).toBe(fp);
		// Rows elsewhere are not its inputs.
		expect(
			opFingerprint(
				MOVE,
				input({
					base: new Map([
						["a.md", row],
						["z.md", row],
					]),
				}),
			),
		).toBe(fp);
		expect(opFingerprint(MOVE, input({ base: new Map([["a.md", { ...row, sha256: "s2" }]]) }))).not.toBe(fp);
		expect(opFingerprint(MOVE, input({ local: new Map([["b.md", { ...local, mtime: 11 }]]) }))).not.toBe(fp);
		const later = {
			meta: meta("u9", "2026-10-02T00:00:00.000Z"),
			firstSeenAt: 0,
			observations: 1,
			unconfirmed: false,
		};
		const remote = new Map([...input().remote, ["u9", later]]);
		expect(opFingerprint(MOVE, input({ remote }))).not.toBe(fp);
	});

	it("changes when a direct read finds a row deleted, same updatedAt: a 404 that is a real deletion (v3.33)", () => {
		const fp = opFingerprint(MOVE, input());
		const gone: RemoteRow = {
			meta: { ...meta("u1", "2026-10-01T00:00:00.000Z"), status: "DELETED" },
			firstSeenAt: 0,
			observations: 3,
			unconfirmed: false,
		};
		expect(opFingerprint(MOVE, input({ remote: new Map([["u1", gone]]) }))).not.toBe(fp);
		const folder: FolderRow = {
			name: "d",
			parentUuid: "root",
			status: "EXISTS",
			updatedAt: "2026-09-01T00:00:00.000Z",
			unconfirmed: false,
		};
		const withFolder = opFingerprint(MOVE, input({ folders: new Map([["f1", folder]]) }));
		const folderGone = opFingerprint(MOVE, input({ folders: new Map([["f1", { ...folder, status: "DELETED" }]]) }));
		expect(folderGone).not.toBe(withFolder);
	});

	it("covers the rows below a folder move's target, folded on a case-insensitive device", () => {
		const move: PlanOp = { kind: "move-folder", side: "local", path: "N", toPath: "d", uuid: "f1" };
		const ci: DeviceProfile = {
			platform: "android",
			caseSensitive: false,
			mobile: true,
			maxUploadSize: 1,
			maxDownloadSize: 1,
			name: "phone",
		};
		const fp = opFingerprint(move, input({ base: new Map(), device: ci }));
		expect(opFingerprint(move, input({ base: new Map([["D/e.md", row]]), device: ci }))).not.toBe(fp);
		const folderBase = new Map([["d", { path: "D", uuid: "f2" }]]);
		expect(opFingerprint(move, input({ base: new Map(), device: ci, folderBase }))).not.toBe(fp);
	});

	it("covers the parents of the op's paths: a local file in a parent's place that goes, folded (seed 682704672)", () => {
		// A remote rename into `img.png/`, still a local file waiting for its deletion proof (v3.19): the move
		// aborts until the file goes and the folder takes its place, which must run it again at once.
		const move: PlanOp = { kind: "local-move", path: "g/a.md", toPath: "img.png/a.md", uuid: "u1" };
		const ci: DeviceProfile = {
			platform: "android",
			caseSensitive: false,
			mobile: true,
			maxUploadSize: 1,
			maxDownloadSize: 1,
			name: "phone",
		};
		const file: LocalEntry = { path: "IMG.png", diskName: "IMG.png", mtime: 10, size: 3, quiet: false };
		const blocked = input({ base: new Map([["IMG.png", row]]), local: new Map([["IMG.png", file]]), device: ci });
		const fp = opFingerprint(move, blocked);
		// The file trashed, then the folder created in its place.
		expect(opFingerprint(move, input({ base: new Map(), local: new Map(), device: ci }))).not.toBe(fp);
		const localFolders = new Map([["img.png", { path: "img.png", foreign: false }]]);
		const folderBase = new Map([["img.png", { path: "img.png", uuid: "f2" }]]);
		const unblocked = input({ base: new Map(), local: new Map(), device: ci, localFolders, folderBase });
		expect(opFingerprint(move, unblocked)).not.toBe(fp);
		expect(opFingerprint(move, input({ base: new Map(), local: new Map(), device: ci, localFolders }))).not.toBe(
			opFingerprint(move, unblocked),
		);
		// A sibling of a parent is not an input.
		const sibling: LocalEntry = { path: "img.pngx", diskName: "img.pngx", mtime: 10, size: 3, quiet: false };
		const more = new Map([...blocked.local, ["img.pngx", sibling]]);
		expect(opFingerprint(move, { ...blocked, local: more })).toBe(fp);
	});

	it("covers the ops still started at, below or above the op's paths, not the others", () => {
		const journal = (op: PlanOp, phase: "planned" | "started" | "done"): JournalOp => ({
			opId: "x",
			op,
			phase,
			createdAt: 0,
		});
		const fp = opFingerprint(MOVE, input({ journal: [] }));
		const onTarget: PlanOp = { kind: "download", path: "b.md", uuid: "u3", expectedSha: null };
		expect(opFingerprint(MOVE, input({ journal: [journal(onTarget, "started")] }))).not.toBe(fp);
		const elsewhere: PlanOp = { kind: "download", path: "z.md", uuid: "u3", expectedSha: null };
		expect(opFingerprint(MOVE, input({ journal: [journal(elsewhere, "started")] }))).toBe(fp);
		expect(opFingerprint(MOVE, input({ journal: [journal(onTarget, "done")] }))).toBe(fp);
		const parent: PlanOp = { kind: "local-move", path: "p.md", toPath: "d", uuid: "u4" };
		const nested: PlanOp = { kind: "remote-move", path: "a.md", toPath: "d/b.md", uuid: "u1" };
		expect(opFingerprint(nested, input({ journal: [journal(parent, "started")] }))).not.toBe(
			opFingerprint(nested, input({ journal: [] })),
		);
	});
});
