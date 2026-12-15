/**
 * Chunked local IO of ObsidianVaultFs (chunked-plan §4): readRange over a
 * WebView fetch of the resource URL (Range or streamed), append over
 * appendBinary, and the per-session capability probe.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { chunkedReady, deviceProfile } from "../src/plugin/platform-info";
import { FsError, type LocalCaps, localReadMode, ObsidianVaultFs, probeLocalCaps } from "../src/plugin/vault-fs";
import {
	localFetch,
	type LocalFetchMode,
	MemAdapter,
	type MemAdapterOptions,
	mockState,
	Platform,
} from "./mocks/obsidian";

/** vault-fs calls `window.fetch` (the bare global is banned in src/). */
const stubFetch = (fetch: unknown): void => {
	vi.stubGlobal("window", { fetch });
};

const bytesOf = (n: number, seed = 1): Uint8Array<ArrayBuffer> =>
	Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

function setup(mode: LocalFetchMode, caps: Partial<LocalCaps> = {}, opts: MemAdapterOptions = {}, chunk = 7) {
	const adapter = new MemAdapter("vault", { now: () => 1000, ...opts });
	const stub = localFetch(adapter, mode, chunk);
	stubFetch(stub.fetch);
	const fs = new ObsidianVaultFs(adapter as never, {
		appendBinary: true,
		localRead: mode === "fail" ? "none" : mode === "android" ? "stream" : mode === "electron" ? "range" : mode,
		...caps,
	});
	return { adapter, fs, requests: stub.requests };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(FsError);
		return (e as FsError).code;
	}
	throw new Error("expected a rejection");
}

afterEach(() => {
	vi.unstubAllGlobals();
	mockState.apiVersion = "1.13.1";
});

describe("readRange, Range mode", () => {
	it("asks for exactly the range, without cache, and returns fewer bytes only at EOF", async () => {
		const { adapter, fs, requests } = setup("range");
		const data = bytesOf(100);
		adapter.seed("dir/a b.bin", data);
		expect(await fs.readRange("dir/a b.bin", 10, 20)).toEqual(data.slice(10, 30));
		expect(requests[0]).toMatchObject({ path: "dir/a b.bin", range: "bytes=10-29", cache: "no-store" });
		expect(await fs.readRange("dir/a b.bin", 90, 20)).toEqual(data.slice(90));
		expect(await fs.readRange("dir/a b.bin", 100, 20)).toEqual(new Uint8Array(0));
		expect(await fs.readRange("dir/a b.bin", 5, 0)).toEqual(new Uint8Array(0));
		expect(requests).toHaveLength(3);
	});

	it("maps a missing file to ENOENT and a server that ignores Range to EIO", async () => {
		const { adapter, fs } = setup("range");
		expect(await codeOf(fs.readRange("nope.bin", 0, 4))).toBe("ENOENT");
		adapter.seed("a.bin", bytesOf(10));
		stubFetch(localFetch(adapter, "stream").fetch);
		expect(await codeOf(fs.readRange("a.bin", 0, 4))).toBe("EIO");
		stubFetch(() => Promise.resolve(new Response(bytesOf(9), { status: 206 })));
		expect(await codeOf(fs.readRange("a.bin", 0, 4))).toBe("EIO");
		stubFetch(() => Promise.resolve(new Response("x", { status: 500 })));
		expect(await codeOf(fs.readRange("a.bin", 0, 4))).toBe("EIO");
		stubFetch(localFetch(adapter, "fail").fetch);
		expect(await codeOf(fs.readRange("a.bin", 0, 4))).toBe("EIO");
	});
});

describe("readRange, Range mode on the Electron desktop (200 with the range, no Content-Range)", () => {
	it("returns exactly the range, fewer bytes only at EOF, nothing past it", async () => {
		const { adapter, fs, requests } = setup("electron");
		const data = bytesOf(100);
		adapter.seed("dir/a b.bin", data);
		expect(await fs.readRange("dir/a b.bin", 10, 20)).toEqual(data.slice(10, 30));
		expect(requests[0]).toMatchObject({ path: "dir/a b.bin", range: "bytes=10-29", cache: "no-store" });
		expect(await fs.readRange("dir/a b.bin", 90, 20)).toEqual(data.slice(90));
		expect(await fs.readRange("dir/a b.bin", 100, 20)).toEqual(new Uint8Array(0));
		expect(await codeOf(fs.readRange("nope.bin", 0, 4))).toBe("ENOENT");
	});

	it("reads a range covering the whole file, or more", async () => {
		const { adapter, fs } = setup("electron");
		const data = bytesOf(100);
		adapter.seed("a.bin", data);
		expect(await fs.readRange("a.bin", 0, 100)).toEqual(data);
		expect(await fs.readRange("a.bin", 0, 500)).toEqual(data);
	});

	it("refuses a server that ignores Range (200 whole file, 206 to the end) without pulling the rest of the file", async () => {
		const { adapter, fs } = setup("electron");
		adapter.seed("big.bin", bytesOf(10_000));
		for (const mode of ["stream", "android"] as const) {
			const stub = localFetch(adapter, mode, 7);
			stubFetch(stub.fetch);
			expect(await codeOf(fs.readRange("big.bin", 100, 20))).toBe("EIO");
			expect(stub.requests).toHaveLength(1);
			// 21 bytes decide; at most the stream's read-ahead chunk on top.
			expect(stub.requests[0]?.pulled).toBeLessThanOrEqual(21 + 2 * 7);
		}
	});
});

describe("readRange, stream mode", () => {
	it("continues one reader for sequential reads and reopens it for an earlier offset or another path", async () => {
		const { adapter, fs, requests } = setup("stream");
		const a = bytesOf(50);
		const b = bytesOf(30, 9);
		adapter.seed("a.bin", a);
		adapter.seed("b.bin", b);
		expect(await fs.readRange("a.bin", 0, 16)).toEqual(a.slice(0, 16));
		expect(await fs.readRange("a.bin", 16, 16)).toEqual(a.slice(16, 32));
		expect(requests).toHaveLength(1);
		// A forward jump skips on the same reader.
		expect(await fs.readRange("a.bin", 40, 4)).toEqual(a.slice(40, 44));
		expect(requests).toHaveLength(1);
		// Backwards: reopened and skipped.
		expect(await fs.readRange("a.bin", 3, 5)).toEqual(a.slice(3, 8));
		expect(requests).toHaveLength(2);
		expect(await fs.readRange("b.bin", 0, 100)).toEqual(b);
		expect(requests).toHaveLength(3);
		// The reader of b ended at EOF: a read of b again reopens it.
		expect(await fs.readRange("b.bin", 28, 10)).toEqual(b.slice(28));
		expect(requests).toHaveLength(4);
		expect(await fs.readRange("b.bin", 30, 10)).toEqual(new Uint8Array(0));
		expect(requests.every((r) => r.range === undefined && r.cache === "no-store")).toBe(true);
	});

	it("reads a whole file in IO-sized steps with large stream chunks", async () => {
		const { adapter, fs } = setup("stream", {}, {}, 4096);
		const data = bytesOf(10_000);
		adapter.seed("big.bin", data);
		const parts: Uint8Array[] = [];
		for (let off = 0; off < data.byteLength; off += 3000) parts.push(await fs.readRange("big.bin", off, 3000));
		expect(parts.map((p) => p.byteLength)).toEqual([3000, 3000, 3000, 1000]);
		expect(new Uint8Array(parts.flatMap((p) => [...p]))).toEqual(data);
	});

	it("maps failures to FsError and starts over after one", async () => {
		const { adapter, fs, requests } = setup("stream");
		expect(await codeOf(fs.readRange("nope.bin", 0, 4))).toBe("ENOENT");
		adapter.seed("a.bin", bytesOf(20));
		stubFetch(() => Promise.resolve(new Response(null, { status: 500 })));
		expect(await codeOf(fs.readRange("a.bin", 0, 4))).toBe("EIO");
		const failing = new ReadableStream<Uint8Array>({
			pull(c) {
				c.error(new Error("stream broke"));
			},
		});
		stubFetch(() => Promise.resolve(new Response(failing, { status: 200 })));
		expect(await codeOf(fs.readRange("a.bin", 0, 4))).toBe("EIO");
		const stub = localFetch(adapter, "stream");
		stubFetch(stub.fetch);
		expect(await fs.readRange("a.bin", 0, 4)).toEqual(bytesOf(20).slice(0, 4));
		expect(stub.requests).toHaveLength(1);
		expect(requests).toHaveLength(1);
	});

	it("cancels an open reader when another path is read", async () => {
		const { adapter, fs } = setup("stream");
		adapter.seed("a.bin", bytesOf(40));
		adapter.seed("b.bin", bytesOf(40, 3));
		const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel");
		await fs.readRange("a.bin", 0, 4);
		await fs.readRange("b.bin", 0, 4);
		expect(cancel).toHaveBeenCalledTimes(1);
		cancel.mockRestore();
	});
});

describe("readRange without a local read mode", () => {
	it("throws ENOTSUP, also for the default capabilities", async () => {
		const { adapter, fs } = setup("fail");
		adapter.seed("a.bin", bytesOf(4));
		expect(await codeOf(fs.readRange("a.bin", 0, 4))).toBe("ENOTSUP");
		expect(await codeOf(new ObsidianVaultFs(adapter as never).readRange("a.bin", 0, 4))).toBe("ENOTSUP");
	});
});

describe("append", () => {
	it("appends chunks with appendBinary and asks the mtime on the last one", async () => {
		const { adapter, fs } = setup("range");
		await fs.writeNew(".obsidx/partial/op1", new Uint8Array(0));
		await fs.append(".obsidx/partial/op1", bytesOf(5).subarray(1, 4));
		await fs.append(".obsidx/partial/op1", new Uint8Array([9]), 5000);
		expect(adapter.entries.get(".obsidx/partial/op1")?.bytes).toEqual(
			new Uint8Array([...bytesOf(5).slice(1, 4), 9]),
		);
		expect((await fs.stat(".obsidx/partial/op1"))?.mtime).toBe(5000);
		expect(adapter.calls.filter((c) => c.startsWith("appendBinary"))).toHaveLength(2);
	});

	it("maps adapter errors and refuses without the capability", async () => {
		const { adapter, fs } = setup("range", {}, { mobileErrors: true });
		await fs.writeNew("a.bin", new Uint8Array(1));
		adapter.failNext.set("appendBinary", "ENOSPC");
		expect(await codeOf(fs.append("a.bin", new Uint8Array(1)))).toBe("EIO");
		const off = setup("range", { appendBinary: false });
		expect(await codeOf(off.fs.append("a.bin", new Uint8Array(1)))).toBe("ENOTSUP");
	});
});

describe("probeLocalCaps", () => {
	it.each([
		["range", "range"],
		["electron", "range"],
		["stream", "stream"],
		["fail", "none"],
	] as const)("WebView fetch %s gives local read %s, with appendBinary", async (mode, expected) => {
		const { adapter, requests } = setup(mode, {}, {}, 4096);
		expect(await probeLocalCaps(adapter as never)).toEqual({ appendBinary: true, localRead: expected });
		expect(requests[0]?.range).toBe("bytes=1000-1999");
		// Every probe file removed; only the .obsidx folder stays.
		expect([...adapter.entries.keys()]).toEqual([".obsidx"]);
	});

	it("falls back to stream when a 206 sends the rest of the file (Android WebView)", async () => {
		const { adapter, requests } = setup("android", {}, {}, 4096);
		expect(await probeLocalCaps(adapter as never)).toEqual({ appendBinary: true, localRead: "stream" });
		expect(requests.map((r) => r.range)).toEqual(["bytes=1000-1999", undefined]);
		// The 206 to the end of the 64 KiB probe file is cancelled once it outgrows the range.
		expect(requests[0]?.pulled).toBeLessThanOrEqual(1001 + 2 * 4096);
		expect([...adapter.entries.keys()]).toEqual([".obsidx"]);
	});

	it("needs a single ranged fetch on the Electron desktop", async () => {
		const { adapter, requests } = setup("electron", {}, {}, 4096);
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("range");
		expect(requests.map((r) => r.range)).toEqual(["bytes=1000-1999"]);
	});

	it("checks a plain GET when Range is ignored, without pulling the whole ranged answer", async () => {
		const { adapter, requests } = setup("stream", {}, {}, 4096);
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("stream");
		expect(requests.map((r) => r.range)).toEqual(["bytes=1000-1999", undefined]);
		expect(requests[0]?.pulled).toBeLessThanOrEqual(1001 + 2 * 4096);
		// Range ignored and the plain GET fails: none, still without the whole ranged answer.
		const ignoring = localFetch(adapter, "stream", 4096);
		let call = 0;
		stubFetch((url: string, init?: RequestInit) =>
			call++ === 0 ? ignoring.fetch(url, init) : Promise.resolve(new Response(null, { status: 500 })),
		);
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("none");
		expect(ignoring.requests[0]?.pulled).toBeLessThanOrEqual(1001 + 2 * 4096);
	});

	it("reads a range covering the whole file as range with a 206, as stream with a 200", async () => {
		const data = bytesOf(5000);
		for (const [mode, expected] of [
			["range", "range"],
			["electron", "stream"],
			["stream", "stream"],
		] as const) {
			const { adapter } = setup(mode);
			adapter.seed("a.bin", data);
			expect(await localReadMode(adapter as never, "a.bin", data, 0, data.byteLength - 1)).toBe(expected);
		}
	});

	it("gives the Electron desktop the large-file profile: chunked from 100 MiB, up to the setting", async () => {
		const { adapter } = setup("electron", {}, {}, 4096);
		Object.assign(Platform, { isMobile: false });
		const caps = { ...(await probeLocalCaps(adapter as never)), rangedDownload: true, etag: true } as const;
		expect(chunkedReady(caps)).toBe(true);
		const MIB = 1024 * 1024;
		expect(deviceProfile("Desk", true, caps)).toMatchObject({
			maxUploadSize: 1024 * MIB,
			maxDownloadSize: 1024 * MIB,
			chunkAbove: 100 * MIB - 1,
		});
	});

	it("streams a file read in order on the Android WebView", async () => {
		const { adapter, fs, requests } = setup("android", { localRead: "stream" });
		const data = bytesOf(50);
		adapter.seed("a.bin", data);
		expect(await fs.readRange("a.bin", 0, 20)).toEqual(data.slice(0, 20));
		expect(await fs.readRange("a.bin", 20, 40)).toEqual(data.slice(20));
		expect(requests.map((r) => r.range)).toEqual([undefined]);
	});

	it("reports none when a wrong 206 is not followed by a correct plain GET", async () => {
		const { adapter } = setup("range");
		const rest = (status: number) => () => Promise.resolve(new Response(bytesOf(10), { status }));
		const wrong206 = () => Promise.resolve(new Response(bytesOf(1000), { status: 206 }));
		let call = 0;
		stubFetch(() => (call++ % 2 === 0 ? wrong206() : rest(200)()));
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("none");
		call = 0;
		stubFetch(() => (call++ % 2 === 0 ? wrong206() : rest(500)()));
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("none");
	});

	it("reports none for wrong bytes or an unexpected status", async () => {
		const { adapter } = setup("range");
		stubFetch(() => Promise.resolve(new Response(bytesOf(1000), { status: 206 })));
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("none");
		stubFetch(() => Promise.resolve(new Response(bytesOf(10), { status: 200 })));
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("none");
		stubFetch(() => Promise.resolve(new Response("x", { status: 403 })));
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("none");
		stubFetch(() => Promise.resolve(new Response(null, { status: 206 })));
		expect((await probeLocalCaps(adapter as never)).localRead).toBe("none");
	});

	it("has no appendBinary before API 1.12.3, without the method, or when it appends wrong bytes", async () => {
		const { adapter } = setup("range");
		mockState.apiVersion = "1.12.2";
		expect((await probeLocalCaps(adapter as never)).appendBinary).toBe(false);
		mockState.apiVersion = "1.13.1";
		const old = setup("range", {}, { appendBinary: false });
		expect(await probeLocalCaps(old.adapter as never)).toEqual({ appendBinary: false, localRead: "range" });
		adapter.appendBinary = () => Promise.resolve();
		expect((await probeLocalCaps(adapter as never)).appendBinary).toBe(false);
		adapter.appendBinary = () => Promise.reject(new Error("boom"));
		expect((await probeLocalCaps(adapter as never)).appendBinary).toBe(false);
		expect([...adapter.entries.keys()]).toEqual([".obsidx"]);
	});

	it("reads as none when the probe file cannot be written", async () => {
		const { adapter } = setup("range");
		adapter.failNext.set("writeBinary", "EACCES");
		expect(await probeLocalCaps(adapter as never)).toEqual({ appendBinary: false, localRead: "range" });
		adapter.failNext.set("mkdir", "EACCES");
		adapter.entries.clear();
		expect((await probeLocalCaps(adapter as never)).appendBinary).toBe(false);
		// Without appendBinary the read probe writes first.
		const old = setup("range", {}, { appendBinary: false });
		old.adapter.failNext.set("writeBinary", "EACCES");
		expect(await probeLocalCaps(old.adapter as never)).toEqual({ appendBinary: false, localRead: "none" });
	});
});
