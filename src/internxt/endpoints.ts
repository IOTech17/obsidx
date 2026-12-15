/**
 * URL builders, ported from rclone-adapter endpoints/endpoints.go.
 * Endpoints marked "SDK" are not used by the Go adapter and come from
 * @internxt/sdk (src/drive/storage/index.ts).
 */

export const DEFAULT_BASE_URL = "https://gateway.internxt.com";

/** Sent as `internxt-client` on every request (Go sets "rclone-adapter"). */
export const CLIENT_NAME = "obsidx";

/** `internxt-version` sent on bucket (network) calls, as in Go buckets/*.go. */
export const NETWORK_VERSION = "1.0";

/** `internxt-version` Go sends on POST /drive/files (buckets/meta.go). */
export const DRIVE_FILES_VERSION = "v1.0.436";

const seg = encodeURIComponent;

export class Endpoints {
	readonly drive: string;
	readonly network: string;

	constructor(baseUrl: string = DEFAULT_BASE_URL) {
		const base = baseUrl.replace(/\/+$/, "");
		this.drive = `${base}/drive`;
		this.network = `${base}/network`;
	}

	// --- /drive/auth
	login(): string {
		return `${this.drive}/auth/login`;
	}
	cliLoginAccess(): string {
		return `${this.drive}/auth/cli/login/access`;
	}

	// --- /drive/users
	refresh(): string {
		return `${this.drive}/users/cli/refresh`;
	}

	// --- /drive/files
	createFile(): string {
		return `${this.drive}/files`;
	}
	fileMeta(uuid: string): string {
		return `${this.drive}/files/${seg(uuid)}/meta`;
	}
	/** DELETE (permanent), PATCH (move), PUT (replace, SDK) share this URL. */
	file(uuid: string): string {
		return `${this.drive}/files/${seg(uuid)}`;
	}
	/** SDK: GET /files/sync */
	filesSync(): string {
		return `${this.drive}/files/sync`;
	}

	// --- /drive/folders
	createFolder(): string {
		return `${this.drive}/folders`;
	}
	folderMeta(uuid: string): string {
		return `${this.drive}/folders/${seg(uuid)}/meta`;
	}
	/** DELETE (permanent), PATCH (move) share this URL. */
	folder(uuid: string): string {
		return `${this.drive}/folders/${seg(uuid)}`;
	}
	contentFolders(parentUuid: string): string {
		return `${this.drive}/folders/v2/content/${seg(parentUuid)}/folders`;
	}
	contentFiles(parentUuid: string): string {
		return `${this.drive}/folders/v2/content/${seg(parentUuid)}/files`;
	}
	/** SDK: GET /folders/sync */
	foldersSync(): string {
		return `${this.drive}/folders/sync`;
	}

	// --- /drive/storage (SDK)
	trashAdd(): string {
		return `${this.drive}/storage/trash/add`;
	}

	// --- /network
	bucketFileInfo(bucketId: string, fileId: string): string {
		return `${this.network}/buckets/${seg(bucketId)}/files/${seg(fileId)}/info`;
	}
	startUpload(bucketId: string): string {
		return `${this.network}/v2/buckets/${seg(bucketId)}/files/start`;
	}
	finishUpload(bucketId: string): string {
		return `${this.network}/v2/buckets/${seg(bucketId)}/files/finish`;
	}
}
