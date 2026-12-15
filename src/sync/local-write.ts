/**
 * Safe local writes (§2 "Écritures locales sûres"): 2a through the editor,
 * 2b set aside then verify, 2c recoverable trash; plus the case guard and
 * the conflict names they rely on. A local file is only replaced or trashed
 * while it still has the expected hash, and nothing is deleted unhashed.
 */
import { OpAborted } from "./errors";
import { baseNameOf, conflictPath, isOpId, joinPath, OP_ID_LENGTH, parentOf, pathKey } from "./paths";
import { DISPLACED_DIR, sha256Hex } from "./scan";
import { hashLocal } from "./stream";
import type { DeviceProfile, EditorHost, ExecSnapshot, LocalStat, VaultFs } from "./types";

/** Longest file name, in UTF-8 bytes, written under `.obsidx/displaced/` (common file system limit). */
const MAX_NAME_BYTES = 255;

const utf8Length = (s: string): number => new TextEncoder().encode(s).byteLength;

/** `/` and `%` escaped so a vault path fits in one file name. */
const escapePath = (p: string): string => p.replace(/%/g, "%25").replace(/\//g, "%2F");

/**
 * Where 2b sets `p` aside (§2 2b step 2): `.obsidx/displaced/<opId>-<p escaped>`,
 * so a leftover without its op is restored next to its original name (§4).
 * Falls back to the base name, then to `<opId>` alone, when the name is too long.
 */
export function displacedPath(opId: string, p: string): string {
	const names = [`${opId}-${escapePath(p)}`, `${opId}-${escapePath(baseNameOf(p))}`, opId];
	const name = names.find((n) => utf8Length(n) <= MAX_NAME_BYTES) ?? opId;
	return joinPath(DISPLACED_DIR, name);
}

/**
 * opId and original vault path of a set-aside file (see {@link displacedPath});
 * `path` is null when the name does not carry a usable one.
 */
export function parseDisplaced(d: string): { opId: string; path: string | null } {
	const name = baseNameOf(d);
	const opId = name.slice(0, OP_ID_LENGTH);
	if (!isOpId(opId) || name.charAt(OP_ID_LENGTH) !== "-") return { opId: isOpId(name) ? name : "", path: null };
	let path: string;
	try {
		path = decodeURIComponent(name.slice(OP_ID_LENGTH + 1));
	} catch {
		return { opId, path: null };
	}
	const segments = path.split("/");
	const safe = segments.every((seg) => seg !== "" && seg !== "." && seg !== "..");
	return { opId, path: safe ? path : null };
}

/** 2a: `vault.process` of an indexed note, which aborts unless its text is still `s0`. */
export function writeIndexed(
	host: EditorHost,
	p: string,
	s0: string,
	next: string,
	mtime: number,
): Promise<"written" | "aborted"> {
	return host.processNote(p, s0, next, mtime);
}

/**
 * 2b, step 1: our temporary `tmp` holding `bytes` (a leftover of an earlier
 * attempt is removed first). Checked by {@link placeTemp}.
 */
async function stageTemp(fs: VaultFs, tmp: string, bytes: Uint8Array, mtime: number): Promise<void> {
	if (await fs.exists(tmp, true)) await fs.remove(tmp);
	await fs.writeNew(tmp, bytes, mtime);
}

/**
 * 2b, steps 1 (check) to 4: the temporary `tmp` must hash to `sha`, else it is
 * removed and the write aborted; then `p` is set aside (when a version is
 * expected there), the temporary renamed onto `p` if `p` is still absent, and
 * the set-aside file removed when it has the expected hash, else restored
 * under `conflictName()` (the op's conflict name, §2 "Conflit"). Large files
 * are hashed in chunks (`hashLocal`), never read whole.
 */
export async function placeTemp(
	fs: VaultFs,
	device: DeviceProfile,
	p: string,
	tmp: string,
	sha: string,
	expectedSha: string | null,
	opId: string,
	conflictName: () => Promise<string>,
): Promise<{ status: "written" | "aborted"; stat?: LocalStat; displacedConflict?: string }> {
	const tmpStat = await fs.stat(tmp);
	if (tmpStat?.kind !== "file" || (await hashLocal(fs, device, tmp, tmpStat.size)) !== sha) {
		if (await fs.exists(tmp, true)) await fs.remove(tmp);
		return { status: "aborted" };
	}
	const displaced = displacedPath(opId, p);
	let setAside = false;
	if (expectedSha !== null) {
		if (!(await fs.exists(DISPLACED_DIR))) await fs.mkdir(DISPLACED_DIR);
		await fs.rename(p, displaced);
		setAside = true;
	}
	let status: "written" | "aborted" = "aborted";
	let stat: LocalStat | undefined;
	if (await fs.exists(p)) {
		await fs.remove(tmp);
	} else {
		await fs.rename(tmp, p);
		const after = await fs.stat(p);
		status = "written";
		if (after?.mtime === tmpStat.mtime && after.size === tmpStat.size) stat = after;
	}
	let displacedConflict: string | undefined;
	if (setAside) {
		if ((await stableHashOf(fs, device, displaced)) === expectedSha) await fs.remove(displaced);
		else {
			displacedConflict = await conflictName();
			await fs.rename(displaced, displacedConflict);
		}
	}
	return { status, ...(stat ? { stat } : {}), ...(displacedConflict ? { displacedConflict } : {}) };
}

/** 2b, steps 1–4 with the bytes in memory: {@link stageTemp} then {@link placeTemp}. */
export async function writeDisplaced(
	fs: VaultFs,
	device: DeviceProfile,
	p: string,
	bytes: Uint8Array,
	expectedSha: string | null,
	opId: string,
	mtime: number,
	conflictName: () => Promise<string>,
): Promise<{ status: "written" | "aborted"; stat?: LocalStat; displacedConflict?: string }> {
	const tmp = `${p}.obsidx-tmp-${opId}`;
	await stageTemp(fs, tmp, bytes, mtime);
	return placeTemp(fs, device, p, tmp, sha256Hex(bytes), expectedSha, opId, conflictName);
}

/** SHA-256 of a local file, null when it is not there (chunked for large files). */
async function hashOf(fs: VaultFs, device: DeviceProfile, path: string): Promise<string | null> {
	const st = await fs.stat(path);
	if (st?.kind !== "file") return null;
	return hashLocal(fs, device, path, st.size);
}

/** {@link hashOf}, null when the file changed while it was hashed in ranges (it is then kept, never removed). */
async function stableHashOf(fs: VaultFs, device: DeviceProfile, path: string): Promise<string | null> {
	try {
		return await hashOf(fs, device, path);
	} catch (e) {
		if (e instanceof OpAborted) return null;
		throw e;
	}
}

/** 2c: recoverable trash of `p`, only while it still has `expectedSha`. */
export async function trashLocal(
	host: EditorHost,
	fs: VaultFs,
	device: DeviceProfile,
	p: string,
	expectedSha: string,
): Promise<"trashed" | "aborted"> {
	await host.flushOpenViews(p);
	if (!(await fs.exists(p))) return "aborted";
	if ((await hashOf(fs, device, p)) !== expectedSha) return "aborted";
	if (host.isIndexed(p)) await host.trashFile(p);
	else await fs.trash(p);
	return "trashed";
}

/**
 * Case guard (§2 "Casse"): the exact on-disk name of `p` exists and, on a
 * case-insensitive device, no other kept path folds to the same key
 * (`hasCaseVariant`, only called there).
 */
export async function caseGuard(
	fs: VaultFs,
	p: string,
	caseSensitive: boolean,
	hasCaseVariant: () => boolean,
): Promise<boolean> {
	let files: string[];
	try {
		files = (await fs.list(parentOf(p))).files;
	} catch {
		return false;
	}
	if (!files.includes(baseNameOf(p))) return false;
	return caseSensitive || !hasCaseVariant();
}

/** A conflict name for `p` (§2 "Conflit") free on disk and in `base`, stamped `at`. */
export async function freeConflictName(
	fs: VaultFs,
	snapshot: ExecSnapshot,
	p: string,
	device: DeviceProfile,
	at: number,
): Promise<string> {
	const tried = new Set<string>();
	const cs = snapshot.meta.caseSensitive;
	for (;;) {
		const c = conflictPath(p, device.name, at, (x) => tried.has(pathKey(x, cs)) || snapshot.base.has(x));
		if (!(await fs.exists(c))) return c;
		tried.add(pathKey(c, cs));
	}
}
