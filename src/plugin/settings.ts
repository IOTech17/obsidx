import { DEFAULT_PROOF_DELAY_MS } from "../sync/planner";
import { CONFIG_SYNC_NONE, type ConfigSync, type ScopeSettings } from "../sync/scope";
import type { MassDeleteLimits } from "../sync/types";
import { DEFAULT_MAX_FILE_SIZE_MIB, MAX_MAX_FILE_SIZE_MIB, MIN_MAX_FILE_SIZE_MIB } from "./platform-info";

/**
 * Mass-delete guard (§6): off by default. When on, a side pauses when its deletions of the last 24 h exceed
 * `count` files and `percent` % of the synced files (a null limit is not checked).
 */
interface MassDeleteSetting {
	enabled: boolean;
	count: number | null;
	percent: number | null;
}

/**
 * Persisted to data.json (always excluded from sync, §8). Never add secrets here (password, mnemonic, tokens), nor
 * link state (`.obsidx/vault-id` and IndexedDB `meta` hold it) nor per-device choices kept in local storage
 * (device name, remember me).
 */
export interface ObsidxSettings {
	email: string;
	/** Synced boxes of the config folder, all off by default (§8). */
	config: ConfigSync;
	/** Custom exclusion globs (§8). */
	exclude: string[];
	/** 3-way merge of `.md` edited on both sides; off means a conflict copy (§5). */
	mergeMarkdown: boolean;
	/** Cycle delay after the last change, in seconds (§9). */
	debounceSec: number;
	/** Mass-delete guard, off by default (§6). */
	massDelete: MassDeleteSetting;
	/** Deletion proof delay in seconds: gap between the two reads of a deletion, and after our own last write (§2 "D*"). */
	proofDelaySec: number;
	/**
	 * Largest file synced through the large-file paths, MiB (§7). It only applies from 100 MiB on, on a device
	 * whose chunked transfers work; smaller limits come from the device itself.
	 */
	maxFileSizeMiB: number;
}

const DEBOUNCE_MIN_SEC = 5;
const DEBOUNCE_MAX_SEC = 3600;
const PROOF_DELAY_MIN_SEC = 5;
const PROOF_DELAY_MAX_SEC = 600;

export const DEFAULT_SETTINGS: Readonly<ObsidxSettings> = {
	email: "",
	config: CONFIG_SYNC_NONE,
	exclude: [],
	mergeMarkdown: true,
	debounceSec: 30,
	massDelete: { enabled: false, count: 20, percent: 5 },
	proofDelaySec: DEFAULT_PROOF_DELAY_MS / 1000,
	maxFileSizeMiB: DEFAULT_MAX_FILE_SIZE_MIB,
};

const COUNT_MAX = 1_000_000;

/**
 * A guard limit from a text field or data.json: blank or null means "not checked" (null); otherwise a whole
 * number within [1, max] (`count`: files, `percent`: 1–100). Undefined when the value is not a number.
 */
export function parseDeleteLimit(value: unknown, kind: "count" | "percent"): number | null | undefined {
	if (value === null || (typeof value === "string" && value.trim() === "")) return null;
	const n = typeof value === "string" ? Number(value) : value;
	if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
	return Math.min(kind === "count" ? COUNT_MAX : 100, Math.max(1, Math.round(n)));
}

/** Engine thresholds of the guard, or undefined when it is off. Both limits blank: the default count. */
export function massDeleteLimits(s: Pick<ObsidxSettings, "massDelete">): MassDeleteLimits | undefined {
	const { enabled, count, percent } = s.massDelete;
	if (!enabled) return undefined;
	if (count === null && percent === null) return { count: DEFAULT_SETTINGS.massDelete.count, percent: null };
	return { count, percent };
}

function isRecord(x: unknown): x is Record<string, unknown> {
	return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** A whole number clamped to [min, max], or null when `value` is not a number. */
function clampWhole(value: unknown, min: number, max: number): number | null {
	const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof n !== "number" || !Number.isFinite(n)) return null;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/** Clamps a delay to [5, 3600] s, or null when `value` is not a number. */
export function clampDebounce(value: unknown): number | null {
	return clampWhole(value, DEBOUNCE_MIN_SEC, DEBOUNCE_MAX_SEC);
}

/** Clamps a deletion proof delay to [5, 600] s, or null when `value` is not a number. */
export function clampProofDelay(value: unknown): number | null {
	return clampWhole(value, PROOF_DELAY_MIN_SEC, PROOF_DELAY_MAX_SEC);
}

/** Clamps a maximum file size to [100, 4096] MiB, or null when `value` is not a number. */
export function clampMaxFileSize(value: unknown): number | null {
	return clampWhole(value, MIN_MAX_FILE_SIZE_MIB, MAX_MAX_FILE_SIZE_MIB);
}

/** Exclusion globs from a textarea: one per line, trimmed, blank lines and duplicates dropped. */
export function parseExcludes(text: string): string[] {
	return [
		...new Set(
			text
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter((l) => l !== ""),
		),
	];
}

/**
 * Settings from whatever data.json holds (`loadData()`: null on first run, `{email}` from 0.0.1, or a newer or
 * hand-edited file). Unknown keys are dropped, so a stray field never survives a save; a wrong type falls back to
 * the default of that field only.
 */
export function migrateSettings(raw: unknown): ObsidxSettings {
	const d = isRecord(raw) ? raw : {};
	const config = { ...CONFIG_SYNC_NONE };
	if (isRecord(d.config)) {
		for (const key of Object.keys(config) as (keyof ConfigSync)[]) {
			if (typeof d.config[key] === "boolean") config[key] = d.config[key];
		}
	}
	const exclude = Array.isArray(d.exclude)
		? parseExcludes(d.exclude.filter((g): g is string => typeof g === "string").join("\n"))
		: [];
	return {
		email: typeof d.email === "string" ? d.email.trim() : DEFAULT_SETTINGS.email,
		config,
		exclude,
		mergeMarkdown: typeof d.mergeMarkdown === "boolean" ? d.mergeMarkdown : DEFAULT_SETTINGS.mergeMarkdown,
		debounceSec: clampDebounce(d.debounceSec) ?? DEFAULT_SETTINGS.debounceSec,
		massDelete: migrateMassDelete(d.massDelete),
		proofDelaySec: clampProofDelay(d.proofDelaySec) ?? DEFAULT_SETTINGS.proofDelaySec,
		maxFileSizeMiB: clampMaxFileSize(d.maxFileSizeMiB) ?? DEFAULT_SETTINGS.maxFileSizeMiB,
	};
}

/** The guard from data.json: absent (files written before the setting existed) or malformed means off. */
function migrateMassDelete(raw: unknown): MassDeleteSetting {
	const def = DEFAULT_SETTINGS.massDelete;
	if (!isRecord(raw)) return { ...def };
	const count = "count" in raw ? parseDeleteLimit(raw.count, "count") : def.count;
	const percent = "percent" in raw ? parseDeleteLimit(raw.percent, "percent") : def.percent;
	return {
		enabled: raw.enabled === true,
		count: count === undefined ? def.count : count,
		percent: percent === undefined ? def.percent : percent,
	};
}

/**
 * The scope part of the settings, for `makeInScope` and the scope hash (§8). Plugin code is synced only when the
 * box is on and this device confirmed it (`pluginCodeConsent`, kept in local storage): the box alone may come
 * from a data.json written elsewhere.
 */
export function scopeSettings(s: ObsidxSettings, configDir: string, pluginCodeConsent: boolean): ScopeSettings {
	return { configDir, config: { ...s.config, plugins: s.config.plugins && pluginCodeConsent }, exclude: s.exclude };
}
