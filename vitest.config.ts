import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		// The `obsidian` package ships types only: tests run src/plugin against this runtime stand-in.
		alias: {
			obsidian: fileURLToPath(new URL("test/mocks/obsidian.ts", import.meta.url)),
			// Native SHA-2 in tests: noble's JS loop is ~10x slower under coverage (see the mock).
			"@noble/hashes/sha2.js": fileURLToPath(new URL("test/mocks/noble-sha2.ts", import.meta.url)),
		},
	},
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			exclude: [
				// Obsidian UI (DOM rendering) and the on-device probe: need the real app. Checked by typecheck, lint
				// (obsidianmd rules) and build; their pure helpers are tested.
				"src/plugin/ui/**",
				"src/plugin/platform-probe.ts",
				// Live self-test against the real Internxt server (`npm run poc`, plugin command).
				"src/internxt/selftest.ts",
			],
			reporter: ["text", "html", "json-summary", "lcov"],
			reportsDirectory: "coverage",
			// Measured coverage (2026-10-01) minus about 2 points; raise them as coverage grows, never lower them.
			thresholds: {
				lines: 95, // measured 97.44
				statements: 93, // 95.28
				functions: 90, // 92.60
				branches: 90, // 92.76
				"src/sync/**": { lines: 96, statements: 94, functions: 98, branches: 92 }, // 97.78 / 96.61 / 100 / 94.13
				"src/internxt/**": { lines: 95, statements: 91, functions: 86, branches: 87 }, // 96.99 / 93.48 / 88.35 / 89.84
				"src/plugin/**": { lines: 93, statements: 91, functions: 91, branches: 84 }, // 95.30 / 93.65 / 93.57 / 86.44 (2026-10-02)
			},
		},
	},
});
