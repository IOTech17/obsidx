/**
 * Shape checks of server responses (SEC-07, src/internxt/dto.ts) and their use by DriveApi: malformed
 * items of listings and deltas are dropped and reported, never fail the call; a malformed single-item
 * response is a typed error.
 */

import { describe, expect, it } from "vitest";

import { DriveApi } from "../src/internxt/api";
import { type InvalidItemReport, InvalidResponseError, parseAccess, parseFile, parseFolder } from "../src/internxt/dto";
import { makeResponse } from "../src/internxt/http";
import { NetworkClient } from "../src/internxt/network";
import type { Session } from "../src/internxt/types";

const file = {
	id: 1,
	uuid: "f-uuid",
	fileId: "net-id",
	plainName: "note",
	type: "md",
	size: "12",
	bucket: "bucket-1",
	folderUuid: "d-uuid",
	creationTime: "2024-01-01T00:00:00.000Z",
	modificationTime: "2024-01-02T00:00:00.000Z",
	updatedAt: "2024-01-03T00:00:00.000Z",
	status: "EXISTS",
};
const folder = {
	id: 2,
	uuid: "d-uuid",
	plainName: "Notes",
	parentUuid: "root-uuid",
	creationTime: "2024-01-01T00:00:00.000Z",
	modificationTime: "2024-01-02T00:00:00.000Z",
	updatedAt: "2024-01-03T00:00:00.000Z",
	status: "EXISTS",
};

describe("parseFile", () => {
	it("normalizes a valid DTO (size string, null type, missing status of POST /files)", () => {
		expect(parseFile(file)).toMatchObject({ uuid: "f-uuid", size: 12, type: "md", status: "EXISTS" });
		const noStatus: Record<string, unknown> = { ...file };
		delete noStatus.status;
		expect(parseFile({ ...noStatus, type: null, fileId: "", size: undefined })).toMatchObject({
			type: "",
			fileId: null,
			size: 0,
			status: "EXISTS",
		});
	});

	it.each([
		["not an object", null],
		["not an object", [file]],
		["uuid", { ...file, uuid: 7 }],
		["uuid", { ...file, uuid: "" }],
		["plainName (legacy item without a plain name)", { ...file, plainName: null }],
		["plainName (legacy item without a plain name)", { ...file, plainName: 3 }],
		["folderUuid", { ...file, folderUuid: undefined }],
		["fileId", { ...file, fileId: 12 }],
		["size", { ...file, size: "12a" }],
		["size", { ...file, size: -1 }],
		["size", { ...file, size: undefined }],
		["type", { ...file, type: 1 }],
		["bucket", { ...file, bucket: {} }],
		["timestamps", { ...file, modificationTime: 1 }],
		["status", { ...file, status: "GONE" }],
		["status", { ...file, status: null }],
	])("refuses %s", (reason, dto) => {
		expect(parseFile(dto)).toBe(reason);
	});
});

describe("parseFolder", () => {
	it("accepts a null plainName only on a root folder (no parent), as an empty name", () => {
		expect(parseFolder(folder)).toMatchObject({ uuid: "d-uuid", plainName: "Notes", parentUuid: "root-uuid" });
		expect(parseFolder({ ...folder, plainName: null, parentUuid: null })).toMatchObject({ plainName: "" });
		expect(parseFolder({ ...folder, plainName: null })).toBe("plainName (legacy item without a plain name)");
	});

	it.each([
		["uuid", { ...folder, uuid: null }],
		["parentUuid", { ...folder, parentUuid: 5 }],
		["status", { ...folder, status: "REMOVED" }],
		["timestamps", { ...folder, updatedAt: [] }],
	])("refuses %s", (reason, dto) => {
		expect(parseFolder(dto)).toBe(reason);
	});
});

describe("parseAccess", () => {
	const user = {
		email: "a@b.c",
		userId: "u",
		mnemonic: "enc",
		rootFolderId: "root",
		bucket: "b",
		bridgeUser: "a@b.c",
	};

	it("returns a complete response and names the missing field otherwise, never a value", () => {
		expect(parseAccess({ user, newToken: "t" }).user.rootFolderId).toBe("root");
		expect(() => parseAccess(undefined)).toThrow("access: invalid server response (missing newToken)");
		expect(() => parseAccess({ newToken: "t" })).toThrow("(missing user)");
		expect(() => parseAccess({ user: { ...user, userId: 1 }, newToken: "t" })).toThrow("(user.userId)");
		const call = (): unknown => parseAccess({ user: { ...user, email: null }, newToken: "secret-token" });
		const err: unknown = (() => {
			try {
				return call();
			} catch (e) {
				return e;
			}
		})();
		expect(err).toBeInstanceOf(InvalidResponseError);
		expect((err as Error).message).not.toContain("secret-token");
	});
});

describe("DriveApi with malformed responses", () => {
	function api(replies: unknown[]) {
		const reports: InvalidItemReport[] = [];
		const transport = async () =>
			makeResponse(200, {}, new TextEncoder().encode(JSON.stringify(replies.shift())).buffer);
		const a = new DriveApi(transport, "https://gw.test", () => "jwt", {
			sleep: () => Promise.resolve(),
			onInvalidItem: (r) => reports.push(r),
		});
		return { a, reports };
	}

	it("a listing keeps its valid items and reports the dropped ones", async () => {
		const { a, reports } = api([
			{ files: [file, { ...file, uuid: "legacy", plainName: null }, "junk"], nextCursor: "c1" },
			{ folders: [{ ...folder, status: 1 }, folder] },
		]);
		const page = await a.listFolderFiles("d-uuid");
		expect(page.items.map((f) => f.uuid)).toEqual(["f-uuid"]);
		expect(page.nextCursor).toBe("c1");
		expect((await a.listFolderFolders("root-uuid")).items.map((f) => f.uuid)).toEqual(["d-uuid"]);
		expect(reports).toEqual([
			{ operation: "list files", uuid: "legacy", reason: "plainName (legacy item without a plain name)" },
			{ operation: "list files", uuid: null, reason: "not an object" },
			{ operation: "list folders", uuid: "d-uuid", reason: "status" },
		]);
	});

	it("deltas drop and report invalid items, never fail the page", async () => {
		const { a, reports } = api([
			{
				files: [
					{ ...file, size: "x" },
					{ ...file, uuid: "f2", status: "TRASHED" },
				],
			},
			{ folders: [{ ...folder, parentUuid: 3 }] },
		]);
		const files = await a.getFilesDelta({ updatedAt: "2024-01-01T00:00:00.000Z" });
		expect(files.items.map((f) => [f.uuid, f.status])).toEqual([["f2", "TRASHED"]]);
		expect((await a.getFoldersDelta({ updatedAt: "2024-01-01T00:00:00.000Z" })).items).toEqual([]);
		expect(reports.map((r) => `${r.operation}:${r.uuid}:${r.reason}`)).toEqual([
			"files delta:f-uuid:size",
			"folders delta:d-uuid:parentUuid",
		]);
	});

	it("a malformed single-item response is an InvalidResponseError", async () => {
		const { a } = api([
			{ ...file, folderUuid: null },
			{ ...folder, plainName: null },
			{ uuid: 1 },
			{ ...file, status: "PURGED" },
			"",
		]);
		await expect(a.getFileMeta("f-uuid")).rejects.toThrow("get file meta: invalid server response (folderUuid)");
		await expect(a.getFolderMeta("d-uuid")).rejects.toBeInstanceOf(InvalidResponseError);
		await expect(a.createFolder("root-uuid", "x")).rejects.toThrow("create folder: invalid server response (uuid)");
		await expect(a.replaceFile("f-uuid", { size: 1 })).rejects.toThrow("(status)");
		await expect(
			a.createFileEntry({
				name: "n",
				plainName: "n",
				type: "md",
				bucket: "b",
				encryptVersion: "03-aes",
				folderUuid: "d-uuid",
				size: 0,
				creationTime: "",
				date: "",
				modificationTime: "",
			}),
		).rejects.toThrow("create meta: invalid server response (not an object)");
	});
});

describe("NetworkClient with malformed responses", () => {
	const session: Session = {
		token: "tok",
		email: "e@x",
		userId: "uid",
		bridgeUser: "bridge",
		bucket: "5f1e2d3c4b5a69788796a5b4",
		rootFolderUuid: "root",
		mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
	};
	/** Answers each request with the next body; PUTs (transfers) get an empty 200. */
	function net(bodies: unknown[]): NetworkClient {
		return new NetworkClient(async (req) => {
			const body = req.method === "PUT" ? "" : JSON.stringify(bodies.shift());
			return makeResponse(200, { etag: '"e"' }, new TextEncoder().encode(body).buffer);
		}, "https://gw");
	}
	const info = { index: "ab".repeat(32), size: "10", shards: [{ index: 0, hash: "h", url: "https://s3.test/g" }] };
	const sink = () => Promise.resolve();

	it("bucket info: a non-hex index or a shard without string hash/url is refused before any download", async () => {
		await expect(net([{ ...info, index: 12 }]).downloadStream(session, "f", sink)).rejects.toThrow(
			"download: invalid index for file f",
		);
		await expect(net([{ ...info, index: "zz" }]).downloadFile(session, "f")).rejects.toThrow("invalid index");
		const badShard = { ...info, shards: [{ index: 0, hash: 5, url: "https://s3.test/g" }] };
		await expect(net([badShard]).downloadStream(session, "f", sink)).rejects.toThrow(
			"download: invalid shard for file f",
		);
		await expect(net([{ ...info, shards: [null] }]).downloadFile(session, "f")).rejects.toThrow("invalid shard");
	});

	it("start and finish upload: a uuid or id that is not a non-empty string is refused", async () => {
		const url = "https://s3.test/put";
		await expect(
			net([{ uploads: [{ index: 0, uuid: 3, url }] }]).uploadFile(session, new Uint8Array([1])),
		).rejects.toThrow("start upload: response has no uuid");
		await expect(
			net([{ uploads: [{ index: 0, uuid: "s", url }] }, { id: 42 }]).uploadFile(session, new Uint8Array([1])),
		).rejects.toThrow("finish upload: response has no id");
	});
});
