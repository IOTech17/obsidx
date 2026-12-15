/**
 * Where each remote file is, computed from the persistent snapshot (`remote`
 * and `folders` stores) and the folder chain (§2 step 1, "État distant d'un chemin").
 */

import { joinNameExt } from "../internxt/names";
import type { FileMeta } from "../internxt/types";
import { decodeTempName, joinPath, nfc, parseArchiveName } from "./paths";
import type { FolderRow, RemoteRow, RetireReason } from "./types";

/**
 * A remote name as one path segment. An empty name or one holding "/" would
 * alias or escape another path once joined: it gets a NUL prefix, refused on
 * every platform, so the planner reports it as forbidden-name instead.
 */
function segment(name: string): string {
	const n = nfc(name);
	return n === "" || n.includes("/") ? `\u0000${n}` : n;
}

/** Location of a remote file. */
type RemoteLocation =
	/** User path under the root, outside `.obsidx/`. */
	| { kind: "path"; path: string }
	/** Live temporary; `target` is the path it will claim (§1 "Temporaires"). */
	| { kind: "temp"; target: string }
	/** Retired under `.obsidx/` with a decodable archive name. */
	| { kind: "archived"; reason: RetireReason }
	/** Any other item under `.obsidx/` (vault.json, a file the user moved there). */
	| { kind: "obsidx" }
	/** TRASHED, DELETED, or out of the root by its folder chain (V2). */
	| { kind: "gone" };

/** A remote file and its location. */
export interface LocatedFile {
	meta: FileMeta;
	row: RemoteRow;
	loc: RemoteLocation;
	/** The row or a folder of its chain awaits a direct read (§2 step 1); `loc` is then the last known one. */
	unconfirmed: boolean;
}

/** Location of a remote folder. */
export type FolderLocation =
	| { kind: "root"; path: string; unconfirmed: boolean }
	| { kind: "obsidx"; unconfirmed: boolean }
	| { kind: "outside"; unconfirmed: boolean };

/**
 * Folder chain resolver: a folder belongs to the vault only if every
 * ancestor up to the root is known and EXISTS (§2 step 1, V2).
 */
export class FolderTree {
	private readonly memo = new Map<string, FolderLocation>();

	constructor(
		private readonly folders: ReadonlyMap<string, FolderRow>,
		private readonly rootUuid: string,
		private readonly obsidxUuid: string,
	) {}

	locate(uuid: string): FolderLocation {
		return this.walk(uuid, new Set());
	}

	/** Every folder under the root (outside `.obsidx/`) with its path. */
	paths(): { uuid: string; path: string; unconfirmed: boolean }[] {
		const out: { uuid: string; path: string; unconfirmed: boolean }[] = [];
		for (const uuid of this.folders.keys()) {
			const loc = this.locate(uuid);
			if (loc.kind === "root" && loc.path !== "")
				out.push({ uuid, path: loc.path, unconfirmed: loc.unconfirmed });
		}
		return out;
	}

	private walk(uuid: string, seen: Set<string>): FolderLocation {
		if (uuid === this.rootUuid) return { kind: "root", path: "", unconfirmed: false };
		if (uuid === this.obsidxUuid) return { kind: "obsidx", unconfirmed: false };
		const cached = this.memo.get(uuid);
		if (cached) return cached;
		const row = this.folders.get(uuid);
		let loc: FolderLocation;
		if (!row || seen.has(uuid)) {
			loc = { kind: "outside", unconfirmed: false };
		} else {
			seen.add(uuid);
			const parent: FolderLocation =
				row.parentUuid === null ? { kind: "outside", unconfirmed: false } : this.walk(row.parentUuid, seen);
			const unconfirmed = row.unconfirmed || parent.unconfirmed;
			if (row.status !== "EXISTS" || parent.kind === "outside") loc = { kind: "outside", unconfirmed };
			else if (parent.kind === "obsidx") loc = { kind: "obsidx", unconfirmed };
			else loc = { kind: "root", path: joinPath(parent.path, segment(row.name)), unconfirmed };
		}
		this.memo.set(uuid, loc);
		return loc;
	}
}

/** Locates one remote file through its folder chain. */
export function locateFile(row: RemoteRow, tree: FolderTree): LocatedFile {
	const meta = row.meta;
	const folder = tree.locate(meta.folderUuid);
	const unconfirmed = row.unconfirmed || folder.unconfirmed;
	const name = segment(joinNameExt(meta.plainName, meta.type));
	let loc: RemoteLocation;
	if (meta.status !== "EXISTS" || folder.kind === "outside") {
		loc = { kind: "gone" };
	} else if (folder.kind === "obsidx") {
		const archived = parseArchiveName(name);
		loc = archived ? { kind: "archived", reason: archived.reason } : { kind: "obsidx" };
	} else {
		const temp = decodeTempName(name);
		loc = temp
			? { kind: "temp", target: joinPath(folder.path, nfc(temp.target)) }
			: { kind: "path", path: joinPath(folder.path, name) };
	}
	return { meta, row, loc, unconfirmed };
}
