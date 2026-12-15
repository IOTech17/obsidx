/**
 * Logic of the "Previous versions" modal (§2 "Versions précédentes"), free of `obsidian` so it is unit-tested:
 * the rows shown for each archived version, the name of a restored copy, and the host the modal talks to.
 */

import { joinNameExt, splitNameExt } from "../internxt/names";
import { baseNameOf, joinPath, parentOf } from "../sync/paths";
import type { DeviceProfile, KvStore, RestoreRequest, SyncRemote } from "../sync/types";
import { type ArchivedVersion, listVersions, previewable, previewText, restorable } from "../sync/versions";
import { t } from "./i18n";

/** What the modal needs: listing, preview and restore of the versions of one vault file. */
export interface VersionsHost {
	list(path: string): Promise<ArchivedVersion[]>;
	/** Text of a note version within the preview cap, else null (never downloaded). */
	preview(path: string, version: ArchivedVersion): Promise<string | null>;
	/** Asks the sync for a restore; false when it cannot (no vault open). */
	restore(req: RestoreRequest): boolean;
	/** Whether a vault path is taken (for the copy name). */
	exists(path: string): boolean;
	device: DeviceProfile;
}

/** The engine pieces a {@link VersionsHost} is built on. */
export interface VersionsDeps {
	kv: KvStore;
	remote: Pick<SyncRemote, "getFile" | "download">;
	device: DeviceProfile;
	restore(req: RestoreRequest): boolean;
	exists(path: string): boolean;
}

export function versionsHost(d: VersionsDeps): VersionsHost {
	return {
		list: (path) => listVersions(d.kv, path),
		preview: (path, v) => previewText(d.remote, d.device, path, v.uuid),
		restore: (req) => d.restore(req),
		exists: (path) => d.exists(path),
		device: d.device,
	};
}

/** One row of the modal. */
export interface VersionRow {
	version: ArchivedVersion;
	/** Content date of the version. */
	title: string;
	/** Size, why it was archived, when, by which device; "probable" for a namesake match. */
	details: string;
	canPreview: boolean;
	canRestore: boolean;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** "aaaa-mm-jj HH:mm", device local time. */
export function formatDate(at: number): string {
	const d = new Date(at);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Human size: bytes, KB, MB (base 1024, one decimal above bytes). */
export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The rows of `versions` of `path` on `device`. */
export function versionRows(device: DeviceProfile, path: string, versions: readonly ArchivedVersion[]): VersionRow[] {
	return versions.map((v) => {
		const parts = [
			formatSize(v.size),
			t(v.reason === "e" ? "versions.reason-e" : "versions.reason-d"),
			t("versions.archived", { date: formatDate(v.archivedAt) }),
			v.device ?? t("versions.device-unknown"),
		];
		if (v.match === "probable") parts.push(t("versions.probable"));
		return {
			version: v,
			title: formatDate(Date.parse(v.modified)),
			details: parts.join(" · "),
			canPreview: previewable(device, path, v),
			canRestore: restorable(device, path, v),
		};
	});
}

/**
 * Path of a restored copy beside `path`: `name (version du aaaa-mm-jj HHmm).ext`, " 2", " 3"… while `taken`
 * says it is in use. No ":" in the stamp (forbidden on Windows and Android).
 */
export function versionCopyPath(path: string, modified: string, taken: (path: string) => boolean): string {
	const d = new Date(Date.parse(modified));
	const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
	const [stem, ext] = splitNameExt(baseNameOf(path));
	const label = t("versions.copy-label", { date: stamp });
	for (let n = 1; ; n++) {
		const candidate = joinPath(parentOf(path), joinNameExt(`${stem} (${label}${n === 1 ? "" : ` ${n}`})`, ext));
		if (!taken(candidate)) return candidate;
	}
}
