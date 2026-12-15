/**
 * Bucket (network) transfers, ported from rclone-adapter buckets/
 * (start.go, transfer.go, finish.go, download.go, upload.go, multipart.go).
 * Whole-buffer single part (uploadFile/downloadFile, below MULTIPART_THRESHOLD)
 * and streamed transfers (uploadStream: multipart PUTs of UPLOAD_PART, only
 * at MULTIPART_THRESHOLD or more, the server refusing it below; downloadStream:
 * ranged GETs of DOWNLOAD_CHUNK) that never hold more than one chunk, so no
 * download carries a whole large file (Android requestUrl copies every body
 * through the Java heap). An upload below 100 MiB is always one body.
 *
 * Bucket calls (start, finish, info) send
 *   Authorization: crypto.bucketAuthHeader(session.bridgeUser, session.userId)
 *   internxt-version: NETWORK_VERSION ("1.0")
 *   internxt-client: CLIENT_NAME
 * Presigned PUT/GET URLs get no auth header. Go still sends internxt-client
 * on them (its clientHeaderTransport wraps every request), so we do too.
 * There is no HMAC field anywhere in the v2 start/finish protocol.
 */

import {
	aesCtrDecrypt,
	aesCtrEncrypt,
	bucketAuthHeader,
	computeShardHash,
	createCtr,
	generateFileKey,
	generateRandomIndex,
	shardHasher,
} from "./crypto";
import { CLIENT_NAME, DEFAULT_BASE_URL, Endpoints, NETWORK_VERSION } from "./endpoints";
import { type HttpResponse, type HttpTransport, InternxtHttpError, jsonRequest, NetworkError, request } from "./http";
import type {
	BucketFileInfo,
	ByteSink,
	ByteSource,
	CompletedPart,
	FinishUploadResponse,
	MultipartShard,
	Session,
	StartUploadResponse,
} from "./types";

/**
 * Go config.DefaultMultipartMinSize: at or above this, Go switches to multipart. Below it the server refuses
 * a multipart start (400 "Multipart is not allowed for files smaller than 100MB", probe V12b/c, 2026-10-06).
 */
export const MULTIPART_THRESHOLD = 100 * 1024 * 1024;

/** Ranged GET size of {@link NetworkClient.downloadStream}. A multiple of 16: chunks never start mid AES block. */
export const DOWNLOAD_CHUNK = 4 * 1024 * 1024;

/** Part size of {@link NetworkClient.uploadStream}: the S3 minimum for every part but the last. A multiple of 16. */
export const UPLOAD_PART = 5 * 1024 * 1024;

/** S3 limit on the number of parts of a multipart upload. */
const MAX_PARTS = 10_000;

/** Extra attempts of an idempotent chunk transfer (ranged GET, part PUT) after a transport rejection. */
const CHUNK_NETWORK_RETRIES = 2;

/**
 * The storage server answered a ranged GET with the whole shard (200) at a
 * point where that cannot be used: past the first chunk, or with a body that
 * is not the whole shard. The device must stay on whole-file downloads.
 */
export class RangeUnsupportedError extends Error {
	constructor() {
		super("download: the storage server ignored the Range header");
		this.name = "RangeUnsupportedError";
	}
}

interface ShardInfo {
	index: string;
	size: number;
	shard: { hash: string; url: string } | undefined;
}

/** `bytes a-b/total` (RFC 9110 content-range), or undefined. */
function parseContentRange(value: string | undefined): { start: number; end: number; total: number } | undefined {
	const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i.exec(value ?? "");
	if (!m) return undefined;
	return { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) };
}

/** Runs an idempotent transfer, retrying it after a transport rejection (request() already retries 408/429/5xx). */
async function retryNetwork<T>(run: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (e) {
			if (!(e instanceof NetworkError) || attempt >= CHUNK_NETWORK_RETRIES) throw e;
		}
	}
}

/**
 * A presigned transfer URL sent by the server, followed only over https so a
 * bad response cannot point the client at plain http or another scheme. The
 * URL is never put in the error: it carries the signature.
 */
function presignedUrl(url: string | undefined, operation: string): string {
	let protocol = "";
	try {
		protocol = new URL(url ?? "").protocol;
	} catch {
		// Not a URL: refused below.
	}
	if (url === undefined || protocol !== "https:")
		throw new Error(`${operation}: the server sent a transfer url that is not https`);
	return url;
}

export class NetworkClient {
	readonly endpoints: Endpoints;

	constructor(
		readonly transport: HttpTransport,
		baseUrl: string = DEFAULT_BASE_URL,
	) {
		this.endpoints = new Endpoints(baseUrl);
	}

	/**
	 * Encrypts and uploads `bytes` to the session bucket; returns the network
	 * file id to pass as `fileId` to DriveApi.createFileEntry/replaceFile.
	 *
	 * 1. index = generateRandomIndex(); {key, iv} = generateFileKey(mnemonic, bucket, index)
	 * 2. enc = aesCtrEncrypt(key, iv, bytes); hash = computeShardHash(enc)
	 * 3. POST start?multiparts=1 {uploads: [{index: 0, size}]} -> uploads[0] (url = urls[0] ?? url)
	 * 4. PUT enc to url (Content-Type: application/octet-stream)
	 * 5. POST finish {index, shards: [{hash, uuid}]} -> id
	 *
	 * Throws for empty input (0-byte files have no network object: create the
	 * entry without fileId) and for size >= MULTIPART_THRESHOLD (large files
	 * go through {@link uploadStream}).
	 *
	 * `beforeFinish` runs after the PUT and before finish; a rejection is
	 * rethrown unchanged and nothing is finished (ByteSource.seal).
	 */
	async uploadFile(
		session: Session,
		bytes: Uint8Array,
		beforeFinish?: () => Promise<void>,
	): Promise<{ fileId: string; size: number }> {
		const size = bytes.byteLength;
		if (size === 0) throw new Error("upload: 0-byte files have no network object; create the entry without fileId");
		if (size >= MULTIPART_THRESHOLD)
			throw new Error(`upload: ${size} bytes needs multipart upload (not supported)`);

		// Go encryptionSetup: the same hex index is used for key derivation and sent to finish.
		const index = generateRandomIndex();
		const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, index);
		const encrypted = await aesCtrEncrypt(key, iv, bytes);
		const hash = computeShardHash(encrypted);

		const start = await jsonRequest<Partial<StartUploadResponse> | undefined>(this.transport, {
			operation: "start upload",
			method: "POST",
			url: `${this.endpoints.startUpload(session.bucket)}?multiparts=1`,
			headers: this.bucketHeaders(session),
			json: { uploads: [{ index: 0, size }] },
		});
		const part = start?.uploads?.[0];
		if (!part) throw new Error("start upload: response has no uploads");
		if (typeof part.uuid !== "string" || part.uuid === "") throw new Error("start upload: response has no uuid");
		const uploadUrl = presignedUrl(part.urls?.[0] ?? part.url, "start upload");

		await request(this.transport, {
			operation: "transfer",
			method: "PUT",
			url: uploadUrl,
			headers: { "internxt-client": CLIENT_NAME, "Content-Type": "application/octet-stream" },
			body: encrypted,
		});

		await beforeFinish?.();
		return { fileId: await this.finish(session, index, { hash, uuid: part.uuid }), size };
	}

	/**
	 * Uploads `src` of MULTIPART_THRESHOLD bytes or more without ever
	 * holding more than one part (Go multipart.go, sequential). A smaller
	 * source throws before any request: the server refuses multipart below
	 * 100 MiB (probe V12b/c); InternxtClient sends it with
	 * {@link uploadFile} instead.
	 *
	 * 1. index, {key, iv} as in uploadFile
	 * 2. POST start?multiparts=n {uploads: [{index: 0, size}]}: ONE spec with
	 *    the total size -> uploads[0] {uuid, UploadId, urls[n]}
	 * 3. per part i: read, encrypt at offset i*partSize, hash the ciphertext,
	 *    PUT urls[i] -> ETag (quotes stripped)
	 * 4. src.seal() (a rejection aborts: finish is never called)
	 * 5. POST finish {index, shards: [{uuid, hash, UploadId, parts: [{PartNumber, ETag}]}]} -> id
	 *
	 * A failed part keeps its ciphertext and is resent as is (the source is
	 * read exactly once, in order). There is no abort endpoint: a failed
	 * upload leaves an unfinished S3 multipart upload that expires server side.
	 */
	async uploadStream(
		session: Session,
		src: ByteSource,
		partSize: number = UPLOAD_PART,
	): Promise<{ fileId: string; size: number }> {
		const size = src.size;
		if (!Number.isSafeInteger(size) || size < 0) throw new Error("upload: invalid source size");
		if (size === 0) throw new Error("upload: 0-byte files have no network object; create the entry without fileId");
		if (size < MULTIPART_THRESHOLD)
			throw new Error(`upload: multipart is refused below ${MULTIPART_THRESHOLD} bytes (got ${size})`);
		if (!Number.isSafeInteger(partSize) || partSize <= 0 || partSize >= size)
			throw new Error("upload: invalid part size");
		const read = async (offset: number, length: number): Promise<Uint8Array> => {
			const bytes = await src.read(offset, length);
			if (bytes.byteLength !== length)
				throw new Error(`upload: source returned ${bytes.byteLength} bytes at ${offset}, expected ${length}`);
			return bytes;
		};

		const n = Math.ceil(size / partSize);
		if (n > MAX_PARTS) throw new Error(`upload: ${size} bytes needs ${n} parts (limit ${MAX_PARTS})`);

		const index = generateRandomIndex();
		const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, index);
		const ctr = await createCtr(key, iv);
		const hasher = shardHasher();

		const start = await jsonRequest<Partial<StartUploadResponse> | undefined>(this.transport, {
			operation: "start upload",
			method: "POST",
			url: `${this.endpoints.startUpload(session.bucket)}?multiparts=${n}`,
			headers: this.bucketHeaders(session),
			json: { uploads: [{ index: 0, size }] },
		});
		const uploads = start?.uploads ?? [];
		const upload = uploads[0];
		if (uploads.length !== 1 || !upload)
			throw new Error(`start upload: expected 1 upload entry, got ${uploads.length}`);
		const { uuid, UploadId: uploadId, urls } = upload;
		if (urls?.length !== n) throw new Error(`start upload: expected ${n} part urls, got ${urls?.length ?? 0}`);
		if (typeof uuid !== "string" || typeof uploadId !== "string" || !uuid || !uploadId)
			throw new Error("start upload: response has no uuid or UploadId");
		const partUrls = urls.map((u) => presignedUrl(u, "start upload"));

		const parts: CompletedPart[] = [];
		for (const [i, partUrl] of partUrls.entries()) {
			const offset = i * partSize;
			const enc = await ctr.apply(offset, await read(offset, Math.min(partSize, size - offset)));
			hasher.update(enc);
			const res = await retryNetwork(() =>
				request(this.transport, {
					operation: "transfer",
					method: "PUT",
					url: partUrl,
					headers: { "internxt-client": CLIENT_NAME, "Content-Type": "application/octet-stream" },
					body: enc,
				}),
			);
			const etag = (res.headers.etag ?? "").replace(/^"+|"+$/g, "");
			if (!etag) throw new Error("transfer: no ETag");
			parts.push({ PartNumber: i + 1, ETag: etag });
		}

		await src.seal?.();
		const shard: MultipartShard = { uuid, hash: hasher.digest(), UploadId: uploadId, parts };
		return { fileId: await this.finish(session, index, shard), size };
	}

	/** POST finish with one shard; returns the network file id. */
	private async finish(session: Session, index: string, shard: { hash: string; uuid: string }): Promise<string> {
		const finish = await jsonRequest<Partial<FinishUploadResponse> | undefined>(this.transport, {
			operation: "finish upload",
			method: "POST",
			url: this.endpoints.finishUpload(session.bucket),
			headers: this.bucketHeaders(session),
			json: { index, shards: [shard] },
		});
		if (typeof finish?.id !== "string" || finish.id === "") throw new Error("finish upload: response has no id");
		return finish.id;
	}

	/**
	 * Downloads and decrypts a file (Go DownloadFile).
	 *
	 * 1. GET info -> {index, size, shards}; size 0 -> empty array;
	 *    size >= MULTIPART_THRESHOLD -> throw (not in Go, which streams)
	 * 2. GET shards[0].url (presigned)
	 * 3. verify computeShardHash(encrypted) === shards[0].hash, else throw
	 * 4. {key, iv} = generateFileKey(mnemonic, bucket, info.index); aesCtrDecrypt
	 */
	async downloadFile(session: Session, fileId: string): Promise<Uint8Array> {
		const info = await this.shardInfo(session, fileId);
		const size = info.size;
		if (size === 0) return new Uint8Array(0);
		// Same cap as upload: the whole file is held in memory (twice while
		// decrypting), which a multi-GB file would not survive on mobile.
		if (size >= MULTIPART_THRESHOLD)
			throw new Error(`download: ${size} bytes is too large (limit ${MULTIPART_THRESHOLD})`);
		const shard = info.shard;
		if (!shard) throw new Error(`download: no shards found for file ${fileId}`);

		const res = await request(this.transport, {
			operation: "shard download",
			method: "GET",
			url: presignedUrl(shard.url, "shard download"),
			headers: { "internxt-client": CLIENT_NAME },
		});
		const encrypted = new Uint8Array(res.arrayBuffer);

		// Go verifies the hash after streaming the decryption; we hold the whole
		// buffer, so we check before decrypting and never return unverified data.
		const hash = computeShardHash(encrypted);
		// eslint-disable-next-line security/detect-possible-timing-attacks -- integrity check against a public hash sent by the server, no secret is compared.
		if (hash !== shard.hash) {
			throw new Error(`download: hash mismatch for file ${fileId}: expected ${shard.hash}, got ${hash}`);
		}

		const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, info.index);
		return aesCtrDecrypt(key, iv, encrypted);
	}

	/**
	 * Downloads, decrypts and hands the plaintext to `sink` in order, holding
	 * one chunk at a time. Returns the size from the bucket info.
	 *
	 * Files up to `chunkSize` are one plain GET; larger ones are ranged GETs
	 * of `chunkSize` (each 206 must carry exactly the requested content-range
	 * and byte count). A 200 to the first ranged GET (Range ignored) is
	 * accepted only when its body is the whole shard; any other 200 throws
	 * {@link RangeUnsupportedError}. A transport rejection on a chunk is
	 * retried twice; a 403 (expired presigned url) re-reads the info once for
	 * a fresh url and resumes at the same offset.
	 *
	 * The shard hash is checked after the last chunk: EVERY byte given to
	 * `sink` is unverified until this resolves. On a rejection the caller
	 * must discard what it wrote.
	 */
	async downloadStream(
		session: Session,
		fileId: string,
		sink: ByteSink,
		chunkSize: number = DOWNLOAD_CHUNK,
	): Promise<{ size: number }> {
		if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error("download: invalid chunk size");
		const info = await this.shardInfo(session, fileId);
		const size = info.size;
		if (size === 0) return { size };
		if (!info.shard) throw new Error(`download: no shards found for file ${fileId}`);
		const hash = info.shard.hash;
		let url = presignedUrl(info.shard.url, "shard download");
		let refreshed = false;

		const { key, iv } = await generateFileKey(session.mnemonic, session.bucket, info.index);
		const ctr = await createCtr(key, iv);
		const hasher = shardHasher();
		const consume = async (offset: number, enc: Uint8Array): Promise<void> => {
			hasher.update(enc);
			await sink(await ctr.apply(offset, enc));
		};

		/** One GET of [start, end], retried; a 403 swaps in a fresh url once. */
		const get = async (start: number, end: number): Promise<HttpResponse> => {
			for (;;) {
				try {
					return await retryNetwork(() =>
						request(this.transport, {
							operation: "shard download",
							method: "GET",
							url,
							headers: {
								"internxt-client": CLIENT_NAME,
								...(size > chunkSize ? { Range: `bytes=${start}-${end}` } : {}),
							},
						}),
					);
				} catch (e) {
					if (!(e instanceof InternxtHttpError) || e.status !== 403 || refreshed) throw e;
					refreshed = true;
					const fresh = await this.shardInfo(session, fileId);
					if (fresh.index !== info.index || fresh.size !== size || fresh.shard?.hash !== hash)
						throw new Error(`download: file ${fileId} changed during the download`);
					url = presignedUrl(fresh.shard.url, "shard download");
				}
			}
		};

		for (let offset = 0; offset < size; offset += chunkSize) {
			const end = Math.min(offset + chunkSize, size) - 1;
			const res = await get(offset, end);
			const body = new Uint8Array(res.arrayBuffer);
			if (res.status === 200) {
				// No Range sent (small file) or the server ignored it: only usable as the whole shard, at the start.
				if (offset !== 0 || body.byteLength !== size) {
					if (size <= chunkSize) throw new Error(`download: size mismatch for file ${fileId}`);
					throw new RangeUnsupportedError();
				}
				for (let o = 0; o < size; o += chunkSize) await consume(o, body.subarray(o, o + chunkSize));
				break;
			}
			const range = parseContentRange(res.headers["content-range"]);
			if (
				res.status !== 206 ||
				range?.start !== offset ||
				range.end !== end ||
				range.total !== size ||
				body.byteLength !== end - offset + 1
			)
				throw new RangeError("download: bad partial response");
			await consume(offset, body);
		}

		const got = hasher.digest();
		// eslint-disable-next-line security/detect-possible-timing-attacks -- integrity check against a public hash sent by the server, no secret is compared.
		if (got !== hash) throw new Error(`download: hash mismatch for file ${fileId}: expected ${hash}, got ${got}`);
		return { size };
	}

	/**
	 * GET bytes=0-0 on the file's shard: whether the storage server honours
	 * Range through this transport (206 with `bytes 0-0/size` and one byte),
	 * and whether the response exposes an `etag` header (stand-in for the
	 * part PUT's, see uploadStream). Transport errors propagate.
	 */
	async probeRangedDownload(session: Session, fileId: string): Promise<{ ranged: boolean; etag: boolean }> {
		const info = await this.shardInfo(session, fileId);
		if (info.size === 0 || !info.shard) throw new Error(`probe: file ${fileId} has no shard to probe`);
		const res = await request(this.transport, {
			operation: "shard range probe",
			method: "GET",
			url: presignedUrl(info.shard.url, "shard range probe"),
			headers: { "internxt-client": CLIENT_NAME, Range: "bytes=0-0" },
		});
		const range = parseContentRange(res.headers["content-range"]);
		const ranged =
			res.status === 206 &&
			range?.start === 0 &&
			range.end === 0 &&
			range.total === info.size &&
			res.arrayBuffer.byteLength === 1;
		return { ranged, etag: Boolean(res.headers.etag) };
	}

	/** GET info, with the size validated. */
	private async shardInfo(session: Session, fileId: string): Promise<ShardInfo> {
		const info = await jsonRequest<BucketFileInfo>(this.transport, {
			operation: "get bucket file info",
			method: "GET",
			url: this.endpoints.bucketFileInfo(session.bucket, fileId),
			headers: this.bucketHeaders(session),
		});
		// Only a number or a decimal string: Number("") and Number(null) are 0, which would return an
		// empty file without any hash check; NaN would pass the checks below.
		const raw: unknown = info.size;
		const size =
			typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : Number.NaN;
		if (!Number.isSafeInteger(size) || size < 0) throw new Error(`download: invalid size for file ${fileId}`);
		// The index derives the key: a non-hex one fails here (generateFileKey checks its length).
		const index: unknown = info.index;
		if (typeof index !== "string" || index.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(index))
			throw new Error(`download: invalid index for file ${fileId}`);
		const shard: unknown = Array.isArray(info.shards) ? info.shards[0] : undefined;
		if (shard === undefined) return { index, size, shard: undefined };
		const ok = typeof shard === "object" && shard !== null && "hash" in shard && "url" in shard;
		if (!ok || typeof shard.hash !== "string" || typeof shard.url !== "string")
			throw new Error(`download: invalid shard for file ${fileId}`);
		return { index, size, shard: { hash: shard.hash, url: shard.url } };
	}

	private bucketHeaders(session: Session): Record<string, string> {
		return {
			Authorization: bucketAuthHeader(session.bridgeUser, session.userId),
			"internxt-version": NETWORK_VERSION,
			"internxt-client": CLIENT_NAME,
		};
	}
}
