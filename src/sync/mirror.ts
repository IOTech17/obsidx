/**
 * Mirror of the `base` store in `<vault>/.obsidx/base.json` (§1 "Miroir de la
 * base"): written atomically at the end of each cycle where the base changed,
 * tagged `{linkedVaultId, instanceId}`, never synced. On start, an empty
 * IndexedDB with matching tags is restored from it; a stale mirror is
 * harmless (a late row degrades to M,M or M,D*).
 *
 * Atomic write: `.obsidx/base.json.obsidx-tmp-<opId>` (complete), then the
 * old mirror (our own file) is removed and the temporary renamed. A crash
 * between the two leaves only the temporary, which {@link readMirror} reads.
 */

import type { BaseRow, FolderBaseRow, VaultFs } from "./types";

/** Path of the mirror. */
export const MIRROR_PATH = ".obsidx/base.json";
const MIRROR_DIR = ".obsidx";
const TEMP_PREFIX = "base.json.obsidx-tmp-";

/** Content of the mirror file. */
export interface Mirror {
	linkedVaultId: string;
	instanceId: string;
	base: Record<string, BaseRow>;
	/**
	 * Folder rows (store `folderBase`, §2 "Dossiers"), by store key. Absent in mirrors written before folders
	 * were synced: the restored device then runs the one-time folder migration.
	 */
	folderBase?: Record<string, FolderBaseRow>;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Serialized mirror of the base rows, keys sorted so equal bases give equal
 * text (cached stats left out, see {@link mirrorRow}). `Object.fromEntries` defines own keys, so a path like `__proto__`
 * stays an ordinary key.
 */
export function serializeMirror(
	tags: Pick<Mirror, "linkedVaultId" | "instanceId">,
	rows: readonly (readonly [string, BaseRow])[],
	folderRows: readonly (readonly [string, FolderBaseRow])[] = [],
): string {
	const byKey = <T>(list: readonly (readonly [string, T])[]): (readonly [string, T])[] =>
		[...list].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const base = Object.fromEntries(byKey(rows).map(([path, row]) => [path, mirrorRow(row)]));
	const folderBase = Object.fromEntries(byKey(folderRows).map(([k, { path, uuid }]) => [k, { path, uuid }]));
	return JSON.stringify({ linkedVaultId: tags.linkedVaultId, instanceId: tags.instanceId, base, folderBase });
}

/**
 * A base row as mirrored: without the cached local stat, and with
 * `verifyOnce`, so a restored row is rehashed once and a stat refresh alone
 * never rewrites the mirror (I3).
 */
function mirrorRow(row: BaseRow): BaseRow {
	const { uuid, folderUuid, fileId, size, rMtime, updatedAt, sha256 } = row;
	return { uuid, folderUuid, fileId, size, rMtime, updatedAt, sha256, verifyOnce: true };
}

/** Our own mirror temporaries left by a crash. */
async function leftovers(fs: VaultFs): Promise<string[]> {
	if (!(await fs.exists(MIRROR_DIR))) return [];
	const { files } = await fs.list(MIRROR_DIR);
	return files.filter((n) => n.startsWith(TEMP_PREFIX)).map((n) => `${MIRROR_DIR}/${n}`);
}

/** Writes `text` (from {@link serializeMirror}) as the new mirror. */
export async function writeMirror(fs: VaultFs, text: string, opId: string): Promise<void> {
	if (!(await fs.exists(MIRROR_DIR))) await fs.mkdir(MIRROR_DIR);
	for (const old of await leftovers(fs)) await fs.remove(old);
	const tmp = `${MIRROR_DIR}/${TEMP_PREFIX}${opId}`;
	await fs.writeNew(tmp, enc.encode(text));
	if (await fs.exists(MIRROR_PATH, true)) await fs.remove(MIRROR_PATH);
	await fs.rename(tmp, MIRROR_PATH);
}

function parse(text: string): Mirror | null {
	try {
		const v = JSON.parse(text) as Record<string, unknown> | null;
		if (typeof v !== "object" || v === null) return null;
		const { linkedVaultId, instanceId, base, folderBase } = v;
		if (typeof linkedVaultId !== "string" || typeof instanceId !== "string") return null;
		if (typeof base !== "object" || base === null) return null;
		const mirror: Mirror = { linkedVaultId, instanceId, base: base as Record<string, BaseRow> };
		if (typeof folderBase === "object" && folderBase !== null)
			mirror.folderBase = folderBase as Record<string, FolderBaseRow>;
		return mirror;
	} catch {
		return null;
	}
}

/**
 * The mirror and its exact text, or null when there is none or it does not
 * parse. Falls back to a complete temporary when a crash removed the mirror
 * before the final rename (its text is then reported as "", so the next
 * cycle rewrites the mirror).
 */
export async function readMirror(fs: VaultFs): Promise<{ mirror: Mirror; text: string } | null> {
	const candidates = (await fs.exists(MIRROR_PATH, true)) ? [MIRROR_PATH] : await leftovers(fs);
	for (const path of candidates) {
		const text = dec.decode(await fs.read(path));
		const mirror = parse(text);
		if (mirror) return { mirror, text: path === MIRROR_PATH ? text : "" };
	}
	return null;
}
