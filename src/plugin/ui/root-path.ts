/** Remote root of a vault as typed in the link modal, `/Obsidian/<vault name>` by default (§1). */

const MAX_NAME_BYTES = 255;
// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Default remote root of a vault. */
export function defaultRootPath(vaultName: string): string[] {
	return ["Obsidian", vaultName];
}

/** `/a/b` for display. */
export function formatRootPath(path: readonly string[]): string {
	return `/${path.join("/")}`;
}

/**
 * Folder segments of a typed path (`/Obsidian/My vault`, `Obsidian/My vault/`), or null when it is not a usable
 * root: the account root itself, an empty, `.` or `..` segment, a `\`, a control character, a name over 255 bytes,
 * or the reserved `.obsidx` folder.
 */
export function parseRootPath(input: string): string[] | null {
	const segments = input
		.trim()
		.split("/")
		.filter((s, i, all) => s !== "" || (i !== 0 && i !== all.length - 1));
	if (segments.length === 0) return null;
	const enc = new TextEncoder();
	for (const s of segments) {
		if (s.trim() === "" || s !== s.trim() || s === "." || s === "..") return null;
		if (s.includes("\\") || CONTROL.test(s) || enc.encode(s).length > MAX_NAME_BYTES) return null;
		if (s.toLowerCase() === ".obsidx") return null;
	}
	return segments.map((s) => s.normalize("NFC"));
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects.
const DEVICE_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f/\\:*?"<>|]/;
const MAX_DEVICE_BYTES = 60;

/**
 * Trimmed device name, or null when it cannot appear in a conflict file name on every platform (§2 "Conflit"):
 * empty, over 60 UTF-8 bytes, or with a character Windows or a path forbids.
 */
export function cleanDeviceName(input: string): string | null {
	const name = input.trim().normalize("NFC");
	if (name === "" || new TextEncoder().encode(name).length > MAX_DEVICE_BYTES || DEVICE_FORBIDDEN.test(name))
		return null;
	return name;
}
