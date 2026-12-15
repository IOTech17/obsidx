/**
 * Per-device state kept in Obsidian's local storage (`app.loadLocalStorage`, scoped to this vault on this
 * device), never in data.json: data.json can be synced by the plugin-settings category (§8), and a copied
 * vault folder must not carry them (§1 "Identités d'installation").
 */
import type { App } from "obsidian";

import type { InstanceStore } from "../sync/types";
import type { StaleSecretFlag } from "./session-store";
import type { Suspension, SuspensionStore } from "./sync-controller";

const INSTANCE_KEY = "obsidx-instance";
const DEVICE_KEY = "obsidx-device";
const STALE_SECRET_KEY = "obsidx-secret-stale";
const SUSPENDED_KEY = "obsidx-suspended";
const FULL_LISTING_KEY = "obsidx-full-listing";

/** The instanceId of this vault registration (§1). */
export function localInstanceStore(app: App): InstanceStore {
	return {
		load: () => {
			const v: unknown = app.loadLocalStorage(INSTANCE_KEY);
			return typeof v === "string" && v !== "" ? v : null;
		},
		save: (id) => {
			app.saveLocalStorage(INSTANCE_KEY, id);
		},
	};
}

export interface DeviceSettings {
	/** Shown in conflict copies made here; empty until chosen (the platform default applies). */
	deviceName: string;
	/** Keep the session in secret storage between runs. On by default. */
	rememberMe: boolean;
	/**
	 * The user confirmed syncing plugin code on this device (§8). The box in data.json alone never enables it:
	 * data.json can arrive from another device or a copied vault.
	 */
	pluginCodeConsent: boolean;
}

export function loadDeviceSettings(app: App): DeviceSettings {
	const raw: unknown = app.loadLocalStorage(DEVICE_KEY);
	const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	return {
		deviceName: typeof o.deviceName === "string" ? o.deviceName : "",
		rememberMe: typeof o.rememberMe === "boolean" ? o.rememberMe : true,
		pluginCodeConsent: o.pluginCodeConsent === true,
	};
}

export function saveDeviceSettings(app: App, s: DeviceSettings): void {
	app.saveLocalStorage(DEVICE_KEY, {
		deviceName: s.deviceName,
		rememberMe: s.rememberMe,
		pluginCodeConsent: s.pluginCodeConsent,
	});
}

/** Set while secretStorage could not be reached: the session it holds may be stale (§2). No secret here. */
export function localStaleSecretFlag(app: App): StaleSecretFlag {
	return {
		get: () => app.loadLocalStorage(STALE_SECRET_KEY) === true,
		set: (stale) => {
			app.saveLocalStorage(STALE_SECRET_KEY, stale ? true : null);
		},
	};
}

/**
 * The suspension of sync on this device (§9 "Suspension"): per device on purpose, a suspension on one device must
 * not reach the others through a synced data.json. Holds the reason and the anomaly's detail, never a secret.
 * Anything unreadable reads as not suspended, except an anomaly without a usable detail, kept as an anomaly.
 * The full-listing request of an anomaly (v3.36) sits next to it; an unreadable one reads as a request.
 */
export function localSuspensionStore(app: App): SuspensionStore {
	return {
		load: (): Suspension | null => {
			const raw: unknown = app.loadLocalStorage(SUSPENDED_KEY);
			if (typeof raw !== "object" || raw === null) return null;
			const o = raw as Record<string, unknown>;
			if (o.reason === "manual") return { reason: "manual" };
			if (o.reason === "anomaly")
				return { reason: "anomaly", detail: typeof o.detail === "string" ? o.detail : "" };
			return null;
		},
		save: (s) => {
			app.saveLocalStorage(SUSPENDED_KEY, s === null ? null : { ...s });
		},
		loadFullListing: (): number | null => {
			const raw: unknown = app.loadLocalStorage(FULL_LISTING_KEY);
			if (raw === null || raw === undefined) return null;
			return typeof raw === "number" && Number.isSafeInteger(raw) ? raw : 0;
		},
		saveFullListing: (request) => {
			app.saveLocalStorage(FULL_LISTING_KEY, request);
		},
	};
}
