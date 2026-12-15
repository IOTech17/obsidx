// @ts-check
/**
 * ESLint flat config. Layers, from the most general to the most specific:
 *  1. every TS/JS file: ESLint + typescript-eslint strictTypeChecked/stylisticTypeChecked, import sorting;
 *  2. src/**: code shipped in main.js (desktop + mobile): architecture boundaries and security rules;
 *  3. src/plugin/**: the official Obsidian community-plugin rules (eslint-plugin-obsidianmd);
 *  4. test/**: Vitest rules;
 *  5. scripts/** and config files: Node CLI code.
 * Every rule tweak below carries its reason. Lint runs with --max-warnings 0, so warnings block too.
 */
import { builtinModules } from "node:module";

import js from "@eslint/js";
import eslintComments from "@eslint-community/eslint-plugin-eslint-comments";
import sdl from "@microsoft/eslint-plugin-sdl";
import vitest from "@vitest/eslint-plugin";
import { defineConfig, globalIgnores } from "eslint/config";
import noUnsanitized from "eslint-plugin-no-unsanitized";
import obsidianmd from "eslint-plugin-obsidianmd";
// Not exported from the package root; needed to extend (not replace) the preset's brand list.
import { DEFAULT_BRANDS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js";
import security from "eslint-plugin-security";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import globals from "globals";
import tseslint from "typescript-eslint";

const TS = "**/*.{ts,mts,cts}";
const JS = "**/*.{js,mjs,cjs}";

/** Bare Node built-in names; `node:*` is covered by a pattern below. */
const NODE_BUILTINS = builtinModules.filter((m) => !m.startsWith("_") && !m.startsWith("node:"));

/** `obsidian` only resolves inside the app: anything else importing it would break tests and scripts. */
const NO_OBSIDIAN = {
	name: "obsidian",
	message: "Only src/plugin/ may import 'obsidian'; keep the rest of the code testable under Node.",
};

/**
 * src/ runs on Obsidian mobile (no Node runtime) and must stay portable: no Node built-ins, no Buffer,
 * no axios (all HTTP goes through the injected HttpTransport).
 */
const SRC_RESTRICTED_IMPORTS = {
	paths: [
		...NODE_BUILTINS.map((name) => ({
			name,
			message: "src/ runs on Obsidian mobile: Node built-ins are unavailable.",
		})),
		{ name: "axios", message: "HTTP goes through the injected HttpTransport (requestUrl in the plugin)." },
	],
	patterns: [{ group: ["node:*"], message: "src/ runs on Obsidian mobile: Node built-ins are unavailable." }],
};

/** Node-only globals that do not exist on Obsidian mobile. */
const SRC_RESTRICTED_GLOBALS = ["Buffer", "process", "require", "module", "__dirname", "__filename", "global"].map(
	(name) => ({ name, message: "src/ runs on Obsidian mobile: Node globals are unavailable." }),
);

export default defineConfig([
	globalIgnores(["main.js", "coverage/", "node_modules/", "dist/"]),

	// 1. Every file.
	{
		files: [TS, JS],
		extends: [js.configs.recommended, tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
		languageOptions: {
			parserOptions: {
				// test/ and scripts/ have their own tsconfig.json (Node types); root config files fall back to
				// the default project.
				projectService: { allowDefaultProject: ["*.mjs", "vitest.config.ts"] },
				tsconfigRootDir: import.meta.dirname,
			},
		},
		plugins: { "simple-import-sort": simpleImportSort, "eslint-comments": eslintComments },
		linterOptions: { reportUnusedDisableDirectives: "error", reportUnusedInlineConfigs: "error" },
		rules: {
			"simple-import-sort/imports": "error",
			"simple-import-sort/exports": "error",
			// Every inline exception names its rule, says why, and is scoped as tightly as possible.
			"eslint-comments/require-description": "error",
			"eslint-comments/no-unlimited-disable": "error",
			"eslint-comments/disable-enable-pair": ["error", { allowWholeFile: false }],
			"eslint-comments/no-aggregating-enable": "error",
			"eslint-comments/no-duplicate-disable": "error",
			"no-restricted-imports": ["error", { paths: [NO_OBSIDIAN] }],
			// Conflicts with no-non-null-assertion (strict): its autofix turns `x as T` into `x!`. Both are
			// avoided in favour of real narrowing.
			"@typescript-eslint/non-nullable-type-assertion-style": "off",
			// Numbers stringify unambiguously; this is the typescript-eslint `recommended` default, which `strict`
			// tightens. Wrapping every size/count/status in String() inside messages adds noise without catching bugs.
			"@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
			eqeqeq: ["error", "always"],
			"no-console": "error",
		},
	},

	// 2. Shipped code: portability boundaries + security.
	{
		files: ["src/**/*.ts"],
		extends: [security.configs.recommended, sdl.configs.common, noUnsanitized.configs.recommended],
		languageOptions: { globals: { ...globals.browser } },
		rules: {
			"no-restricted-imports": [
				"error",
				{ ...SRC_RESTRICTED_IMPORTS, paths: [...SRC_RESTRICTED_IMPORTS.paths, NO_OBSIDIAN] },
			],
			"no-restricted-globals": ["error", ...SRC_RESTRICTED_GLOBALS],
			"@microsoft/sdl/no-insecure-random": "error",
			// Flags every `obj[variable]`, typed or not (13 hits, all reviewed): in strict TS the keys are literal
			// unions or array indices. The one real risk it targets, plain objects keyed by vault paths, was
			// fixed in the planner (Map + own-property lookups, covered by tests) and is not detectable by this
			// heuristic anyway. Keeping it would mean an inline disable on every typed index.
			"security/detect-object-injection": "off",
			// Rules from eslint-plugin-obsidianmd that matter for every byte of main.js, not just src/plugin:
			// lookbehind regexes crash older iOS WebKit, and Node modules do not exist on mobile.
			"obsidianmd/regex-lookbehind": "error",
			"obsidianmd/no-nodejs-modules": "error",
		},
		plugins: { obsidianmd },
	},

	// 3. Plugin glue: official Obsidian community-plugin rules, restricted to src/plugin.
	{
		files: ["src/plugin/**/*.ts"],
		extends: [obsidianmd.configs.recommended],
		rules: {
			// The obsidianmd preset swaps the core rule for the TS one (with its own axios/moment list); keep the
			// core rule on for the src/ boundaries, both rules apply.
			"no-restricted-imports": ["error", SRC_RESTRICTED_IMPORTS],
			// Merge the preset's globals list (app/fetch/localStorage) with the src/ portability list.
			"no-restricted-globals": [
				"error",
				...SRC_RESTRICTED_GLOBALS,
				{ name: "app", message: "Use the App reference provided by the plugin instance." },
				{ name: "fetch", message: "Use requestUrl (CORS-free, works on mobile) through the HttpTransport." },
				{ name: "localStorage", message: "Use App#saveLocalStorage / App#loadLocalStorage." },
			],
			// Same options as the preset, plus the product names, which keep their capital.
			"obsidianmd/ui/sentence-case": [
				"warn",
				{ enforceCamelCaseLower: true, brands: [...DEFAULT_BRANDS, "Internxt Drive Sync", "Internxt"] },
			],
			// The tab supports Obsidian 1.8 (minAppVersion), so display() is required. Declarative definitions
			// for 1.13+ settings search would re-implement the login form (password and 2FA held in memory
			// only), a UI change that must be tested inside Obsidian 1.13; out of scope for the QA pass.
			"obsidianmd/settings-tab/prefer-setting-definitions": "off",
		},
	},

	// 4. Tests.
	{
		files: ["test/**/*.ts"],
		extends: [vitest.configs.recommended],
		languageOptions: { globals: { ...globals.node } },
		rules: {
			// In a test, a wrong `!` fails the test with a TypeError, which is the desired outcome; narrowing
			// guards before every fixture access would only add noise. Still forbidden in src/ and scripts/.
			"@typescript-eslint/no-non-null-assertion": "off",
			// Test doubles implement Promise-returning interfaces (transports, sleep, scenarios); `async` keeps a
			// throw inside them a rejection, as in the real implementation, even without an await.
			"@typescript-eslint/require-await": "off",
			// Vitest's expect(value, message) labels the failing case (seed, path) inside property loops.
			"vitest/valid-expect": ["error", { maxArgs: 2 }],
		},
	},

	// 5. Node scripts and tool configs.
	{
		files: ["scripts/**/*.ts", "*.mjs", "*.config.ts"],
		languageOptions: { globals: { ...globals.node } },
		rules: {
			// CLI scripts report to the terminal.
			"no-console": "off",
		},
	},
	{
		// Plain JS tool configs: several imported ESLint plugins ship no types, so type-aware rules would only
		// report their `any`; the syntax rules above still apply.
		files: [JS],
		extends: [tseslint.configs.disableTypeChecked],
	},
]);
