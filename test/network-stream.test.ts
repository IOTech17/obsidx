import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { aesCtrEncrypt, computeShardHash, generateFileKey } from "../src/internxt/crypto";
import { type HttpRequest, InternxtHttpError, makeResponse } from "../src/internxt/http";
import {
	DOWNLOAD_CHUNK,
	MULTIPART_THRESHOLD,
	NetworkClient,
	RangeUnsupportedError,
	UPLOAD_PART,
} from "../src/internxt/network";
import type { ByteSource, Session } from "../src/internxt/types";

/*
 * Streamed transfers (uploadStream / downloadStream) against a fake bucket
 * that keeps the ciphertext, so everything goes through the real crypto.
 * The multipart wire format is pinned to rclone-adapter buckets/multipart.go,
 * start.go, transfer.go and finish.go.
 */

const session: Session = {
	token: "tok",
	email: "e@x",
	userId: "uid",
	bridgeUser: "bridge",
	bucket: "5f1e2d3c4b5a69788796a5b4",
	rootFolderUuid: "root",
	mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
};
const GW = "https://gw";
const NET = `${GW}/network`;
const START = `${NET}/v2/buckets/${session.bucket}/files/start`;
const FINISH = `${NET}/v2/buckets/${session.bucket}/files/finish`;
const INFO = `${NET}/buckets/${session.bucket}/files/net-id/info`;

const bucketHeaders = {
	Authorization: expect.stringMatching(/^Basic /) as unknown,
	"internxt-version": "1.0",
	"internxt-client": "obsidx",
};

function expectSame(a: Uint8Array, b: Uint8Array): void {
	expect(a.length).toBe(b.length);
	expect(Buffer.compare(a, b)).toBe(0);
}

interface BucketOptions {
	/** Answer every ranged GET with 200 and the whole shard. */
	ignoreRange?: boolean;
	/** Ignore Range only from this offset on. */
	ignoreRangeFrom?: number;
	/** Omit the etag header on part PUTs and shard GETs. */
	noEtag?: boolean;
	/** The shard url of these info generations answers 403 (expired). */
	expiredGenerations?: number[];
	/** Throw (transport rejection) on these positions in `seen` (0-based; `seen` may be cleared by the test). */
	rejectRequests?: number[];
	/** Rewrites a 206 before it is sent. */
	tamper?: (res: { status: number; headers: Record<string, string>; body: Uint8Array }) => void;
	/** Hash the info reports instead of the real one. */
	infoHash?: string;
}

/** Fake gateway + S3: start/PUT/finish store the ciphertext, info/GET serve it with Range support. */
function fakeBucket(opts: BucketOptions = {}) {
	const seen: HttpRequest[] = [];
	const store: { index?: string; blob?: Uint8Array; hash?: string; parts: Map<number, Uint8Array> } = {
		parts: new Map(),
	};
	let generation = 0;
	const reply = (status: number, body: unknown = "", headers: Record<string, string> = {}) => {
		const bytes =
			body instanceof Uint8Array
				? body
				: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
		return makeResponse(status, headers, bytes.slice().buffer);
	};
	const transport = async (req: HttpRequest) => {
		seen.push(req);
		if (opts.rejectRequests?.includes(seen.length - 1)) throw new Error("connection reset");
		const url = new URL(req.url);
		const path = `${url.origin}${url.pathname}`;
		if (req.method === "POST" && path === START) {
			const parts = Number(url.searchParams.get("multiparts"));
			if (parts === 1)
				return reply(200, { uploads: [{ index: 0, uuid: "shard-uuid", url: "https://s3.test/put" }] });
			const urls = Array.from({ length: parts }, (_, i) => `https://s3.test/part/${i + 1}?X-Amz-Signature=sig`);
			return reply(200, { uploads: [{ index: 0, uuid: "shard-uuid", url: "", urls, UploadId: "upload-1" }] });
		}
		if (req.method === "PUT" && path === "https://s3.test/put") {
			store.blob = (req.body as Uint8Array).slice();
			return reply(200, "", opts.noEtag ? {} : { ETag: '"single"' });
		}
		const part = /^https:\/\/s3\.test\/part\/(\d+)$/.exec(path);
		if (req.method === "PUT" && part) {
			store.parts.set(Number(part[1]), (req.body as Uint8Array).slice());
			return reply(200, "", opts.noEtag ? {} : { ETag: `"etag-${part[1]}"` });
		}
		if (req.method === "POST" && path === FINISH) {
			const b = JSON.parse(req.body as string) as {
				index: string;
				shards: { hash: string; parts?: { PartNumber: number; ETag: string }[] }[];
			};
			const shard = b.shards[0]!;
			if (shard.parts) {
				const chunks = shard.parts.map((p) => {
					expect(p.ETag).toBe(`etag-${p.PartNumber}`);
					return store.parts.get(p.PartNumber)!;
				});
				store.blob = new Uint8Array(Buffer.concat(chunks));
			}
			store.index = b.index;
			store.hash = shard.hash;
			return reply(200, { id: "net-id", bucket: session.bucket, index: b.index });
		}
		if (req.method === "GET" && path === INFO) {
			generation++;
			return reply(200, {
				id: "net-id",
				bucket: session.bucket,
				index: store.index,
				size: String(store.blob!.length),
				shards: [{ index: 0, hash: opts.infoHash ?? store.hash, url: `https://s3.test/get/${generation}` }],
			});
		}
		const get = /^https:\/\/s3\.test\/get\/(\d+)$/.exec(path);
		if (req.method === "GET" && get) {
			if (opts.expiredGenerations?.includes(Number(get[1]))) return reply(403, "Request has expired");
			const blob = store.blob!;
			const etag: Record<string, string> = opts.noEtag ? {} : { ETag: '"whole"' };
			const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers?.Range ?? "");
			const start = range ? Number(range[1]) : 0;
			const ignored =
				opts.ignoreRange === true || (opts.ignoreRangeFrom !== undefined && start >= opts.ignoreRangeFrom);
			if (!range || ignored) return reply(200, blob, etag);
			const end = range[2] ? Math.min(Number(range[2]), blob.length - 1) : blob.length - 1;
			const res = {
				status: 206,
				headers: { ...etag, "Content-Range": `bytes ${start}-${end}/${blob.length}` },
				body: blob.slice(start, end + 1),
			};
			opts.tamper?.(res);
			return reply(res.status, res.body, res.headers);
		}
		return reply(599, `no route for ${req.method} ${path}`);
	};
	const client = new NetworkClient(transport, GW);
	const calls = () => seen.map((r) => `${r.method} ${r.url.replace(/\?.*$/, "")}`);
	return { client, seen, store, calls };
}

/** ByteSource over `data` that records every read and the seal. */
function source(data: Uint8Array, seal?: () => Promise<void>) {
	const log: string[] = [];
	const src: ByteSource = {
		size: data.length,
		read: async (offset, length) => {
			log.push(`read ${offset}+${length}`);
			return data.slice(offset, offset + length);
		},
		seal: async () => {
			log.push("seal");
			await seal?.();
		},
	};
	return { src, log };
}

/** Sink collecting the chunks. */
function collector() {
	const chunks: Uint8Array[] = [];
	return {
		chunks,
		sink: async (c: Uint8Array) => {
			chunks.push(c.slice());
		},
		bytes: () => new Uint8Array(Buffer.concat(chunks)),
	};
}

it("chunk sizes: parts are the S3 minimum, and both are whole AES blocks", () => {
	expect(UPLOAD_PART).toBe(5 * 1024 * 1024);
	expect(DOWNLOAD_CHUNK).toBe(4 * 1024 * 1024);
	expect(UPLOAD_PART % 16).toBe(0);
	expect(DOWNLOAD_CHUNK % 16).toBe(0);
});

describe("NetworkClient.uploadStream (multipart, as rclone-adapter; 100 MiB and more)", () => {
	/** The smallest size multipart is allowed for (V12b/c), plus a tail; three parts of PART. */
	const SIZE = MULTIPART_THRESHOLD + 150;
	const PART = 40 * 1024 * 1024;
	const LAST = SIZE - 2 * PART;
	const plain = new Uint8Array(SIZE);
	plain.set(randomBytes(4096), 0);
	plain.set(randomBytes(4096), SIZE - 4096);
	const parts = (b: { seen: HttpRequest[] }) => b.seen.filter((r) => r.url.startsWith("https://s3.test/part/"));

	it("start?multiparts=n with ONE total-size spec, PUTs each part in order, finishes with UploadId and ETags", async () => {
		const b = fakeBucket();
		const { src, log } = source(plain);
		const res = await b.client.uploadStream(session, src, PART);
		expect(res).toEqual({ fileId: "net-id", size: SIZE });

		expect(b.calls()).toEqual([
			`POST ${START}`,
			"PUT https://s3.test/part/1",
			"PUT https://s3.test/part/2",
			"PUT https://s3.test/part/3",
			`POST ${FINISH}`,
		]);
		const [start, p1, p2, p3, finish] = b.seen as [HttpRequest, HttpRequest, HttpRequest, HttpRequest, HttpRequest];
		expect(start.url).toBe(`${START}?multiparts=3`);
		expect(start.headers).toMatchObject(bucketHeaders);
		expect(JSON.parse(start.body as string)).toEqual({ uploads: [{ index: 0, size: SIZE }] });
		for (const p of [p1, p2, p3]) {
			expect(p.url).toMatch(/\?X-Amz-Signature=sig$/);
			expect(p.headers).toEqual({ "internxt-client": "obsidx", "Content-Type": "application/octet-stream" });
		}
		expect([p1, p2, p3].map((p) => (p.body as Uint8Array).length)).toEqual([PART, PART, LAST]);

		// The parts are the whole-file AES-CTR ciphertext, cut at part boundaries.
		const body = JSON.parse(finish.body as string) as {
			index: string;
			shards: [{ uuid: string; hash: string; UploadId: string; parts: unknown[] }];
		};
		const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, body.index);
		const cipher = await aesCtrEncrypt(key, iv, plain);
		expectSame(Buffer.concat([p1, p2, p3].map((p) => p.body as Uint8Array)), cipher);

		expect(finish.headers).toMatchObject(bucketHeaders);
		expect(body).toEqual({
			index: body.index,
			shards: [
				{
					uuid: "shard-uuid",
					hash: computeShardHash(cipher),
					UploadId: "upload-1",
					parts: [
						{ PartNumber: 1, ETag: "etag-1" },
						{ PartNumber: 2, ETag: "etag-2" },
						{ PartNumber: 3, ETag: "etag-3" },
					],
				},
			],
		});
		expect(body.index).toMatch(/^[0-9a-f]{64}$/);
		// Go MultipartShard / CompletedPart field order.
		expect(Object.keys(body.shards[0])).toEqual(["uuid", "hash", "UploadId", "parts"]);
		expect(Object.keys(body.shards[0].parts[0] as object)).toEqual(["PartNumber", "ETag"]);

		expect(log).toEqual([`read 0+${PART}`, `read ${PART}+${PART}`, `read ${2 * PART}+${LAST}`, "seal"]);
	}, 60_000);

	it("round-trips through downloadStream (ranged)", async () => {
		const b = fakeBucket();
		await b.client.uploadStream(session, source(plain).src, PART);
		const c = collector();
		expect(await b.client.downloadStream(session, "net-id", c.sink, 32 * 1024 * 1024)).toEqual({ size: SIZE });
		expectSame(c.bytes(), plain);
	}, 60_000);

	it("refuses a source below MULTIPART_THRESHOLD before any request (the server answers 400, probe V12b/c)", async () => {
		const b = fakeBucket();
		for (const size of [150, MULTIPART_THRESHOLD - 1]) {
			const src: ByteSource = { size, read: () => Promise.reject(new Error("no read expected")) };
			await expect(b.client.uploadStream(session, src, 64)).rejects.toThrow(/multipart is refused below/);
		}
		expect(b.seen).toHaveLength(0);
	});

	it("a rejected seal aborts before finish and is rethrown unchanged", async () => {
		const b = fakeBucket();
		const err = new Error("hash-mismatch");
		const { src } = source(plain, () => Promise.reject(err));
		await expect(b.client.uploadStream(session, src, PART)).rejects.toBe(err);
		expect(b.calls()).not.toContain(`POST ${FINISH}`);
	}, 60_000);

	it("a part PUT that fails at the transport is resent with the same ciphertext, without re-reading", async () => {
		const b = fakeBucket({ rejectRequests: [2] }); // start, part 1, part 2 (rejected), part 2 again
		const { src, log } = source(plain);
		await b.client.uploadStream(session, src, PART);
		expect(b.calls().slice(1, 5)).toEqual([
			"PUT https://s3.test/part/1",
			"PUT https://s3.test/part/2",
			"PUT https://s3.test/part/2",
			"PUT https://s3.test/part/3",
		]);
		expect(b.seen[3]!.body).toBe(b.seen[2]!.body);
		expect(log).toEqual([`read 0+${PART}`, `read ${PART}+${PART}`, `read ${2 * PART}+${LAST}`, "seal"]);
	}, 60_000);

	it("gives up after two transport retries of a part", async () => {
		const b = fakeBucket({ rejectRequests: [1, 2, 3] });
		await expect(b.client.uploadStream(session, source(plain).src, PART)).rejects.toThrow(/network error/);
		expect(b.calls()).not.toContain(`POST ${FINISH}`);
		expect(parts(b)).toHaveLength(3);
	}, 60_000);

	it("throws without finishing when a part PUT exposes no ETag", async () => {
		const b = fakeBucket({ noEtag: true });
		await expect(b.client.uploadStream(session, source(plain).src, PART)).rejects.toThrow("transfer: no ETag");
		expect(b.calls()).toEqual([`POST ${START}`, "PUT https://s3.test/part/1"]);
	}, 60_000);

	it("rejects a start response with the wrong url count or a non-https part url before any PUT", async () => {
		const bad = (uploads: unknown) => {
			const seen: string[] = [];
			const client = new NetworkClient(async (req) => {
				seen.push(req.method);
				return makeResponse(200, {}, new TextEncoder().encode(JSON.stringify({ uploads })).buffer);
			}, GW);
			return { client, seen };
		};
		const cases: [unknown, RegExp][] = [
			[[{ uuid: "u", UploadId: "x", urls: ["https://a", "https://b"] }], /expected 3 part urls, got 2/],
			[[], /expected 1 upload entry, got 0/],
			[
				[
					{ uuid: "u", UploadId: "x", urls: ["https://a", "https://b", "https://c"] },
					{ uuid: "v", urls: [] },
				],
				/expected 1 upload entry, got 2/,
			],
			[[{ uuid: "u", urls: ["https://a", "https://b", "https://c"] }], /no uuid or UploadId/],
			[[{ uuid: "u", UploadId: "x", urls: ["https://a", "http://b", "https://c"] }], /not https/],
		];
		const unread: ByteSource = { size: SIZE, read: () => Promise.reject(new Error("no read expected")) };
		for (const [uploads, message] of cases) {
			const { client, seen } = bad(uploads);
			await expect(client.uploadStream(session, unread, PART)).rejects.toThrow(message);
			expect(seen).toEqual(["POST"]);
		}
	});

	it("rejects an empty source, a bad part size, too many parts and a short read", async () => {
		const b = fakeBucket();
		const unread: ByteSource = { size: SIZE, read: () => Promise.reject(new Error("no read expected")) };
		await expect(b.client.uploadStream(session, source(new Uint8Array(0)).src)).rejects.toThrow(/0-byte/);
		await expect(b.client.uploadStream(session, unread, 0)).rejects.toThrow(/part size/);
		await expect(b.client.uploadStream(session, unread, SIZE)).rejects.toThrow(/part size/);
		await expect(b.client.uploadStream(session, unread, 1024)).rejects.toThrow(/102401 parts/);
		expect(b.seen).toHaveLength(0);
		const short: ByteSource = { size: SIZE, read: async (o, l) => plain.slice(o, Math.min(o + l, PART + 36)) };
		await expect(b.client.uploadStream(session, short, PART)).rejects.toThrow(
			new RegExp(`returned 36 bytes at ${PART}, expected ${PART}`),
		);
		expect(b.calls()).not.toContain(`POST ${FINISH}`);
	}, 60_000);
});

describe("NetworkClient.downloadStream (ranged GETs)", () => {
	const data = new Uint8Array(randomBytes(100));

	/** Bucket holding `data`; `rejectRequests` applies from the download on. */
	async function uploaded({ rejectRequests, ...opts }: BucketOptions = {}) {
		const live: BucketOptions = opts;
		const b = fakeBucket(live);
		await b.client.uploadFile(session, data);
		b.seen.length = 0;
		live.rejectRequests = rejectRequests;
		return b;
	}
	const ranges = (b: ReturnType<typeof fakeBucket>) =>
		b.seen.filter((r) => r.url.includes("/get/")).map((r) => r.headers?.Range ?? "none");

	it("GETs info then each chunk with an exact Range and internxt-client, decrypting as it goes", async () => {
		const b = await uploaded();
		const c = collector();
		expect(await b.client.downloadStream(session, "net-id", c.sink, 32)).toEqual({ size: 100 });
		expect(b.calls()[0]).toBe(`GET ${INFO}`);
		expect(b.seen[0]!.headers).toMatchObject(bucketHeaders);
		expect(ranges(b)).toEqual(["bytes=0-31", "bytes=32-63", "bytes=64-95", "bytes=96-99"]);
		expect(b.seen[1]!.headers).toEqual({ "internxt-client": "obsidx", Range: "bytes=0-31" });
		expect(c.chunks.map((x) => x.length)).toEqual([32, 32, 32, 4]);
		expectSame(c.bytes(), data);
	});

	it("decrypts correctly with chunks that are not multiples of 16", async () => {
		const b = await uploaded();
		const c = collector();
		await b.client.downloadStream(session, "net-id", c.sink, 21);
		expect(c.chunks).toHaveLength(5);
		expectSame(c.bytes(), data);
	});

	it("a file no larger than one chunk is a plain GET without Range", async () => {
		const b = await uploaded();
		const c = collector();
		await b.client.downloadStream(session, "net-id", c.sink, 100);
		expect(ranges(b)).toEqual(["none"]);
		expectSame(c.bytes(), data);
	});

	it("accepts a 200 (Range ignored) at offset 0 as the whole shard, handed over in chunk slices", async () => {
		const b = await uploaded({ ignoreRange: true });
		const c = collector();
		await b.client.downloadStream(session, "net-id", c.sink, 32);
		expect(ranges(b)).toEqual(["bytes=0-31"]);
		expect(c.chunks.map((x) => x.length)).toEqual([32, 32, 32, 4]);
		expectSame(c.bytes(), data);
	});

	it("throws RangeUnsupportedError on a 200 past the first chunk", async () => {
		const b = await uploaded({ ignoreRangeFrom: 32 });
		const c = collector();
		await expect(b.client.downloadStream(session, "net-id", c.sink, 32)).rejects.toBeInstanceOf(
			RangeUnsupportedError,
		);
		expect(c.chunks).toHaveLength(1);
	});

	it.each<[string, BucketOptions["tamper"]]>([
		["a wrong content-range start", (r) => (r.headers["Content-Range"] = "bytes 1-32/100")],
		["a wrong total", (r) => (r.headers["Content-Range"] = r.headers["Content-Range"]!.replace("/100", "/101"))],
		["no content-range", (r) => delete r.headers["Content-Range"]],
		["a short body", (r) => (r.body = r.body.subarray(1))],
		["a 204", (r) => (r.status = 204)],
	])("throws on a bad partial response (%s)", async (_label, tamper) => {
		const b = await uploaded({ tamper });
		await expect(b.client.downloadStream(session, "net-id", collector().sink, 32)).rejects.toThrow(
			"download: bad partial response",
		);
	});

	it("parses content-range case-insensitively", async () => {
		const b = await uploaded({
			tamper: (r) => (r.headers["Content-Range"] = r.headers["Content-Range"]!.replace("bytes", "BYTES")),
		});
		const c = collector();
		expect(await b.client.downloadStream(session, "net-id", c.sink, 32)).toEqual({ size: 100 });
		expectSame(c.bytes(), data);
	});

	it("re-reads the info once on a 403 (expired url) and resumes at the same offset", async () => {
		// The first info is generation 1; its url expires.
		const b = await uploaded({ expiredGenerations: [1] });
		const c = collector();
		await b.client.downloadStream(session, "net-id", c.sink, 64);
		expect(b.calls()).toEqual([
			`GET ${INFO}`,
			"GET https://s3.test/get/1",
			`GET ${INFO}`,
			"GET https://s3.test/get/2",
			"GET https://s3.test/get/2",
		]);
		expect(ranges(b)).toEqual(["bytes=0-63", "bytes=0-63", "bytes=64-99"]);
		expectSame(c.bytes(), data);
	});

	it("refuses to resume when the refreshed info describes another shard", async () => {
		const b = await uploaded({ expiredGenerations: [1] });
		const real = b.client.transport;
		let infos = 0;
		const client = new NetworkClient(async (req) => {
			const res = await real(req);
			if (!req.url.endsWith("/info") || ++infos === 1) return res;
			const info = res.json() as Record<string, unknown>;
			return makeResponse(
				200,
				{},
				new TextEncoder().encode(JSON.stringify({ ...info, index: "ef".repeat(32) })).buffer,
			);
		}, GW);
		await expect(client.downloadStream(session, "net-id", collector().sink, 64)).rejects.toThrow(
			/changed during the download/,
		);
	});

	it("gives up on a second 403", async () => {
		const b = await uploaded({ expiredGenerations: [1, 2] });
		const err = await b.client.downloadStream(session, "net-id", collector().sink, 64).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(InternxtHttpError);
		expect((err as InternxtHttpError).status).toBe(403);
		expect((err as Error).message).not.toContain("s3.test");
	});

	it("retries a chunk twice after a transport rejection, then gives up", async () => {
		const ok = await uploaded({ rejectRequests: [2, 3] }); // info, chunk 0, chunk 1 x2 rejected, chunk 1
		const c = collector();
		await ok.client.downloadStream(session, "net-id", c.sink, 64);
		expectSame(c.bytes(), data);
		expect(ranges(ok)).toEqual(["bytes=0-63", "bytes=64-99", "bytes=64-99", "bytes=64-99"]);

		const ko = await uploaded({ rejectRequests: [2, 3, 4] });
		await expect(ko.client.downloadStream(session, "net-id", collector().sink, 64)).rejects.toThrow(
			/network error/,
		);
	});

	it("checks the shard hash after the last chunk: the chunks already handed over are unverified", async () => {
		const b = await uploaded({ infoHash: "0".repeat(40) });
		const c = collector();
		await expect(b.client.downloadStream(session, "net-id", c.sink, 32)).rejects.toThrow(/hash mismatch/);
		expect(c.chunks).toHaveLength(4);
	});

	it("a size mismatch on the plain GET throws before the sink", async () => {
		const b = await uploaded();
		b.store.blob = b.store.blob!.subarray(0, 99);
		const real = b.client.transport;
		const client = new NetworkClient(async (req) => {
			const res = await real(req);
			if (!req.url.endsWith("/info")) return res;
			const info = res.json() as Record<string, unknown>;
			return makeResponse(200, {}, new TextEncoder().encode(JSON.stringify({ ...info, size: 100 })).buffer);
		}, GW);
		const c = collector();
		await expect(client.downloadStream(session, "net-id", c.sink, 128)).rejects.toThrow(/size mismatch/);
		expect(c.chunks).toHaveLength(0);
	});

	it("a sink rejection stops the download", async () => {
		const b = await uploaded();
		const err = new Error("disk full");
		await expect(b.client.downloadStream(session, "net-id", () => Promise.reject(err), 32)).rejects.toBe(err);
		expect(ranges(b)).toEqual(["bytes=0-31"]);
	});

	it("size 0: info only, the sink is never called", async () => {
		const client = new NetworkClient(async () =>
			makeResponse(
				200,
				{},
				new TextEncoder().encode(JSON.stringify({ index: "ab", size: "0", shards: [] })).buffer,
			),
		);
		const c = collector();
		expect(await client.downloadStream(session, "f", c.sink)).toEqual({ size: 0 });
		expect(c.chunks).toHaveLength(0);
	});

	it("rejects a bad chunk size, a missing shard and a non-https shard url", async () => {
		const info = (shards: unknown) =>
			new NetworkClient(async () =>
				makeResponse(
					200,
					{},
					new TextEncoder().encode(JSON.stringify({ index: "ab", size: 3, shards })).buffer,
				),
			);
		await expect(info([]).downloadStream(session, "f", collector().sink, 0)).rejects.toThrow(/chunk size/);
		await expect(info([]).downloadStream(session, "f", collector().sink)).rejects.toThrow(/no shards/);
		await expect(
			info([{ index: 0, hash: "h", url: "http://s3/get" }]).downloadStream(session, "f", collector().sink),
		).rejects.toThrow(/not https/);
	});
});

describe("NetworkClient.probeRangedDownload", () => {
	async function probe(opts: BucketOptions) {
		const b = fakeBucket(opts);
		await b.client.uploadFile(session, new Uint8Array(randomBytes(40)));
		b.seen.length = 0;
		const res = await b.client.probeRangedDownload(session, "net-id");
		return { res, b };
	}

	it("GETs bytes=0-0 and reports a 206 with the right content-range and the etag header", async () => {
		const { res, b } = await probe({});
		expect(res).toEqual({ ranged: true, etag: true });
		expect(b.seen[1]!.headers).toEqual({ "internxt-client": "obsidx", Range: "bytes=0-0" });
	});

	it("reports ranged false when the server ignores Range, etag false without the header", async () => {
		expect((await probe({ ignoreRange: true })).res).toEqual({ ranged: false, etag: true });
		expect((await probe({ noEtag: true })).res).toEqual({ ranged: true, etag: false });
		expect((await probe({ tamper: (r) => (r.headers["Content-Range"] = "bytes 0-0/41") })).res.ranged).toBe(false);
	});

	it("throws for a file with no shard", async () => {
		const client = new NetworkClient(async () =>
			makeResponse(200, {}, new TextEncoder().encode(JSON.stringify({ index: "ab", size: 0 })).buffer),
		);
		await expect(client.probeRangedDownload(session, "f")).rejects.toThrow(/no shard/);
	});
});
