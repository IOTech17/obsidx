/**
 * Streaming paths for large files (chunked-plan §3): on a device whose
 * profile sets `chunkAbove`, a non-note file above it is hashed through
 * `VaultFs.readRange` in {@link IO_CHUNK} steps and downloaded through
 * `SyncRemote.downloadTo`, never held whole. Its upload reads it the same way:
 * one body below 100 MiB (the server refuses a multipart upload there, §11
 * V12), parts of 5 MiB from 100 MiB on, so only {@link uploadable} files are
 * uploaded. Notes are always whole-file (editor text, diff3, vault.process).
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { joinNameExt } from "../internxt/names";
import { MULTIPART_THRESHOLD } from "../internxt/network";
import type { ByteSource, FileMeta } from "../internxt/types";
import { OpAborted } from "./errors";
import { isMarkdown } from "./paths";
import { sha256Hex } from "./scan";
import type { DeviceProfile, LocalStat, SyncRemote, VaultFs } from "./types";

/** Size of one local readRange or append call. */
export const IO_CHUNK = 4 * 1024 * 1024;

/** Whether `size` (of `path`) takes the streaming path on this device. */
export function streams(device: DeviceProfile, path: string, size: number): boolean {
	return !isMarkdown(path) && device.chunkAbove !== undefined && size > device.chunkAbove;
}

/** Largest note synced either way (notes are always handled whole): `maxNoteSize`, else the smaller cap. */
export function noteCap(device: DeviceProfile): number {
	return device.maxNoteSize ?? Math.min(device.maxUploadSize, device.maxDownloadSize);
}

/** Largest local file at `path` this device uploads (§7). */
function uploadCap(device: DeviceProfile, path: string): number {
	return isMarkdown(path) ? Math.min(noteCap(device), device.maxUploadSize) : device.maxUploadSize;
}

/**
 * Whether this device uploads a local file of `size` at `path` (§7): within `uploadCap`, and sendable. From
 * 100 MiB on, the upload is multipart and must stream (parts read in order, never the whole file); below, it is
 * one body, at most `maxSinglePartUpload` when the device sets it (the server refuses multipart there).
 */
export function uploadable(device: DeviceProfile, path: string, size: number): boolean {
	if (size > uploadCap(device, path)) return false;
	if (size >= MULTIPART_THRESHOLD) return streams(device, path, size);
	return device.maxSinglePartUpload === undefined || size <= device.maxSinglePartUpload;
}

/** Largest remote file at `path` this device downloads (§7). */
export function downloadCap(device: DeviceProfile, path: string): number {
	return isMarkdown(path) ? Math.min(noteCap(device), device.maxDownloadSize) : device.maxDownloadSize;
}

/**
 * Largest local file at `path` this device reads (hashes): a file it may download, edited here, must still
 * be compared with its base, even when it is too large to upload.
 */
export function readCap(device: DeviceProfile, path: string): number {
	return Math.max(uploadCap(device, path), downloadCap(device, path));
}

/** Bytes [offset, offset+length) of a file in IO_CHUNK reads; fewer only at EOF. */
async function readChunked(fs: VaultFs, path: string, offset: number, length: number): Promise<Uint8Array> {
	if (length <= IO_CHUNK) return fs.readRange(path, offset, length);
	const out = new Uint8Array(length);
	let got = 0;
	while (got < length) {
		const chunk = await fs.readRange(path, offset + got, Math.min(IO_CHUNK, length - got));
		out.set(chunk, got);
		got += chunk.byteLength;
		if (chunk.byteLength === 0) break;
	}
	return got === length ? out : out.slice(0, got);
}

/**
 * SHA-256 hex of a local file of `size` bytes: `fs.read` when it does not
 * stream, else `readRange` in IO_CHUNK steps. The ranges only cover `size`
 * bytes, so the file must keep that size and its mtime across them: a short
 * read or a stat that differs (the file shrank, grew or was rewritten
 * meanwhile) throws `OpAborted("hash-mismatch")`, never the hash of a prefix.
 * A `size` above `readCap` that does not stream throws it too, before any read.
 */
export async function hashLocal(fs: VaultFs, device: DeviceProfile, path: string, size: number): Promise<string> {
	if (!streams(device, path, size)) {
		// Never read whole above the read cap (the Android bridge OOM, §7): the caller's op aborts.
		if (size > readCap(device, path)) throw new OpAborted("hash-mismatch");
		return sha256Hex(await fs.read(path));
	}
	const before = await fs.stat(path);
	const h = sha256.create();
	let offset = 0;
	while (offset < size) {
		const chunk = await fs.readRange(path, offset, Math.min(IO_CHUNK, size - offset));
		if (chunk.byteLength === 0) break;
		h.update(chunk);
		offset += chunk.byteLength;
	}
	const after = await fs.stat(path);
	const same = before?.size === size && after?.size === size && after.mtime === before.mtime;
	if (offset !== size || !same) throw new OpAborted("hash-mismatch");
	return bytesToHex(h.digest());
}

/**
 * ByteSource over a local file stat'ed as `before`. Reads must be sequential;
 * a short read (the file shrank) throws `OpAborted("hash-mismatch")`;
 * `seal()` checks the streamed bytes hash to `expectedSha`, cover the whole
 * file and that the stat did not change, else throws `OpAborted("hash-mismatch")`:
 * the uploader then finishes nothing (a torn or unexpected version is never registered).
 */
export function localSource(fs: VaultFs, path: string, before: LocalStat, expectedSha: string): ByteSource {
	const h = sha256.create();
	let next = 0;
	return {
		size: before.size,
		async read(offset: number, length: number): Promise<Uint8Array> {
			if (offset !== next) throw new Error(`localSource: read at ${offset}, expected ${next}`);
			const chunk = await readChunked(fs, path, offset, length);
			// The file shrank since its stat: a torn version, like a failed seal.
			if (chunk.byteLength !== length) throw new OpAborted("hash-mismatch");
			h.update(chunk);
			next = offset + chunk.byteLength;
			return chunk;
		},
		async seal(): Promise<void> {
			const after = await fs.stat(path);
			const same = after?.kind === "file" && after.mtime === before.mtime && after.size === before.size;
			if (!same || next !== before.size || bytesToHex(h.digest()) !== expectedSha) {
				throw new OpAborted("hash-mismatch");
			}
		},
	};
}

/** SHA-256 hex of a remote file's plaintext: whole download, or downloadTo with a hashing sink. */
export async function remoteSha(
	remote: SyncRemote,
	device: DeviceProfile,
	file: Pick<FileMeta, "fileId" | "size" | "plainName" | "type">,
): Promise<string> {
	if (!streams(device, joinNameExt(file.plainName, file.type), file.size)) {
		return sha256Hex(await remote.download(file));
	}
	const h = sha256.create();
	await remote.downloadTo(file, (chunk) => {
		h.update(chunk);
		return Promise.resolve();
	});
	return bytesToHex(h.digest());
}
