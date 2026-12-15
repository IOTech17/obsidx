/**
 * Shape checks of the server responses the plugin relies on (security finding SEC-07): a response is
 * JSON from the network, never trusted as its TypeScript type. Each parser returns the normalized model,
 * or a reason string when the item cannot be used. Callers decide: an item of a listing or a delta is
 * dropped and reported ({@link InvalidItemReport}), a single-item response throws
 * {@link InvalidResponseError}. Reasons never quote field values (no names, tokens or keys), only the
 * field at fault; the uuid of a dropped item is reported when it is a string.
 */

import type { AccessResponse, FileMeta, FolderMeta, ItemStatus } from "./types";

/** A server response (or a required part of it) without the expected shape. */
export class InvalidResponseError extends Error {
	constructor(
		readonly operation: string,
		readonly reason: string,
	) {
		super(`${operation}: invalid server response (${reason})`);
		this.name = "InvalidResponseError";
	}
}

/** An item of a listing or a delta, dropped because of its shape. */
export interface InvalidItemReport {
	operation: string;
	/** The item's uuid when it is a string, else null. */
	uuid: string | null;
	reason: string;
}

type Obj = Record<string, unknown>;

const STATUSES: ReadonlySet<string> = new Set<ItemStatus>(["EXISTS", "TRASHED", "DELETED"]);

function isObj(x: unknown): x is Obj {
	return typeof x === "object" && x !== null && !Array.isArray(x);
}

const isId = (x: unknown): x is string => typeof x === "string" && x !== "";

/** String field that may be missing or null (then ""); undefined when it has another type. */
function optString(o: Obj, key: string): string | undefined {
	const v = o[key];
	if (v === undefined || v === null) return "";
	return typeof v === "string" ? v : undefined;
}

/** `status`, "EXISTS" when missing (the POST /files response lacks it); undefined when unknown. */
function statusOf(o: Obj): ItemStatus | undefined {
	const v = o.status;
	if (v === undefined) return "EXISTS";
	return typeof v === "string" && STATUSES.has(v) ? (v as ItemStatus) : undefined;
}

/** A size sent as a number or a decimal string (bigint); undefined when invalid. */
function sizeOf(v: unknown): number | undefined {
	const n = typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v)) ? Number(v) : Number.NaN;
	return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** The uuid of an unparsable item, for its report. */
function uuidOf(x: unknown): string | null {
	return isObj(x) && isId(x.uuid) ? x.uuid : null;
}

/**
 * FileDto → FileMeta, or why it is unusable. A null plainName (legacy items of old clients) is refused:
 * the item has no name to map to a vault path, so it is skipped, never guessed. A missing size reads as
 * 0 only without content (fileId null): a sized file without a size would be "downloaded" empty.
 */
export function parseFile(x: unknown): FileMeta | string {
	if (!isObj(x)) return "not an object";
	if (!isId(x.uuid)) return "uuid";
	if (typeof x.plainName !== "string") return "plainName (legacy item without a plain name)";
	if (!isId(x.folderUuid)) return "folderUuid";
	const rawFileId = x.fileId;
	if (rawFileId !== undefined && rawFileId !== null && typeof rawFileId !== "string") return "fileId";
	// "" and a missing field both mean "none", like null.
	const fileId = rawFileId === "" || rawFileId === undefined ? null : rawFileId;
	const size = x.size === undefined && fileId === null ? 0 : sizeOf(x.size);
	if (size === undefined) return "size";
	const type = optString(x, "type");
	if (type === undefined) return "type";
	const bucket = optString(x, "bucket");
	if (bucket === undefined) return "bucket";
	const creationTime = optString(x, "creationTime");
	const modificationTime = optString(x, "modificationTime");
	const updatedAt = optString(x, "updatedAt");
	if (creationTime === undefined || modificationTime === undefined || updatedAt === undefined) return "timestamps";
	const status = statusOf(x);
	if (status === undefined) return "status";
	return {
		uuid: x.uuid,
		fileId,
		plainName: x.plainName,
		type,
		size,
		bucket,
		folderUuid: x.folderUuid,
		creationTime,
		modificationTime,
		updatedAt,
		status,
	};
}

/**
 * FolderDto → FolderMeta, or why it is unusable. A null plainName is accepted only on a root folder
 * (no parent: its name is never part of a vault path), as ""; any other folder without one is refused.
 */
export function parseFolder(x: unknown): FolderMeta | string {
	if (!isObj(x)) return "not an object";
	if (!isId(x.uuid)) return "uuid";
	const rawParent = x.parentUuid;
	if (rawParent !== undefined && rawParent !== null && typeof rawParent !== "string") return "parentUuid";
	const parentUuid = rawParent === "" || rawParent === undefined ? null : rawParent;
	const plainName =
		typeof x.plainName === "string" ? x.plainName : parentUuid === null ? optString(x, "plainName") : undefined;
	if (plainName === undefined) return "plainName (legacy item without a plain name)";
	const creationTime = optString(x, "creationTime");
	const modificationTime = optString(x, "modificationTime");
	const updatedAt = optString(x, "updatedAt");
	if (creationTime === undefined || modificationTime === undefined || updatedAt === undefined) return "timestamps";
	const status = statusOf(x);
	if (status === undefined) return "status";
	return { uuid: x.uuid, plainName, parentUuid, creationTime, modificationTime, updatedAt, status };
}

/** A single-item response: the model, else {@link InvalidResponseError}. */
export function requireItem<T>(operation: string, parsed: T | string): T {
	if (typeof parsed === "string") throw new InvalidResponseError(operation, parsed);
	return parsed;
}

/**
 * The items of a listing or delta page that parse; the others are reported to `onInvalid` and dropped,
 * so one malformed item never fails the cycle.
 */
export function keepValid<T>(
	operation: string,
	items: readonly unknown[],
	parse: (x: unknown) => T | string,
	onInvalid: (report: InvalidItemReport) => void,
): T[] {
	const out: T[] = [];
	for (const item of items) {
		const parsed = parse(item);
		if (typeof parsed !== "string") out.push(parsed);
		else onInvalid({ operation, uuid: uuidOf(item), reason: parsed });
	}
	return out;
}

const USER_FIELDS = ["email", "userId", "mnemonic", "rootFolderId", "bucket", "bridgeUser"] as const;

/**
 * The login access response: `newToken` and every `user` field the session is built from, as
 * non-empty strings. Else {@link InvalidResponseError} naming the field, never its value.
 */
export function parseAccess(x: unknown): AccessResponse {
	if (!isObj(x) || !isId(x.newToken)) throw new InvalidResponseError("access", "missing newToken");
	const user = x.user;
	if (!isObj(user)) throw new InvalidResponseError("access", "missing user");
	for (const k of USER_FIELDS) if (!isId(user[k])) throw new InvalidResponseError("access", `user.${k}`);
	return x as unknown as AccessResponse;
}
