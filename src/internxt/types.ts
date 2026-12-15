/**
 * Wire DTOs (as the API sends them) and normalized models (what the rest of
 * the plugin consumes). Field names follow rclone-adapter and the OpenAPI
 * types in @internxt/sdk src/schema.ts.
 */

export type ItemStatus = "EXISTS" | "TRASHED" | "DELETED";

// ---------------------------------------------------------------- auth

/** POST /drive/auth/login response (Go auth.LoginResponse). */
export interface PreLoginResponse {
	/** Encrypted password salt, see crypto.encryptPasswordHash. */
	sKey: string;
	/** Whether 2FA is enabled. The SDK treats null as false. */
	tfa: boolean | null;
	hasKeys?: boolean;
	hasKyberKeys?: boolean;
	hasEccKeys?: boolean;
}

/** Subset of `user` in the access/refresh responses that we rely on. */
interface AccessUser {
	email: string;
	/** Used (sha256-hashed) as the bucket Basic-auth password. */
	userId: string;
	/** Encrypted with the user's password in login responses. */
	mnemonic: string;
	/** Root folder UUID (despite the name; rclone uses it as a UUID). */
	rootFolderId: string;
	bucket: string;
	/** Bucket Basic-auth username. */
	bridgeUser: string;
	uuid: string;
	name?: string;
	lastname?: string;
}

/**
 * POST /drive/auth/cli/login/access and GET /drive/users/cli/refresh
 * response (Go auth.AccessResponse). `newToken` is the Bearer token for
 * gateway calls; `token` is the legacy one and is ignored.
 */
export interface AccessResponse {
	user: AccessUser;
	token: string;
	newToken: string;
}

/**
 * Authenticated state. Kept in memory only in the POC: it holds the
 * decrypted mnemonic and must never be logged or persisted.
 */
export interface Session {
	/** Bearer token (AccessResponse.newToken). Replaced on refresh. */
	token: string;
	email: string;
	userId: string;
	bridgeUser: string;
	bucket: string;
	rootFolderUuid: string;
	/** Decrypted BIP39 mnemonic. */
	mnemonic: string;
}

// ---------------------------------------------------------------- drive

/** File as the API sends it (FileDto / FileSyncDto). */
export interface FileDto {
	id: number;
	uuid: string;
	/** Network file id; null for 0-byte files. */
	fileId: string | null;
	name?: string;
	plainName: string;
	type: string | null;
	/** Sent as a string (bigint) by the API. */
	size?: string | number;
	bucket: string;
	folderId?: number;
	folderUuid: string;
	encryptVersion?: string;
	// Timestamps and status are optional: some responses omit them (e.g. POST /files, Go
	// CreateMetaResponse), and toFileMeta() supplies the defaults.
	creationTime?: string;
	modificationTime?: string;
	createdAt?: string;
	updatedAt?: string;
	status?: ItemStatus;
}

/** Folder as the API sends it (FolderDto / FolderSyncDto). */
export interface FolderDto {
	id: number;
	uuid: string;
	plainName: string;
	name?: string;
	parentId?: number | null;
	parentUuid: string | null;
	// Optional for the same reason as in FileDto; toFolderMeta() supplies the defaults.
	creationTime?: string;
	modificationTime?: string;
	createdAt?: string;
	updatedAt?: string;
	status?: ItemStatus;
	deleted?: boolean;
	removed?: boolean;
}

/** Normalized file. Timestamps are ISO-8601 strings. */
export interface FileMeta {
	uuid: string;
	/** Network file id; null for 0-byte files (nothing stored in the bucket). */
	fileId: string | null;
	plainName: string;
	/** Extension without dot, "" when none. */
	type: string;
	size: number;
	bucket: string;
	folderUuid: string;
	creationTime: string;
	modificationTime: string;
	updatedAt: string;
	status: ItemStatus;
}

/** Normalized folder. Timestamps are ISO-8601 strings. */
export interface FolderMeta {
	uuid: string;
	plainName: string;
	/** null for the root folder. */
	parentUuid: string | null;
	creationTime: string;
	modificationTime: string;
	updatedAt: string;
	status: ItemStatus;
}

/** One page of a cursor-paginated listing. `nextCursor` null = last page. */
export interface Page<T> {
	items: T[];
	nextCursor: string | null;
	/**
	 * Server items of this page refused by the shape checks (src/internxt/dto.ts), not in `items`.
	 * They still count: a page of refused items is not the end of the walk, and a folder listed with
	 * refused items is not empty. Missing = 0.
	 */
	dropped?: number;
}

/** Cursor pagination for /folders/v2/content/{uuid}/{files,folders}. */
export interface ListOptions {
	/** Clamped to [50, 1000] like Go folders.listURL. Default 1000. */
	limit?: number;
	order?: "ASC" | "DESC";
	cursor?: string;
}

/**
 * GET /files/sync, /folders/sync. Send `updatedAt` on the first page, then
 * only `cursor` (with the same `status`) until nextCursor is null.
 */
export interface SyncQuery {
	updatedAt?: string;
	cursor?: string;
	/** Max 1000. */
	limit?: number;
	/** Omit to get every status (the delta must see trashed/deleted items). */
	status?: ItemStatus;
}

/** POST /drive/files body (Go buckets.CreateMetaRequest). */
export interface CreateFileEntryRequest {
	/** Go sends name = plainName; the SDK's CreateFileDto omits it. We follow Go. */
	name: string;
	plainName: string;
	type: string;
	bucket: string;
	/** Must be omitted for size 0, required otherwise. */
	fileId?: string;
	encryptVersion: "03-aes";
	folderUuid: string;
	size: number;
	creationTime: string;
	date: string;
	modificationTime: string;
}

/** PUT /drive/files/{uuid} body (SDK ReplaceFileDto). */
export interface ReplaceFileRequest {
	/** Must be omitted for size 0, required otherwise. */
	fileId?: string;
	size: number;
	modificationTime?: string;
}

export interface TrashItem {
	uuid: string;
	type: "file" | "folder";
}

// ---------------------------------------------------------------- network

/** Random-access plaintext of a file, read in order by the uploader. */
export interface ByteSource {
	readonly size: number;
	/** Exactly `length` bytes unless EOF. Calls are strictly sequential: offset = previous offset + previous length. */
	read(offset: number, length: number): Promise<Uint8Array>;
	/** Called once, after the last read and before `finish`. A rejection aborts the upload and is rethrown unchanged. */
	seal?(): Promise<void>;
}

/** Plaintext chunks, in order. Resolving means "written". */
export type ByteSink = (chunk: Uint8Array) => Promise<void>;

/** POST /network/v2/buckets/{bucket}/files/start response. */
export interface StartUploadResponse {
	uploads: {
		index: number;
		uuid: string;
		url: string;
		/**
		 * Single part: when present, urls[0] takes precedence over url (Go upload.go).
		 * Multipart (start?multiparts=n): one presigned PUT url per part, in part order.
		 */
		urls?: string[] | null;
		/** S3 multipart upload id, sent back in the finish shard (Go StartUploadResp, capitalised key). */
		UploadId?: string;
	}[];
}

/** One uploaded part of a multipart shard (Go CompletedPart). */
export interface CompletedPart {
	/** 1-based. */
	PartNumber: number;
	/** The part PUT's ETag header, quotes stripped (Go Transfer). */
	ETag: string;
}

/** The single shard of a multipart finish body (Go MultipartShard, same key order). */
export interface MultipartShard {
	uuid: string;
	/** hex(RIPEMD-160(SHA-256(whole ciphertext))). */
	hash: string;
	UploadId: string;
	parts: CompletedPart[];
}

/** POST /network/v2/buckets/{bucket}/files/finish response. */
export interface FinishUploadResponse {
	id: string;
	bucket: string;
	index: string;
	version?: number;
	created?: string;
	mimetype?: string;
	filename?: string;
}

/** GET /network/buckets/{bucket}/files/{fileId}/info response. */
export interface BucketFileInfo {
	id: string;
	bucket: string;
	/** Hex encryption index (key/IV derivation input). */
	index: string;
	/** Read through Number(): the API sends sizes as strings elsewhere (see FileDto.size). */
	size: number | string;
	version?: number;
	/** Checked before use: a missing or empty list is reported as "no shards". */
	shards?: { index: number; hash: string; url: string }[];
}
