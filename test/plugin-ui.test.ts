/**
 * Plugin UI logic: i18n completeness (en/fr) and fallback, data.json defaults and migration, and the pure input
 * helpers of the link modal, settings tab and conflicts view.
 */
import { afterEach, describe, expect, it } from "vitest";

import { initI18n, LOCALES, type MessageKey, t } from "../src/plugin/i18n";
import { localSuspensionStore } from "../src/plugin/local-state";
import {
	clampDebounce,
	clampMaxFileSize,
	clampProofDelay,
	DEFAULT_SETTINGS,
	massDeleteLimits,
	migrateSettings,
	parseDeleteLimit,
	parseExcludes,
	scopeSettings,
} from "../src/plugin/settings";
import { AttentionNotice } from "../src/plugin/ui/attention";
import { conflictOriginal } from "../src/plugin/ui/conflict-name";
import { unitText } from "../src/plugin/ui/modals";
import { cleanDeviceName, defaultRootPath, formatRootPath, parseRootPath } from "../src/plugin/ui/root-path";
import { conflictPath } from "../src/sync/paths";
import { CONFIG_SYNC_NONE, makeInScope } from "../src/sync/scope";
import type { DeleteUnit } from "../src/sync/types";
import { App, Notice } from "./mocks/obsidian";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("i18n", () => {
	afterEach(() => {
		initI18n("en");
	});

	it("has the same keys in English and French", () => {
		expect(Object.keys(LOCALES.fr).sort()).toEqual(Object.keys(LOCALES.en).sort());
	});

	it("has non-empty French strings with the same placeholders as English", () => {
		for (const key of Object.keys(LOCALES.en) as MessageKey[]) {
			expect(LOCALES.fr[key].trim(), key).not.toBe("");
			expect(placeholders(LOCALES.fr[key]), key).toEqual(placeholders(LOCALES.en[key]));
		}
	});

	it("keeps French typography: a space before ? and : in the French strings that have them", () => {
		for (const [key, text] of Object.entries(LOCALES.fr)) {
			expect(/\S[?:!;](\s|$)/.test(text.replace(/https?:\S+/g, "")), key).toBe(false);
		}
	});

	it('has the suspension strings (§9 "Suspension") in both languages', () => {
		const keys: MessageKey[] = [
			"cmd.suspend",
			"cmd.resume",
			"status.suspended",
			"status.suspended-anomaly",
			"notice.suspended",
			"notice.resumed",
			"attention.anomaly",
			"resume.title",
			"resume.body",
			"resume.body-anomaly",
			"resume.confirm",
			"settings.suspend",
			"settings.suspend-desc",
			"settings.suspended-anomaly",
			"synclog.suspended",
			"synclog.resumed",
			"synclog.auto-suspended",
		];
		for (const k of keys) {
			expect(LOCALES.en[k], k).toBeTruthy();
			expect(LOCALES.fr[k], k).toBeTruthy();
		}
		expect(LOCALES.en["cmd.suspend"]).toBe("Suspend sync");
		expect(LOCALES.en["cmd.resume"]).toBe("Resume sync");
		expect(LOCALES.fr["cmd.suspend"]).toBe("Suspendre la synchro");
		expect(LOCALES.fr["cmd.resume"]).toBe("Reprendre la synchro");
		initI18n("fr");
		expect(t("synclog.auto-suspended", { detail: "files delta: status" })).toBe(
			"synchro en pause : réponse inattendue du serveur (files delta: status) ; à reprendre après vérification",
		);
	});

	it("picks French for any fr code and English otherwise", () => {
		initI18n("fr");
		expect(t("cmd.sync-now")).toBe("Synchroniser maintenant");
		initI18n("FR-ca");
		expect(t("cmd.recreate-marker")).toBe("Recréer le marqueur");
		initI18n("de");
		expect(t("cmd.sync-now")).toBe("Sync now");
		initI18n("");
		expect(t("cmd.sync-now")).toBe("Sync now");
	});

	it("substitutes variables as plain text and leaves unknown ones", () => {
		expect(t("status.syncing", { done: 3, total: 7 })).toBe("Internxt Drive Sync: syncing 3/7");
		expect(t("notice.merged", { path: "<b>{total}</b>.md" })).toBe(
			"Internxt Drive Sync: merged changes from another device into <b>{total}</b>.md.",
		);
		expect(t("status.syncing", { done: 1 })).toBe("Internxt Drive Sync: syncing 1/{total}");
		expect(t("status.syncing", { constructor: 1 })).toBe("Internxt Drive Sync: syncing {done}/{total}");
	});

	it("aggregates the merge notice of many notes, in English and French", () => {
		expect(t("notice.merged-many", { count: 3 })).toBe(
			"Internxt Drive Sync: 3 notes merged with changes from another device. See the sync log.",
		);
		initI18n("fr");
		expect(t("notice.merged-many", { count: 3 })).toBe(
			"Internxt Drive Sync : 3 notes fusionnées avec les modifications d'un autre appareil. Voir le journal de synchro.",
		);
		initI18n("en");
	});

	it("names the marker command exactly as the design doc does, in French", () => {
		initI18n("fr");
		expect(t("notice.stopped.marker")).toContain("« Recréer le marqueur »");
	});
});

describe("settings", () => {
	it("defaults: config all off, merge on, 30 s, no exclusion, no email, mass-delete guard off, 15 s proof delay", () => {
		expect(migrateSettings(null)).toEqual({
			email: "",
			config: CONFIG_SYNC_NONE,
			exclude: [],
			mergeMarkdown: true,
			debounceSec: 30,
			massDelete: { enabled: false, count: 20, percent: 5 },
			proofDelaySec: 15,
			maxFileSizeMiB: 1024,
		});
		expect(migrateSettings(undefined)).toEqual(DEFAULT_SETTINGS);
		expect(migrateSettings([1, 2])).toEqual(DEFAULT_SETTINGS);
		expect(Object.values(DEFAULT_SETTINGS.config).every((v) => !v)).toBe(true);
	});

	it("migrates 0.0.1 data ({email}) and keeps the email", () => {
		expect(migrateSettings({ email: " me@example.com " })).toEqual({
			...DEFAULT_SETTINGS,
			email: "me@example.com",
		});
	});

	it("drops unknown keys, so a stray secret never survives a save", () => {
		const s = migrateSettings({ email: "a@b.c", password: "hunter2", mnemonic: "x y z", token: "t" });
		expect(Object.keys(s).sort()).toEqual([
			"config",
			"debounceSec",
			"email",
			"exclude",
			"massDelete",
			"maxFileSizeMiB",
			"mergeMarkdown",
			"proofDelaySec",
		]);
		expect(JSON.stringify(s)).not.toMatch(/hunter2|mnemonic|"t"/);
	});

	it("keeps valid fields and resets only the wrong ones", () => {
		const s = migrateSettings({
			email: 42,
			config: { plugins: true, themes: "yes", bogus: true },
			exclude: ["Private", " ", 3, "Private", " tmp/** "],
			mergeMarkdown: false,
			debounceSec: "2",
			proofDelaySec: "1000",
			maxFileSizeMiB: "50",
		});
		expect(s).toEqual({
			email: "",
			config: { ...CONFIG_SYNC_NONE, plugins: true },
			exclude: ["Private", "tmp/**"],
			mergeMarkdown: false,
			debounceSec: 5,
			massDelete: { enabled: false, count: 20, percent: 5 },
			proofDelaySec: 600,
			maxFileSizeMiB: 100,
		});
		expect(
			migrateSettings({
				config: "all",
				exclude: "x",
				mergeMarkdown: 1,
				debounceSec: null,
				proofDelaySec: "x",
				maxFileSizeMiB: {},
			}),
		).toEqual(DEFAULT_SETTINGS);
	});

	it("proof delay: 15 s when data.json predates it or holds a malformed value, else clamped to [5, 600]", () => {
		expect(DEFAULT_SETTINGS.proofDelaySec).toBe(15);
		expect(migrateSettings({ email: "a@b.c", debounceSec: 30 }).proofDelaySec).toBe(15);
		for (const bad of [null, "", "abc", {}, [], true, Number.NaN, Infinity]) {
			expect(migrateSettings({ proofDelaySec: bad }).proofDelaySec, JSON.stringify(bad)).toBe(15);
		}
		expect(migrateSettings({ proofDelaySec: 60 }).proofDelaySec).toBe(60);
		expect(migrateSettings({ proofDelaySec: "45" }).proofDelaySec).toBe(45);
		expect(migrateSettings({ proofDelaySec: 1 }).proofDelaySec).toBe(5);
		expect(migrateSettings({ proofDelaySec: 3600 }).proofDelaySec).toBe(600);
	});

	it("clamps the proof delay to whole seconds in [5, 600]", () => {
		expect(clampProofDelay(0)).toBe(5);
		expect(clampProofDelay(4.4)).toBe(5);
		expect(clampProofDelay(5)).toBe(5);
		expect(clampProofDelay(15.4)).toBe(15);
		expect(clampProofDelay("60")).toBe(60);
		expect(clampProofDelay(600)).toBe(600);
		expect(clampProofDelay(601)).toBe(600);
		expect(clampProofDelay("")).toBeNull();
		expect(clampProofDelay("abc")).toBeNull();
		expect(clampProofDelay(Number.NaN)).toBeNull();
		expect(clampProofDelay(undefined)).toBeNull();
	});

	it("maximum file size: 1 GiB when data.json predates it or holds a malformed value, else whole MiB in [100, 4096]", () => {
		expect(DEFAULT_SETTINGS.maxFileSizeMiB).toBe(1024);
		expect(migrateSettings({ email: "a@b.c" }).maxFileSizeMiB).toBe(1024);
		for (const bad of [null, "", "abc", {}, [], true, Number.NaN, Infinity]) {
			expect(migrateSettings({ maxFileSizeMiB: bad }).maxFileSizeMiB, JSON.stringify(bad)).toBe(1024);
		}
		expect(migrateSettings({ maxFileSizeMiB: "2048" }).maxFileSizeMiB).toBe(2048);
		expect(clampMaxFileSize(0)).toBe(100);
		expect(clampMaxFileSize(99.4)).toBe(100);
		expect(clampMaxFileSize(150.6)).toBe(151);
		expect(clampMaxFileSize(4096)).toBe(4096);
		expect(clampMaxFileSize(10_000)).toBe(4096);
		expect(clampMaxFileSize("")).toBeNull();
		expect(clampMaxFileSize(undefined)).toBeNull();
	});

	it("mass-delete guard: off when data.json predates it, limits validated, blank limits allowed", () => {
		// A data.json written before the setting existed: the guard is off.
		expect(migrateSettings({ email: "a@b.c", mergeMarkdown: true }).massDelete).toEqual({
			enabled: false,
			count: 20,
			percent: 5,
		});
		expect(migrateSettings({ massDelete: { enabled: true, count: "150", percent: null } }).massDelete).toEqual({
			enabled: true,
			count: 150,
			percent: null,
		});
		expect(
			migrateSettings({ massDelete: { enabled: "yes", count: -3, percent: 250, extra: 1 } }).massDelete,
		).toEqual({ enabled: false, count: 1, percent: 100 });
		expect(migrateSettings({ massDelete: { enabled: true, count: "x", percent: {} } }).massDelete).toEqual({
			enabled: true,
			count: 20,
			percent: 5,
		});
		expect(parseDeleteLimit(" ", "count")).toBeNull();
		expect(parseDeleteLimit("12.6", "percent")).toBe(13);
		expect(parseDeleteLimit("abc", "count")).toBeUndefined();
		expect(massDeleteLimits(DEFAULT_SETTINGS)).toBeUndefined();
		expect(massDeleteLimits({ massDelete: { enabled: true, count: null, percent: 10 } })).toEqual({
			count: null,
			percent: 10,
		});
		// Both limits blank: the default count, never "no limit at all" while the guard is on.
		expect(massDeleteLimits({ massDelete: { enabled: true, count: null, percent: null } })).toEqual({
			count: 20,
			percent: null,
		});
	});

	it("never shares the default config object", () => {
		const s = migrateSettings(null);
		expect(s.config).not.toBe(CONFIG_SYNC_NONE);
	});

	it("clamps the debounce to 5..3600 s", () => {
		expect(clampDebounce(1)).toBe(5);
		expect(clampDebounce(30.4)).toBe(30);
		expect(clampDebounce("90")).toBe(90);
		expect(clampDebounce(99999)).toBe(3600);
		expect(clampDebounce("")).toBeNull();
		expect(clampDebounce("abc")).toBeNull();
		expect(clampDebounce(Number.NaN)).toBeNull();
		expect(clampDebounce(Infinity)).toBeNull();
		expect(clampDebounce(undefined)).toBeNull();
	});

	it("parses the exclusion textarea one glob per line", () => {
		expect(parseExcludes("a\r\n\n  b/** \na\n")).toEqual(["a", "b/**"]);
		expect(parseExcludes("")).toEqual([]);
	});

	it("builds the scope the engine uses", () => {
		const s = migrateSettings({ config: { hotkeys: true }, exclude: ["Private"] });
		const scope = scopeSettings(s, ".obsidian", false);
		expect(scope).toEqual({ configDir: ".obsidian", config: s.config, exclude: ["Private"] });
		const inScope = makeInScope(scope);
		expect(inScope(".obsidian/hotkeys.json")).toBe(true);
		expect(inScope(".obsidian/plugins/x/main.js")).toBe(false);
		expect(inScope("private/a.md")).toBe(false);
		expect(inScope("notes/a.md")).toBe(true);
	});

	it("never syncs plugin code from a data.json box alone: this device must have confirmed it", () => {
		const s = migrateSettings({ config: { plugins: true } });
		const without = makeInScope(scopeSettings(s, ".obsidian", false));
		expect(without(".obsidian/plugins/x/main.js")).toBe(false);
		expect(without(".obsidian/community-plugins.json")).toBe(false);
		const confirmed = makeInScope(scopeSettings(s, ".obsidian", true));
		expect(confirmed(".obsidian/plugins/x/main.js")).toBe(true);
		const off = makeInScope(scopeSettings(migrateSettings(null), ".obsidian", true));
		expect(off(".obsidian/plugins/x/main.js")).toBe(false);
	});
});

describe("link modal inputs", () => {
	it("defaults the remote root to /Obsidian/<vault name>", () => {
		expect(formatRootPath(defaultRootPath("My vault"))).toBe("/Obsidian/My vault");
	});

	it("parses typed roots", () => {
		expect(parseRootPath("/Obsidian/My vault")).toEqual(["Obsidian", "My vault"]);
		expect(parseRootPath("  Obsidian/My vault/ ")).toEqual(["Obsidian", "My vault"]);
		expect(parseRootPath("/Notes")).toEqual(["Notes"]);
		expect(parseRootPath("/Café")).toEqual(["Café"]);
	});

	it("rejects roots that cannot hold a vault", () => {
		for (const bad of [
			"",
			"/",
			"//",
			"/a//b",
			"/a/./b",
			"/a/../b",
			"/a\\b",
			"/a\u0007",
			"/ a",
			"/a /b",
			"/.obsidx",
		]) {
			expect(parseRootPath(bad), bad).toBeNull();
		}
		expect(parseRootPath(`/${"é".repeat(128)}`)).toBeNull();
		expect(parseRootPath(`/${"e".repeat(255)}`)).toEqual(["e".repeat(255)]);
	});

	it("accepts device names that fit a conflict file name everywhere", () => {
		expect(cleanDeviceName("  Pixel 8 ")).toBe("Pixel 8");
		expect(cleanDeviceName("Bureau-Linux")).toBe("Bureau-Linux");
		for (const bad of [
			"",
			"   ",
			"a/b",
			"a\\b",
			"a:b",
			"a*b",
			"a?b",
			'a"b',
			"a<b",
			"a>b",
			"a|b",
			"a\nb",
			"x".repeat(61),
		]) {
			expect(cleanDeviceName(bad), bad).toBeNull();
		}
	});
});

describe("conflicts view", () => {
	const at = new Date(2026, 9, 2, 9, 5).getTime();

	it("finds the note a conflict copy was made from", () => {
		const never = () => false;
		for (const path of ["a.md", "dir/sub/Note (draft).md", "x.tar.gz", "noext", ".bashrc"]) {
			expect(conflictOriginal(conflictPath(path, "Pixel 8", at, never)), path).toBe(path);
		}
		const taken = new Set([conflictPath("a.md", "pc", at, never)]);
		const second = conflictPath("a.md", "pc", at, (p) => taken.has(p));
		expect(second).toMatch(/ 2\)\.md$/);
		expect(conflictOriginal(second)).toBe("a.md");
	});

	it("unwraps one level for a conflict of a conflict copy", () => {
		const once = conflictPath("a.md", "pc", at, () => false);
		expect(conflictOriginal(conflictPath(once, "phone", at, () => false))).toBe(once);
	});

	it("ignores names without a full conflict label", () => {
		for (const path of [
			"a.md",
			"a (conflit).md",
			"a (conflit pc).md",
			"a (conflit pc 2026-10-02).md",
			" (conflit pc 2026-10-02 0905).md",
			"a (conflit pc 2026-10-02 0905) b.md",
		]) {
			expect(conflictOriginal(path), path).toBeNull();
		}
	});
});

describe("persistent alert (mobile)", () => {
	/** Notices the alert created from now on, and whether each is still shown. */
	function alert() {
		const from = Notice.all.length;
		const taps: string[] = [];
		const a = new AttentionNotice((s) => taps.push(s.state));
		const shown = () => Notice.all.slice(from).map((n) => [n.message, n.hidden] as const);
		return { a, taps, shown };
	}

	it("a login ends the session alert even when the next cycle ends offline: no stale alert on resume", () => {
		const { a, shown } = alert();
		a.set({ state: "auth" });
		expect(shown()).toEqual([[t("attention.auth"), false]]);
		a.set({ state: "syncing", done: 0, total: 0 });
		a.set({ state: "offline" });
		a.reshow();
		expect(shown()).toEqual([[t("attention.auth"), true]]);
		// Still expired: the alert comes back.
		a.set({ state: "auth" });
		expect(shown()).toHaveLength(2);
	});

	it("a pause stays through cycles, offline and errors, and ends with a restart (the pause is dropped)", () => {
		const { a, taps, shown } = alert();
		a.set({ state: "paused" });
		for (const s of [{ state: "syncing", done: 0, total: 0 }, { state: "offline" }, { state: "error" }] as const)
			a.set(s);
		a.set({ state: "paused" });
		expect(shown()).toEqual([[t("attention.paused"), false]]);
		a.set({ state: "starting" });
		a.set({ state: "offline" });
		a.reshow();
		expect(shown()).toEqual([[t("attention.paused"), true]]);
		expect(taps).toEqual([]);
	});

	it("an automatic pause alerts until resumed; a manual suspension never alerts", () => {
		const { a, shown } = alert();
		a.set({ state: "suspended", suspension: { reason: "manual" } });
		expect(shown()).toEqual([]);
		const auto = { state: "suspended", suspension: { reason: "anomaly", detail: "HTTP 400 move file" } } as const;
		a.set(auto);
		a.set(auto);
		const text = t("attention.anomaly", { detail: "HTTP 400 move file" });
		expect(shown()).toEqual([[text, false]]);
		a.set({ state: "starting" });
		a.reshow();
		expect(shown()).toEqual([[text, true]]);
	});
});

describe('suspension store (§9 "Suspension")', () => {
	it("keeps the reason and detail in local storage; anything unreadable is not a suspension", () => {
		const app = new App("v");
		const store = localSuspensionStore(app as never);
		expect(store.load()).toBeNull();
		store.save({ reason: "anomaly", detail: "files delta: status" });
		expect(app.loadLocalStorage("obsidx-suspended")).toEqual({ reason: "anomaly", detail: "files delta: status" });
		expect(store.load()).toEqual({ reason: "anomaly", detail: "files delta: status" });
		store.save({ reason: "manual" });
		expect(store.load()).toEqual({ reason: "manual" });
		store.save(null);
		expect(app.loadLocalStorage("obsidx-suspended")).toBeNull();
		for (const junk of ["manual", 1, true, { reason: "other" }, []]) {
			app.saveLocalStorage("obsidx-suspended", junk);
			expect(store.load(), JSON.stringify(junk)).toBeNull();
		}
		app.saveLocalStorage("obsidx-suspended", { reason: "anomaly", detail: 3 });
		expect(store.load()).toEqual({ reason: "anomaly", detail: "" });
	});

	it("keeps the full-listing request of an anomaly (v3.36); an unreadable one is still a request", () => {
		const app = new App("v");
		const store = localSuspensionStore(app as never);
		expect(store.loadFullListing()).toBeNull();
		store.saveFullListing(2);
		expect(app.loadLocalStorage("obsidx-full-listing")).toBe(2);
		expect(store.loadFullListing()).toBe(2);
		store.saveFullListing(null);
		expect(app.loadLocalStorage("obsidx-full-listing")).toBeNull();
		for (const junk of ["2", 1.5, true, {}]) {
			app.saveLocalStorage("obsidx-full-listing", junk);
			expect(store.loadFullListing(), JSON.stringify(junk)).toBe(0);
		}
	});
});

describe("mass delete confirmation lines", () => {
	const folder: DeleteUnit = { kind: "folder", path: "ITNotes", count: 150 };

	it("one loose file is singular; 'other' only when folders are listed too", () => {
		const one: DeleteUnit = { kind: "files", paths: ["a.md"] };
		const two: DeleteUnit = { kind: "files", paths: ["a.md", "b.md"] };
		expect(unitText(one, [one])).toBe("File: a.md");
		expect(unitText(one, [folder, one])).toBe("Other file: a.md");
		expect(unitText(two, [two])).toBe("2 files: a.md, b.md");
		expect(unitText(two, [folder, two])).toBe("2 other files: a.md, b.md");
		initI18n("fr");
		expect(unitText(one, [one])).toBe("Fichier : a.md");
		expect(unitText(two, [folder, two])).toBe("2 autres fichiers : a.md, b.md");
		initI18n("en");
	});
});
