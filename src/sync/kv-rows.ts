/**
 * Row updates of the `remote` and `folders` stores, shared by ingest and the
 * executor (executor-plan §1 `kv-rows.ts`). Started as the executor agent's
 * stand-in; the engine agent added the reorder exception of the monotone filter.
 */
import type { FileMeta, FolderMeta } from "../internxt/types";
import type { BaseRow, KvTx, LocalStat } from "./types";

export interface CycleCtx {
	observed: Set<string>;
	/** Device time of folder observations (file observations take `now`); absent = no reorder trust. */
	now?: () => number;
}

/**
 * Monotone filter (§2 step 1, Annexe A) and its exception. An observation
 * whose `updatedAt` is older than the stored one is normally a lagging read
 * replica and is ignored. But API instances stamp `updatedAt` with clocks a
 * few seconds apart (§2 "Pourquoi 2 min"), so a later write can carry an
 * earlier stamp (a temporary trashed "before" its upload): ignored forever,
 * the row would never leave its stale state. PLAN DECISION: an older-stamped
 * observation that differs from the stored state is accepted once the stored
 * state was first read at least REORDER_TRUST_MS ago — far above the replica
 * lag (0.1–0.8 s observed, 2 s simulated), so the read cannot predate it.
 */
const REORDER_TRUST_MS = 10_000;

/** Same remote state (location, name, content, status), whatever the `updatedAt` stamp. */
export function sameFile(a: FileMeta, b: FileMeta): boolean {
	return (
		a.status === b.status &&
		a.folderUuid === b.folderUuid &&
		a.plainName === b.plainName &&
		a.type === b.type &&
		a.fileId === b.fileId &&
		a.size === b.size &&
		a.modificationTime === b.modificationTime
	);
}

export async function observeFile(tx: KvTx, meta: FileMeta, now: number, ctx: CycleCtx): Promise<void> {
	const row = await tx.get("remote", meta.uuid);
	const t = Date.parse(meta.updatedAt);
	const stored = row ? Date.parse(row.meta.updatedAt) : -Infinity;
	const older = row !== undefined && t < stored;
	const same = row !== undefined && sameFile(meta, row.meta);
	const reordered = older && !same && now - row.firstSeenAt >= REORDER_TRUST_MS;
	// updatedAt has second precision and a write within the same second may keep it (probe V2, 2026-10-06):
	// an equal stamp with a different state is a new state, observed once, never a further read of the old one.
	const sameSecond = row !== undefined && t === stored && !same;
	if (!row || t > stored || reordered || sameSecond) {
		ctx.observed.add(meta.uuid);
		await tx.put("remote", meta.uuid, { meta, firstSeenAt: now, observations: 1, unconfirmed: false });
		return;
	}
	if (older && !same) return;
	// An older stamp of the stored state still confirms it: our own row after a claim carries the
	// temporary's upload stamp, and the rename may be stamped earlier by another API instance.
	// Without this, an `unconfirmed` row could never be resolved (§2 step 1). It is also a further
	// observation of that state (v3.34): with clock skew between API instances, every read may return
	// an earlier stamp than the stored one for the very same state, and a remote rename followed by a
	// local edit would wait for its second observation forever. Counting it is as safe as counting an
	// equal stamp: the read shows the stored state, which a newer unseen change would void either way.
	// The stored meta (newer stamp) is kept: an older read never replaces newer knowledge.
	const fresh = !ctx.observed.has(meta.uuid);
	ctx.observed.add(meta.uuid);
	await tx.put("remote", meta.uuid, {
		...row,
		...(older ? {} : { meta }),
		observations: row.observations + (fresh ? 1 : 0),
		unconfirmed: false,
	});
}

export async function observeFolder(tx: KvTx, meta: FolderMeta, ctx: CycleCtx): Promise<void> {
	ctx.observed.add(meta.uuid);
	const row = await tx.get("folders", meta.uuid);
	const now = ctx.now?.();
	const t = Date.parse(meta.updatedAt);
	const same = row?.status === meta.status && row.parentUuid === meta.parentUuid && row.name === meta.plainName;
	if (row && t < Date.parse(row.updatedAt)) {
		const trusted = now !== undefined && row.seenAt !== undefined && now - row.seenAt >= REORDER_TRUST_MS;
		// An older stamp of the stored state still confirms it (as for files).
		if (same) {
			if (row.unconfirmed) await tx.put("folders", meta.uuid, { ...row, unconfirmed: false });
			return;
		}
		if (!trusted) {
			// A row of our own createFolder has no first read: its trust delay starts now, else a later
			// change stamped earlier by another API instance (a web trash) would be ignored forever.
			if (row.seenAt === undefined && now !== undefined)
				await tx.put("folders", meta.uuid, { ...row, seenAt: now });
			return;
		}
	}
	// An equal stamp with another state is a new state (same-second write, probe V2): its first read is now.
	const keepSeen = same && t === Date.parse(row.updatedAt) && row.seenAt !== undefined;
	const seenAt = keepSeen ? row.seenAt : now;
	await tx.put("folders", meta.uuid, {
		parentUuid: meta.parentUuid,
		name: meta.plainName,
		status: meta.status,
		updatedAt: meta.updatedAt,
		unconfirmed: false,
		...(seenAt === undefined ? {} : { seenAt }),
	});
}

export function movedMeta(meta: FileMeta, folderUuid: string, plainName: string, type: string): FileMeta {
	return { ...meta, folderUuid, plainName, type };
}

/** Coarsest mtime granularity of a supported file system (FAT: 2 s). */
export const MTIME_GRANULARITY_MS = 2000;

/**
 * A stat worth caching in a base row (§2 "mtime"): its mtime is at least one granularity in the past. A
 * later write by the user then always gets a later mtime. An mtime in the future (a download stamped with
 * another device's clock) or within the granularity of now could be the very mtime of that later write,
 * and a same-size change would read as unchanged: such a stat is not cached, the next scan rehashes.
 */
export function reliableStat(stat: LocalStat | null | undefined, now: number): LocalStat | undefined {
	return stat && stat.mtime <= now - MTIME_GRANULARITY_MS ? stat : undefined;
}

export function baseFromMeta(meta: FileMeta, sha: string, stat?: LocalStat, verifyOnce = false): BaseRow {
	return {
		uuid: meta.uuid,
		folderUuid: meta.folderUuid,
		fileId: meta.fileId,
		size: meta.size,
		rMtime: meta.modificationTime,
		updatedAt: meta.updatedAt,
		sha256: sha,
		...(stat ? { lMtime: stat.mtime, lSize: stat.size } : {}),
		verifyOnce,
	};
}
