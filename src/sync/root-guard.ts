/**
 * Root guard (§2 step 2, §6): runs after the remote snapshot and before any
 * write, recovery included. Sync stops, without writing or recreating
 * anything, when the vault root or `.obsidx/` is trashed, deleted or moved,
 * when `vault.json` is no longer EXISTS in `.obsidx/`, or when the root is
 * empty while the base is not.
 *
 * PLAN DECISION (executor-plan §1): the root counts as moved when its parent
 * differs from the one recorded at link time (`Meta.rootParentUuid`); a
 * rename is allowed. `.obsidx` must be named `.obsidx` directly under the root.
 */

import { joinNameExt } from "../internxt/names";
import { classify, withRetry } from "./errors";
import { FolderTree, locateFile } from "./remote-index";
import type { Clock, KvStore, Meta, SyncRemote } from "./types";

/** Why the guard stopped the sync. */
export type RootStop = "root-missing" | "obsidx-missing" | "marker-missing" | "root-emptied";

export type RootCheck = { ok: true } | { ok: false; reason: RootStop };

const READ_RETRY = { tries: 3, idempotent: true } as const;

/** Reads with retries; a 404 is a definitive "gone" (null). */
async function orGone<T>(clock: Clock, fn: () => Promise<T>): Promise<T | null> {
	try {
		return await withRetry(clock, fn, READ_RETRY);
	} catch (e) {
		if (classify(e) === "not-found") return null;
		throw e;
	}
}

/** Checks the root markers (§2 step 2). Read-only: two or three remote reads. */
export async function checkRoot(remote: SyncRemote, kv: KvStore, clock: Clock): Promise<RootCheck> {
	const meta = await kv.read(async (tx) => tx.get("meta", "meta"));
	if (!meta) throw new Error("obsidx: the root guard needs a linked vault (no meta row)");
	const root = await orGone(clock, () => remote.getFolder(meta.rootUuid));
	if (root?.status !== "EXISTS") return { ok: false, reason: "root-missing" };
	if (meta.rootParentUuid !== undefined && root.parentUuid !== meta.rootParentUuid)
		return { ok: false, reason: "root-missing" };
	const obsidx = await orGone(clock, () => remote.getFolder(meta.obsidxUuid));
	if (obsidx?.status !== "EXISTS" || obsidx.parentUuid !== meta.rootUuid || obsidx.plainName !== ".obsidx")
		return { ok: false, reason: "obsidx-missing" };
	if (!(await markerPresent(remote, kv, clock, meta))) return { ok: false, reason: "marker-missing" };
	if (await rootEmptied(kv, meta)) return { ok: false, reason: "root-emptied" };
	return { ok: true };
}

/** `vault.json` EXISTS in `.obsidx/`: the snapshot row, confirmed by getFile when unconfirmed or unknown. */
async function markerPresent(remote: SyncRemote, kv: KvStore, clock: Clock, meta: Meta): Promise<boolean> {
	const row = await kv.read(async (tx) => tx.get("remote", meta.vaultJsonUuid));
	const marker = row && !row.unconfirmed ? row.meta : await orGone(clock, () => remote.getFile(meta.vaultJsonUuid));
	return (
		marker?.status === "EXISTS" &&
		marker.folderUuid === meta.obsidxUuid &&
		joinNameExt(marker.plainName, marker.type) === "vault.json"
	);
}

/**
 * No EXISTS file or folder under the root outside `.obsidx/` in the snapshot,
 * while the base is not empty. Unconfirmed rows count as present (a doubt
 * never stops the sync on its own).
 *
 * PLAN DECISION: base rows whose uuid sits in the archive were retired by an
 * engine (a legitimate delete or new version), so they do not count: without
 * this, deleting the last file of a vault would stop every other device for
 * good (its base never empties without a cycle).
 */
async function rootEmptied(kv: KvStore, meta: Meta): Promise<boolean> {
	const { base, remote, folders } = await kv.read(async (tx) => ({
		base: await tx.getAll("base"),
		remote: await tx.getAll("remote"),
		folders: new Map(await tx.getAll("folders")),
	}));
	if (base.length === 0) return false;
	const tree = new FolderTree(folders, meta.rootUuid, meta.obsidxUuid);
	if (tree.paths().length > 0) return false;
	const archived = new Set<string>();
	for (const [uuid, row] of remote) {
		const f = locateFile(row, tree);
		if (f.unconfirmed || f.loc.kind === "path" || f.loc.kind === "temp") return false;
		if (f.loc.kind === "archived") archived.add(uuid);
	}
	return base.some(([, row]) => !archived.has(row.uuid));
}
