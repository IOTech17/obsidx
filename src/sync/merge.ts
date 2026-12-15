/**
 * Line-based 3-way merge of notes (§5 "Fusion propre"). Pure: no I/O, no clock.
 *
 * Lines keep their end-of-line characters, so CRLF, a missing final newline and
 * a leading BOM are carried through byte for byte: a side that changes them
 * changes that line, like any other edit. The merge is only ever "clean" or
 * "not clean"; the caller turns "not clean" into a classic conflict copy (§5).
 */

import { diff3Merge } from "node-diff3";

/** Outcome of {@link mergeText}: the merged text, or no automatic merge. */
export type MergeOutcome = { clean: true; text: string } | { clean: false };

/**
 * Work budget of one merge, in units of {@link lcsWork}. node-diff3's LCS
 * rescans its candidate list for every pair of equal lines, so lines repeated
 * many times (blank lines in a note) make it cubic: a 5 000-line note with a
 * blank line every third line, edited at both ends, took 12 s on a desktop.
 * Measured there at 0.15 to 0.6 ns per unit, so this budget is at most about
 * 0.6 s (a few seconds on a phone); past it the merge is refused, which is
 * safe (conflict copy, §5).
 */
export const MAX_MERGE_WORK = 1e9;

/**
 * Splits `text` into lines that each keep their trailing "\n" (and so a "\r"
 * before it). The last line has no "\n" when the text does not end with one.
 * The empty text has no lines. Equivalent to `text.split(/(?<=\n)/)` without a
 * lookbehind, which older iOS WebViews reject at parse time.
 */
export function splitLines(text: string): string[] {
	const lines: string[] = [];
	let start = 0;
	while (start < text.length) {
		const nl = text.indexOf("\n", start);
		const end = nl < 0 ? text.length : nl + 1;
		lines.push(text.slice(start, end));
		start = end;
	}
	return lines;
}

/** Number of leading lines equal in all three versions. */
function commonPrefix(base: string[], ours: string[], theirs: string[]): number {
	const max = Math.min(base.length, ours.length, theirs.length);
	let n = 0;
	while (n < max && base[n] === ours[n] && base[n] === theirs[n]) n++;
	return n;
}

/** Number of trailing lines equal in all three versions, not overlapping the first `prefix` lines. */
function commonSuffix(base: string[], ours: string[], theirs: string[], prefix: number): number {
	const max = Math.min(base.length, ours.length, theirs.length) - prefix;
	let n = 0;
	const at = (lines: string[]): string | undefined => lines[lines.length - 1 - n];
	while (n < max && at(base) === at(ours) && at(base) === at(theirs)) n++;
	return n;
}

/**
 * Upper estimate of node-diff3's LCS work between `base` and `side`: the
 * number of pairs of equal lines, each of which may rescan up to the shorter
 * length, plus the linear passes.
 */
export function lcsWork(base: readonly string[], side: readonly string[]): number {
	const counts = new Map<string, number>();
	for (const line of base) counts.set(line, (counts.get(line) ?? 0) + 1);
	let pairs = 0;
	for (const line of side) pairs += counts.get(line) ?? 0;
	return pairs * Math.min(base.length, side.length) + base.length + side.length;
}

/** diff3 of line arrays; the merged lines, or null on an overlap. */
function mergeLines(base: string[], ours: string[], theirs: string[]): string[] | null {
	const out: string[] = [];
	// A region is either `ok` or a `conflict`; with false conflicts excluded, a conflict is a real overlap.
	for (const region of diff3Merge(ours, base, theirs, { excludeFalseConflicts: true })) {
		if (region.ok === undefined) return null;
		for (const line of region.ok) out.push(line);
	}
	return out;
}

/**
 * 3-way merge of `ours` and `theirs`, both derived from `base`. Clean iff no
 * region was changed differently by both sides (adjacent changes count as
 * overlapping); a region changed identically by both is not a conflict. Lines
 * common to the start and end of all three versions are set aside first: they
 * cannot conflict, and it keeps the diff small. Not clean as well when the
 * rest exceeds {@link MAX_MERGE_WORK}.
 */
export function mergeText(base: string, ours: string, theirs: string): MergeOutcome {
	const b = splitLines(base);
	const o = splitLines(ours);
	const t = splitLines(theirs);
	const pre = commonPrefix(b, o, t);
	const suf = commonSuffix(b, o, t, pre);
	const middle = (lines: string[]): string[] => lines.slice(pre, lines.length - suf);
	const [mb, mo, mt] = [middle(b), middle(o), middle(t)];
	if (lcsWork(mb, mo) + lcsWork(mb, mt) > MAX_MERGE_WORK) return { clean: false };
	const merged = mergeLines(mb, mo, mt);
	if (merged === null) return { clean: false };
	return { clean: true, text: [...b.slice(0, pre), ...merged, ...b.slice(b.length - suf)].join("") };
}
