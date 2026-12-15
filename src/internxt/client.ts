/**
 * Facade over DriveApi + NetworkClient. Items are addressed by uuid only;
 * path resolution belongs to the (future) sync engine.
 *
 * The session lives in memory; persisting it is the caller's job, through
 * {@link InternxtClient.onSessionChange} and {@link InternxtClient.restore}. Token refresh:
 *  - before each Drive call, the JWT is refreshed once half of its lifetime
 *    (exp - iat) has elapsed, 6 h before exp when iat is missing (port of
 *    @internxt/lib auth/checkTokenExpiration.ts);
 *  - on a 401 the client refreshes once (DriveApi.refresh) and retries.
 * If the token is already expired or the refresh fails, the caller must log
 * in again (the POC does not keep the password around for re-login, unlike
 * rclone's refreshOrReLogin).
 */

import { DriveApi, type DriveApiOptions, listAllPages, PlanNotAllowedError, UnauthorizedError, walkPages } from "./api";
import { decryptTextWithKey, ENCRYPT_VERSION, encryptPasswordHash, isMnemonicValid } from "./crypto";
import { type InvalidItemReport, parseAccess } from "./dto";
import { DEFAULT_BASE_URL } from "./endpoints";
import type { HttpTransport } from "./http";
import { splitNameExt } from "./names";
import { MULTIPART_THRESHOLD, NetworkClient } from "./network";
import type { ByteSink, ByteSource, FileMeta, FolderMeta, Page, Session, SyncQuery, TrashItem } from "./types";

/** No usable session (never logged in, logged out, or the token expired): the user must log in again. */
export class SessionRequiredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionRequiredError";
	}
}

/** Thrown by {@link InternxtClient.login} when the account has 2FA and no code was given. */
export class TfaRequiredError extends Error {
	constructor() {
		super("Two-factor authentication code required");
		this.name = "TfaRequiredError";
	}
}

const SESSION_FIELDS = ["token", "email", "userId", "bridgeUser", "bucket", "rootFolderUuid", "mnemonic"] as const;

/** True when `x` has every Session field as a non-empty string (shape only; the mnemonic is checked by restore). */
export function isSession(x: unknown): x is Session {
	if (typeof x !== "object" || x === null) return false;
	const o = x as Record<string, unknown>;
	return SESSION_FIELDS.every((k) => typeof o[k] === "string" && o[k] !== "");
}

/** lib checkTokenExpiration: fallback refresh margin when the JWT has no iat. */
const SIX_HOURS_S = 6 * 60 * 60;

export type TokenStatus = "EXPIRED" | "REFRESH_REQUIRED" | "VALID";

/**
 * Port of @internxt/lib checkTokenExpiration on a JWT string. A token
 * without a readable `exp` is reported VALID (the 401 path still covers it).
 */
export function tokenStatus(token: string, nowMs: number): TokenStatus {
	const claims = jwtClaims(token);
	if (typeof claims?.exp !== "number") return "VALID";
	const remaining = claims.exp - Math.floor(nowMs / 1000);
	if (remaining <= 0) return "EXPIRED";
	const threshold = typeof claims.iat === "number" ? (claims.exp - claims.iat) / 2 : SIX_HOURS_S;
	return remaining <= threshold ? "REFRESH_REQUIRED" : "VALID";
}

/** Unverified JWT payload (we only read exp/iat), or undefined if malformed. */
function jwtClaims(token: string): { exp?: unknown; iat?: unknown } | undefined {
	const payload = token.split(".")[1];
	if (!payload) return undefined;
	try {
		const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
		const parsed: unknown = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
		return typeof parsed === "object" && parsed !== null ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export class InternxtClient {
	readonly api: DriveApi;
	readonly network: NetworkClient;
	private session: Session | null = null;
	private readonly now: () => number;
	private readonly listeners = new Set<(session: Session | null) => void>();

	constructor(transport: HttpTransport, baseUrl: string = DEFAULT_BASE_URL, opts: DriveApiOptions = {}) {
		this.now = opts.now ?? Date.now;
		this.api = new DriveApi(transport, baseUrl, () => this.requireSession().token, opts);
		this.network = new NetworkClient(transport, baseUrl);
	}

	get isLoggedIn(): boolean {
		return this.session !== null;
	}

	/** Current session; throws if not logged in. Never log its contents. */
	requireSession(): Session {
		if (!this.session) throw new SessionRequiredError("Not logged in to Internxt");
		return this.session;
	}

	/**
	 * Calls `cb` with a copy of the session after each login and token refresh,
	 * and with null when the session is dropped (logout, expiry, rejected
	 * refresh). Not called by {@link restore}. Returns the unsubscribe function.
	 * `cb` must not throw: it runs inside login/refresh.
	 */
	onSessionChange(cb: (session: Session | null) => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	/** Replaces the session and notifies listeners (null only when one was dropped). */
	private setSession(session: Session | null): void {
		const had = this.session !== null;
		this.session = session;
		if (!session && !had) return;
		for (const cb of this.listeners) {
			// A listener (e.g. persisting the session) must never fail the login or refresh that triggered it.
			try {
				cb(session && { ...session });
			} catch {
				// The listener reports its own errors.
			}
		}
	}

	/**
	 * Receives each listing or delta item the server sent without a usable shape (SEC-07): it is dropped
	 * from the result, never fails the call. Replaces the previous receiver.
	 */
	onInvalidItem(cb: (report: InvalidItemReport) => void): void {
		this.api.onInvalidItem = cb;
	}

	/**
	 * Installs a session loaded from storage (no network call, no listener
	 * call). Throws, without echoing any field, if the shape or the mnemonic
	 * is invalid. An expired token is accepted here: the next Drive call drops it.
	 */
	restore(session: Session): void {
		if (!isSession(session)) throw new Error("restore: malformed session");
		if (!isMnemonicValid(session.mnemonic)) throw new Error("restore: invalid mnemonic format");
		this.session = { ...session };
	}

	/**
	 * Full login (Go auth.DoLogin): preLogin -> TfaRequiredError if needed ->
	 * encryptPasswordHash -> loginAccess -> decryptTextWithKey(user.mnemonic,
	 * password) -> isMnemonicValid. Stores the session (token = newToken).
	 * An access response without newToken or a usable `user` throws
	 * InvalidResponseError (dto.parseAccess), naming the field only.
	 * Error messages never include the password, hash or mnemonic.
	 */
	async login(email: string, password: string, tfa?: string): Promise<void> {
		this.setSession(null);
		const pre = await this.api.preLogin(email);
		if (pre.tfa && !tfa) throw new TfaRequiredError();
		const passwordHash = await encryptPasswordHash(password, pre.sKey);
		const access = parseAccess(await this.api.loginAccess(email, passwordHash, tfa));

		let mnemonic: string;
		try {
			mnemonic = await decryptTextWithKey(access.user.mnemonic, password);
		} catch {
			throw new Error("login: failed to decrypt mnemonic");
		}
		if (!isMnemonicValid(mnemonic)) throw new Error("login: invalid mnemonic format");

		const u = access.user;
		this.setSession({
			token: access.newToken,
			email: u.email,
			userId: u.userId,
			bridgeUser: u.bridgeUser,
			bucket: u.bucket,
			rootFolderUuid: u.rootFolderId,
			mnemonic,
		});
	}

	/** Server time (ms) from the latest gateway response's Date header, see DriveApi.lastServerTime. */
	lastServerTime(): number | undefined {
		return this.api.lastServerTime;
	}

	/** Same server time as ISO-8601, or null without a Date header yet (SyncRemote port, §2). */
	lastServerDate(): string | null {
		const t = this.api.lastServerTime;
		return t === undefined ? null : new Date(t).toISOString();
	}

	/** Drops the in-memory session. */
	logout(): void {
		this.setSession(null);
	}

	/** Replaces the token via GET /users/cli/refresh. */
	async refreshToken(): Promise<void> {
		const session = this.requireSession();
		const res = await this.api.refresh();
		if (this.session !== session) return; // logged out or replaced meanwhile
		this.setSession({ ...session, token: res.newToken });
	}

	/**
	 * Runs a Drive call with a fresh token: refreshes at half-life, and once
	 * more on a 401. An expired token drops the session.
	 */
	private async drive<T>(call: () => Promise<T>): Promise<T> {
		const session = this.requireSession();
		const status = tokenStatus(session.token, this.now());
		if (status === "EXPIRED") {
			this.logout();
			throw new SessionRequiredError("Internxt session expired; log in again");
		}
		if (status === "REFRESH_REQUIRED") await this.refreshOrLogout();
		try {
			return await call();
		} catch (e) {
			if (!(e instanceof UnauthorizedError)) throw e;
			await this.refreshOrLogout();
			return call();
		}
	}

	/** refreshToken, dropping the session when the server rejects it (401/402); network errors keep it. */
	private async refreshOrLogout(): Promise<void> {
		try {
			await this.refreshToken();
		} catch (e) {
			if (e instanceof UnauthorizedError || e instanceof PlanNotAllowedError) this.logout();
			throw e;
		}
	}

	/**
	 * Every file and folder directly under `folderUuid` (follows cursors); `dropped` counts the server
	 * items refused by the shape checks (the folder is not empty when it is above 0).
	 */
	async list(folderUuid: string): Promise<{ files: FileMeta[]; folders: FolderMeta[]; dropped: number }> {
		const folders = await this.drive(() =>
			walkPages((cursor) => this.api.listFolderFolders(folderUuid, { cursor })),
		);
		const files = await this.drive(() => walkPages((cursor) => this.api.listFolderFiles(folderUuid, { cursor })));
		return { files: files.items, folders: folders.items, dropped: files.dropped + folders.dropped };
	}

	async getFile(uuid: string): Promise<FileMeta> {
		return this.drive(() => this.api.getFileMeta(uuid));
	}

	/** Folder metadata, incl. parentUuid and status (for ancestry resolution). */
	async getFolder(uuid: string): Promise<FolderMeta> {
		return this.drive(() => this.api.getFolderMeta(uuid));
	}

	async createFolder(parentUuid: string, name: string): Promise<FolderMeta> {
		return this.drive(() => this.api.createFolder(parentUuid, name));
	}

	/**
	 * Uploads a new file into `folderUuid`. `name` is split with
	 * names.splitNameExt. 0-byte files skip the network upload. As in Go
	 * CreateMetaFile, name = plainName and creationTime = date = mtime.
	 * A {@link ByteSource} is read in order (one body below MULTIPART_THRESHOLD,
	 * else NetworkClient.uploadStream) and sealed before the network upload is
	 * finished; its size is the entry's size. `retryEntry` runs the entry
	 * creation (createFileEntry), which it may call again: the same fileId,
	 * nothing uploaded or read again.
	 */
	async uploadNew(
		folderUuid: string,
		name: string,
		content: Uint8Array | ByteSource,
		mtime: Date,
		retryEntry: (create: () => Promise<FileMeta>) => Promise<FileMeta> = (create) => create(),
	): Promise<FileMeta> {
		const session = this.requireSession();
		const [plainName, type] = splitNameExt(name);
		const size = content instanceof Uint8Array ? content.byteLength : content.size;
		const fileId =
			content instanceof Uint8Array
				? await this.uploadContent(session, content)
				: await this.uploadSource(session, content);
		const time = mtime.toISOString();
		const create = () =>
			this.drive(() =>
				this.api.createFileEntry({
					name: plainName,
					plainName,
					type,
					bucket: session.bucket,
					...(fileId ? { fileId } : {}),
					encryptVersion: ENCRYPT_VERSION,
					folderUuid,
					size,
					creationTime: time,
					date: time,
					modificationTime: time,
				}),
			);
		return retryEntry(create);
	}

	/**
	 * Replaces the content of an existing file, keeping its uuid (SDK
	 * replaceFile; rclone instead re-creates the file, see DriveApi.replaceFile).
	 */
	async replace(uuid: string, bytes: Uint8Array, mtime: Date): Promise<FileMeta> {
		const fileId = await this.uploadContent(this.requireSession(), bytes);
		return this.drive(() =>
			this.api.replaceFile(uuid, {
				...(fileId ? { fileId } : {}),
				size: bytes.byteLength,
				modificationTime: mtime.toISOString(),
			}),
		);
	}

	/** Network upload; undefined for 0-byte content (no network object). */
	private async uploadContent(session: Session, bytes: Uint8Array): Promise<string | undefined> {
		if (bytes.byteLength === 0) return undefined;
		return (await this.network.uploadFile(session, bytes)).fileId;
	}

	/**
	 * Network upload of a source; a 0-byte source has no network object but is still sealed. Below
	 * MULTIPART_THRESHOLD the server refuses multipart (probe V12b/c): the source is read in order into one
	 * body and sent single-part, sealed before finish. At or above it, streamed multipart.
	 */
	private async uploadSource(session: Session, src: ByteSource): Promise<string | undefined> {
		if (src.size === 0) {
			await src.seal?.();
			return undefined;
		}
		if (src.size >= MULTIPART_THRESHOLD) return (await this.network.uploadStream(session, src)).fileId;
		const bytes = await src.read(0, src.size);
		if (bytes.byteLength !== src.size)
			throw new Error(`upload: source returned ${bytes.byteLength} bytes, expected ${src.size}`);
		return (await this.network.uploadFile(session, bytes, async () => src.seal?.())).fileId;
	}

	/** Plaintext content of `file` (empty when fileId is null / size 0). */
	async download(file: Pick<FileMeta, "fileId" | "size">): Promise<Uint8Array> {
		if (!file.fileId || file.size === 0) return new Uint8Array(0);
		return this.network.downloadFile(this.requireSession(), file.fileId);
	}

	/**
	 * Streams the plaintext of `file` to `sink` in chunks (NetworkClient.downloadStream);
	 * a no-op when fileId is null / size 0. Every chunk is unverified until this resolves.
	 */
	async downloadTo(file: Pick<FileMeta, "fileId" | "size">, sink: ByteSink): Promise<void> {
		if (!file.fileId || file.size === 0) return;
		await this.network.downloadStream(this.requireSession(), file.fileId, sink);
	}

	/** Whether ranged GETs and the etag header work through this transport (see NetworkClient.probeRangedDownload). */
	async probeRangedDownload(fileId: string): Promise<{ ranged: boolean; etag: boolean }> {
		return this.network.probeRangedDownload(this.requireSession(), fileId);
	}

	/** Renames a file; `name` includes the extension. */
	async renameFile(uuid: string, name: string): Promise<void> {
		const [plainName, type] = splitNameExt(name);
		await this.drive(() => this.api.renameFile(uuid, plainName, type));
	}

	async renameFolder(uuid: string, name: string): Promise<void> {
		await this.drive(() => this.api.renameFolder(uuid, name));
	}

	/** Moves a file, optionally renaming it (`newName` includes the extension). */
	async moveFile(uuid: string, destinationFolderUuid: string, newName?: string): Promise<void> {
		const split = newName ? splitNameExt(newName) : undefined;
		await this.drive(() =>
			this.api.moveFile(uuid, destinationFolderUuid, split && { plainName: split[0], type: split[1] }),
		);
	}

	async moveFolder(uuid: string, destinationFolderUuid: string, newName?: string): Promise<void> {
		await this.drive(() => this.api.moveFolder(uuid, destinationFolderUuid, newName));
	}

	/** Moves items to the Internxt trash (recoverable). */
	async trash(items: TrashItem[]): Promise<void> {
		await this.drive(() => this.api.trashItems(items));
	}

	/** One page of files changed since `query.updatedAt` (or after `query.cursor`). */
	async filesDelta(query: SyncQuery): Promise<Page<FileMeta>> {
		return this.drive(() => this.api.getFilesDelta(query));
	}

	/** One page of folders changed since `query.updatedAt` (or after `query.cursor`). */
	async foldersDelta(query: SyncQuery): Promise<Page<FolderMeta>> {
		return this.drive(() => this.api.getFoldersDelta(query));
	}

	/**
	 * Every file and folder changed since `since` (ISO-8601), any status.
	 * First page sends updatedAt, the following ones only the cursor.
	 */
	async delta(since: string): Promise<{ files: FileMeta[]; folders: FolderMeta[] }> {
		// The CLI always sends limit=1000 (PaginationUtils.MAX_PAGE_SIZE); without it the first real run hung here.
		const query = (cursor: string | undefined): SyncQuery => ({
			...(cursor ? { cursor } : { updatedAt: since }),
			limit: 1000,
		});
		const files = await listAllPages((cursor) => this.filesDelta(query(cursor)));
		const folders = await listAllPages((cursor) => this.foldersDelta(query(cursor)));
		return { files, folders };
	}
}
