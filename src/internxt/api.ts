/**
 * Drive API (gateway.internxt.com/drive), ported from rclone-adapter auth/,
 * files/, folders/ and buckets/meta.go. Trash, replace and the /sync delta
 * endpoints are not in the Go adapter and come from @internxt/sdk.
 *
 *  - Every request sends `internxt-client: CLIENT_NAME` (Go sets it in its
 *    transport); authenticated ones add `Authorization: Bearer <getToken()>`.
 *  - POST /files additionally sends `internxt-version: DRIVE_FILES_VERSION`.
 *  - After createFolder, calls touching that folder wait out a 500 ms
 *    eventual-consistency window (Go consistency/consistency.go).
 *  - Wire DTOs are shape-checked and normalized to FileMeta / FolderMeta
 *    (./dto, SEC-07; size string -> number, type null -> ""): an invalid
 *    item of a listing or delta is dropped and reported to `onInvalidItem`,
 *    an invalid single-item response throws InvalidResponseError.
 *  - 408/429/5xx are retried by ./http; 401, 402 and (on create, rename
 *    and move) 409 become typed errors. A 404 is retried as a stale replica
 *    read only on the two pure creations (createFolder, createFileEntry);
 *    on a rename, move or replace it is thrown at once (see staleRead).
 *  - The `Date` header of every gateway response is kept as the server time
 *    (DriveApi.lastServerTime).
 */

import { type InvalidItemReport, InvalidResponseError, keepValid, parseFile, parseFolder, requireItem } from "./dto";
import { CLIENT_NAME, DEFAULT_BASE_URL, DRIVE_FILES_VERSION, Endpoints } from "./endpoints";
import { backendMessage, type HttpMethod, type HttpTransport, InternxtHttpError, jsonRequest } from "./http";
import type {
	AccessResponse,
	CreateFileEntryRequest,
	FileMeta,
	FolderMeta,
	ListOptions,
	Page,
	PreLoginResponse,
	ReplaceFileRequest,
	SyncQuery,
	TrashItem,
} from "./types";

// ------------------------------------------------------------- errors

/** 401: the token is missing/expired (or, on login, the credentials are wrong). */
export class UnauthorizedError extends InternxtHttpError {
	constructor(e: InternxtHttpError) {
		super(e.operation, e.status, e.body, e.retryAfterMs);
		this.name = "UnauthorizedError";
	}
}

/**
 * 402 (schema.ts PaymentRequiredResponseDto). `code` is the backend's
 * `error` field, e.g. "FILE_UPLOAD_SIZE_EXCEEDED" on replaceFile.
 */
export class PaymentRequiredError extends InternxtHttpError {
	readonly code: string | undefined;
	constructor(e: InternxtHttpError) {
		super(e.operation, e.status, e.body, e.retryAfterMs);
		this.name = "PaymentRequiredError";
		this.code = errorCode(e.body);
	}
}

/**
 * 402 on cli/login/access or users/cli/refresh: "This user current tier does
 * not allow CLI/Rclone access" (schema.ts). Not recoverable by retrying.
 */
export class PlanNotAllowedError extends PaymentRequiredError {
	constructor(e: InternxtHttpError) {
		super(e);
		this.name = "PlanNotAllowedError";
		this.message = `${e.operation}: your Internxt plan does not allow CLI/rclone access (status 402)`;
	}
}

/**
 * 409 on create, rename or move: the destination folder already holds an
 * item with that exact name (names are case-sensitive). The server enforces
 * this and the conflict is persistent (probe V1), so it is never retried.
 * `backendMessage` is e.g. "File already exists".
 */
export class NameConflictError extends InternxtHttpError {
	readonly backendMessage: string | undefined;
	constructor(e: InternxtHttpError) {
		super(e.operation, e.status, e.body, e.retryAfterMs);
		this.name = "NameConflictError";
		this.backendMessage = backendMessage(e.body);
	}
}

function errorCode(body: string): string | undefined {
	try {
		const parsed = JSON.parse(body) as { error?: unknown };
		return typeof parsed.error === "string" ? parsed.error : undefined;
	} catch {
		return undefined;
	}
}

// ------------------------------------------------------ pagination

/** Page size bounds of /folders/v2/content (Go folders.MinPageSize/MaxPageSize). */
const MIN_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 1000;

/**
 * Follows `nextCursor` until it is null and concatenates the pages, with the
 * count of refused items ({@link Page.dropped}). A repeated cursor is an error
 * so a misbehaving server can't loop us forever (Go folders.listAllPages).
 */
export async function walkPages<T>(
	fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
): Promise<{ items: T[]; dropped: number }> {
	const all: T[] = [];
	let dropped = 0;
	const seen = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; ; page++) {
		const { items, nextCursor, dropped: refused = 0 } = await fetchPage(cursor);
		all.push(...items);
		dropped += refused;
		// A page without any server item ends the walk even if the server still hands out a cursor;
		// a page whose items were all refused does not (they are still server items).
		if (nextCursor === null || items.length + refused === 0) return { items: all, dropped };
		if (seen.has(nextCursor))
			throw new InvalidResponseError("list", `page ${String(page)}: server returned an already visited cursor`);
		seen.add(nextCursor);
		cursor = nextCursor;
	}
}

/** {@link walkPages} without the refused count. */
export async function listAllPages<T>(fetchPage: (cursor: string | undefined) => Promise<Page<T>>): Promise<T[]> {
	return (await walkPages(fetchPage)).items;
}

// ---------------------------------------------------------- client

/** Go consistency.window. */
const CONSISTENCY_WINDOW_MS = 500;

/**
 * Backoff (ms) when a creation is checked against a lagging read replica and
 * wrongly answers 404 (its just-created parent folder). rclone retries these
 * through its pacer (backend/internxt isStaleReadError); the 500 ms window
 * alone is not enough.
 */
const STALE_READ_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000];

export interface DriveApiOptions {
	/** Injected for tests; used for retry backoff and the consistency wait. */
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	/** Receives each listing or delta item dropped for its shape (SEC-07). Default: ignored. */
	onInvalidItem?: (report: InvalidItemReport) => void;
}

interface CallOptions {
	operation: string;
	method: HttpMethod;
	url: string;
	json?: unknown;
	/** Send the Bearer token. Default true. */
	auth?: boolean;
	headers?: Record<string, string>;
	/** Map 402 to PlanNotAllowedError (CLI access endpoints). */
	planGated?: boolean;
	/**
	 * Retry 404 as a stale replica read (STALE_READ_RETRY_DELAYS_MS). Only for a pure creation: its 404 wrote
	 * nothing and it acts on no existing item. Never on a rename, move or replace: retried blindly, it would
	 * act on an item another device may have renamed, moved or edited during the wait; the sync engine
	 * retries those only under a direct re-read of the item (sync/remote-folders retryInPlace).
	 */
	staleRead?: boolean;
	/** Map 409 to NameConflictError (create, rename, move). */
	nameConflict?: boolean;
}

export class DriveApi {
	readonly endpoints: Endpoints;
	private readonly sleep: ((ms: number) => Promise<void>) | undefined;
	private readonly now: () => number;
	/** Folder uuid -> creation timestamp (ms), pruned lazily. */
	private readonly recentFolders = new Map<string, number>();
	private readonly recordingTransport: HttpTransport;
	private serverTime: number | undefined;
	/** Receives each listing or delta item dropped for its shape (SEC-07); replaceable after construction. */
	onInvalidItem: (report: InvalidItemReport) => void;

	constructor(
		readonly transport: HttpTransport,
		baseUrl: string = DEFAULT_BASE_URL,
		/** Returns the current Bearer token (Session.token). */
		readonly getToken: () => string = () => "",
		opts: DriveApiOptions = {},
	) {
		this.endpoints = new Endpoints(baseUrl);
		this.sleep = opts.sleep;
		this.now = opts.now ?? Date.now;
		this.onInvalidItem = opts.onInvalidItem ?? (() => undefined);
		this.recordingTransport = async (req) => {
			const res = await transport(req);
			const date = parseHttpDate(res.headers.date);
			if (date !== undefined) this.serverTime = date;
			return res;
		};
	}

	/**
	 * Server clock (ms since epoch) from the `Date` header of the latest
	 * gateway response, any status; undefined until one carried a parsable
	 * Date. Second precision, like updatedAt. On Obsidian mobile, whether
	 * requestUrl exposes the Date header is still to be verified (design V8);
	 * callers must handle undefined.
	 */
	get lastServerTime(): number | undefined {
		return this.serverTime;
	}

	private async call<T>(o: CallOptions): Promise<T> {
		const staleDelays = o.staleRead ? [...STALE_READ_RETRY_DELAYS_MS] : [];
		for (;;) {
			try {
				return await this.callOnce<T>(o);
			} catch (e) {
				const delay = e instanceof InternxtHttpError && e.status === 404 ? staleDelays.shift() : undefined;
				if (delay === undefined) throw e;
				await (this.sleep ?? defaultSleep)(delay);
			}
		}
	}

	private async callOnce<T>(o: CallOptions): Promise<T> {
		const headers: Record<string, string> = { "internxt-client": CLIENT_NAME, ...o.headers };
		if (o.auth !== false) headers.Authorization = `Bearer ${this.getToken()}`;
		try {
			return await jsonRequest<T>(this.recordingTransport, {
				operation: o.operation,
				method: o.method,
				url: o.url,
				headers,
				json: o.json,
				sleep: this.sleep,
			});
		} catch (e) {
			if (!(e instanceof InternxtHttpError)) throw e;
			if (e.status === 401) throw new UnauthorizedError(e);
			if (e.status === 402) throw o.planGated ? new PlanNotAllowedError(e) : new PaymentRequiredError(e);
			if (e.status === 409 && o.nameConflict) throw new NameConflictError(e);
			throw e;
		}
	}

	/** Go consistency.AwaitFolder: waits out the rest of the window for a just-created folder. */
	private async awaitFolder(uuid: string): Promise<void> {
		const created = this.recentFolders.get(uuid);
		if (created === undefined) return;
		const remaining = CONSISTENCY_WINDOW_MS - (this.now() - created);
		if (remaining <= 0) {
			this.recentFolders.delete(uuid);
			return;
		}
		await (this.sleep ?? defaultSleep)(remaining);
	}

	// ------------------------------------------------------------ auth

	/** POST /drive/auth/login {email} -> encrypted salt (sKey) and 2FA flag. Unauthenticated. */
	async preLogin(email: string): Promise<PreLoginResponse> {
		return this.call<PreLoginResponse>({
			operation: "login",
			method: "POST",
			url: this.endpoints.login(),
			json: { email },
			auth: false,
		});
	}

	/**
	 * POST /drive/auth/cli/login/access {email, password, tfa?}. Unauthenticated.
	 * `encryptedPasswordHash` comes from crypto.encryptPasswordHash. `tfa` is
	 * omitted when empty. Go does not send the `keys` object the SDK sends;
	 * we follow Go. The returned user.mnemonic is still encrypted.
	 * 402 -> PlanNotAllowedError.
	 */
	async loginAccess(email: string, encryptedPasswordHash: string, tfa?: string): Promise<AccessResponse | undefined> {
		const body: { email: string; password: string; tfa?: string } = { email, password: encryptedPasswordHash };
		if (tfa) body.tfa = tfa;
		// An empty body yields undefined; InternxtClient.login() checks the shape (dto.parseAccess).
		return this.call<AccessResponse | undefined>({
			operation: "access",
			method: "POST",
			url: this.endpoints.cliLoginAccess(),
			json: body,
			auth: false,
			planGated: true,
		});
	}

	/** GET /drive/users/cli/refresh. Throws if the response lacks newToken. 402 -> PlanNotAllowedError. */
	async refresh(): Promise<AccessResponse> {
		const res = await this.call<AccessResponse | undefined>({
			operation: "refresh token",
			method: "GET",
			url: this.endpoints.refresh(),
			planGated: true,
		});
		if (typeof res?.newToken !== "string" || res.newToken === "")
			throw new Error("refresh response missing newToken");
		return res;
	}

	// ---------------------------------------------------------- listing

	/**
	 * GET /drive/folders/v2/content/{uuid}/files?limit&order&cursor — one page,
	 * sorted by plainName, existing files only. Throws if the `files` array is missing; an invalid item
	 * is dropped and reported.
	 */
	async listFolderFiles(folderUuid: string, opts?: ListOptions): Promise<Page<FileMeta>> {
		const page = await this.listPage(folderUuid, this.endpoints.contentFiles(folderUuid), "files", opts);
		return this.validPage("list files", page, parseFile);
	}

	/** GET /drive/folders/v2/content/{uuid}/folders — one page, see {@link listFolderFiles}. */
	async listFolderFolders(folderUuid: string, opts?: ListOptions): Promise<Page<FolderMeta>> {
		const page = await this.listPage(folderUuid, this.endpoints.contentFolders(folderUuid), "folders", opts);
		return this.validPage("list folders", page, parseFolder);
	}

	/** The items of a raw page that parse, with the count of the others (reported, see keepValid). */
	private validPage<T>(operation: string, page: Page<unknown>, parse: (x: unknown) => T | string): Page<T> {
		const items = keepValid(operation, page.items, parse, this.onInvalidItem);
		return { items, nextCursor: page.nextCursor, dropped: page.items.length - items.length };
	}

	/** Go folders.listPage + listURL. */
	private async listPage(
		folderUuid: string,
		base: string,
		key: "files" | "folders",
		opts: ListOptions = {},
	): Promise<Page<unknown>> {
		await this.awaitFolder(folderUuid);
		const limit =
			opts.limit === undefined || opts.limit <= 0
				? MAX_PAGE_SIZE
				: Math.min(Math.max(opts.limit, MIN_PAGE_SIZE), MAX_PAGE_SIZE);
		const q = new URLSearchParams({ limit: String(limit), order: opts.order ?? "ASC" });
		if (opts.cursor) q.set("cursor", opts.cursor);
		const op = `list ${key}`;
		const body = await this.call<Record<string, unknown> | undefined>({
			operation: op,
			method: "GET",
			url: `${base}?${q.toString()}`,
		});
		const items = body?.[key];
		if (!Array.isArray(items)) throw new InvalidResponseError(op, `missing the ${key} array`);
		return { items, nextCursor: cursorOf(body) };
	}

	// ---------------------------------------------------------- folders

	/**
	 * POST /drive/folders {plainName, parentFolderUuid, creationTime, modificationTime}
	 * (times default to now, ISO-8601). Starts the consistency window for the
	 * new folder. Like Go, this does not await the parent's window.
	 * 409 (name taken) -> NameConflictError.
	 */
	async createFolder(parentFolderUuid: string, plainName: string, modificationTime?: Date): Promise<FolderMeta> {
		const now = new Date(this.now()).toISOString();
		const dto = await this.call<unknown>({
			operation: "create folder",
			staleRead: true,
			nameConflict: true,
			method: "POST",
			url: this.endpoints.createFolder(),
			json: {
				plainName,
				parentFolderUuid,
				modificationTime: modificationTime ? modificationTime.toISOString() : now,
				creationTime: now,
			},
		});
		const folder = requireItem("create folder", parseFolder(dto));
		this.recentFolders.set(folder.uuid, this.now());
		return folder;
	}

	/** GET /drive/folders/{uuid}/meta (SDK getFolderMeta; FolderController_getFolder -> FolderDto). */
	async getFolderMeta(uuid: string): Promise<FolderMeta> {
		await this.awaitFolder(uuid);
		const dto = await this.call<unknown>({
			operation: "get folder meta",
			method: "GET",
			url: this.endpoints.folderMeta(uuid),
		});
		return this.requireValid("get folder meta", uuid, parseFolder(dto));
	}

	/** A single-item read: the model, else reported to `onInvalidItem` and InvalidResponseError. */
	private requireValid<T>(operation: string, uuid: string, parsed: T | string): T {
		if (typeof parsed === "string") this.onInvalidItem({ operation, uuid, reason: parsed });
		return requireItem(operation, parsed);
	}

	/** PUT /drive/folders/{uuid}/meta {plainName}. 409 (name taken) -> NameConflictError. */
	async renameFolder(uuid: string, plainName: string): Promise<void> {
		await this.awaitFolder(uuid);
		await this.call({
			operation: "rename folder",
			nameConflict: true,
			method: "PUT",
			url: this.endpoints.folderMeta(uuid),
			json: { plainName },
		});
	}

	/** PATCH /drive/folders/{uuid} {destinationFolder, name?}. 409 -> NameConflictError. */
	async moveFolder(uuid: string, destinationFolderUuid: string, newName?: string): Promise<void> {
		await this.awaitFolder(uuid);
		const json: Record<string, string> = { destinationFolder: destinationFolderUuid };
		if (newName) json.name = newName;
		await this.call({
			operation: "move folder",
			nameConflict: true,
			method: "PATCH",
			url: this.endpoints.folder(uuid),
			json,
		});
	}

	/** DELETE /drive/folders/{uuid} (permanent; server answers 204). */
	async deleteFolderPermanently(uuid: string): Promise<void> {
		await this.awaitFolder(uuid);
		await this.call({ operation: "delete folder", method: "DELETE", url: this.endpoints.folder(uuid) });
	}

	// ------------------------------------------------------------ files

	/** GET /drive/files/{uuid}/meta. */
	async getFileMeta(uuid: string): Promise<FileMeta> {
		const dto = await this.call<unknown>({
			operation: "get file meta",
			method: "GET",
			url: this.endpoints.fileMeta(uuid),
		});
		return this.requireValid("get file meta", uuid, parseFile(dto));
	}

	/**
	 * POST /drive/files (headers include internxt-version DRIVE_FILES_VERSION).
	 * Awaits the folder's window. 409 "File already exists" -> NameConflictError.
	 */
	async createFileEntry(req: CreateFileEntryRequest): Promise<FileMeta> {
		await this.awaitFolder(req.folderUuid);
		const dto = await this.call<unknown>({
			operation: "create meta",
			staleRead: true,
			nameConflict: true,
			method: "POST",
			url: this.endpoints.createFile(),
			headers: { "internxt-version": DRIVE_FILES_VERSION },
			json: req,
		});
		return requireItem("create meta", parseFile(dto));
	}

	/**
	 * PUT /drive/files/{uuid} {fileId, size, modificationTime} — points an
	 * existing entry at newly uploaded content, keeping its uuid (SDK
	 * replaceFile). rclone instead renames-to-backup, uploads new, deletes
	 * backup; replace keeps the uuid stable, which the sync engine needs.
	 * 402 (PaymentRequiredError, code FILE_UPLOAD_SIZE_EXCEEDED) when the size
	 * exceeds the plan limit. A 404 is not retried (see CallOptions.staleRead):
	 * the uuid is an existing file another device may have edited meanwhile.
	 */
	async replaceFile(uuid: string, req: ReplaceFileRequest): Promise<FileMeta> {
		const dto = await this.call<unknown>({
			operation: "replace file",
			method: "PUT",
			url: this.endpoints.file(uuid),
			json: req,
		});
		return requireItem("replace file", parseFile(dto));
	}

	/** PUT /drive/files/{uuid}/meta {plainName, type}. 409 (name taken) -> NameConflictError. */
	async renameFile(uuid: string, plainName: string, type: string): Promise<void> {
		await this.call({
			operation: "rename file",
			nameConflict: true,
			method: "PUT",
			url: this.endpoints.fileMeta(uuid),
			json: { plainName, type },
		});
	}

	/**
	 * PATCH /drive/files/{uuid} {destinationFolder, name?, type?}. When
	 * `newName` is given both name and type are sent (type "" clears the
	 * extension), as in Go files.MoveFile. 409 (name taken in the destination)
	 * -> NameConflictError.
	 */
	async moveFile(
		uuid: string,
		destinationFolderUuid: string,
		newName?: { plainName: string; type: string },
	): Promise<void> {
		const json: Record<string, string> = { destinationFolder: destinationFolderUuid };
		if (newName?.plainName) {
			json.name = newName.plainName;
			json.type = newName.type;
		}
		await this.call({
			operation: "move file",
			nameConflict: true,
			method: "PATCH",
			url: this.endpoints.file(uuid),
			json,
		});
	}

	/** DELETE /drive/files/{uuid} (permanent). */
	async deleteFilePermanently(uuid: string): Promise<void> {
		await this.call({ operation: "delete file", method: "DELETE", url: this.endpoints.file(uuid) });
	}

	// ------------------------------------------------------------ trash

	/** POST /drive/storage/trash/add {items: [{uuid, type}]} (SDK addItemsToTrash). */
	async trashItems(items: TrashItem[]): Promise<void> {
		await this.call({
			operation: "trash items",
			method: "POST",
			url: this.endpoints.trashAdd(),
			json: { items: items.map(({ uuid, type }) => ({ uuid, type })) },
		});
	}

	// ------------------------------------------------------------ delta

	/** GET /drive/files/sync?updatedAt|cursor&limit&status — one page of files changed since. */
	async getFilesDelta(query: SyncQuery): Promise<Page<FileMeta>> {
		const body = await this.syncPage(this.endpoints.filesSync(), "files", query);
		return this.validPage("files delta", body, parseFile);
	}

	/** GET /drive/folders/sync — one page of folders changed since. Root folders are excluded. */
	async getFoldersDelta(query: SyncQuery): Promise<Page<FolderMeta>> {
		const body = await this.syncPage(this.endpoints.foldersSync(), "folders", query);
		return this.validPage("folders delta", body, parseFolder);
	}

	private async syncPage(base: string, key: "files" | "folders", query: SyncQuery): Promise<Page<unknown>> {
		const q = new URLSearchParams();
		if (query.updatedAt !== undefined) q.set("updatedAt", query.updatedAt);
		if (query.cursor !== undefined) q.set("cursor", query.cursor);
		if (query.limit !== undefined) q.set("limit", String(query.limit));
		if (query.status !== undefined) q.set("status", query.status);
		const qs = q.toString();
		const op = `${key} delta`;
		const body = await this.call<Record<string, unknown> | undefined>({
			operation: op,
			method: "GET",
			url: qs ? `${base}?${qs}` : base,
		});
		const items = body?.[key];
		if (!Array.isArray(items)) throw new InvalidResponseError(op, `missing the ${key} array`);
		return { items, nextCursor: cursorOf(body) };
	}
}

/** Missing, null and "" all mean "last page" (Go treats an empty cursor as done). */
function cursorOf(body: Record<string, unknown> | undefined): string | null {
	const c = body?.nextCursor;
	return typeof c === "string" && c !== "" ? c : null;
}

/** Epoch ms of an HTTP-date header value, undefined when missing or unparsable. */
export function parseHttpDate(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const t = Date.parse(value);
	return Number.isNaN(t) ? undefined : t;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
