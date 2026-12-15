/**
 * Path helpers of the sync engine (§1 "Identités", §2 "Casse"). Paths are
 * vault-relative, "/"-separated and NFC-normalized.
 */

import { joinNameExt, splitNameExt } from "../internxt/names";
import type { Platform } from "./types";

/** NFC normalization: the form every path is keyed by. */
export function nfc(path: string): string {
	return path.normalize("NFC");
}

/** Case-folded key `fold(NFC(path))`, used on case-insensitive devices (§2 "Casse"). */
export function fold(path: string): string {
	return nfc(path).toLowerCase();
}

/** Lookup key of a path on this device. */
export function pathKey(path: string, caseSensitive: boolean): string {
	return caseSensitive ? nfc(path) : fold(path);
}

/** "a/b/c.md" -> "a/b"; "c.md" -> "". */
export function parentOf(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash < 0 ? "" : path.slice(0, slash);
}

/** "a/b/c.md" -> "c.md". */
export function baseNameOf(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

/** Joins a folder path ("" = root) and a name. */
export function joinPath(dir: string, name: string): string {
	return dir === "" ? name : `${dir}/${name}`;
}

/** Strict ancestors, outermost first: "a/b/c.md" -> ["a", "a/b"]. */
export function ancestorsOf(path: string): string[] {
	const parts = path.split("/");
	const out: string[] = [];
	for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
	return out;
}

/** Notes eligible for the 3-way merge (§5); the extension is matched exactly, like Obsidian. */
export function isMarkdown(path: string): boolean {
	return path.endsWith(".md");
}

/** Characters a name cannot hold, per platform ("/" never reaches a segment). */
const FORBIDDEN_CHARS: Record<Platform, RegExp | null> = {
	windows: /[:*?"<>|]/,
	// FAT-like shared storage (Android FileUtils.isValidFatFilename).
	android: /[:*?"<>|]/,
	macos: /:/,
	ios: /:/,
	linux: null,
};

/* eslint-disable no-control-regex -- matching control characters is the point of this pattern. */
/**
 * Refused on every platform: "\" (a separator on Windows), C0/DEL/C1 controls
 * (NUL included), the bidi controls that make a name display as another
 * one (Trojan Source), and the invisible characters with no use in a name
 * (soft hyphen, zero-width space, word joiner and invisible operators,
 * deprecated format controls, BOM). ZWNJ, ZWJ and variation selectors stay
 * allowed: Persian, Indic and emoji names need them; the scope rules ignore
 * them instead (`scopeKey`, §8).
 */
const UNSAFE_CHARS =
	/[\\\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/;
/* eslint-enable no-control-regex -- end of the control-character pattern. */

/** Longest name, in UTF-8 bytes, that every target file system accepts. */
const MAX_NAME_BYTES = 255;
const utf8 = new TextEncoder();

/** Windows device names, reserved with any extension and case (`con.md`). */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/** Shape of a Windows 8.3 short name (`OBSIDI~1` is `.obsidian`): it may open another file or folder. */
// eslint-disable-next-line security/detect-unsafe-regex -- linear: the optional group starts with "." and its class excludes ".", so there is no ambiguous backtracking.
const WINDOWS_SHORT_NAME = /^[^.~]{1,6}~\d{1,6}(?:\.[^.]{1,3})?$/;

/**
 * Whether a name is refused on every platform: it could leave its folder
 * ("", ".", ".."), alias another path, or display as another name.
 */
function isUnsafeSegment(seg: string): boolean {
	return (
		seg === "" ||
		seg === "." ||
		seg === ".." ||
		UNSAFE_CHARS.test(seg) ||
		utf8.encode(seg).byteLength > MAX_NAME_BYTES
	);
}

/** Whether one name cannot be created as is on `platform`. */
function isForbiddenSegment(seg: string, platform: Platform): boolean {
	if (isUnsafeSegment(seg) || FORBIDDEN_CHARS[platform]?.test(seg) === true) return true;
	if (platform === "windows" && WINDOWS_SHORT_NAME.test(seg)) return true;
	// Windows and FAT strip a trailing dot or space: the name would change on disk.
	if ((platform === "windows" || platform === "android") && /[. ]$/.test(seg)) return true;
	return platform === "windows" && WINDOWS_RESERVED.test(seg);
}

/**
 * Whether a segment of `path` cannot be created on `platform` (§2 "Autres
 * cas"). Applies to names coming from the server: such a file is skipped and
 * reported, never renamed.
 */
export function hasForbiddenName(path: string, platform: Platform): boolean {
	return path.split("/").some((seg) => isForbiddenSegment(seg, platform));
}

// ---------------------------------------------------------------- temporaries

/** Prefix of remote temporaries `.obsidx-tmp-<opId>-<uuid8 | new>-<name>` (§1). */
const TEMP_PREFIX = ".obsidx-tmp-";

/**
 * opId format (§1 "Temporaires"): exactly OP_ID_LENGTH characters of
 * [0-9a-z], so temporaries decode by position and every name stays portable
 * and free of the `-` and `~` separators. The journal generates ids with it.
 */
export const OP_ID_LENGTH = 12;
const OP_ID = new RegExp(`^[0-9a-z]{${OP_ID_LENGTH}}$`);

/** Whether `id` is a well-formed opId. */
export function isOpId(id: string): boolean {
	return OP_ID.test(id);
}

/** Decoded remote temporary name. */
export interface TempName {
	opId: string;
	/** First 8 characters of the predecessor uuid, null for "new". */
	predecessor8: string | null;
	/** Name the temporary will take in its folder. */
	target: string;
}

/** Builds a remote temporary name (§1 "Temporaires"). */
export function tempName(opId: string, predecessorUuid: string | null, target: string): string {
	return `${TEMP_PREFIX}${opId}-${predecessorUuid === null ? "new" : predecessorUuid.slice(0, 8)}-${target}`;
}

/** Decodes a remote temporary name by position; null when `name` is not one. */
export function decodeTempName(name: string): TempName | null {
	if (!name.startsWith(TEMP_PREFIX)) return null;
	const rest = name.slice(TEMP_PREFIX.length);
	const opId = rest.slice(0, OP_ID_LENGTH);
	if (!isOpId(opId) || rest.charAt(OP_ID_LENGTH) !== "-") return null;
	const tail = rest.slice(OP_ID_LENGTH + 1);
	let predecessor8: string | null = null;
	let target: string;
	if (tail.startsWith("new-")) {
		target = tail.slice(4);
	} else {
		if (tail.charAt(8) !== "-") return null;
		predecessor8 = tail.slice(0, 8);
		target = tail.slice(9);
	}
	return target === "" ? null : { opId, predecessor8, target };
}

// ---------------------------------------------------------------- archive

/** Decoded archive name `nom~<e|d>~<opId>~<uuid8>~<sha8>.ext` (§1). */
export interface ArchiveName {
	reason: "e" | "d";
	opId: string;
	uuid8: string;
	sha8: string;
	/** Original name, extension included. */
	original: string;
}

/** Decodes an archive name; null when `name` is not one. */
export function parseArchiveName(name: string): ArchiveName | null {
	const [stem, ext] = splitNameExt(name);
	const m = /^(.+)~([ed])~([^~]+)~([^~]+)~([^~]+)$/.exec(stem);
	if (!m) return null;
	const [, original = "", reason, opId = "", uuid8 = "", sha8 = ""] = m;
	return { reason: reason === "e" ? "e" : "d", opId, uuid8, sha8, original: joinNameExt(original, ext) };
}

// ---------------------------------------------------------------- conflicts

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

/** "aaaa-mm-jj HHmm" in device local time. */
function conflictStamp(at: number): string {
	const d = new Date(at);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/**
 * Conflict name `nom (conflit <appareil> <aaaa-mm-jj HHmm>).ext` next to
 * `path` (§2 "Conflit"), with " 2", " 3"… when `taken` says it is in use.
 */
export function conflictPath(path: string, device: string, at: number, taken: (path: string) => boolean): string {
	const [stem, ext] = splitNameExt(baseNameOf(path));
	const dir = parentOf(path);
	for (let n = 1; ; n++) {
		const label = `conflit ${device} ${conflictStamp(at)}${n === 1 ? "" : ` ${n}`}`;
		const candidate = joinPath(dir, joinNameExt(`${stem} (${label})`, ext));
		if (!taken(candidate)) return candidate;
	}
}
