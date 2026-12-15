/**
 * Small plugin glue: the requestUrl transport, the device profile and the cross-instance cycle lock
 * (src/plugin/transport.ts, src/plugin/platform-info.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	chunkedReady,
	defaultDeviceName,
	deviceProfile,
	probeRemoteCaps,
	type TransferCaps,
	webClock,
	webRandomBytes,
	withCycleLock,
} from "../src/plugin/platform-info";
import { obsidianTransport } from "../src/plugin/transport";
import { mockRequest, Platform, type RequestUrlParam } from "./mocks/obsidian";

afterEach(() => {
	Object.assign(Platform, { isMobile: false, isAndroidApp: false, isIosApp: false, isWin: false, isMacOS: false });
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("obsidianTransport", () => {
	it("sends the exact bytes of a body view and lower-cases response headers", async () => {
		const seen: RequestUrlParam[] = [];
		mockRequest.handler = (p) => {
			seen.push(p as RequestUrlParam);
			return Promise.resolve({
				status: 201,
				headers: { Date: "x" },
				arrayBuffer: new TextEncoder().encode("ok").buffer,
			});
		};
		const whole = new Uint8Array([1, 2, 3, 4]);
		const res = await obsidianTransport({ url: "u", method: "PUT", body: whole.subarray(1, 3) });
		expect(new Uint8Array(seen[0]?.body as ArrayBuffer)).toEqual(new Uint8Array([2, 3]));
		expect(res.status).toBe(201);
		expect(res.headers.date).toBe("x");
		expect(res.text()).toBe("ok");
		await obsidianTransport({ url: "u", method: "PUT", body: whole });
		expect(seen[1]?.body).toBe(whole.buffer);
		await obsidianTransport({ url: "u", method: "POST", body: "{}" });
		expect(seen[2]).toMatchObject({ body: "{}", throw: false });
	});
});

describe("platform info", () => {
	it("derives the device profile and the default name from the Platform flags", () => {
		expect(deviceProfile("Desk", true)).toEqual({
			platform: "linux",
			caseSensitive: true,
			mobile: false,
			// Below MULTIPART_THRESHOLD: uploadFile refuses a file of exactly 100 MiB.
			maxUploadSize: 100 * 1024 * 1024 - 1,
			maxDownloadSize: 100 * 1024 * 1024 - 1,
			name: "Desk",
		});
		expect(defaultDeviceName()).toBe("Linux");
		Object.assign(Platform, { isMobile: true, isAndroidApp: true });
		expect(deviceProfile("Phone", false)).toMatchObject({
			platform: "android",
			mobile: true,
			maxUploadSize: 20 * 1024 * 1024,
			maxDownloadSize: 20 * 1024 * 1024,
		});
		Object.assign(Platform, { isAndroidApp: false, isIosApp: true });
		expect(defaultDeviceName()).toBe("iOS");
		Object.assign(Platform, { isMobile: false, isIosApp: false, isWin: true });
		expect(deviceProfile("W", false).platform).toBe("windows");
		Object.assign(Platform, { isWin: false, isMacOS: true });
		expect(defaultDeviceName()).toBe("macOS");
	});

	const MIB = 1024 * 1024;
	const ready: TransferCaps = { appendBinary: true, localRead: "stream", rangedDownload: true, etag: true };

	it("needs every chunked download capability, definitively; the etag header is not one", () => {
		expect(chunkedReady(ready)).toBe(true);
		expect(chunkedReady({ ...ready, localRead: "range" })).toBe(true);
		expect(chunkedReady({ ...ready, appendBinary: false })).toBe(false);
		expect(chunkedReady({ ...ready, localRead: "none" })).toBe(false);
		expect(chunkedReady({ ...ready, rangedDownload: "unknown" })).toBe(false);
		expect(chunkedReady({ ...ready, rangedDownload: false })).toBe(false);
		expect(chunkedReady({ ...ready, etag: "unknown" })).toBe(true);
		expect(chunkedReady({ ...ready, etag: false })).toBe(true);
	});

	it("without chunked capabilities: 100 MiB − 1 on desktop and 20 MiB on mobile, whatever the setting", () => {
		const partial = { ...ready, rangedDownload: "unknown" } as const;
		expect(deviceProfile("Desk", true, partial, 4096 * MIB)).toEqual(deviceProfile("Desk", true));
		Object.assign(Platform, { isMobile: true, isAndroidApp: true });
		const phone = deviceProfile("Phone", false, partial, 4096 * MIB);
		expect(phone.maxUploadSize).toBe(20 * MIB);
		expect(phone.maxDownloadSize).toBe(20 * MIB);
		expect(phone).not.toHaveProperty("chunkAbove");
		expect(phone).not.toHaveProperty("maxNoteSize");
		expect(phone).not.toHaveProperty("maxSinglePartUpload");
	});

	it("desktop with chunked capabilities: up to the setting (1 GiB by default) both ways, streamed from 100 MiB on", () => {
		expect(deviceProfile("Desk", true, ready)).toEqual({
			...deviceProfile("Desk", true),
			maxUploadSize: 1024 * MIB,
			maxDownloadSize: 1024 * MIB,
			chunkAbove: 100 * MIB - 1,
			maxNoteSize: 100 * MIB - 1,
		});
		expect(deviceProfile("Desk", true, ready, 4096 * MIB)).toMatchObject({
			maxUploadSize: 4096 * MIB,
			maxDownloadSize: 4096 * MIB,
		});
		// No etag header: no multipart upload, the one-body limit stays; downloads still go up to the setting.
		expect(deviceProfile("Desk", true, { ...ready, etag: false })).toMatchObject({
			maxUploadSize: 100 * MIB - 1,
			maxDownloadSize: 1024 * MIB,
		});
	});

	it("mobile with chunked capabilities: downloads up to the setting in chunks; uploads one body up to 20 MiB, multipart from 100 MiB only with etag", () => {
		Object.assign(Platform, { isMobile: true, isAndroidApp: true });
		expect(deviceProfile("Phone", false, ready, 2048 * MIB)).toMatchObject({
			maxUploadSize: 2048 * MIB,
			maxSinglePartUpload: 20 * MIB,
			maxDownloadSize: 2048 * MIB,
			chunkAbove: 4 * MIB,
			maxNoteSize: 20 * MIB,
		});
		const noEtag = deviceProfile("Phone", false, { ...ready, etag: "unknown" });
		expect(noEtag).toMatchObject({ maxUploadSize: 20 * MIB, maxDownloadSize: 1024 * MIB, chunkAbove: 4 * MIB });
		expect(noEtag).not.toHaveProperty("maxSinglePartUpload");
	});

	it("a setting below 100 MiB never lowers the device's own limits", () => {
		expect(deviceProfile("Desk", true, ready, 10 * MIB)).toMatchObject({
			maxUploadSize: 100 * MIB - 1,
			maxDownloadSize: 100 * MIB - 1,
		});
	});

	it("probes ranged download and etag on the vault marker's shard; any failure is unknown", async () => {
		const unknown = { rangedDownload: "unknown", etag: "unknown" };
		const probed: string[] = [];
		const client = {
			getFile: (uuid: string) => Promise.resolve({ fileId: uuid === "empty" ? null : `net-${uuid}` }),
			probeRangedDownload: (fileId: string) => {
				probed.push(fileId);
				return Promise.resolve({ ranged: true, etag: false });
			},
		};
		expect(await probeRemoteCaps(client, "marker")).toEqual({ rangedDownload: true, etag: false });
		expect(probed).toEqual(["net-marker"]);
		expect(await probeRemoteCaps(client, "empty")).toEqual(unknown);
		const offline = { ...client, getFile: () => Promise.reject(new Error("offline")) };
		expect(await probeRemoteCaps(offline, "marker")).toEqual(unknown);
		const failing = { ...client, probeRangedDownload: () => Promise.reject(new Error("timeout")) };
		expect(await probeRemoteCaps(failing, "marker")).toEqual(unknown);
	});

	it("gives random bytes and a clock whose sleep uses window timers", async () => {
		expect(webRandomBytes(8)).toHaveLength(8);
		vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
		vi.stubGlobal("window", { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) });
		const t = webClock.now();
		let done = false;
		void webClock.sleep(500).then(() => (done = true));
		await vi.advanceTimersByTimeAsync(499);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
		expect(webClock.now() - t).toBe(500);
	});

	it("runs one cycle at a time per lock name, with or without the Web Locks API", async () => {
		const check = async (): Promise<void> => {
			let release = (): void => undefined;
			const held = withCycleLock(
				"obsidx:v:i",
				() =>
					new Promise<string>(
						(r) =>
							(release = () => {
								r("first");
							}),
					),
			);
			await new Promise((r) => setTimeout(r, 10));
			expect(await withCycleLock("obsidx:v:i", () => Promise.resolve("second"))).toBe("busy");
			expect(await withCycleLock("obsidx:v:other", () => Promise.resolve("other"))).toBe("other");
			release();
			expect(await held).toBe("first");
			expect(await withCycleLock("obsidx:v:i", () => Promise.resolve("third"))).toBe("third");
		};
		await check();
		vi.stubGlobal("navigator", {});
		await check();
	});
});
