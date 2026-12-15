import { expect, it } from "vitest";

import {
	ancestorsOf,
	decodeTempName,
	fold,
	hasForbiddenName,
	isOpId,
	OP_ID_LENGTH,
	parseArchiveName,
	pathKey,
	tempName,
} from "../src/sync/paths";
import { CONFIG_SYNC_NONE, globToRegExp, isAlwaysExcluded, makeInScope } from "../src/sync/scope";

it("decodes temporary names by position", () => {
	const uuid = "0123abcd-0000-4000-8000-000000000000";
	expect(decodeTempName(tempName("op0123456789", uuid, "b-x.md"))).toEqual({
		opId: "op0123456789",
		predecessor8: "0123abcd",
		target: "b-x.md",
	});
	expect(decodeTempName(tempName("op0123456789", null, "b-x.md"))).toEqual({
		opId: "op0123456789",
		predecessor8: null,
		target: "b-x.md",
	});
	expect(decodeTempName(".obsidx-tmp-short-new-a.md")).toBeNull();
	expect(decodeTempName("a.md")).toBeNull();
	// The opId is OP_ID_LENGTH characters of [0-9a-z].
	expect(decodeTempName(".obsidx-tmp-OP0123456789-new-a.md")).toBeNull();
	expect(decodeTempName(".obsidx-tmp-op~123456789-new-a.md")).toBeNull();
});

it("defines the opId format in one place", () => {
	expect(OP_ID_LENGTH).toBe(12);
	expect(isOpId("0123456789az")).toBe(true);
	expect(isOpId("0123456789a")).toBe(false);
	expect(isOpId("0123456789aZ")).toBe(false);
	expect(isOpId("0123456789a-")).toBe(false);
});

it("parses archive names", () => {
	expect(parseArchiveName("x~e~op0123456789~0123abcd~deadbeef.md")).toEqual({
		reason: "e",
		opId: "op0123456789",
		uuid8: "0123abcd",
		sha8: "deadbeef",
		original: "x.md",
	});
	expect(parseArchiveName("README~d~op~u8~s8")?.original).toBe("README");
	expect(parseArchiveName("x.md")).toBeNull();
});

it("folds keys only on case-insensitive devices, after NFC", () => {
	expect(fold("É/A.md")).toBe("é/a.md");
	expect(pathKey("É.md", true)).toBe("É.md");
	expect(pathKey("A.md", false)).toBe("a.md");
	expect(ancestorsOf("a/b/c.md")).toEqual(["a", "a/b"]);
});

it("checks names against the device platform", () => {
	const all = ["windows", "android", "macos", "ios", "linux"] as const;
	const forbiddenOn = (path: string) => all.filter((p) => hasForbiddenName(path, p));
	expect(forbiddenOn("a/b.md")).toEqual([]);
	expect(forbiddenOn("a/b?.md")).toEqual(["windows", "android"]);
	expect(forbiddenOn('x/a"b.md')).toEqual(["windows", "android"]);
	expect(forbiddenOn("a\\b.md")).toEqual(all);
	expect(forbiddenOn("a:b.md")).toEqual(["windows", "android", "macos", "ios"]);
	expect(forbiddenOn("a\u0000b.md")).toEqual(all);
	expect(forbiddenOn("a\u0001b.md")).toEqual(all);
	expect(forbiddenOn("a\u007fb.md")).toEqual(all);
	expect(forbiddenOn("dir./a.md")).toEqual(["windows", "android"]);
	expect(forbiddenOn("a.md ")).toEqual(["windows", "android"]);
	for (const name of ["CON", "con.md", "Prn.txt", "aux", "NUL.tar.gz", "COM1.md", "lpt9", "COM¹.md", "x/con/a.md"]) {
		expect(forbiddenOn(name), name).toEqual(["windows"]);
	}
	for (const name of ["CONSOLE.md", "COM0.md", "COM10.md", "a.con", "nul-x.md"]) {
		expect(forbiddenOn(name), name).toEqual([]);
	}
	// 8.3 short names (OBSIDI~1 is .obsidian) only alias on Windows.
	for (const name of ["OBSIDI~1", "obsidi~1/plugins/x/main.js", "TRASH~1", "NOTE~12.MD"]) {
		expect(forbiddenOn(name), name).toEqual(["windows"]);
	}
	for (const name of ["a~1b", "longname~1", "x~y.md", "a~1.json"]) {
		expect(forbiddenOn(name), name).toEqual([]);
	}
});

it("refuses traversal, control, bidi and over-long names on every platform", () => {
	const all = ["windows", "android", "macos", "ios", "linux"] as const;
	const forbiddenOn = (path: string) => all.filter((p) => hasForbiddenName(path, p));
	for (const path of [
		"..",
		"../evil.md",
		"a/../../escaped.md",
		"./a.md",
		"a/./b.md",
		"/etc/cron.d",
		"a//b.md",
		"a/",
		"",
		"a\u0000b.md",
		"a\nb.md",
		"a\u0085b.md",
		"f\u202edm.exe.md",
		"a\u2066b.md",
		"a\u200fb.md",
		"a\u00adb.md",
		"a\u200bb.md",
		"a\u2060b.md",
		".obs\u206aidian/x.md",
		".obs\u206fidian/x.md",
		".tr\ufeffash/x.md",
		"..\\evil.md",
		`${"é".repeat(128)}.md`,
	]) {
		expect(forbiddenOn(path), JSON.stringify(path)).toEqual(all);
	}
	for (const path of [
		"...md",
		"a..b.md",
		".hidden.md",
		`${"a".repeat(252)}.md`,
		"日本語/ノート.md",
		"می\u200cخواهم.md",
		"\u{1f468}\u200d\u{1f469}.md",
		"\u2764\ufe0f.md",
	]) {
		expect(forbiddenOn(path), path).not.toContain("linux");
	}
});

it("applies the fixed and custom exclusions", () => {
	expect(isAlwaysExcluded(".obsidx/vault.json")).toBe(true);
	expect(isAlwaysExcluded("Sub/.obsidx/vault.json")).toBe(true);
	expect(isAlwaysExcluded("a/b/.OBSIDX/archive/x.md")).toBe(true);
	expect(isAlwaysExcluded("a/.obsidx.md")).toBe(false);
	expect(isAlwaysExcluded("note.md.obsidx-tmp-abc")).toBe(true);
	expect(isAlwaysExcluded(".obsidian/workspace-mobile.json")).toBe(true);
	expect(isAlwaysExcluded(".obsidian/app.json")).toBe(false);
	// Case variants are the same folder on a case-insensitive device: excluded on every device.
	for (const path of [".OBSIDX/vault.json", ".Obsidx", ".TRASH/x.md", "a/.DS_STORE", "thumbs.DB"]) {
		expect(isAlwaysExcluded(path), path).toBe(true);
	}
	expect(isAlwaysExcluded(".OBSIDIAN/Workspace.json")).toBe(true);
	expect(isAlwaysExcluded(".Obsidian/Plugins/OBSIDX/Data.json")).toBe(true);
	expect(globToRegExp("**/*.tmp").test("a/b/c.tmp")).toBe(true);
	expect(globToRegExp("**/*.tmp").test("c.tmp")).toBe(true);
	expect(globToRegExp("*.tmp").test("a/c.tmp")).toBe(false);
	const inScope = makeInScope({ configDir: ".obsidian", config: CONFIG_SYNC_NONE, exclude: ["Private", "*.log"] });
	expect(inScope("Private/a.md")).toBe(false);
	expect(inScope("x.log")).toBe(false);
	expect(inScope(".obsidian/app.json")).toBe(false);
	expect(inScope("notes/a.md")).toBe(true);
	// Custom globs compare like the fixed exclusions: case-folded on every device.
	expect(inScope("private/a.md")).toBe(false);
	expect(inScope("PRIVATE")).toBe(false);
	expect(inScope("X.LOG")).toBe(false);
	// Unicode case folding and default-ignorable code points (HFS+ aliases of .obsidx, .trash, the config folder).
	for (const path of [
		".obs\u200cidx/vault.json",
		".tr\u200dash/x.md",
		".obs\ufeffidian/plugins/x/main.js",
		".ob\u017fidian/app.json",
		".obs\u0131dian/app.json",
	]) {
		expect(inScope(path), JSON.stringify(path)).toBe(false);
	}
	expect(inScope("می\u200cخواهم.md")).toBe(true);
});

it("syncs the config folder by box, all unchecked by default", () => {
	const paths: Record<string, string[]> = {
		settings: [".obsidian/app.json", ".obsidian/core-plugins.json", ".obsidian/graph.json"],
		appearance: [".obsidian/appearance.json", ".obsidian/snippets/a.css", ".obsidian/snippets"],
		hotkeys: [".obsidian/hotkeys.json"],
		themes: [".obsidian/themes/Minimal/theme.css", ".obsidian/themes"],
		plugins: [
			".obsidian/community-plugins.json",
			".obsidian/plugins/dv/main.js",
			".obsidian/plugins/dv/manifest.json",
			".obsidian/plugins/dv/lib/x.json",
		],
		pluginData: [".obsidian/plugins/dv/data.json"],
	};
	const never = [
		".obsidian/workspace.json",
		".obsidian/workspace-mobile.json",
		".obsidian/plugins/obsidx/data.json",
		".obsidian/icons/a.svg",
		".obsidian/notes.txt",
	];
	const none = makeInScope({ configDir: ".obsidian", config: CONFIG_SYNC_NONE, exclude: [] });
	for (const p of [...Object.values(paths).flat(), ...never, ".obsidian", ".obsidian/plugins"])
		expect(none(p), p).toBe(false);
	for (const box of Object.keys(paths) as (keyof typeof CONFIG_SYNC_NONE)[]) {
		const inScope = makeInScope({
			configDir: ".obsidian",
			config: { ...CONFIG_SYNC_NONE, [box]: true },
			exclude: [],
		});
		for (const [other, list] of Object.entries(paths)) {
			for (const p of list) expect(inScope(p), `${box}: ${p}`).toBe(other === box);
		}
		for (const p of never) expect(inScope(p), `${box}: ${p}`).toBe(false);
		// Folders holding a checked box stay in scope.
		expect(inScope(".obsidian"), box).toBe(true);
		expect(inScope(".obsidian/plugins/dv"), box).toBe(box === "plugins" || box === "pluginData");
	}
	// Case variants of the config folder and its boxes are matched case-folded, on every device.
	const variants = [
		".OBSIDIAN/plugins/evil/main.js",
		".Obsidian/community-plugins.json",
		".OBSIDIAN/PLUGINS/evil/main.js",
		".obsidian/Community-Plugins.json",
	];
	for (const p of variants) expect(none(p), p).toBe(false);
	const settingsOnly = makeInScope({
		configDir: ".obsidian",
		config: { ...CONFIG_SYNC_NONE, settings: true },
		exclude: [],
	});
	for (const p of variants) expect(settingsOnly(p), p).toBe(false);
	expect(settingsOnly(".OBSIDIAN/App.json")).toBe(true);
	const pluginsOnly = makeInScope({
		configDir: ".obsidian",
		config: { ...CONFIG_SYNC_NONE, plugins: true },
		exclude: [],
	});
	expect(pluginsOnly(".obsidian/plugins/obsidx/DATA.JSON")).toBe(false);
	expect(pluginsOnly(".obsidian/plugins/dv/Data.json")).toBe(false);
	// A custom configDir is honoured, and the default one is then an ordinary folder.
	const custom = makeInScope({ configDir: ".config", config: { ...CONFIG_SYNC_NONE, settings: true }, exclude: [] });
	expect(custom(".config/app.json")).toBe(true);
	expect(custom(".config/workspace.json")).toBe(false);
	expect(custom(".config/hotkeys.json")).toBe(false);
});
