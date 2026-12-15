import { describe, expect, it } from "vitest";

import { lcsWork, MAX_MERGE_WORK, mergeText, splitLines } from "../src/sync/merge";
import { Rng } from "./sim/rng";

const BOM = "\uFEFF";

/** "a", "b" -> "a\nb\n". */
function lines(...ls: string[]): string {
	return ls.map((l) => `${l}\n`).join("");
}

function clean(base: string, ours: string, theirs: string): string {
	const r = mergeText(base, ours, theirs);
	if (!r.clean) throw new Error("expected a clean merge");
	return r.text;
}

function overlaps(base: string, ours: string, theirs: string): boolean {
	return !mergeText(base, ours, theirs).clean;
}

describe("splitLines", () => {
	it("keeps each line's end-of-line", () => {
		expect(splitLines("a\nb\r\nc")).toEqual(["a\n", "b\r\n", "c"]);
		expect(splitLines("a\n")).toEqual(["a\n"]);
		expect(splitLines("\n\n")).toEqual(["\n", "\n"]);
	});

	it("gives no line for the empty text and one for a text without newline", () => {
		expect(splitLines("")).toEqual([]);
		expect(splitLines("x")).toEqual(["x"]);
	});

	it("keeps a lone CR inside its line", () => {
		expect(splitLines("a\rb\n")).toEqual(["a\rb\n"]);
	});

	it("does not split on Unicode line or paragraph separators", () => {
		expect(splitLines("a\u2028b\u2029c\n")).toEqual(["a\u2028b\u2029c\n"]);
	});

	it("matches split(/(?<=\\n)/) and joins back to the input, on random texts", () => {
		const rng = new Rng(7);
		const alphabet = ["a", "é", "\n", "\r", "\r\n", "😀", " "];
		for (let k = 0; k < 300; k++) {
			let text = "";
			const len = rng.int(30);
			for (let i = 0; i < len; i++) text += rng.pick(alphabet);
			const got = splitLines(text);
			expect(got.join("")).toBe(text);
			expect(got).toEqual(text === "" ? [] : text.split(/(?<=\n)/));
		}
	});
});

describe("mergeText: clean merges", () => {
	const base = lines("a", "b", "c", "d", "e");

	it("combines edits separated by an unchanged line", () => {
		expect(clean(base, lines("A", "b", "c", "d", "e"), lines("a", "b", "C", "d", "e"))).toBe(
			lines("A", "b", "C", "d", "e"),
		);
	});

	it("combines an insertion and a deletion", () => {
		expect(clean(base, lines("a", "new", "b", "c", "d", "e"), lines("a", "b", "c", "e"))).toBe(
			lines("a", "new", "b", "c", "e"),
		);
	});

	it("combines appends at the end with an edit at the start", () => {
		expect(clean(base, lines("A", "b", "c", "d", "e"), lines("a", "b", "c", "d", "e", "f", "g"))).toBe(
			lines("A", "b", "c", "d", "e", "f", "g"),
		);
	});

	it("returns the changed side when the other is the base", () => {
		const ours = lines("x", "b", "y");
		expect(clean(base, ours, base)).toBe(ours);
		expect(clean(base, base, ours)).toBe(ours);
	});

	it("returns the base when nobody changed it", () => {
		expect(clean(base, base, base)).toBe(base);
	});

	it("treats identical edits on both sides as clean (false conflict)", () => {
		const both = lines("a", "B", "c", "d", "e", "f");
		expect(clean(base, both, both)).toBe(both);
	});

	it("treats an identical edit plus a separate one-sided edit as clean", () => {
		expect(clean(base, lines("a", "B", "c", "d", "E"), lines("a", "B", "c", "d", "e"))).toBe(
			lines("a", "B", "c", "d", "E"),
		);
	});

	it("handles whole-file deletion on one side when the other side is unchanged", () => {
		expect(clean(base, "", base)).toBe("");
	});

	it("keeps the common start and end of a long note around the merged middle", () => {
		const head = Array.from({ length: 50 }, (_, i) => `head ${i}`);
		const tail = Array.from({ length: 50 }, (_, i) => `tail ${i}`);
		const b = lines(...head, "m1", "m2", "m3", ...tail);
		const o = lines(...head, "M1", "m2", "m3", ...tail);
		const t = lines(...head, "m1", "m2", "M3", ...tail);
		expect(clean(b, o, t)).toBe(lines(...head, "M1", "m2", "M3", ...tail));
	});

	it("merges a deletion of the common middle on one side", () => {
		expect(clean(lines("a", "x", "y", "z", "b"), lines("a", "b"), lines("a", "x", "y", "z", "b"))).toBe(
			lines("a", "b"),
		);
	});
});

describe("mergeText: overlaps", () => {
	const base = lines("a", "b", "c");

	it("refuses the same line changed differently", () => {
		expect(overlaps(base, lines("a", "B1", "c"), lines("a", "B2", "c"))).toBe(true);
	});

	it("refuses changes on adjacent lines", () => {
		expect(overlaps(base, lines("A", "b", "c"), lines("a", "B", "c"))).toBe(true);
	});

	it("refuses a deletion against a modification of the same line", () => {
		expect(overlaps(base, lines("a", "c"), lines("a", "B", "c"))).toBe(true);
	});

	it("refuses different insertions at the same place", () => {
		expect(overlaps(base, lines("a", "b", "c", "x"), lines("a", "b", "c", "y"))).toBe(true);
	});

	it("refuses a whole-file deletion against an edit", () => {
		expect(overlaps(base, "", lines("a", "B", "c"))).toBe(true);
	});

	it("is symmetric", () => {
		expect(overlaps(base, lines("a", "B2", "c"), lines("a", "B1", "c"))).toBe(true);
		expect(overlaps(base, lines("a", "B", "c"), lines("A", "b", "c"))).toBe(true);
	});
});

describe("mergeText: end-of-line and BOM", () => {
	it("keeps CRLF line endings byte for byte", () => {
		expect(clean("a\r\nb\r\nc\r\n", "A\r\nb\r\nc\r\n", "a\r\nb\r\nC\r\n")).toBe("A\r\nb\r\nC\r\n");
	});

	it("keeps mixed line endings as they are", () => {
		expect(clean("a\r\nb\nc\r\nd\n", "A\r\nb\nc\r\nd\n", "a\r\nb\nc\r\nD\n")).toBe("A\r\nb\nc\r\nD\n");
	});

	it("refuses a whole-file CRLF conversion against any edit", () => {
		expect(overlaps("a\nb\nc\n", "a\r\nb\r\nc\r\n", "a\nb\nC\n")).toBe(true);
	});

	it("takes a one-sided CRLF conversion when the other side is the base", () => {
		expect(clean("a\nb\n", "a\r\nb\r\n", "a\nb\n")).toBe("a\r\nb\r\n");
	});

	it("merges a final newline added on one side with a distant edit", () => {
		expect(clean("a\nb\nc", "A\nb\nc", "a\nb\nc\n")).toBe("A\nb\nc\n");
	});

	it("merges a final newline removed on one side with a distant edit", () => {
		expect(clean("a\nb\nc\n", "a\nb\nc", "A\nb\nc\n")).toBe("A\nb\nc");
	});

	it("refuses a final newline added on one side against an edit of the last line", () => {
		expect(overlaps("a\nb\nc", "a\nb\nc\n", "a\nb\nC")).toBe(true);
	});

	it("refuses a final newline added next to an edit of the line before", () => {
		expect(overlaps("a\nb", "a\nb\n", "A\nb")).toBe(true);
	});

	it("merges the same final newline added on both sides", () => {
		expect(clean("a\nb\nc", "A\nb\nc\n", "a\nb\nc\n")).toBe("A\nb\nc\n");
	});

	it("keeps a BOM untouched by both sides", () => {
		expect(clean(`${BOM}a\nb\nc\n`, `${BOM}A\nb\nc\n`, `${BOM}a\nb\nC\n`)).toBe(`${BOM}A\nb\nC\n`);
	});

	it("merges a BOM removed on one side with a distant edit", () => {
		expect(clean(`${BOM}a\nb\nc\n`, "a\nb\nc\n", `${BOM}a\nb\nC\n`)).toBe("a\nb\nC\n");
	});

	it("refuses a BOM added on one side against an edit of the first line", () => {
		expect(overlaps("a\nb\nc\n", `${BOM}a\nb\nc\n`, "A\nb\nc\n")).toBe(true);
	});

	it("merges the same BOM added on both sides", () => {
		expect(clean("a\nb\nc\n", `${BOM}a\nb\nc\n`, `${BOM}a\nb\nC\n`)).toBe(`${BOM}a\nb\nC\n`);
	});
});

describe("mergeText: Unicode", () => {
	it("merges non-ASCII lines (accents, emoji, CJK, RTL)", () => {
		const base = lines("Été", "😀 joie", "漢字", "مرحبا", "fin");
		const ours = lines("Été 2026", "😀 joie", "漢字", "مرحبا", "fin");
		const theirs = lines("Été", "😀 joie", "漢字", "مرحبا بك", "fin");
		expect(clean(base, ours, theirs)).toBe(lines("Été 2026", "😀 joie", "漢字", "مرحبا بك", "fin"));
	});

	it("does not normalize: NFC and NFD spellings are different lines", () => {
		const nfc = "café".normalize("NFC");
		const nfd = "café".normalize("NFD");
		expect(overlaps(lines("x", nfc, "y"), lines("x", nfd, "y"), lines("x", "cafe", "y"))).toBe(true);
		expect(clean(lines("a", nfc, "b", "c"), lines("a", nfd, "b", "c"), lines("a", nfc, "b", "C"))).toBe(
			lines("a", nfd, "b", "C"),
		);
	});

	it("does not treat U+2028 as a line break", () => {
		expect(overlaps("a\u2028b\nc\n", "A\u2028b\nc\n", "a\u2028B\nc\n")).toBe(true);
	});

	it("handles lines whose text collides with Object.prototype names", () => {
		const base = lines("__proto__", "constructor", "toString", "x");
		expect(
			clean(base, lines("__proto__", "constructor", "toString", "X"), lines("P", "constructor", "toString", "x")),
		).toBe(lines("P", "constructor", "toString", "X"));
	});
});

describe("mergeText: empty base", () => {
	it("takes the only side that added text", () => {
		expect(clean("", lines("x"), "")).toBe(lines("x"));
		expect(clean("", "", lines("y"))).toBe(lines("y"));
	});

	it("merges identical text added on both sides", () => {
		expect(clean("", lines("x", "y"), lines("x", "y"))).toBe(lines("x", "y"));
	});

	it("refuses different text added on both sides", () => {
		expect(overlaps("", lines("x"), lines("y"))).toBe(true);
	});

	it("returns the empty text when all three are empty", () => {
		expect(clean("", "", "")).toBe("");
	});
});

describe("mergeText: work budget", () => {
	it("estimates the LCS work from equal-line pairs", () => {
		expect(lcsWork([], [])).toBe(0);
		expect(lcsWork(["a\n", "b\n"], ["c\n"])).toBe(3);
		// pairs: "a" 1, "\n" 2 x 2 = 4 -> 5 pairs x min(3, 3) + 6.
		expect(lcsWork(["a\n", "\n", "\n"], ["\n", "a\n", "\n"])).toBe(21);
	});

	it("refuses quickly a merge whose diff would be too slow, even when it would be clean", () => {
		const n = 3000;
		const base = Array.from({ length: n }, () => "- [ ] todo\n");
		const ours = [...base];
		ours[1] = "first\n";
		const theirs = [...base];
		theirs[n - 2] = "last\n";
		expect(lcsWork(base, ours) + lcsWork(base, theirs)).toBeGreaterThan(MAX_MERGE_WORK);
		const start = performance.now();
		expect(mergeText(base.join(""), ours.join(""), theirs.join("")).clean).toBe(false);
		expect(performance.now() - start).toBeLessThan(500);
	});

	it("merges a large note quickly when the edits are close together", () => {
		const n = 30_000;
		const base = Array.from({ length: n }, (_, i) => (i % 3 === 0 ? "\n" : `paragraph ${i} text\n`));
		const ours = [...base];
		ours[15_001] = "ours\n";
		const theirs = [...base];
		theirs[15_040] = "theirs\n";
		const expected = [...base];
		expected[15_001] = "ours\n";
		expected[15_040] = "theirs\n";
		const start = performance.now();
		expect(clean(base.join(""), ours.join(""), theirs.join(""))).toBe(expected.join(""));
		expect(performance.now() - start).toBeLessThan(1000);
	});

	it("merges a medium note edited at both ends within the budget", () => {
		const n = 1000;
		const base = Array.from({ length: n }, (_, i) => (i % 3 === 0 ? "\n" : `paragraph ${i}\n`));
		const ours = [...base];
		ours[1] = "ours\n";
		const theirs = [...base];
		theirs[n - 2] = "theirs\n";
		expect(lcsWork(base, ours) + lcsWork(base, theirs)).toBeLessThan(MAX_MERGE_WORK);
		const expected = [...base];
		expected[1] = "ours\n";
		expected[n - 2] = "theirs\n";
		expect(clean(base.join(""), ours.join(""), theirs.join(""))).toBe(expected.join(""));
	});
});

describe("mergeText: randomized", () => {
	type Edit = "keep" | "replace" | "delete" | "insert";
	const EDITS: readonly Edit[] = ["keep", "replace", "delete", "insert"];

	/** Applies `edits` (by base index) to `base`; `tag` makes new lines unique. */
	function apply(base: string[], edits: Map<number, Edit>, tag: string): string[] {
		const out: string[] = [];
		base.forEach((line, i) => {
			const e = edits.get(i) ?? "keep";
			if (e === "insert") out.push(`${tag} ins ${i}\n`, line);
			else if (e === "replace") out.push(`${tag} ${i}\n`);
			else if (e === "keep") out.push(line);
		});
		return out;
	}

	/** Random edits on base indices congruent to `offset` mod 4, so each side's edits are separated. */
	function randomEdits(rng: Rng, n: number, offset: number): Map<number, Edit> {
		const edits = new Map<number, Edit>();
		for (let i = offset; i < n; i += 4) edits.set(i, rng.pick(EDITS));
		return edits;
	}

	function randomBase(rng: Rng): string[] {
		const n = 4 * rng.between(1, 20);
		const eol = rng.pick(["\n", "\r\n"]);
		const base = Array.from({ length: n }, (_, i) => `line ${i}${eol}`);
		// Sometimes no final newline: the last line (index ≡ 3 mod 4) is never edited.
		if (rng.chance(0.5)) base[n - 1] = `line ${n - 1}`;
		return base;
	}

	it("merges edits separated by an unchanged line, in both argument orders", () => {
		for (let seed = 1; seed <= 200; seed++) {
			const rng = new Rng(seed);
			const base = randomBase(rng);
			const ours = randomEdits(rng, base.length, 0);
			const theirs = randomEdits(rng, base.length, 2);
			const expected = apply(base, new Map([...ours, ...theirs]), "x").join("");
			const o = apply(base, ours, "x").join("");
			const t = apply(base, theirs, "x").join("");
			expect(clean(base.join(""), o, t), `seed ${seed}`).toBe(expected);
			expect(clean(base.join(""), t, o), `seed ${seed}`).toBe(expected);
		}
	});

	it("satisfies merge(b, x, b) = merge(b, b, x) = merge(b, x, x) = x", () => {
		for (let seed = 1; seed <= 200; seed++) {
			const rng = new Rng(seed);
			const base = randomBase(rng);
			const b = base.join("");
			const x = apply(base, randomEdits(rng, base.length, rng.int(4)), "x").join("");
			expect(clean(b, x, b), `seed ${seed}`).toBe(x);
			expect(clean(b, b, x), `seed ${seed}`).toBe(x);
			expect(clean(b, x, x), `seed ${seed}`).toBe(x);
		}
	});

	it("never loses a side's edit: a clean result contains every line either side added", () => {
		const lost: string[] = [];
		let cleanCount = 0;
		for (let seed = 1; seed <= 200; seed++) {
			const rng = new Rng(seed);
			const base = randomBase(rng);
			// Unconstrained edits on both sides: overlaps are allowed here.
			const o = apply(base, randomEdits(rng, base.length, rng.int(4)), "o");
			const t = apply(base, randomEdits(rng, base.length, rng.int(4)), "t");
			const r = mergeText(base.join(""), o.join(""), t.join(""));
			if (!r.clean) continue;
			cleanCount++;
			const merged = new Set(splitLines(r.text));
			const added = [...o, ...t].filter((line) => !base.includes(line));
			lost.push(...added.filter((line) => !merged.has(line)).map((line) => `seed ${seed}: ${line}`));
		}
		expect(lost).toEqual([]);
		// Both outcomes are exercised.
		expect(cleanCount).toBeGreaterThan(20);
		expect(cleanCount).toBeLessThan(200);
	});
});
