import { describe, expect, it } from "vitest";

import {
	DriveApi,
	listAllPages,
	NameConflictError,
	parseHttpDate,
	PaymentRequiredError,
	PlanNotAllowedError,
	UnauthorizedError,
	walkPages,
} from "../src/internxt/api";
import { InvalidResponseError } from "../src/internxt/dto";
import { CLIENT_NAME, DRIVE_FILES_VERSION } from "../src/internxt/endpoints";
import { type HttpRequest, InternxtHttpError, makeResponse } from "../src/internxt/http";
import type { FileDto, FolderDto } from "../src/internxt/types";

const BASE = "https://gw.test";
const TOKEN = "jwt-token";
const enc = (s: string) => new TextEncoder().encode(s).buffer;

type Reply = [number, unknown?, Record<string, string>?];

function setup(replies: Reply[], clock = { t: 1_700_000_000_000 }) {
	const seen: HttpRequest[] = [];
	const sleeps: number[] = [];
	const transport = async (req: HttpRequest) => {
		seen.push(req);
		const [status, body, headers] = replies.shift() ?? [500, "no scripted reply"];
		const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
		return makeResponse(status, headers ?? {}, enc(text));
	};
	const api = new DriveApi(transport, BASE, () => TOKEN, {
		sleep: async (ms) => {
			sleeps.push(ms);
			clock.t += ms;
		},
		now: () => clock.t,
	});
	const last = () => seen[seen.length - 1]!;
	const body = (r: HttpRequest = last()) => JSON.parse(r.body as string) as Record<string, unknown>;
	return { api, seen, sleeps, last, body, clock };
}

function expectAuthed(r: HttpRequest) {
	expect(r.headers!["internxt-client"]).toBe(CLIENT_NAME);
	expect(r.headers!.Authorization).toBe(`Bearer ${TOKEN}`);
}

// Fixtures shaped after schema.ts FileDto/FileSyncDto and Go folders.File/Folder.
const fileDto: FileDto = {
	id: 42,
	uuid: "f-uuid",
	fileId: "651300a2da9b27001f63f384",
	name: "note",
	plainName: "note",
	type: "md",
	size: "3005",
	bucket: "bucket-1",
	folderId: 7,
	folderUuid: "parent-uuid",
	encryptVersion: "03-aes",
	creationTime: "2024-01-01T00:00:00.000Z",
	modificationTime: "2024-01-02T00:00:00.000Z",
	createdAt: "2024-01-01T00:00:00.000Z",
	updatedAt: "2024-01-03T00:00:00.000Z",
	status: "EXISTS",
};
const folderDto: FolderDto = {
	id: 7,
	uuid: "d-uuid",
	plainName: "Notes",
	name: "encrypted-name",
	parentId: 1,
	parentUuid: "root-uuid",
	creationTime: "2024-01-01T00:00:00.000Z",
	modificationTime: "2024-01-02T00:00:00.000Z",
	createdAt: "2024-01-01T00:00:00.000Z",
	updatedAt: "2024-01-03T00:00:00.000Z",
	status: "EXISTS",
	deleted: false,
	removed: false,
};
const fileMeta = {
	uuid: "f-uuid",
	fileId: "651300a2da9b27001f63f384",
	plainName: "note",
	type: "md",
	size: 3005,
	bucket: "bucket-1",
	folderUuid: "parent-uuid",
	creationTime: "2024-01-01T00:00:00.000Z",
	modificationTime: "2024-01-02T00:00:00.000Z",
	updatedAt: "2024-01-03T00:00:00.000Z",
	status: "EXISTS",
};
const folderMeta = {
	uuid: "d-uuid",
	plainName: "Notes",
	parentUuid: "root-uuid",
	creationTime: "2024-01-01T00:00:00.000Z",
	modificationTime: "2024-01-02T00:00:00.000Z",
	updatedAt: "2024-01-03T00:00:00.000Z",
	status: "EXISTS",
};
const accessResponse = {
	user: {
		email: "a@b.c",
		userId: "user-id",
		mnemonic: "encrypted-mnemonic",
		rootFolderId: "root-uuid",
		bucket: "bucket-1",
		bridgeUser: "a@b.c",
		uuid: "u-uuid",
		name: "A",
		lastname: "B",
	},
	token: "legacy",
	userTeam: null,
	newToken: "new-jwt",
};

describe("auth", () => {
	it("preLogin posts {email} without Authorization", async () => {
		const t = setup([[200, { hasKeys: true, sKey: "salt", tfa: false, hasKyberKeys: true, hasEccKeys: true }]]);
		const res = await t.api.preLogin("a@b.c");
		expect(res.sKey).toBe("salt");
		expect(res.tfa).toBe(false);
		expect(t.last().method).toBe("POST");
		expect(t.last().url).toBe(`${BASE}/drive/auth/login`);
		expect(t.last().headers!["internxt-client"]).toBe(CLIENT_NAME);
		expect(t.last().headers!.Authorization).toBeUndefined();
		expect(t.body()).toEqual({ email: "a@b.c" });
	});

	it("loginAccess sends email/password and omits empty tfa", async () => {
		const t = setup([
			[200, accessResponse],
			[200, accessResponse],
		]);
		const res = await t.api.loginAccess("a@b.c", "enc-hash");
		expect(res?.newToken).toBe("new-jwt");
		expect(res?.user.rootFolderId).toBe("root-uuid");
		expect(t.last().url).toBe(`${BASE}/drive/auth/cli/login/access`);
		expect(t.last().method).toBe("POST");
		expect(t.last().headers!.Authorization).toBeUndefined();
		expect(t.body()).toEqual({ email: "a@b.c", password: "enc-hash" });

		await t.api.loginAccess("a@b.c", "enc-hash", "123456");
		expect(t.body()).toEqual({ email: "a@b.c", password: "enc-hash", tfa: "123456" });
	});

	it("loginAccess maps 402 to PlanNotAllowedError", async () => {
		const t = setup([
			[402, { message: "This user current tier does not allow CLI access", error: "FEATURE_NOT_AVAILABLE" }],
		]);
		const err = await t.api.loginAccess("a@b.c", "h").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PlanNotAllowedError);
		expect(err).toBeInstanceOf(PaymentRequiredError);
		expect(err).toBeInstanceOf(InternxtHttpError);
		expect((err as PlanNotAllowedError).status).toBe(402);
		expect((err as PlanNotAllowedError).code).toBe("FEATURE_NOT_AVAILABLE");
		expect((err as Error).message).toMatch(/plan does not allow/);
		expect(t.seen).toHaveLength(1);
	});

	it("loginAccess error never contains the password hash", async () => {
		const t = setup([[401, { message: "Wrong login credentials" }]]);
		const err = await t.api.loginAccess("a@b.c", "secret-hash").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(UnauthorizedError);
		expect(String(err)).not.toContain("secret-hash");
	});

	it("refresh GETs with Bearer and requires newToken", async () => {
		const t = setup([
			[200, accessResponse],
			[200, { ...accessResponse, newToken: "" }],
		]);
		expect((await t.api.refresh()).newToken).toBe("new-jwt");
		expect(t.last().method).toBe("GET");
		expect(t.last().url).toBe(`${BASE}/drive/users/cli/refresh`);
		expectAuthed(t.last());
		expect(t.last().body).toBeUndefined();
		await expect(t.api.refresh()).rejects.toThrow(/missing newToken/);
	});

	it("refresh maps 401 to UnauthorizedError and 402 to PlanNotAllowedError", async () => {
		const t = setup([
			[401, { message: "Unauthorized" }],
			[402, { message: "tier" }],
		]);
		await expect(t.api.refresh()).rejects.toBeInstanceOf(UnauthorizedError);
		await expect(t.api.refresh()).rejects.toBeInstanceOf(PlanNotAllowedError);
	});
});

describe("listing", () => {
	it("lists files with default limit/order and normalizes DTOs", async () => {
		const zeroByte = { ...fileDto, uuid: "z", fileId: null, size: "0", type: null };
		const t = setup([[200, { files: [fileDto, zeroByte], nextCursor: "c1" }]]);
		const page = await t.api.listFolderFiles("parent-uuid");
		expect(t.last().method).toBe("GET");
		expect(t.last().url).toBe(`${BASE}/drive/folders/v2/content/parent-uuid/files?limit=1000&order=ASC`);
		expectAuthed(t.last());
		expect(page.nextCursor).toBe("c1");
		expect(page.items[0]).toEqual(fileMeta);
		expect(page.items[1]).toMatchObject({ uuid: "z", fileId: null, size: 0, type: "" });
	});

	it("clamps limit, passes order and cursor, and treats missing nextCursor as last page", async () => {
		const t = setup([
			[200, { folders: [folderDto] }],
			[200, { folders: [], nextCursor: null }],
			[200, { folders: [], nextCursor: "" }],
		]);
		const page = await t.api.listFolderFolders("root-uuid", { limit: 10, order: "DESC", cursor: "a b" });
		expect(t.last().url).toBe(`${BASE}/drive/folders/v2/content/root-uuid/folders?limit=50&order=DESC&cursor=a+b`);
		expect(page).toEqual({ items: [folderMeta], nextCursor: null, dropped: 0 });
		await t.api.listFolderFolders("root-uuid", { limit: 5000 });
		expect(t.last().url).toContain("limit=1000");
		expect((await t.api.listFolderFolders("root-uuid")).nextCursor).toBeNull();
	});

	it("throws an InvalidResponseError when the items array is missing (a server anomaly, §9)", async () => {
		const t = setup([
			[200, { nextCursor: null }],
			[200, { items: [] }],
		]);
		await expect(t.api.listFolderFiles("p")).rejects.toThrow(/missing the files array/);
		await expect(t.api.getFilesDelta({ updatedAt: "2026-01-01T00:00:00Z" })).rejects.toBeInstanceOf(
			InvalidResponseError,
		);
	});

	it("listAllPages follows cursors and rejects a repeated cursor", async () => {
		const t = setup([
			[200, { files: [fileDto], nextCursor: "c1" }],
			[200, { files: [fileDto], nextCursor: null }],
		]);
		const all = await listAllPages((cursor) => t.api.listFolderFiles("p", { cursor }));
		expect(all).toHaveLength(2);
		expect(t.seen[1]!.url).toContain("cursor=c1");

		const pages = [
			{ items: [1], nextCursor: "x" },
			{ items: [2], nextCursor: "x" },
		];
		const repeated = listAllPages(async () => pages.shift()!);
		await expect(repeated).rejects.toThrow(/already visited cursor/);
		await expect(repeated).rejects.toBeInstanceOf(InvalidResponseError);
	});

	it("walkPages goes on past a page whose items were all refused, and counts them", async () => {
		const legacy = { ...fileDto, uuid: "legacy", plainName: null };
		const t = setup([
			[200, { files: [legacy, legacy], nextCursor: "c1" }],
			[200, { files: [fileDto], nextCursor: null }],
		]);
		const page = await t.api.listFolderFiles("p");
		expect(page).toMatchObject({ items: [], nextCursor: "c1", dropped: 2 });
		const t2 = setup([
			[200, { files: [legacy, legacy], nextCursor: "c1" }],
			[200, { files: [fileDto], nextCursor: null }],
		]);
		const all = await walkPages((cursor) => t2.api.listFolderFiles("p", { cursor }));
		expect(all.items.map((f) => f.uuid)).toEqual(["f-uuid"]);
		expect(all.dropped).toBe(2);
		// A page without any server item still ends the walk.
		const t3 = setup([[200, { files: [], nextCursor: "c9" }]]);
		expect(await walkPages((cursor) => t3.api.listFolderFiles("p", { cursor }))).toEqual({ items: [], dropped: 0 });
	});
});

describe("folders", () => {
	it("createFolder posts the Go body and returns normalized folder", async () => {
		const t = setup([[201, folderDto]]);
		const f = await t.api.createFolder("root-uuid", "Notes", new Date("2024-05-05T00:00:00Z"));
		expect(f).toEqual(folderMeta);
		expect(t.last().method).toBe("POST");
		expect(t.last().url).toBe(`${BASE}/drive/folders`);
		expectAuthed(t.last());
		const b = t.body();
		expect(b).toMatchObject({
			plainName: "Notes",
			parentFolderUuid: "root-uuid",
			modificationTime: "2024-05-05T00:00:00.000Z",
		});
		expect(new Date(b.creationTime as string).toISOString()).toBe(b.creationTime);
	});

	it("waits out the 500 ms consistency window before touching a new folder", async () => {
		const t = setup([
			[200, folderDto],
			[200, { folders: [] }],
			[200, { folders: [] }],
		]);
		await t.api.createFolder("root-uuid", "Notes");
		t.clock.t += 200;
		await t.api.listFolderFolders("d-uuid");
		expect(t.sleeps).toEqual([300]);
		await t.api.listFolderFolders("d-uuid");
		expect(t.sleeps).toEqual([300]);
	});

	it("getFolderMeta GETs /folders/{uuid}/meta and normalizes the FolderDto", async () => {
		const t = setup([[200, folderDto]]);
		expect(await t.api.getFolderMeta("d-uuid")).toEqual(folderMeta);
		expect(t.last().method).toBe("GET");
		expect(t.last().url).toBe(`${BASE}/drive/folders/d-uuid/meta`);
		expectAuthed(t.last());
	});

	it("renameFolder PUTs {plainName} to /meta", async () => {
		const t = setup([[200, folderDto]]);
		await t.api.renameFolder("d-uuid", "New");
		expect(t.last().method).toBe("PUT");
		expect(t.last().url).toBe(`${BASE}/drive/folders/d-uuid/meta`);
		expectAuthed(t.last());
		expect(t.body()).toEqual({ plainName: "New" });
	});

	it("moveFolder PATCHes destinationFolder and optional name", async () => {
		const t = setup([
			[200, folderDto],
			[200, folderDto],
		]);
		await t.api.moveFolder("d-uuid", "dest");
		expect(t.last().method).toBe("PATCH");
		expect(t.last().url).toBe(`${BASE}/drive/folders/d-uuid`);
		expect(t.body()).toEqual({ destinationFolder: "dest" });
		await t.api.moveFolder("d-uuid", "dest", "Renamed");
		expect(t.body()).toEqual({ destinationFolder: "dest", name: "Renamed" });
	});

	it("deleteFolderPermanently DELETEs and accepts 204", async () => {
		const t = setup([[204]]);
		await t.api.deleteFolderPermanently("d-uuid");
		expect(t.last().method).toBe("DELETE");
		expect(t.last().url).toBe(`${BASE}/drive/folders/d-uuid`);
		expectAuthed(t.last());
		expect(t.last().body).toBeUndefined();
	});
});

describe("files", () => {
	it("getFileMeta GETs /files/{uuid}/meta", async () => {
		const t = setup([[200, { ...fileDto, userId: 3 }]]);
		expect(await t.api.getFileMeta("f-uuid")).toEqual(fileMeta);
		expect(t.last().method).toBe("GET");
		expect(t.last().url).toBe(`${BASE}/drive/files/f-uuid/meta`);
		expectAuthed(t.last());
	});

	it("createFileEntry posts the Go CreateMetaRequest with internxt-version", async () => {
		const req = {
			name: "note",
			plainName: "note",
			type: "md",
			bucket: "bucket-1",
			fileId: "651300a2da9b27001f63f384",
			encryptVersion: "03-aes" as const,
			folderUuid: "parent-uuid",
			size: 3005,
			creationTime: "2024-01-01T00:00:00.000Z",
			date: "2024-01-01T00:00:00.000Z",
			modificationTime: "2024-01-02T00:00:00.000Z",
		};
		// Go CreateMetaResponse shape: fewer fields, size as string, no status.
		const t = setup([
			[
				201,
				{
					uuid: "f-uuid",
					name: "note",
					bucket: "bucket-1",
					fileId: req.fileId,
					encryptVersion: "03-aes",
					folderUuid: "parent-uuid",
					size: "3005",
					plainName: "note",
					type: "md",
					created: "x",
				},
			],
		]);
		const f = await t.api.createFileEntry(req);
		expect(t.last().method).toBe("POST");
		expect(t.last().url).toBe(`${BASE}/drive/files`);
		expectAuthed(t.last());
		expect(t.last().headers!["internxt-version"]).toBe(DRIVE_FILES_VERSION);
		expect(t.body()).toEqual(req);
		expect(f).toMatchObject({ uuid: "f-uuid", size: 3005, status: "EXISTS", fileId: req.fileId });
	});

	it("replaceFile PUTs /files/{uuid} and maps 402 with its code", async () => {
		const t = setup([
			[200, { ...fileDto, size: "10" }],
			[
				402,
				{ message: "File size exceeds the maximum allowed by your plan", error: "FILE_UPLOAD_SIZE_EXCEEDED" },
			],
		]);
		const f = await t.api.replaceFile("f-uuid", {
			fileId: "new-id",
			size: 10,
			modificationTime: "2024-02-02T00:00:00.000Z",
		});
		expect(f.size).toBe(10);
		expect(t.last().method).toBe("PUT");
		expect(t.last().url).toBe(`${BASE}/drive/files/f-uuid`);
		expectAuthed(t.last());
		expect(t.body()).toEqual({ fileId: "new-id", size: 10, modificationTime: "2024-02-02T00:00:00.000Z" });

		const err = await t.api.replaceFile("f-uuid", { fileId: "x", size: 1 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PaymentRequiredError);
		expect(err).not.toBeInstanceOf(PlanNotAllowedError);
		expect((err as PaymentRequiredError).code).toBe("FILE_UPLOAD_SIZE_EXCEEDED");
	});

	it("renameFile PUTs {plainName, type}", async () => {
		const t = setup([[200, fileDto]]);
		await t.api.renameFile("f-uuid", "n", "");
		expect(t.last().method).toBe("PUT");
		expect(t.last().url).toBe(`${BASE}/drive/files/f-uuid/meta`);
		expect(t.body()).toEqual({ plainName: "n", type: "" });
	});

	it("moveFile sends name and type together only when renaming", async () => {
		const t = setup([
			[200, fileDto],
			[200, fileDto],
		]);
		await t.api.moveFile("f-uuid", "dest");
		expect(t.last().method).toBe("PATCH");
		expect(t.last().url).toBe(`${BASE}/drive/files/f-uuid`);
		expect(t.body()).toEqual({ destinationFolder: "dest" });
		await t.api.moveFile("f-uuid", "dest", { plainName: "foo", type: "" });
		expect(t.body()).toEqual({ destinationFolder: "dest", name: "foo", type: "" });
	});

	it("deleteFilePermanently DELETEs /files/{uuid}", async () => {
		const t = setup([[200]]);
		await t.api.deleteFilePermanently("f-uuid");
		expect(t.last().method).toBe("DELETE");
		expect(t.last().url).toBe(`${BASE}/drive/files/f-uuid`);
		expectAuthed(t.last());
	});
});

describe("trash and delta", () => {
	it("trashItems posts {items:[{uuid,type}]}", async () => {
		const t = setup([[200]]);
		await t.api.trashItems([
			{ uuid: "f-uuid", type: "file" },
			{ uuid: "d-uuid", type: "folder" },
		]);
		expect(t.last().method).toBe("POST");
		expect(t.last().url).toBe(`${BASE}/drive/storage/trash/add`);
		expectAuthed(t.last());
		expect(t.body()).toEqual({
			items: [
				{ uuid: "f-uuid", type: "file" },
				{ uuid: "d-uuid", type: "folder" },
			],
		});
	});

	it("getFilesDelta sends only the given query params and parses FileSyncDto", async () => {
		const trashed = { ...fileDto, uuid: "t", status: "TRASHED" as const, userId: 1 };
		const t = setup([
			[200, { files: [fileDto, trashed], nextCursor: "n1" }],
			[200, { files: [], nextCursor: null }],
		]);
		const p = await t.api.getFilesDelta({ updatedAt: "2024-01-01T00:00:00.000Z", limit: 1000 });
		expect(t.last().method).toBe("GET");
		expect(t.last().url).toBe(`${BASE}/drive/files/sync?updatedAt=2024-01-01T00%3A00%3A00.000Z&limit=1000`);
		expectAuthed(t.last());
		expect(p.items[0]).toEqual(fileMeta);
		expect(p.items[1]!.status).toBe("TRASHED");
		expect(p.nextCursor).toBe("n1");
		const p2 = await t.api.getFilesDelta({ cursor: "n1", status: "EXISTS" });
		expect(t.last().url).toBe(`${BASE}/drive/files/sync?cursor=n1&status=EXISTS`);
		expect(p2.nextCursor).toBeNull();
	});

	it("getFoldersDelta parses FolderSyncDto", async () => {
		const t = setup([[200, { folders: [{ ...folderDto, type: "folder", size: 0 }], nextCursor: null }]]);
		const p = await t.api.getFoldersDelta({ updatedAt: "2024-01-01T00:00:00.000Z" });
		expect(t.last().url).toBe(`${BASE}/drive/folders/sync?updatedAt=2024-01-01T00%3A00%3A00.000Z`);
		expect(p).toEqual({ items: [folderMeta], nextCursor: null, dropped: 0 });
	});
});

describe("errors and retries", () => {
	it("retries 429 then 5xx via http.ts and succeeds", async () => {
		const t = setup([
			[429, "", { "Retry-After": "1" }],
			[502, ""],
			[200, fileDto],
		]);
		expect(await t.api.getFileMeta("f-uuid")).toEqual(fileMeta);
		expect(t.seen).toHaveLength(3);
		expect(t.sleeps).toEqual([1000, 1000]);
	});

	it("maps 401 to UnauthorizedError without retrying", async () => {
		const t = setup([[401, { message: "Unauthorized" }]]);
		const err = await t.api.getFileMeta("f-uuid").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(UnauthorizedError);
		expect((err as UnauthorizedError).status).toBe(401);
		expect((err as UnauthorizedError).operation).toBe("get file meta");
		expect(t.seen).toHaveLength(1);
	});

	it("leaves other 4xx as InternxtHttpError", async () => {
		const t = setup([[404, { message: "File not found" }]]);
		const err = await t.api.getFileMeta("f-uuid").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(InternxtHttpError);
		expect(err).not.toBeInstanceOf(UnauthorizedError);
		expect((err as Error).message).toBe("get file meta: File not found (status 404)");
	});

	it("retries a stale-replica 404 on create meta (first real run: 'Folder not found')", async () => {
		const t = setup([
			[404, { message: "Folder not found" }],
			[404, { message: "Folder not found" }],
			[201, fileDto],
		]);
		const req = {
			name: "n",
			plainName: "n",
			type: "md",
			bucket: "b",
			encryptVersion: "03-aes" as const,
			folderUuid: "p",
			size: 1,
			creationTime: "",
			date: "",
			modificationTime: "",
		};
		expect((await t.api.createFileEntry(req)).uuid).toBe("f-uuid");
		expect(t.seen).toHaveLength(3);
		expect(t.sleeps).toEqual([500, 1000]);
	});

	it("gives up on a persistent 404 on a creation after the stale-read backoff", async () => {
		const t = setup(Array.from({ length: 6 }, (): Reply => [404, { message: "Folder not found" }]));
		const err = await t.api.createFolder("p", "n").catch((e: unknown) => e);
		expect((err as InternxtHttpError).status).toBe(404);
		expect(t.seen).toHaveLength(6);
		expect(t.sleeps).toEqual([500, 1000, 2000, 4000, 8000]);
	});

	it("never retries a 404 on a rename, move or replace: it acts on an existing item (the engine re-reads it)", async () => {
		const cases: [string, (api: DriveApi) => Promise<unknown>][] = [
			["rename file", (api) => api.renameFile("f-uuid", "n", "md")],
			["rename folder", (api) => api.renameFolder("d-uuid", "n")],
			["move file", (api) => api.moveFile("f-uuid", "dest", { plainName: "n", type: "md" })],
			["move folder", (api) => api.moveFolder("d-uuid", "dest")],
			["replace file", (api) => api.replaceFile("f-uuid", { size: 1 })],
		];
		for (const [operation, run] of cases) {
			const t = setup([
				[404, { message: "File not found" }],
				[200, fileDto],
			]);
			const err = await run(t.api).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(InternxtHttpError);
			expect((err as InternxtHttpError).status).toBe(404);
			expect((err as InternxtHttpError).operation).toBe(operation);
			expect(t.seen).toHaveLength(1);
			expect(t.sleeps).toEqual([]);
		}
	});

	it("maps 409 on create, rename and move to NameConflictError without retrying", async () => {
		const req = {
			name: "n",
			plainName: "n",
			type: "md",
			bucket: "b",
			encryptVersion: "03-aes" as const,
			folderUuid: "p",
			size: 1,
			creationTime: "",
			date: "",
			modificationTime: "",
		};
		const cases: [string, (api: DriveApi) => Promise<unknown>][] = [
			["create meta", (api) => api.createFileEntry(req)],
			["create folder", (api) => api.createFolder("root-uuid", "Notes")],
			["rename file", (api) => api.renameFile("f-uuid", "n", "md")],
			["rename folder", (api) => api.renameFolder("d-uuid", "n")],
			["move file", (api) => api.moveFile("f-uuid", "dest")],
			["move folder", (api) => api.moveFolder("d-uuid", "dest")],
		];
		for (const [operation, run] of cases) {
			const t = setup([
				[409, { message: "File already exists" }],
				[200, {}],
			]);
			const err = await run(t.api).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(NameConflictError);
			expect((err as NameConflictError).operation).toBe(operation);
			expect((err as NameConflictError).backendMessage).toBe("File already exists");
			expect((err as Error).message).toBe(`${operation}: File already exists (status 409)`);
			expect(t.seen).toHaveLength(1);
			expect(t.sleeps).toEqual([]);
		}
	});

	it("leaves 409 on other operations as a plain InternxtHttpError", async () => {
		const t = setup([[409, { message: "Conflict" }]]);
		const err = await t.api.replaceFile("f-uuid", { size: 0 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(InternxtHttpError);
		expect(err).not.toBeInstanceOf(NameConflictError);
	});

	it("URL-encodes uuids in paths", async () => {
		const t = setup([[200, fileDto]]);
		await t.api.getFileMeta("a/b");
		expect(t.last().url).toBe(`${BASE}/drive/files/a%2Fb/meta`);
	});
});

describe("server time", () => {
	it("is undefined until a response carries a Date header", async () => {
		const t = setup([[200, fileDto]]);
		expect(t.api.lastServerTime).toBeUndefined();
		await t.api.getFileMeta("f-uuid");
		expect(t.api.lastServerTime).toBeUndefined();
	});

	it("tracks the Date header of the latest response, errors included, and ignores garbage", async () => {
		const t = setup([
			[200, fileDto, { Date: "Wed, 01 Oct 2026 10:00:00 GMT" }],
			[404, { message: "File not found" }, { date: "Wed, 01 Oct 2026 10:00:05 GMT" }],
			[200, fileDto, { date: "not a date" }],
		]);
		await t.api.getFileMeta("f-uuid");
		expect(t.api.lastServerTime).toBe(Date.UTC(2026, 9, 1, 10, 0, 0));
		await t.api.getFileMeta("f-uuid").catch(() => undefined);
		expect(t.api.lastServerTime).toBe(Date.UTC(2026, 9, 1, 10, 0, 5));
		await t.api.getFileMeta("f-uuid");
		expect(t.api.lastServerTime).toBe(Date.UTC(2026, 9, 1, 10, 0, 5));
	});

	it("parseHttpDate rejects missing and unparsable values", () => {
		expect(parseHttpDate(undefined)).toBeUndefined();
		expect(parseHttpDate("")).toBeUndefined();
		expect(parseHttpDate("nope")).toBeUndefined();
		expect(parseHttpDate("Thu, 01 Jan 1970 00:00:01 GMT")).toBe(1000);
	});
});
