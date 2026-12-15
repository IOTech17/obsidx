import { joinNameExt, splitNameExt } from "../../internxt/names";
import { baseNameOf, joinPath, parentOf } from "../../sync/paths";

/** Label added by `conflictPath` (src/sync/paths.ts): ` (conflit <device> <aaaa-mm-jj HHmm>[ n])`. */
const OPEN = " (conflit ";
const STAMP = /^.+ \d{4}-\d{2}-\d{2} \d{4}$/;
const STAMP_N = /^.+ \d{4}-\d{2}-\d{2} \d{4} \d+$/;

/**
 * Path of the note a conflict copy was made next to (§2 "Conflit"), for the side-by-side view, or null when `path`
 * does not end with a conflict label.
 */
export function conflictOriginal(path: string): string | null {
	const [stem, ext] = splitNameExt(baseNameOf(path));
	const at = stem.lastIndexOf(OPEN);
	if (at <= 0 || !stem.endsWith(")")) return null;
	const label = stem.slice(at + OPEN.length, -1);
	if (!STAMP.test(label) && !STAMP_N.test(label)) return null;
	return joinPath(parentOf(path), joinNameExt(stem.slice(0, at), ext));
}
