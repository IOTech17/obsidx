/**
 * Device facts and web primitives the engine needs (integration plan §1, §3): the device profile from
 * Obsidian's `Platform` flags (never `navigator`), the clock, randomness and the cross-instance cycle lock.
 */
import { Platform } from "obsidian";

import { MULTIPART_THRESHOLD } from "../internxt/network";
import type { RandomBytes } from "../sync/journal";
import type { Clock, DeviceProfile, Platform as OsName } from "../sync/types";
import type { LocalCaps } from "./vault-fs";

const MB = 1024 * 1024;

/** Operating system of this device (§2 "Autres cas"). */
function osName(): OsName {
	if (Platform.isIosApp) return "ios";
	if (Platform.isAndroidApp) return "android";
	if (Platform.isWin) return "windows";
	if (Platform.isMacOS) return "macos";
	return "linux";
}

/**
 * Largest file transferred whole on mobile, and the mobile one-body upload limit. On Android, requestUrl passes
 * each body through a Java Base64 string, about 2.7x the file size in the app's Java heap (256 MB growth limit on
 * the test phone): a 48 MB file failed a 128 MB allocation and Android killed Obsidian (OutOfMemoryError in
 * AppPlugin.requestUrlAndroid). The server refuses a multipart upload below 100 MiB (§11 V12b), so a mobile file
 * between this and 100 MiB is never uploaded; from 100 MiB on it goes multipart in 5 MiB parts when the device
 * streams. Notes stay at it too: they are always handled whole.
 */
export const MOBILE_MAX_FILE_SIZE = 20 * MB;
/** Non-note files above this go through the chunked paths on mobile: no bridge payload is much larger. */
const CHUNK_ABOVE = 4 * MB;
/**
 * Largest file sent as one body (uploadFile refuses MULTIPART_THRESHOLD bytes or more) or downloaded whole: the
 * desktop limit without the large-file paths, and its note limit (notes are always whole).
 */
const SINGLE_PART_MAX = MULTIPART_THRESHOLD - 1;

/** Setting "maximum file size" (§7), MiB: default, and bounds. Below 100 MiB it would change nothing. */
export const DEFAULT_MAX_FILE_SIZE_MIB = 1024;
export const MIN_MAX_FILE_SIZE_MIB = 100;
export const MAX_MAX_FILE_SIZE_MIB = 4096;

/** Chunked-transfer capabilities of this device and this account's server, probed once per session. */
export interface TransferCaps extends LocalCaps {
	/** Ranged GET on a shard answers 206. "unknown": not probed yet, or the probe failed for a network reason. */
	rangedDownload: boolean | "unknown";
	/** The `etag` response header is visible: a multipart upload (100 MiB and more) needs each part's. */
	etag: boolean | "unknown";
}

/**
 * Chunked transfers work: ranged GETs on the shard, chunked local writes (appendBinary) and ranged or streamed
 * local reads (to hash and upload a file without reading it whole). They enable the large-file paths (§7).
 */
export function chunkedReady(c: TransferCaps): boolean {
	return c.appendBinary && c.localRead !== "none" && c.rangedDownload === true;
}

/** What {@link probeRemoteCaps} needs from InternxtClient. */
interface RemoteProbeClient {
	getFile(uuid: string): Promise<{ fileId: string | null }>;
	probeRangedDownload(fileId: string): Promise<{ ranged: boolean; etag: boolean }>;
}

/**
 * Whether the bucket server answers ranged GETs and shows the `etag` header through this transport, probed on
 * the shard of the vault marker (`markerUuid`, a non-empty file). Any failure reads as "unknown", probed again
 * at the next cycle.
 */
export async function probeRemoteCaps(
	client: RemoteProbeClient,
	markerUuid: string,
): Promise<Pick<TransferCaps, "rangedDownload" | "etag">> {
	try {
		const { fileId } = await client.getFile(markerUuid);
		if (fileId === null) return { rangedDownload: "unknown", etag: "unknown" };
		const { ranged, etag } = await client.probeRangedDownload(fileId);
		return { rangedDownload: ranged, etag };
	} catch {
		return { rangedDownload: "unknown", etag: "unknown" };
	}
}

/**
 * Device profile (§7). Without chunkedReady `caps`: desktop 100 MiB − 1 both ways, mobile 20 MB both ways. With
 * them, files from 100 MiB up to `maxFileSize` (setting, default 1 GiB) are downloaded in ranged chunks and, when
 * the `etag` header is visible, uploaded multipart, never held whole. Desktop keeps its whole-file paths below
 * 100 MiB; mobile streams above 4 MiB and still uploads one body up to 20 MB only, so files between 20 MB and
 * 100 MiB are never uploaded from a phone (the server refuses multipart there). Larger files are skipped and
 * reported.
 */
export function deviceProfile(
	name: string,
	caseSensitive: boolean,
	caps?: TransferCaps,
	maxFileSize: number = DEFAULT_MAX_FILE_SIZE_MIB * MB,
): DeviceProfile {
	const base = { platform: osName(), caseSensitive, mobile: Platform.isMobile, name };
	const ready = caps !== undefined && chunkedReady(caps);
	const large = Math.max(maxFileSize, SINGLE_PART_MAX);
	const largeUpload = ready && caps.etag === true;
	if (!Platform.isMobile) {
		if (!ready) return { ...base, maxUploadSize: SINGLE_PART_MAX, maxDownloadSize: SINGLE_PART_MAX };
		return {
			...base,
			maxUploadSize: largeUpload ? large : SINGLE_PART_MAX,
			maxDownloadSize: large,
			chunkAbove: SINGLE_PART_MAX,
			maxNoteSize: SINGLE_PART_MAX,
		};
	}
	if (!ready) return { ...base, maxUploadSize: MOBILE_MAX_FILE_SIZE, maxDownloadSize: MOBILE_MAX_FILE_SIZE };
	return {
		...base,
		maxUploadSize: largeUpload ? large : MOBILE_MAX_FILE_SIZE,
		...(largeUpload ? { maxSinglePartUpload: MOBILE_MAX_FILE_SIZE } : {}),
		maxDownloadSize: large,
		chunkAbove: CHUNK_ABOVE,
		maxNoteSize: MOBILE_MAX_FILE_SIZE,
	};
}

/** Default device name, shown in conflict copies until the user picks one. */
export function defaultDeviceName(): string {
	const names: Record<OsName, string> = {
		ios: "iOS",
		android: "Android",
		windows: "Windows",
		macos: "macOS",
		linux: "Linux",
	};
	return names[osName()];
}

export const webClock: Clock = {
	now: () => Date.now(),
	sleep: (ms) =>
		new Promise<void>((resolve) => {
			window.setTimeout(resolve, ms);
		}),
};

export const webRandomBytes: RandomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

/** Names held by this JavaScript context when the Web Locks API is missing. */
const heldHere = new Set<string>();

/**
 * Runs `fn` under the origin-wide lock `name` (§3), or returns "busy" when another window, or a previous
 * instance of this plugin still finishing its cycle after a reload, holds it. Without the Web Locks API the lock
 * only covers this JavaScript context.
 */
export async function withCycleLock<T>(name: string, fn: () => Promise<T>): Promise<T | "busy"> {
	if ("locks" in navigator) {
		return navigator.locks.request(name, { ifAvailable: true }, async (lock) => (lock === null ? "busy" : fn()));
	}
	if (heldHere.has(name)) return "busy";
	heldHere.add(name);
	try {
		return await fn();
	} finally {
		heldHere.delete(name);
	}
}
