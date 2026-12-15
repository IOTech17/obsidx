import { beforeEach, describe, expect, it, vi } from "vitest";

import { type HttpRequest, InternxtHttpError, makeResponse } from "../src/internxt/http";
import { MULTIPART_THRESHOLD, NetworkClient } from "../src/internxt/network";
import type { Session } from "../src/internxt/types";

// Fake crypto: deterministic and reversible, so the tests pin the call
// sequence and data flow without depending on the real primitives.
const INDEX = "ab".repeat(32);
vi.mock("../src/internxt/crypto", () => {
	const xor = async (key: Uint8Array, _iv: Uint8Array, data: Uint8Array) => data.map((b) => b ^ key[0]!);
	return {
		generateRandomIndex: vi.fn(() => "ab".repeat(32)),
		generateFileKey: vi.fn(async (_m: string, _b: string, indexHex: string) => ({
			key: new Uint8Array([indexHex === "ab".repeat(32) ? 0x5a : 0x33]),
			iv: new Uint8Array(16),
		})),
		aesCtrEncrypt: vi.fn(xor),
		aesCtrDecrypt: vi.fn(xor),
		computeShardHash: vi.fn((enc: Uint8Array) => `hash:${Array.from(enc).join(",")}`),
		bucketAuthHeader: vi.fn((user: string, id: string) => `Basic ${user}:${id}`),
	};
});

const crypto = await import("../src/internxt/crypto");

const session: Session = {
	token: "tok",
	email: "e@x",
	userId: "uid",
	bridgeUser: "bridge",
	bucket: "bucket1",
	rootFolderUuid: "root",
	mnemonic: "secret words",
};

type Reply = [number, string | Uint8Array];

function scripted(replies: Reply[]) {
	const seen: HttpRequest[] = [];
	const transport = async (req: HttpRequest) => {
		seen.push(req);
		const [status, body] = replies.shift()!;
		const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
		return makeResponse(status, {}, bytes.slice().buffer);
	};
	return { transport, seen };
}

const bucketHeaders = {
	Authorization: "Basic bridge:uid",
	"internxt-version": "1.0",
	"internxt-client": "obsidx",
};

beforeEach(() => vi.clearAllMocks());

describe("NetworkClient.uploadFile", () => {
	it("starts, PUTs ciphertext to the presigned url, then finishes", async () => {
		const plain = new Uint8Array([1, 2, 3]);
		const cipher = plain.map((b) => b ^ 0x5a);
		const { transport, seen } = scripted([
			[200, JSON.stringify({ uploads: [{ index: 0, uuid: "shard-uuid", url: "https://s3/put", urls: null }] })],
			[200, ""],
			[200, JSON.stringify({ id: "net-file-id", bucket: "bucket1", index: INDEX })],
		]);
		const res = await new NetworkClient(transport, "https://gw").uploadFile(session, plain);
		expect(res).toEqual({ fileId: "net-file-id", size: 3 });

		expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
			"POST https://gw/network/v2/buckets/bucket1/files/start?multiparts=1",
			"PUT https://s3/put",
			"POST https://gw/network/v2/buckets/bucket1/files/finish",
		]);

		const [start, put, finish] = seen as [HttpRequest, HttpRequest, HttpRequest];
		expect(start.headers).toMatchObject(bucketHeaders);
		expect(JSON.parse(start.body as string)).toEqual({ uploads: [{ index: 0, size: 3 }] });

		expect(put.headers).toEqual({ "internxt-client": "obsidx", "Content-Type": "application/octet-stream" });
		expect(put.body).toEqual(cipher);

		expect(finish.headers).toMatchObject(bucketHeaders);
		expect(JSON.parse(finish.body as string)).toEqual({
			index: INDEX,
			shards: [{ hash: `hash:${Array.from(cipher).join(",")}`, uuid: "shard-uuid" }],
		});

		expect(crypto.generateFileKey).toHaveBeenCalledWith("secret words", "bucket1", INDEX);
		expect(crypto.bucketAuthHeader).toHaveBeenCalledWith("bridge", "uid");
	});

	it("prefers urls[0] over url", async () => {
		const { transport, seen } = scripted([
			[
				200,
				JSON.stringify({ uploads: [{ index: 0, uuid: "u", url: "https://s3/old", urls: ["https://s3/new"] }] }),
			],
			[200, ""],
			[200, JSON.stringify({ id: "id" })],
		]);
		await new NetworkClient(transport).uploadFile(session, new Uint8Array([9]));
		expect(seen[1]!.url).toBe("https://s3/new");
	});

	it("rejects empty and multipart-sized inputs without any request", async () => {
		const { transport, seen } = scripted([]);
		const client = new NetworkClient(transport);
		await expect(client.uploadFile(session, new Uint8Array(0))).rejects.toThrow(/0-byte/);
		await expect(client.uploadFile(session, { byteLength: MULTIPART_THRESHOLD } as Uint8Array)).rejects.toThrow(
			/multipart/,
		);
		expect(seen).toHaveLength(0);
	});

	it.each(["http://s3/put", "file:///etc/passwd", "not a url", undefined])(
		"refuses a presigned url that is not https (%s)",
		async (url) => {
			const { transport, seen } = scripted([[200, JSON.stringify({ uploads: [{ index: 0, uuid: "u", url }] })]]);
			await expect(new NetworkClient(transport).uploadFile(session, new Uint8Array([1]))).rejects.toThrow(
				/not https/,
			);
			expect(seen).toHaveLength(1);
		},
	);

	it("does not finish when the PUT fails", async () => {
		const { transport, seen } = scripted([
			[200, JSON.stringify({ uploads: [{ index: 0, uuid: "u", url: "https://s3/put" }] })],
			[403, "denied"],
		]);
		await expect(new NetworkClient(transport).uploadFile(session, new Uint8Array([1]))).rejects.toBeInstanceOf(
			InternxtHttpError,
		);
		expect(seen).toHaveLength(2);
	});
});

describe("NetworkClient.downloadFile", () => {
	const fileIndex = "cd".repeat(32);
	const plain = new Uint8Array([10, 20, 30]);
	const cipher = plain.map((b) => b ^ 0x33);
	const info = (hash: string, size: number | string = 3) =>
		JSON.stringify({
			id: "f",
			bucket: "bucket1",
			index: fileIndex,
			size,
			shards: [{ index: 0, hash, url: "https://s3/get" }],
		});

	it("fetches info, downloads the shard, verifies and decrypts", async () => {
		const { transport, seen } = scripted([
			[200, info(`hash:${Array.from(cipher).join(",")}`)],
			[200, cipher],
		]);
		const out = await new NetworkClient(transport, "https://gw").downloadFile(session, "f");
		expect(out).toEqual(plain);

		expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
			"GET https://gw/network/buckets/bucket1/files/f/info",
			"GET https://s3/get",
		]);
		expect(seen[0]!.headers).toMatchObject(bucketHeaders);
		expect(seen[1]!.headers).toEqual({ "internxt-client": "obsidx" });
		expect(crypto.generateFileKey).toHaveBeenCalledWith("secret words", "bucket1", fileIndex);
	});

	it("throws on hash mismatch before decrypting", async () => {
		const { transport } = scripted([
			[200, info("hash:wrong")],
			[200, cipher],
		]);
		await expect(new NetworkClient(transport).downloadFile(session, "f")).rejects.toThrow(/hash mismatch/);
		expect(crypto.aesCtrDecrypt).not.toHaveBeenCalled();
	});

	it.each([0, "0"])("returns empty bytes for size %j without fetching a shard", async (size) => {
		const { transport, seen } = scripted([[200, info("x", size)]]);
		expect(await new NetworkClient(transport).downloadFile(session, "f")).toEqual(new Uint8Array(0));
		expect(seen).toHaveLength(1);
	});

	it("rejects files at or above MULTIPART_THRESHOLD before fetching the shard", async () => {
		const { transport, seen } = scripted([[200, info("x", MULTIPART_THRESHOLD)]]);
		await expect(new NetworkClient(transport).downloadFile(session, "f")).rejects.toThrow(/too large/);
		expect(seen).toHaveLength(1);
	});

	it.each(["abc", -1, "", " ", null, false, 1.5, "0x10"])(
		"rejects an invalid size before fetching the shard (%s)",
		async (size) => {
			const { transport, seen } = scripted([
				[
					200,
					JSON.stringify({
						id: "f",
						index: fileIndex,
						size,
						shards: [{ index: 0, hash: "h", url: "https://s3/get" }],
					}),
				],
			]);
			await expect(new NetworkClient(transport).downloadFile(session, "f")).rejects.toThrow(/invalid size/);
			expect(seen).toHaveLength(1);
		},
	);

	it("refuses a shard url that is not https", async () => {
		const { transport, seen } = scripted([
			[
				200,
				JSON.stringify({
					id: "f",
					index: fileIndex,
					size: 3,
					shards: [{ index: 0, hash: "h", url: "http://s3/get" }],
				}),
			],
		]);
		await expect(new NetworkClient(transport).downloadFile(session, "f")).rejects.toThrow(/not https/);
		expect(seen).toHaveLength(1);
	});

	it("throws when there are no shards", async () => {
		const { transport } = scripted([[200, JSON.stringify({ id: "f", index: fileIndex, size: 3, shards: [] })]]);
		await expect(new NetworkClient(transport).downloadFile(session, "f")).rejects.toThrow(/no shards/);
	});
});
