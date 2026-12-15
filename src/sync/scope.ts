/**
 * The single exclusion predicate applied to both sides (§8).
 */

import { fold } from "./paths";

/** Code points that a file system may ignore when comparing names (HFS+ ignores U+200C/D, U+206A-206F, U+FEFF). */
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/**
 * Comparison key of every scope rule (§8): `fold`, then Unicode case folding
 * (`ſ` is `s`, `ı` is `i` on a case-insensitive volume), then without
 * default-ignorable code points (`.obs<U+200C>idian` is `.obsidian` on HFS+).
 * A function of `fold(path)`, so every path of a planner slot gets the same answer.
 */
function scopeKey(path: string): string {
	return fold(path).toUpperCase().toLowerCase().replace(IGNORABLE, "");
}

/**
 * Paths never synced, whatever the settings (§8 "Toujours exclus"). Compared
 * with `scopeKey` on every device: `.OBSIDX/` is `.obsidx/` on a case-insensitive
 * one, so a remote case variant must not get past the exclusion.
 */
export function isAlwaysExcluded(path: string, configDir = ".obsidian"): boolean {
	const folded = scopeKey(path);
	const dir = scopeKey(configDir);
	const segments = folded.split("/");
	const first = segments[0];
	const name = segments[segments.length - 1] ?? "";
	if (first === ".trash") return true;
	// At any depth: another vault's marker folder below this root is never synced as files (§1).
	if (segments.includes(".obsidx")) return true;
	// Local `p.obsidx-tmp-<op>` and remote `.obsidx-tmp-…`: handed to the temporaries manager (§4).
	if (name.includes(".obsidx-tmp")) return true;
	if (name === ".ds_store" || name === "thumbs.db") return true;
	if (first === dir) {
		if (segments.length === 2 && /^workspace.*\.json$/.test(name)) return true;
		if (folded === `${dir}/plugins/obsidx/data.json`) return true;
	}
	return false;
}

/** Glob with `*` (within a segment), `**` (any depth) and `?`. */
export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "*" && glob.charAt(i + 1) === "*") {
			if (glob.charAt(i + 2) === "/") {
				re += "(?:.*/)?";
				i += 2;
			} else {
				re += ".*";
				i += 1;
			}
		} else if (c === "*") {
			re += "[^/]*";
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	// eslint-disable-next-line security/detect-non-literal-regexp -- built from the user's own exclude glob, every regex metacharacter escaped above.
	return new RegExp(`^${re}$`);
}

/**
 * Boxes of the config folder (§8), relative to `configDir`:
 *  - settings: other top-level `*.json` (app, core-plugins, core plugin options…);
 *  - appearance: `appearance.json` and `snippets/`;
 *  - hotkeys: `hotkeys.json`;
 *  - themes: `themes/`;
 *  - plugins: `community-plugins.json` and `plugins/<id>/` except `data.json`;
 *  - pluginData: `plugins/<id>/data.json`.
 * Anything else under `configDir` is never synced.
 */
type ConfigCategory = "settings" | "appearance" | "hotkeys" | "themes" | "plugins" | "pluginData";

export type ConfigSync = Readonly<Record<ConfigCategory, boolean>>;

/** Default: every box unchecked (§8). */
export const CONFIG_SYNC_NONE: ConfigSync = {
	settings: false,
	appearance: false,
	hotkeys: false,
	themes: false,
	plugins: false,
	pluginData: false,
};

/**
 * Boxes a path under `configDir` belongs to, from its segments below it. A
 * folder belongs to every box of its content, so it is in scope when one of them is.
 */
function configCategories(rel: readonly string[]): readonly ConfigCategory[] {
	const [first = "", second, third] = rel;
	if (rel.length === 0) return Object.keys(CONFIG_SYNC_NONE) as ConfigCategory[];
	if (first === "snippets") return ["appearance"];
	if (first === "themes") return ["themes"];
	if (first === "plugins") {
		if (second === undefined || third === undefined) return ["plugins", "pluginData"];
		return rel.length === 3 && third === "data.json" ? ["pluginData"] : ["plugins"];
	}
	if (rel.length > 1 || !first.endsWith(".json")) return [];
	if (first === "appearance.json") return ["appearance"];
	if (first === "hotkeys.json") return ["hotkeys"];
	if (first === "community-plugins.json") return ["plugins"];
	return ["settings"];
}

/** User settings that shape the scope (§8). */
export interface ScopeSettings {
	/** `app.vault.configDir`. */
	configDir: string;
	/** Synced boxes of the config folder; `workspace*.json` and our data.json stay excluded. */
	config: ConfigSync;
	/** Custom exclusions, compared with `scopeKey` like the fixed ones; a pattern matching a folder excludes its subtree. */
	exclude: readonly string[];
}

/** Builds `inScope(path)` for PlanInput (§8). */
export function makeInScope(settings: ScopeSettings): (path: string) => boolean {
	const patterns = settings.exclude.map((glob) => globToRegExp(scopeKey(glob)));
	const configDir = scopeKey(settings.configDir);
	return (path) => {
		if (isAlwaysExcluded(path, settings.configDir)) return false;
		// Every rule compares scopeKey(path): `.OBSIDIAN/plugins/x/main.js` is the config folder and
		// `private/a.md` matches the glob `Private` on a case-insensitive device, so a local file and its
		// base or remote row that differ only in case (§2 "Casse") get the same answer (I5).
		const folded = scopeKey(path).split("/");
		if (folded[0] === configDir && !configCategories(folded.slice(1)).some((c) => settings.config[c])) return false;
		for (let i = 1; i <= folded.length; i++) {
			const prefix = folded.slice(0, i).join("/");
			if (patterns.some((re) => re.test(prefix))) return false;
		}
		return true;
	};
}
