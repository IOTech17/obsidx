/**
 * Version ledger for invariant I1 ("aucune perte", §10).
 *
 * The fakes record every content that comes to exist: each completed write
 * to a vault (by the user, an editor save, an external program or the
 * engine) and each upload to the server. A record is **retired** when the
 * user's own action supersedes it at that location (the user overwrote or
 * deleted it): losing it then is the user's intent, not the engine's doing.
 * A record is **excused** when one of the loss sources of §0 that the
 * harness injects explicitly destroys it at its location (archive purge plus
 * emptied trash, `replace` by another client, the residual local windows of
 * source n°3). The excuse covers that record only, never other copies of the
 * same bytes elsewhere or later.
 *
 * I1 then reads: every sha256 with a live record (neither retired nor
 * excused) is still present somewhere recoverable.
 */

import { createHash } from "node:crypto";

export function sha256hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export interface LedgerRecord {
	id: number;
	sha: string;
	/** Human-readable location, e.g. "A:notes/x.md" or "remote:<uuid>". */
	where: string;
	at: number;
	retired: boolean;
	/** Reason of the §0 loss source that destroyed this record, if any. */
	excused?: string;
}

export class VersionLedger {
	private readonly records: LedgerRecord[] = [];

	/** Records a content that now exists at `where`; returns the record id. */
	record(sha: string, where: string, at: number): number {
		const id = this.records.length;
		this.records.push({ id, sha, where, at, retired: false });
		return id;
	}

	/** The user superseded record `id` (overwrite or delete at that location). */
	retire(id: number | undefined): void {
		if (id === undefined) return;
		const r = this.records[id];
		if (r) r.retired = true;
	}

	/** Record `id` was destroyed by an explicitly injected §0 loss source. */
	excuse(id: number | undefined, reason: string): void {
		if (id === undefined) return;
		const r = this.records[id];
		if (r && r.excused === undefined) r.excused = reason;
	}

	isExcused(id: number | undefined): boolean {
		return id !== undefined && this.records[id]?.excused !== undefined;
	}

	/** sha → live records, for contents that must still be recoverable. */
	required(): Map<string, LedgerRecord[]> {
		const out = new Map<string, LedgerRecord[]>();
		for (const r of this.records) {
			if (r.retired || r.excused !== undefined) continue;
			const list = out.get(r.sha);
			if (list) list.push(r);
			else out.set(r.sha, [r]);
		}
		return out;
	}

	all(): readonly LedgerRecord[] {
		return this.records;
	}
}
