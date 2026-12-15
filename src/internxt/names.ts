/**
 * Drive stores a file name as (plainName, type). Ported from rclone-adapter
 * buckets/name.go so we split names exactly like the other Internxt clients.
 */

/** "a.tar.gz" -> ["a.tar", "gz"]; ".bashrc" -> [".bashrc", ""]; "a" -> ["a", ""]. */
export function splitNameExt(fileName: string): [plainName: string, type: string] {
	const dot = fileName.lastIndexOf(".");
	if (dot <= 0) return [fileName, ""];
	return [fileName.slice(0, dot), fileName.slice(dot + 1)];
}

/** Inverse of {@link splitNameExt}. */
export function joinNameExt(plainName: string, type: string | null): string {
	return type ? `${plainName}.${type}` : plainName;
}
