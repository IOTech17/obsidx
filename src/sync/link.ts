/**
 * Opening a linked vault (§1 "Identités d'installation", "État distant", §6).
 *
 * - `linkedVaultId` comes from `<vault>/.obsidx/vault-id` (never synced), else
 *   from the remote marker `vault.json`, which the first device creates and
 *   the next ones adopt.
 * - `instanceId` comes from the per-registration InstanceStore; a fresh one is
 *   drawn when it is empty or when the database holds a different one. An
 *   empty database never draws a new one, so the mirror can be restored.
 * - The database `obsidx/<linkedVaultId>/<instanceId>` gets its `meta` row on
 *   the first open: root, `.obsidx/` and marker uuids, the case probe, and the
 *   base restored from the mirror when its tags match (else first-sync
 *   semantics: the planner unions, never deletes, §6).
 *
 * Never recreates a lost marker: a vault that was linked (local `vault-id`)
 * whose remote `.obsidx/` or `vault.json` is gone stops with
 * `marker-missing`; only the explicit user command *Recréer le marqueur*
 * ({@link recreateMarker}) recreates it, with the same vault id (§6).
 */

import { joinNameExt } from "../internxt/names";
import type { FileMeta, FolderMeta } from "../internxt/types";
import { classify, withRetry } from "./errors";
import { newOpId, type RandomBytes } from "./journal";
import { kvDatabaseName } from "./kv-indexeddb";
import { readMirror } from "./mirror";
import type { BaseRow, Clock, FolderBaseRow, InstanceStore, KvStore, Meta, SyncRemote, VaultFs } from "./types";

/** Local copy of the linked vault id (§1). */
export const VAULT_ID_PATH = ".obsidx/vault-id";
/** Default remote parent folder of a vault root: `/Obsidian/<vault name>` (§1). */
const VAULTS_FOLDER = "Obsidian";
const OBSIDX = ".obsidx";
const MARKER = "vault.json";
const READ_RETRY = { tries: 3, idempotent: true } as const;
/** Wait before listing again a folder a lagging replica does not know yet (0.1–0.8 s observed, §2). */
const REPLICA_LAG_MS = 2000;

export interface LinkDeps {
	remote: SyncRemote;
	fs: VaultFs;
	instance: InstanceStore;
	/** Opens the IndexedDB database of this install by name. */
	openKv(name: string): KvStore | Promise<KvStore>;
	clock: Clock;
	randomBytes: RandomBytes;
	/** The account's root folder (Session.rootFolderUuid). */
	accountRootUuid: string;
	/** Vault name at link time; the default root is `/Obsidian/<vaultName>`. */
	vaultName: string;
	/** Folder segments of the root below the account root, chosen at link time; default `["Obsidian", vaultName]`. */
	rootPath?: readonly string[];
	/** Hash of the scope settings stored in a new meta row (§6). */
	scopeHash: string;
}

export type LinkResult =
	{ ok: true; kv: KvStore; meta: Meta; mirrorText: string | null } | { ok: false; reason: "marker-missing" };

/** What the remote helpers below need. */
type RemoteDeps = Pick<LinkDeps, "remote" | "clock">;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Opens (and on first use, links) the vault. */
export async function openVault(d: LinkDeps): Promise<LinkResult> {
	let linked = await readLocalVaultId(d.fs);
	let instanceId = d.instance.load();
	if (instanceId === null) {
		instanceId = newOpId(d.randomBytes);
		d.instance.save(instanceId);
	}
	if (linked !== null) {
		const kv = await d.openKv(kvDatabaseName(linked, instanceId));
		const meta = await kv.read(async (tx) => tx.get("meta", "meta"));
		if (meta?.instanceId === instanceId) return { ok: true, kv, meta, mirrorText: await mirrorTextOf(d, meta) };
		if (meta) {
			// A database holding another instance (copied origin): never share it (§1).
			instanceId = newOpId(d.randomBytes);
			d.instance.save(instanceId);
		}
	}
	const remote = await locateRemote(d, linked !== null);
	if (!remote) return { ok: false, reason: "marker-missing" };
	if (remote.vaultId !== linked) {
		linked = remote.vaultId;
		await writeLocalVaultId(d.fs, linked);
	}
	const kv = await d.openKv(kvDatabaseName(linked, instanceId));
	const existing = await kv.read(async (tx) => tx.get("meta", "meta"));
	if (existing) return { ok: true, kv, meta: existing, mirrorText: await mirrorTextOf(d, existing) };
	const meta: Meta = {
		rootUuid: remote.root.uuid,
		...(remote.root.parentUuid === null ? {} : { rootParentUuid: remote.root.parentUuid }),
		obsidxUuid: remote.obsidx.uuid,
		vaultJsonUuid: remote.marker.uuid,
		linkedVaultId: linked,
		instanceId,
		caseSensitive: await d.fs.probeCaseSensitive(),
		deltaHighWater: { files: null, folders: null },
		lastFullReconcile: null,
		pendingDeletes: {},
		deleteWindow: [],
		scopeHash: d.scopeHash,
	};
	const restored = await restoredBase(d, meta);
	// Folder rows restored, or nothing to restore: no legacy folders to migrate (§2 "Dossiers").
	if (restored.folders !== null || restored.base.length === 0) meta.folderSyncMigrated = true;
	await kv.transact(async (tx) => {
		await tx.put("meta", "meta", meta);
		for (const [path, row] of restored.base) await tx.put("base", path, row);
		for (const [k, row] of restored.folders ?? []) await tx.put("folderBase", k, row);
	});
	return { ok: true, kv, meta, mirrorText: null };
}

/** Text of the current mirror when its tags are ours (the engine skips rewriting an equal one). */
async function mirrorTextOf(d: LinkDeps, meta: Meta): Promise<string | null> {
	const m = await readMirror(d.fs);
	if (m?.mirror.linkedVaultId !== meta.linkedVaultId || m.mirror.instanceId !== meta.instanceId) return null;
	return m.text;
}

/**
 * Base and folder rows of a mirror tagged with this install (§1 "Miroir", §6 "IndexedDB effacée");
 * `folders` null for a mirror written before folders were synced.
 */
async function restoredBase(
	d: LinkDeps,
	meta: Meta,
): Promise<{ base: [string, BaseRow][]; folders: [string, FolderBaseRow][] | null }> {
	const m = await readMirror(d.fs);
	if (m?.mirror.linkedVaultId !== meta.linkedVaultId || m.mirror.instanceId !== meta.instanceId)
		return { base: [], folders: [] };
	const { base, folderBase } = m.mirror;
	return { base: Object.entries(base), folders: folderBase ? Object.entries(folderBase) : null };
}

async function readLocalVaultId(fs: VaultFs): Promise<string | null> {
	if (!(await fs.exists(VAULT_ID_PATH, true))) return null;
	const id = dec.decode(await fs.read(VAULT_ID_PATH)).trim();
	return id === "" ? null : id;
}

async function writeLocalVaultId(fs: VaultFs, id: string): Promise<void> {
	if (!(await fs.exists(OBSIDX))) await fs.mkdir(OBSIDX);
	if (await fs.exists(VAULT_ID_PATH, true)) await fs.remove(VAULT_ID_PATH);
	await fs.writeNew(VAULT_ID_PATH, enc.encode(id));
}

interface RemoteVault {
	root: FolderMeta;
	obsidx: FolderMeta;
	marker: FileMeta;
	vaultId: string;
}

/**
 * Finds the root (`rootPath`, `/Obsidian/<vaultName>` by default) and its marker. A first link creates what is
 * missing (a 409 adopts the same exact name created concurrently); a vault
 * that was linked before (`wasLinked`) never recreates its root, `.obsidx/` or
 * `vault.json` and returns null instead.
 */
async function locateRemote(d: LinkDeps, wasLinked: boolean): Promise<RemoteVault | null> {
	const create = !wasLinked;
	let root: (Step & { meta: FolderMeta }) | null = null;
	let parent: Step | null = { uuid: d.accountRootUuid, fresh: false };
	for (const name of d.rootPath ?? [VAULTS_FOLDER, d.vaultName]) {
		root = parent && (await childFolder(d, parent, name, create));
		parent = root;
	}
	const obsidx = root && (await childFolder(d, root, OBSIDX, create));
	if (!root || !obsidx) return null;
	const found = obsidx.fresh ? null : await childFile(d, obsidx.uuid, MARKER);
	const at = { root: root.meta, obsidx: obsidx.meta };
	if (found) return { ...at, marker: found, vaultId: await markerVaultId(d, found) };
	if (wasLinked) return null;
	const vaultId = newOpId(d.randomBytes) + newOpId(d.randomBytes);
	const body = enc.encode(JSON.stringify({ vaultId, createdAt: new Date(d.clock.now()).toISOString() }));
	let marker: FileMeta;
	try {
		marker = await d.remote.uploadNew(obsidx.uuid, MARKER, body, new Date(d.clock.now()));
	} catch (e) {
		const other = classify(e) === "name-conflict" ? await childFile(d, obsidx.uuid, MARKER) : null;
		if (!other) throw e;
		return { ...at, marker: other, vaultId: await markerVaultId(d, other) };
	}
	return { ...at, marker, vaultId };
}

/** The `vaultId` written in a marker. */
async function markerVaultId(d: RemoteDeps, marker: FileMeta): Promise<string> {
	const bytes = await withRetry(d.clock, () => d.remote.download(marker), READ_RETRY);
	const parsed = JSON.parse(dec.decode(bytes)) as { vaultId?: unknown };
	if (typeof parsed.vaultId !== "string" || parsed.vaultId === "") throw new Error("obsidx: unreadable vault.json");
	return parsed.vaultId;
}

/** A folder on the way to the root; `fresh` = we just created it, so it is empty (no listing needed). */
interface Step {
	uuid: string;
	fresh: boolean;
}

/** Lists a folder. A 404 on a folder we just saw or created is a lagging read replica: retried. */
async function listFolder(
	d: RemoteDeps,
	uuid: string,
): Promise<{ files: FileMeta[]; folders: FolderMeta[]; dropped?: number }> {
	for (let i = 0; ; i++) {
		try {
			return await withRetry(d.clock, () => d.remote.list(uuid), READ_RETRY);
		} catch (e) {
			if (classify(e) !== "not-found" || i >= 2) throw e;
			await d.clock.sleep(REPLICA_LAG_MS);
		}
	}
}

/** EXISTS child folder `name` of `parent` (exact name), created when missing and `create`. */
async function childFolder(
	d: RemoteDeps,
	parent: Step,
	name: string,
	create: boolean,
): Promise<(Step & { meta: FolderMeta }) | null> {
	const find = async () =>
		(await listFolder(d, parent.uuid)).folders.find((f) => f.plainName === name && f.status === "EXISTS") ?? null;
	const found = parent.fresh ? null : await find();
	if (found) return { uuid: found.uuid, fresh: false, meta: found };
	if (!create) return null;
	try {
		const meta = await d.remote.createFolder(parent.uuid, name);
		return { uuid: meta.uuid, fresh: true, meta };
	} catch (e) {
		const other = classify(e) === "name-conflict" ? await find() : null;
		if (!other) throw e;
		return { uuid: other.uuid, fresh: false, meta: other };
	}
}

/** EXISTS child file `name` of `folder` (exact name). */
async function childFile(d: RemoteDeps, folder: string, name: string): Promise<FileMeta | null> {
	const { files } = await listFolder(d, folder);
	return files.find((f) => f.status === "EXISTS" && joinNameExt(f.plainName, f.type) === name) ?? null;
}

/** What a candidate root holds, for the link screen (integration plan §4). */
export type RootInspection = "absent" | "empty" | "linked" | "foreign" | "nested" | "contains-vault";

/** Whether a listed folder holds an obsidx marker (`.obsidx/vault.json`). */
async function holdsMarker(d: RemoteDeps, folders: readonly FolderMeta[]): Promise<boolean> {
	const obsidx = folders.find((f) => f.plainName === OBSIDX && f.status === "EXISTS");
	return obsidx !== undefined && (await childFile(d, obsidx.uuid, MARKER)) !== null;
}

/** Whether `folders` or any folder below them holds an obsidx marker; `.obsidx/` folders are not entered. */
async function subtreeHoldsMarker(d: RemoteDeps, folders: readonly FolderMeta[]): Promise<boolean> {
	const queue = folders.filter((f) => f.status === "EXISTS" && f.plainName !== OBSIDX);
	for (let next = queue.shift(); next; next = queue.shift()) {
		const listed = await listFolder(d, next.uuid);
		if (await holdsMarker(d, listed.folders)) return true;
		queue.push(...listed.folders.filter((f) => f.status === "EXISTS" && f.plainName !== OBSIDX));
	}
	return false;
}

/**
 * Read-only look at `rootPath` below the account root: missing (`absent`),
 * without any EXISTS item (`empty`), holding an obsidx marker (`linked`), or
 * holding other files (`foreign`; linking unions them, never deletes). Two
 * vaults must never overlap: a folder inside another linked vault is
 * `nested`, and a folder with a linked vault somewhere below it is
 * `contains-vault`; the link screen refuses both.
 */
export async function inspectRoot(
	d: Pick<LinkDeps, "remote" | "clock" | "accountRootUuid">,
	rootPath: readonly string[],
): Promise<RootInspection> {
	let at: Step = { uuid: d.accountRootUuid, fresh: false };
	for (const name of rootPath) {
		const { folders } = await listFolder(d, at.uuid);
		if (await holdsMarker(d, folders)) return "nested";
		const next = folders.find((f) => f.plainName === name && f.status === "EXISTS");
		if (!next) return "absent";
		at = { uuid: next.uuid, fresh: false };
	}
	const { files, folders, dropped = 0 } = await listFolder(d, at.uuid);
	if (await holdsMarker(d, folders)) return "linked";
	// Items refused by the shape checks are someone's content: the folder is not empty.
	if (dropped === 0 && ![...files, ...folders].some((x) => x.status === "EXISTS")) return "empty";
	return (await subtreeHoldsMarker(d, folders)) ? "contains-vault" : "foreign";
}

/**
 * Command *Recréer le marqueur* (§6), after the user confirmed: recreates
 * `.obsidx/` (when missing) and `vault.json` in the linked root with the
 * **same** vault id, then points `meta` at them. Refuses when the vault is not
 * linked here, when the root itself is gone (only a new link is offered then)
 * or when a marker of another vault is there. A marker of this vault that is
 * already there is adopted as is.
 */
export async function recreateMarker(
	d: Pick<LinkDeps, "remote" | "fs" | "clock">,
	kv: KvStore,
): Promise<"recreated" | "not-linked" | "root-missing" | "foreign"> {
	const meta = await kv.read(async (tx) => tx.get("meta", "meta"));
	const vaultId = await readLocalVaultId(d.fs);
	if (!meta) return "not-linked";
	if (vaultId !== meta.linkedVaultId) return "not-linked";
	let root: FolderMeta;
	try {
		root = await withRetry(d.clock, () => d.remote.getFolder(meta.rootUuid), READ_RETRY);
	} catch (e) {
		if (classify(e) === "not-found") return "root-missing";
		throw e;
	}
	if (root.status !== "EXISTS") return "root-missing";
	if (meta.rootParentUuid !== undefined && root.parentUuid !== meta.rootParentUuid) return "root-missing";
	const obsidx = await childFolder(d, { uuid: root.uuid, fresh: false }, OBSIDX, true);
	if (!obsidx) return "root-missing";
	let marker = obsidx.fresh ? null : await childFile(d, obsidx.uuid, MARKER);
	if (marker && (await markerVaultId(d, marker)) !== vaultId) return "foreign";
	if (!marker) {
		const body = enc.encode(JSON.stringify({ vaultId, createdAt: new Date(d.clock.now()).toISOString() }));
		marker = await d.remote.uploadNew(obsidx.uuid, MARKER, body, new Date(d.clock.now()));
	}
	const found = marker;
	await kv.transact(async (tx) => {
		const cur = await tx.get("meta", "meta");
		if (cur) await tx.put("meta", "meta", { ...cur, obsidxUuid: obsidx.uuid, vaultJsonUuid: found.uuid });
	});
	return "recreated";
}
