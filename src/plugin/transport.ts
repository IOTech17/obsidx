import { requestUrl } from "obsidian";

import { type HttpTransport, makeResponse } from "../internxt/http";

/**
 * {@link HttpTransport} over Obsidian's requestUrl: works on desktop and in
 * the mobile WebView, and is not subject to CORS.
 */
export const obsidianTransport: HttpTransport = async (req) => {
	const body = req.body instanceof Uint8Array ? toArrayBuffer(req.body) : req.body;
	const res = await requestUrl({
		url: req.url,
		method: req.method,
		headers: req.headers,
		body,
		throw: false,
	});
	// makeResponse lower-cases header names (DriveApi reads "date", "retry-after").
	// Whether requestUrl exposes the Date header on mobile is still to be verified (design V8).
	return makeResponse(res.status, res.headers, res.arrayBuffer);
};

/** The view's buffer when it spans all of it (e.g. aesCtrEncrypt output), else a copy. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const buf = bytes.buffer as ArrayBuffer;
	if (bytes.byteOffset === 0 && bytes.byteLength === buf.byteLength) return buf;
	return buf.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
