/**
 * Previous versions of a vault file (§2 "Versions précédentes"): the archived uuids of the remote snapshot
 * (`.obsidx/archive/`, retired `~e~` or `~d~`) that were versions of it. Archive names carry the base name
 * only, so a version this device archived is tied to its path by the local index (store `retirements`,
 * written by the executor); one archived by another device is matched by its original name, as "probable".
 * Read only: restoring goes through the planner (`PlanInput.restores`).
 */

import { joinNameExt } from "../internxt/names";
import type { FileMeta } from "../internxt/types";
import { isMarkdown, parseArchiveName, pathKey } from "./paths";
import { FolderTree, locateFile } from "./remote-index";
import { downloadCap, uploadable } from "./stream";
import type {
	DeviceProfile,
	FolderRow,
	KvStore,
	Meta,
	RemoteRow,
	RetirementRow,
	RetireReason,
	SyncRemote,
} from "./types";

/** One archived version of a file. */
export interface ArchivedVersion {
	/** Its archive uuid. */
	uuid: string;
	size: number;
	/**
	 * Content time of the version (remote modificationTime, ISO-8601); its updatedAt, else the archive time,
	 * when the server sent none or an unparsable one: always a valid date to show, sort and name a copy by.
	 */
	modified: string;
	/** When it was archived: device time from the index, else the server's updatedAt (epoch ms). */
	archivedAt: number;
	/** `e`: replaced by a newer version; `d`: deleted. */
	reason: RetireReason;
	/** `exact`: archived from this very path by this device; `probable`: same file name, archived elsewhere. */
	match: "exact" | "probable";
	/** Device that archived it, when known (this device's index). */
	device?: string;
}

/** What {@link findVersions} reads: the stores of the engine's database. */
export interface VersionRows {
	remote: ReadonlyMap<string, RemoteRow>;
	folders: ReadonlyMap<string, FolderRow>;
	retirements: ReadonlyMap<string, RetirementRow>;
	meta: Pick<Meta, "rootUuid" | "obsidxUuid" | "caseSensitive">;
}

/** Archived versions of `path`, newest content first; on a tie, exact matches first. */
export function findVersions(rows: VersionRows, path: string): ArchivedVersion[] {
	const cs = rows.meta.caseSensitive;
	const key = pathKey(path, cs);
	const name = pathKey(path.slice(path.lastIndexOf("/") + 1), cs);
	const tree = new FolderTree(rows.folders, rows.meta.rootUuid, rows.meta.obsidxUuid);
	const out: ArchivedVersion[] = [];
	for (const row of rows.remote.values()) {
		const file = locateFile(row, tree);
		if (file.loc.kind !== "archived") continue;
		const meta = file.meta;
		const indexed = rows.retirements.get(meta.uuid);
		if (indexed) {
			// Archived here from another path: a namesake's version, never shown as this file's.
			if (pathKey(indexed.path, cs) !== key) continue;
			out.push(version(meta, file.loc.reason, "exact", indexed.at, indexed.device));
			continue;
		}
		const original = parseArchiveName(joinNameExt(meta.plainName, meta.type))?.original;
		if (original === undefined || pathKey(original, cs) !== name) continue;
		out.push(version(meta, file.loc.reason, "probable", Date.parse(meta.updatedAt)));
	}
	return out.sort(
		(a, b) =>
			Date.parse(b.modified) - Date.parse(a.modified) ||
			b.archivedAt - a.archivedAt ||
			(a.match === b.match ? 0 : a.match === "exact" ? -1 : 1),
	);
}

function version(
	meta: FileMeta,
	reason: RetireReason,
	match: ArchivedVersion["match"],
	archivedAt: number,
	device?: string,
): ArchivedVersion {
	const at = Number.isNaN(archivedAt) ? 0 : archivedAt;
	const modified = [meta.modificationTime, meta.updatedAt].find((x) => !Number.isNaN(Date.parse(x)));
	return {
		uuid: meta.uuid,
		size: meta.size,
		modified: modified ?? new Date(at).toISOString(),
		archivedAt: at,
		reason,
		match,
		...(device === undefined ? {} : { device }),
	};
}

/** {@link findVersions} over the engine's database, in one read transaction. */
export async function listVersions(kv: KvStore, path: string): Promise<ArchivedVersion[]> {
	const rows = await kv.read(async (tx) => ({
		remote: new Map(await tx.getAll("remote")),
		folders: new Map(await tx.getAll("folders")),
		retirements: new Map(await tx.getAll("retirements")),
		meta: await tx.get("meta", "meta"),
	}));
	if (!rows.meta) return [];
	return findVersions({ ...rows, meta: rows.meta }, path);
}

/**
 * Whether this device can preview `v` of `path`: a note, downloaded into memory whole, so within the note and
 * download caps (§7: on Android a larger body would run out of memory).
 */
export function previewable(device: DeviceProfile, path: string, v: Pick<ArchivedVersion, "size">): boolean {
	return isMarkdown(path) && v.size <= downloadCap(device, path);
}

/** Whether this device can restore `v` at `path`: downloaded, then sent back (§7), as the planner checks. */
export function restorable(device: DeviceProfile, path: string, v: Pick<ArchivedVersion, "size">): boolean {
	return v.size <= downloadCap(device, path) && uploadable(device, path, v.size);
}

/** Text of an archived note version, read into memory only within {@link previewable}; null otherwise. */
export async function previewText(
	remote: Pick<SyncRemote, "getFile" | "download">,
	device: DeviceProfile,
	path: string,
	uuid: string,
): Promise<string | null> {
	const meta = await remote.getFile(uuid);
	if (!previewable(device, path, meta)) return null;
	return new TextDecoder().decode(await remote.download(meta));
}
