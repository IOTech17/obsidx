/**
 * Operation journal (§1 store `journal`, §2 step 6, §4).
 *
 * Every executed op goes through three phases: `planned` (recorded with the
 * whole plan in one transaction), `started` (just before its first I/O) and
 * `done` (in the op's final transaction, with its `base`/`remote` rows). On
 * restart `planned` ops are dropped (a plan is never resumed, it is
 * recomputed) and `started` ops are recovered; `done` rows are purged at the
 * end of the cycle. `adopt` and `forget` are single transactions without I/O,
 * so they are never journaled.
 *
 * Every write helper takes the caller's transaction, so the journal row
 * changes in the same commit as the rows it describes.
 */

import { OP_ID_LENGTH } from "./paths";
import type { BaseRow, JournalOp, KvStore, KvTx, PlanOp } from "./types";

/** Source of random bytes (WebCrypto in the plugin, seeded in the harness). */
export type RandomBytes = (n: number) => Uint8Array;

const OP_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
/** Largest multiple of the alphabet size below 256: bytes above it are rejected to avoid modulo bias. */
const OP_ID_BYTE_LIMIT = 256 - (256 % OP_ID_ALPHABET.length);

/** WebCrypto, available on desktop, mobile and Node ≥ 19. */
const webRandomBytes: RandomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

/** A fresh opId: OP_ID_LENGTH unbiased characters of [0-9a-z] (§1 "opId"). */
export function newOpId(randomBytes: RandomBytes = webRandomBytes): string {
	let id = "";
	while (id.length < OP_ID_LENGTH) {
		for (const b of randomBytes(OP_ID_LENGTH)) {
			if (b >= OP_ID_BYTE_LIMIT || id.length === OP_ID_LENGTH) continue;
			id += OP_ID_ALPHABET.charAt(b % OP_ID_ALPHABET.length);
		}
	}
	return id;
}

/** Whether an op goes through the journal: everything but the I/O-free `adopt` and `forget`. */
export function isJournaled(op: PlanOp): boolean {
	return op.kind !== "adopt" && op.kind !== "forget";
}

/**
 * Records the journaled ops of a plan as `planned`, in one transaction, in
 * plan order. Returns the journal rows (same order); unjournaled ops are left out.
 */
export async function recordPlan(
	kv: KvStore,
	ops: readonly PlanOp[],
	now: number,
	randomBytes: RandomBytes = webRandomBytes,
): Promise<JournalOp[]> {
	const rows = ops
		.filter(isJournaled)
		.map((op): JournalOp => ({ opId: newOpId(randomBytes), op, phase: "planned", createdAt: now }));
	if (rows.length === 0) return rows;
	await kv.transact(async (tx) => {
		for (const row of rows) await tx.put("journal", row.opId, row);
	});
	return rows;
}

/**
 * Moves `op` to `started` (§2 step 6): `startedAt`, and the base row and
 * predecessor the op relies on for recovery. Returns the stored row.
 */
export async function markStarted(
	tx: KvTx,
	op: JournalOp,
	now: number,
	prevBase?: Pick<BaseRow, "uuid" | "fileId" | "sha256">,
	pred?: JournalOp["pred"],
): Promise<JournalOp> {
	const row: JournalOp = { ...op, phase: "started", startedAt: now };
	if (prevBase) row.prevBase = { uuid: prevBase.uuid, fileId: prevBase.fileId, sha256: prevBase.sha256 };
	if (pred) row.pred = { ...pred };
	await tx.put("journal", row.opId, row);
	return row;
}

/** Fields of a started op that progress may change. */
export type JournalPatch = Partial<
	Pick<JournalOp, "op" | "tempFolder" | "result" | "pred" | "chosenPath" | "absentListings" | "step" | "ours">
>;

/**
 * Merges `fields` into the stored row; returns the new row, or undefined when
 * the row is gone (already finished or dropped).
 */
export async function patch(tx: KvTx, opId: string, fields: JournalPatch): Promise<JournalOp | undefined> {
	const row = await tx.get("journal", opId);
	if (!row) return undefined;
	const next: JournalOp = { ...row, ...fields };
	await tx.put("journal", opId, next);
	return next;
}

/** Marks the op `done`; call it in the op's final transaction. */
export async function finish(tx: KvTx, opId: string): Promise<void> {
	const row = await tx.get("journal", opId);
	if (row) await tx.put("journal", opId, { ...row, phase: "done" });
}

/** Removes the op (abort or abandon: nothing it did needs recording). */
export async function drop(tx: KvTx, opId: string): Promise<void> {
	await tx.delete("journal", opId);
}

/** Restart: drops every `planned` op (a plan is never resumed, §2 step 3). Returns how many. */
export async function dropPlanned(tx: KvTx): Promise<number> {
	return dropPhase(tx, "planned");
}

/** End of cycle: purges the `done` ops (§1 "Journal"). Returns how many. */
export async function purgeDone(tx: KvTx): Promise<number> {
	return dropPhase(tx, "done");
}

/** The `started` ops, oldest first (the order they were started in). */
export async function startedOps(tx: KvTx): Promise<JournalOp[]> {
	const rows = (await tx.getAll("journal")).map(([, row]) => row).filter((row) => row.phase === "started");
	return rows.sort((a, b) => (a.startedAt ?? a.createdAt) - (b.startedAt ?? b.createdAt));
}

async function dropPhase(tx: KvTx, phase: JournalOp["phase"]): Promise<number> {
	let n = 0;
	for (const [opId, row] of await tx.getAll("journal")) {
		if (row.phase !== phase) continue;
		await tx.delete("journal", opId);
		n++;
	}
	return n;
}
