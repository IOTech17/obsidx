import { describe, expect, it, vi } from "vitest";

import { UnauthorizedError } from "../src/internxt/api";
import { InternxtClient, isSession, SessionRequiredError, TfaRequiredError, tokenStatus } from "../src/internxt/client";
import { decryptText } from "../src/internxt/crypto";
import { InvalidResponseError } from "../src/internxt/dto";
import { type HttpRequest, makeResponse } from "../src/internxt/http";
import type { ByteSource, FileDto, Session } from "../src/internxt/types";
import type { SyncRemote } from "../src/sync/types";

/*
 * Vectors: sKey and passHash are the crypto.test.ts vectors (CryptoJS
 * encryption of passSalt with APP_CRYPTO_SECRET; node pbkdf2Sync).
 * encMnemonic / encBadMnemonic come from crypto-js 4.2.0:
 * CryptoJS.AES.encrypt(text, password), base64 -> hex.
 */
const V = {
	email: "user@example.com",
	password: "correct horse battery staple",
	sKey: "53616c7465645f5fefb8f05f3926a17fe1bcb63b2c1ed7bbf9382b76950a9d2f03472efda88b91a2f7dcb369e7dfb448cb7f29324fd8de008b2756becbcfa68f",
	passHash: "572d082b9caa5e447a711c553802ffaab01e8aaf40cec21b0a969b396dd3788c",
	mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
	encMnemonic:
		"53616c7465645f5f7865db50b064b92c5736af50608ff678afafe86a81ba2aff794d2344ad65696995a2ea631884767747e0da32a65dd636cd1c35f2b16ced5d89983ab53d0d71b53b3cc1289e10bb414bfac75e495c3ea0afc544844e7798eb713d512d6b0f1cd93f9d7706b9de9bfb",
	encBadMnemonic: "53616c7465645f5fb33c9dedbb79e357379d609d419f3801f453450930d17e2a14dd8b0f16a80b6ff22e749903d26671",
};

const BASE = "https://gw.test";
const T0 = 1_700_000_000_000;
const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** Unsigned JWT with iat = now, exp = now + ttl seconds. */
const jwt = (nowMs: number, ttlS: number, tag = "") =>
	`${b64url({ alg: "HS256" })}.${b64url({ iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + ttlS, tag })}.sig`;

type Reply = [number, unknown?, Record<string, string>?];
type Handler = (req: HttpRequest) => Reply | Promise<Reply>;

/** Fake gateway: routes by "METHOD path" (query stripped); records every request. */
function fakeServer(routes: Record<string, Handler>) {
	const seen: HttpRequest[] = [];
	const clock = { t: T0 };
	const transport = async (req: HttpRequest) => {
		seen.push(req);
		const url = new URL(req.url);
		const key = `${req.method} ${url.origin === BASE ? url.pathname : url.href.split("?")[0]}`;
		const handler = routes[key];
		const [status, body, headers] = handler ? await handler(req) : [599, `no route for ${key}`];
		const bytes =
			body instanceof Uint8Array
				? body
				: new TextEncoder().encode(
						body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body),
					);
		return makeResponse(status, headers ?? {}, bytes.slice().buffer);
	};
	const client = new InternxtClient(transport, BASE, {
		now: () => clock.t,
		sleep: async (ms) => {
			clock.t += ms;
		},
	});
	const json = (r: HttpRequest) => JSON.parse(r.body as string) as Record<string, unknown>;
	const calls = (key: string) => seen.filter((r) => `${r.method} ${new URL(r.url).pathname}` === key);
	return { client, seen, clock, json, calls };
}

const user = (mnemonic = V.encMnemonic) => ({
	email: V.email,
	userId: "$2a$08$abcdefghijklmnopqrstuv",
	mnemonic,
	rootFolderId: "root-uuid",
	bucket: "5f1e2d3c4b5a69788796a5b4",
	bridgeUser: "bridge@example.com",
	uuid: "user-uuid",
});

function loginRoutes(opts: { tfa?: boolean; mnemonic?: string; token?: string } = {}): Record<string, Handler> {
	return {
		"POST /drive/auth/login": () => [200, { sKey: V.sKey, tfa: opts.tfa ?? false, hasKeys: true }],
		"POST /drive/auth/cli/login/access": () => [
			200,
			{ user: user(opts.mnemonic), token: "legacy", newToken: opts.token ?? jwt(T0, 3 * 24 * 3600) },
		],
	};
}

const fileDto = (over: Partial<FileDto> = {}): FileDto => ({
	id: 1,
	uuid: "file-uuid",
	fileId: "net-id",
	plainName: "note",
	type: "md",
	size: "5",
	bucket: user().bucket,
	folderUuid: "folder-uuid",
	creationTime: "2024-01-02T03:04:05.000Z",
	modificationTime: "2024-01-02T03:04:05.000Z",
	createdAt: "2024-01-02T03:04:05.000Z",
	updatedAt: "2024-01-02T03:04:05.000Z",
	status: "EXISTS",
	...over,
});

/** Compile-time check: the real client fits the engine's port, so it and the sim fake cannot drift apart. */
const asSyncRemote = (c: InternxtClient): SyncRemote => c;

describe("SyncRemote port", () => {
	it("lastServerDate is the latest Date header as ISO-8601, null before any", async () => {
		const routes = loginRoutes();
		const access = routes["POST /drive/auth/cli/login/access"] as Handler;
		routes["POST /drive/auth/cli/login/access"] = async (req) => {
			const [status, body] = await access(req);
			return [status, body, { Date: "Wed, 01 Oct 2026 10:00:00 GMT" }];
		};
		const s = fakeServer(routes);
		const remote = asSyncRemote(s.client);
		expect(remote.lastServerDate()).toBeNull();
		await s.client.login(V.email, V.password);
		expect(remote.lastServerDate()).toBe("2026-10-01T10:00:00.000Z");
	});
});

describe("login", () => {
	it("runs preLogin -> encrypted hash -> access -> decrypt mnemonic and stores the session", async () => {
		const token = jwt(T0, 3 * 24 * 3600);
		const s = fakeServer(loginRoutes({ token }));
		await s.client.login(V.email, V.password);

		const [pre, access] = s.seen;
		expect(s.json(pre!)).toEqual({ email: V.email });
		expect(pre!.headers!.Authorization).toBeUndefined();
		const body = s.json(access!);
		expect(body.email).toBe(V.email);
		expect("tfa" in body).toBe(false);
		// The access password is encryptText(passToHash(password, decryptText(sKey))).
		expect(await decryptText(body.password as string)).toBe(V.passHash);
		expect(access!.headers!.Authorization).toBeUndefined();

		expect(s.client.requireSession()).toEqual({
			token,
			email: V.email,
			userId: user().userId,
			bridgeUser: user().bridgeUser,
			bucket: user().bucket,
			rootFolderUuid: "root-uuid",
			mnemonic: V.mnemonic,
		});
	});

	it("throws TfaRequiredError before calling access when 2FA is on and no code is given", async () => {
		const s = fakeServer(loginRoutes({ tfa: true }));
		await expect(s.client.login(V.email, V.password)).rejects.toBeInstanceOf(TfaRequiredError);
		expect(s.seen).toHaveLength(1);
		expect(s.client.isLoggedIn).toBe(false);
	});

	it("sends the 2FA code to access", async () => {
		const s = fakeServer(loginRoutes({ tfa: true }));
		await s.client.login(V.email, V.password, "123456");
		expect(s.json(s.seen[1]!).tfa).toBe("123456");
		expect(s.client.isLoggedIn).toBe(true);
	});

	it("fails without leaking secrets when the mnemonic can't be decrypted", async () => {
		const s = fakeServer(loginRoutes());
		const err = await s.client.login(V.email, "wrong password").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toBe("login: failed to decrypt mnemonic");
		expect(s.client.isLoggedIn).toBe(false);
	});

	it("rejects a decrypted mnemonic that is not valid BIP39", async () => {
		const s = fakeServer(loginRoutes({ mnemonic: V.encBadMnemonic }));
		await expect(s.client.login(V.email, V.password)).rejects.toThrow("login: invalid mnemonic format");
		expect(s.client.isLoggedIn).toBe(false);
	});

	it("refuses an access response without a usable user (SEC-07): typed error naming the field, no session", async () => {
		const bodies: unknown[] = [
			{ token: "legacy", newToken: jwt(T0, 3600) },
			{ user: null, newToken: jwt(T0, 3600) },
			{ user: { ...user(), rootFolderId: 42 }, newToken: jwt(T0, 3600) },
			{ user: { ...user(), mnemonic: "" }, newToken: jwt(T0, 3600) },
			{ user: user(), newToken: 7 },
			"",
		];
		for (const body of bodies) {
			const s = fakeServer({ ...loginRoutes(), "POST /drive/auth/cli/login/access": () => [200, body] });
			const err = await s.client.login(V.email, V.password).catch((e: unknown) => e);
			expect(err, JSON.stringify(body)).toBeInstanceOf(InvalidResponseError);
			expect((err as Error).message).not.toContain(V.email);
			expect(s.client.isLoggedIn).toBe(false);
		}
		const s = fakeServer({
			...loginRoutes(),
			"POST /drive/auth/cli/login/access": () => [
				200,
				{ user: { ...user(), bucket: null }, newToken: jwt(T0, 9) },
			],
		});
		await expect(s.client.login(V.email, V.password)).rejects.toThrow(
			"access: invalid server response (user.bucket)",
		);
	});

	it("reports listing items dropped for their shape to onInvalidItem", async () => {
		const s = fakeServer({
			...loginRoutes(),
			"GET /drive/folders/v2/content/root-uuid/folders": () => [200, { folders: [] }],
			"GET /drive/folders/v2/content/root-uuid/files": () => [
				200,
				{ files: [fileDto(), fileDto({ uuid: "legacy", plainName: null as unknown as string })] },
			],
		});
		const reports: unknown[] = [];
		s.client.onInvalidItem((r) => reports.push(r));
		await s.client.login(V.email, V.password);
		const { files, dropped } = await s.client.list("root-uuid");
		expect(files.map((f) => f.uuid)).toEqual(["file-uuid"]);
		// The refused item still counts: the folder is not empty (§0).
		expect(dropped).toBe(1);
		expect(reports).toEqual([
			{ operation: "list files", uuid: "legacy", reason: "plainName (legacy item without a plain name)" },
		]);
	});

	it("reports a refused getFile response to onInvalidItem before throwing InvalidResponseError", async () => {
		const s = fakeServer({
			...loginRoutes(),
			"GET /drive/files/bad/meta": () => [200, fileDto({ uuid: "bad", plainName: null as unknown as string })],
		});
		const reports: unknown[] = [];
		s.client.onInvalidItem((r) => reports.push(r));
		await s.client.login(V.email, V.password);
		await expect(s.client.getFile("bad")).rejects.toBeInstanceOf(InvalidResponseError);
		expect(reports).toEqual([
			{ operation: "get file meta", uuid: "bad", reason: "plainName (legacy item without a plain name)" },
		]);
	});

	it("maps a 401 on access to UnauthorizedError", async () => {
		const s = fakeServer({
			...loginRoutes(),
			"POST /drive/auth/cli/login/access": () => [401, { message: "Wrong login credentials" }],
		});
		await expect(s.client.login(V.email, V.password)).rejects.toBeInstanceOf(UnauthorizedError);
	});
});

describe("tokenStatus (lib checkTokenExpiration)", () => {
	it("is VALID before half-life, REFRESH_REQUIRED after, EXPIRED at exp", () => {
		const t = jwt(T0, 1000);
		expect(tokenStatus(t, T0 + 499_000)).toBe("VALID");
		expect(tokenStatus(t, T0 + 500_000)).toBe("REFRESH_REQUIRED");
		expect(tokenStatus(t, T0 + 1000_000)).toBe("EXPIRED");
	});

	it("falls back to 6 h before exp without iat, and VALID when unreadable", () => {
		const noIat = `x.${b64url({ exp: T0 / 1000 + 7 * 3600 })}.y`;
		expect(tokenStatus(noIat, T0)).toBe("VALID");
		expect(tokenStatus(noIat, T0 + 3600_000)).toBe("REFRESH_REQUIRED");
		expect(tokenStatus("not-a-jwt", T0)).toBe("VALID");
	});
});

describe("token refresh", () => {
	const listRoutes: Record<string, Handler> = {
		"GET /drive/folders/v2/content/root-uuid/folders": () => [200, { folders: [] }],
		"GET /drive/folders/v2/content/root-uuid/files": () => [200, { files: [] }],
	};

	it("refreshes once half of the token lifetime has elapsed", async () => {
		const refreshed = jwt(T0 + 600_000, 1000, "new");
		const s = fakeServer({
			...loginRoutes({ token: jwt(T0, 1000) }),
			...listRoutes,
			"GET /drive/users/cli/refresh": () => [200, { user: user(), token: "legacy", newToken: refreshed }],
		});
		await s.client.login(V.email, V.password);
		await s.client.list("root-uuid");
		expect(s.calls("GET /drive/users/cli/refresh")).toHaveLength(0);

		s.clock.t = T0 + 600_000;
		await s.client.list("root-uuid");
		expect(s.calls("GET /drive/users/cli/refresh")).toHaveLength(1);
		expect(s.client.requireSession().token).toBe(refreshed);
		expect(s.seen[s.seen.length - 1]!.headers!.Authorization).toBe(`Bearer ${refreshed}`);
	});

	it("refreshes and retries once on 401", async () => {
		let listed = 0;
		const refreshed = jwt(T0, 1000, "new");
		const s = fakeServer({
			...loginRoutes({ token: jwt(T0, 1000) }),
			...listRoutes,
			"GET /drive/folders/v2/content/root-uuid/folders": () =>
				listed++ === 0 ? [401, {}] : [200, { folders: [] }],
			"GET /drive/users/cli/refresh": () => [200, { user: user(), token: "legacy", newToken: refreshed }],
		});
		await s.client.login(V.email, V.password);
		await s.client.list("root-uuid");
		expect(s.calls("GET /drive/users/cli/refresh")).toHaveLength(1);
		expect(listed).toBe(2);
	});

	it("drops the session when the refresh after a 401 is rejected", async () => {
		const s = fakeServer({
			...loginRoutes({ token: jwt(T0, 1000) }),
			...listRoutes,
			"GET /drive/folders/v2/content/root-uuid/folders": () => [401, {}],
			"GET /drive/users/cli/refresh": () => [401, {}],
		});
		await s.client.login(V.email, V.password);
		await expect(s.client.list("root-uuid")).rejects.toThrow(UnauthorizedError);
		expect(s.client.isLoggedIn).toBe(false);
	});

	it("keeps the session when the refresh fails for another reason", async () => {
		const s = fakeServer({
			...loginRoutes({ token: jwt(T0, 1000) }),
			...listRoutes,
			"GET /drive/folders/v2/content/root-uuid/folders": () => [401, {}],
			"GET /drive/users/cli/refresh": () => [400, {}],
		});
		await s.client.login(V.email, V.password);
		await expect(s.client.list("root-uuid")).rejects.toThrow();
		expect(s.client.isLoggedIn).toBe(true);
	});

	it("drops the session when the token has expired", async () => {
		const s = fakeServer({ ...loginRoutes({ token: jwt(T0, 1000) }), ...listRoutes });
		await s.client.login(V.email, V.password);
		s.clock.t = T0 + 2000_000;
		await expect(s.client.list("root-uuid")).rejects.toThrow("session expired");
		await expect(s.client.list("root-uuid")).rejects.toBeInstanceOf(SessionRequiredError);
		expect(s.client.isLoggedIn).toBe(false);
	});
});

describe("session persistence hooks", () => {
	const session = (over: Partial<Session> = {}): Session => ({
		token: jwt(T0, 1000),
		email: V.email,
		userId: "u",
		bridgeUser: "b",
		bucket: "k",
		rootFolderUuid: "root-uuid",
		mnemonic: V.mnemonic,
		...over,
	});

	it("isSession requires every field as a non-empty string", () => {
		expect(isSession(session())).toBe(true);
		expect(isSession(null)).toBe(false);
		expect(isSession("x")).toBe(false);
		expect(isSession({ ...session(), bucket: "" })).toBe(false);
		expect(isSession({ ...session(), userId: 1 })).toBe(false);
	});

	it("restore installs a copy without notifying; rejects bad shapes and mnemonics without echoing them", () => {
		const s = fakeServer({});
		const seen: (Session | null)[] = [];
		s.client.onSessionChange((x) => seen.push(x));
		const input = session();
		s.client.restore(input);
		input.token = "mutated";
		expect(s.client.requireSession().token).toBe(session().token);
		expect(seen).toEqual([]);

		expect(() => {
			s.client.restore({ ...session(), email: "" });
		}).toThrow(/^restore: malformed session$/);
		expect(() => {
			s.client.restore(session({ mnemonic: "zebra ".repeat(12).trim() }));
		}).toThrow(/^restore: invalid mnemonic format$/);
	});

	it("a throwing session listener never fails the login (persisting is the listener's own business)", async () => {
		const s = fakeServer(loginRoutes());
		s.client.onSessionChange(() => {
			throw new TypeError("Cannot read properties of undefined (reading 'setSecret')");
		});
		await s.client.login(V.email, V.password);
		expect(s.client.isLoggedIn).toBe(true);
	});

	it("notifies login, refresh and drop with copies; unsubscribe stops it", async () => {
		const refreshed = jwt(T0, 1000, "new");
		const s = fakeServer({
			...loginRoutes({ token: jwt(T0, 1000) }),
			"GET /drive/users/cli/refresh": () => [200, { user: user(), token: "legacy", newToken: refreshed }],
		});
		const seen: (Session | null)[] = [];
		const off = s.client.onSessionChange((x) => seen.push(x));
		await s.client.login(V.email, V.password);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ email: V.email, mnemonic: V.mnemonic, rootFolderUuid: "root-uuid" });
		seen[0]!.token = "mutated";
		expect(s.client.requireSession().token).toBe(jwt(T0, 1000));

		await s.client.refreshToken();
		expect(seen[1]?.token).toBe(refreshed);
		s.client.logout();
		expect(seen[2]).toBeNull();
		s.client.logout(); // already dropped: no second null
		expect(seen).toHaveLength(3);

		off();
		await s.client.login(V.email, V.password);
		expect(seen).toHaveLength(3);
	});

	it("notifies null when a rejected refresh drops the session", async () => {
		const s = fakeServer({
			...loginRoutes({ token: jwt(T0, 1000) }),
			"GET /drive/folders/v2/content/root-uuid/folders": () => [401, {}],
			"GET /drive/users/cli/refresh": () => [401, {}],
		});
		await s.client.login(V.email, V.password);
		const seen: (Session | null)[] = [];
		s.client.onSessionChange((x) => seen.push(x));
		await expect(s.client.list("root-uuid")).rejects.toThrow(UnauthorizedError);
		expect(seen).toEqual([null]);
	});

	it("ignores a refresh that completes after logout", async () => {
		let release!: () => void;
		const s = fakeServer({
			...loginRoutes({ token: jwt(T0, 1000) }),
			"GET /drive/users/cli/refresh": async () => {
				await new Promise<void>((r) => (release = r));
				return [200, { user: user(), token: "legacy", newToken: jwt(T0, 1000, "late") }];
			},
		});
		await s.client.login(V.email, V.password);
		const pending = s.client.refreshToken();
		await Promise.resolve();
		await new Promise((r) => setTimeout(r, 0));
		s.client.logout();
		release();
		await pending;
		expect(s.client.isLoggedIn).toBe(false);
	});
});

describe("file operations", () => {
	/** Fake bucket storing the ciphertext so upload -> download goes through the real crypto. */
	function withBucket() {
		const store: { index?: string; blob?: Uint8Array; hash?: string } = {};
		const bucket = user().bucket;
		const routes: Record<string, Handler> = {
			...loginRoutes(),
			[`POST /network/v2/buckets/${bucket}/files/start`]: () => [
				200,
				{ uploads: [{ index: 0, uuid: "part-uuid", url: "https://s3.test/put" }] },
			],
			"PUT https://s3.test/put": (r) => {
				store.blob = (r.body as Uint8Array).slice();
				return [200];
			},
			[`POST /network/v2/buckets/${bucket}/files/finish`]: (r) => {
				const b = JSON.parse(r.body as string) as { index: string; shards: { hash: string }[] };
				store.index = b.index;
				store.hash = b.shards[0]!.hash;
				return [200, { id: "net-id", bucket, index: b.index }];
			},
			[`GET /network/buckets/${bucket}/files/net-id/info`]: () => [
				200,
				{
					id: "net-id",
					bucket,
					index: store.index,
					size: store.blob!.length,
					shards: [{ index: 0, hash: store.hash, url: "https://s3.test/get" }],
				},
			],
			"GET https://s3.test/get": () => [200, store.blob],
			"POST /drive/files": (r) => {
				const b = JSON.parse(r.body as string) as Record<string, string | number>;
				return [
					200,
					fileDto({ plainName: b.plainName as string, type: b.type as string, size: String(b.size) }),
				];
			},
			"PUT /drive/files/file-uuid": (r) => {
				const b = JSON.parse(r.body as string) as Record<string, string | number>;
				return [200, fileDto({ size: String(b.size), modificationTime: b.modificationTime as string })];
			},
		};
		return { store, routes };
	}

	it("uploadNew encrypts, uploads, creates the entry (Go CreateMetaFile fields) and downloads back", async () => {
		const { store, routes } = withBucket();
		const s = fakeServer(routes);
		await s.client.login(V.email, V.password);
		const plain = new TextEncoder().encode("hello");
		const mtime = new Date("2024-01-02T03:04:05.000Z");

		const meta = await s.client.uploadNew("folder-uuid", "note.md", plain, mtime);
		expect(store.blob).toHaveLength(5);
		expect(store.blob).not.toEqual(plain);
		expect(s.json(s.calls("POST /drive/files")[0]!)).toEqual({
			name: "note",
			plainName: "note",
			type: "md",
			bucket: user().bucket,
			fileId: "net-id",
			encryptVersion: "03-aes",
			folderUuid: "folder-uuid",
			size: 5,
			creationTime: mtime.toISOString(),
			date: mtime.toISOString(),
			modificationTime: mtime.toISOString(),
		});
		expect(await s.client.download(meta)).toEqual(plain);
	});

	it("uploadNew skips the network for 0-byte files and omits fileId", async () => {
		const s = fakeServer(withBucket().routes);
		await s.client.login(V.email, V.password);
		await s.client.uploadNew("folder-uuid", ".bashrc", new Uint8Array(0), new Date(T0));
		const body = s.json(s.calls("POST /drive/files")[0]!);
		expect(body).toMatchObject({ plainName: ".bashrc", type: "", size: 0 });
		expect("fileId" in body).toBe(false);
		expect(s.seen.some((r) => r.url.includes("/network/"))).toBe(false);
		expect(await s.client.download({ fileId: null, size: 0 })).toEqual(new Uint8Array(0));
	});

	it("uploadNew streams a ByteSource (sealed before finish), downloadTo streams it back", async () => {
		const { store, routes } = withBucket();
		const s = fakeServer(routes);
		await s.client.login(V.email, V.password);
		const plain = new TextEncoder().encode("hello stream");
		const log: string[] = [];
		const src: ByteSource = {
			size: plain.length,
			read: async (offset, length) => {
				log.push(`read ${offset}+${length}`);
				return plain.slice(offset, offset + length);
			},
			seal: async () => {
				log.push(
					`seal (finish sent: ${s.calls(`POST /network/v2/buckets/${user().bucket}/files/finish`).length})`,
				);
			},
		};
		const meta = await s.client.uploadNew("folder-uuid", "a.bin", src, new Date(T0));
		expect(log).toEqual(["read 0+12", "seal (finish sent: 0)"]);
		// Below 100 MiB the server refuses multipart (§11 V12): one body, single part.
		expect(s.seen.filter((r) => r.url.includes("/files/start")).map((r) => new URL(r.url).search)).toEqual([
			"?multiparts=1",
		]);
		expect(store.blob).toHaveLength(12);
		expect(s.json(s.calls("POST /drive/files")[0]!)).toMatchObject({ size: 12, fileId: "net-id" });

		const chunks: Uint8Array[] = [];
		await s.client.downloadTo(meta, async (c) => {
			chunks.push(c);
		});
		expect(chunks).toEqual([plain]);
	});

	it("uploadNew: retryEntry may send the entry again (same fileId), never the bytes nor a read of the source", async () => {
		const { routes } = withBucket();
		const created = routes["POST /drive/files"]!;
		let entries = 0;
		const s = fakeServer({
			...routes,
			// The API's own stale-read retries (1 + 5 tries) all answer 404, then the entry is created.
			"POST /drive/files": (r) => (++entries <= 6 ? [404, { message: "Folder not found" }] : created(r)),
		});
		await s.client.login(V.email, V.password);
		const plain = new TextEncoder().encode("hello stream");
		const read = vi.fn((offset: number, length: number) => Promise.resolve(plain.slice(offset, offset + length)));
		const src: ByteSource = { size: plain.length, read };
		const retried: unknown[] = [];
		const meta = await s.client.uploadNew("folder-uuid", "a.bin", src, new Date(T0), async (create) => {
			try {
				return await create();
			} catch (e) {
				retried.push(e);
				return create();
			}
		});
		expect(meta.plainName).toBe("a");
		expect(retried).toHaveLength(1);
		expect(read).toHaveBeenCalledTimes(1);
		expect(s.seen.filter((r) => r.url.includes("/files/start"))).toHaveLength(1);
		const bodies = s.calls("POST /drive/files").map((c) => s.json(c));
		expect(bodies).toHaveLength(7);
		for (const b of bodies) expect(b).toEqual(bodies[0]);
		expect(bodies[0]).toMatchObject({ fileId: "net-id" });
	});

	it("uploadNew seals a 0-byte ByteSource without any network call; downloadTo of an empty file is a no-op", async () => {
		const s = fakeServer(withBucket().routes);
		await s.client.login(V.email, V.password);
		let sealed = 0;
		const src: ByteSource = {
			size: 0,
			read: () => Promise.reject(new Error("no read expected")),
			seal: async () => {
				sealed++;
			},
		};
		await s.client.uploadNew("folder-uuid", "empty.bin", src, new Date(T0));
		expect(sealed).toBe(1);
		expect(s.json(s.calls("POST /drive/files")[0]!)).toMatchObject({ size: 0 });
		const sink = (): Promise<void> => Promise.reject(new Error("no chunk expected"));
		await s.client.downloadTo({ fileId: null, size: 0 }, sink);
		await s.client.downloadTo({ fileId: "net-id", size: 0 }, sink);
		expect(s.seen.some((r) => r.url.includes("/network/"))).toBe(false);
	});

	it("a short read of a ByteSource sends nothing", async () => {
		const s = fakeServer(withBucket().routes);
		await s.client.login(V.email, V.password);
		const src: ByteSource = { size: 4, read: async () => new Uint8Array([7]) };
		await expect(s.client.uploadNew("folder-uuid", "a.bin", src, new Date(T0))).rejects.toThrow(
			"upload: source returned 1 bytes, expected 4",
		);
		expect(s.seen.some((r) => r.url.includes("/network/"))).toBe(false);
	});

	it("a rejected seal creates no entry", async () => {
		const s = fakeServer(withBucket().routes);
		await s.client.login(V.email, V.password);
		const err = new Error("hash-mismatch");
		const src: ByteSource = { size: 1, read: async () => new Uint8Array([7]), seal: () => Promise.reject(err) };
		await expect(s.client.uploadNew("folder-uuid", "a.bin", src, new Date(T0))).rejects.toBe(err);
		expect(s.calls("POST /drive/files")).toHaveLength(0);
	});

	it("probeRangedDownload GETs bytes=0-0 on the file's shard", async () => {
		const { routes } = withBucket();
		const s = fakeServer(routes);
		await s.client.login(V.email, V.password);
		await s.client.uploadNew("folder-uuid", "a.bin", new Uint8Array([1, 2, 3]), new Date(T0));
		// This fake ignores Range (200, whole body) and sends no etag.
		expect(await s.client.probeRangedDownload("net-id")).toEqual({ ranged: false, etag: false });
		expect(s.seen[s.seen.length - 1]!.headers).toMatchObject({ Range: "bytes=0-0" });
	});

	it("replace uploads new content and PUTs fileId/size/modificationTime", async () => {
		const s = fakeServer(withBucket().routes);
		await s.client.login(V.email, V.password);
		const mtime = new Date("2024-02-03T04:05:06.000Z");
		const meta = await s.client.replace("file-uuid", new TextEncoder().encode("abc"), mtime);
		expect(s.json(s.calls("PUT /drive/files/file-uuid")[0]!)).toEqual({
			fileId: "net-id",
			size: 3,
			modificationTime: mtime.toISOString(),
		});
		expect(meta.size).toBe(3);
	});

	it("renameFile and moveFile split the name into plainName/type", async () => {
		const s = fakeServer({
			...loginRoutes(),
			"PUT /drive/files/f/meta": () => [200, {}],
			"PATCH /drive/files/f": () => [200, {}],
		});
		await s.client.login(V.email, V.password);
		await s.client.renameFile("f", "a.tar.gz");
		expect(s.json(s.seen[s.seen.length - 1]!)).toEqual({ plainName: "a.tar", type: "gz" });
		await s.client.moveFile("f", "dest", "README");
		expect(s.json(s.seen[s.seen.length - 1]!)).toEqual({ destinationFolder: "dest", name: "README", type: "" });
		await s.client.moveFile("f", "dest");
		expect(s.json(s.seen[s.seen.length - 1]!)).toEqual({ destinationFolder: "dest" });
	});

	it("getFolder GETs the folder meta; lastServerTime follows the Date header", async () => {
		const s = fakeServer({
			...loginRoutes(),
			"GET /drive/folders/d/meta": () => [
				200,
				{ id: 2, uuid: "d", plainName: "Sub", parentUuid: "root-uuid", status: "TRASHED" },
				{ Date: "Wed, 01 Oct 2026 10:00:00 GMT" },
			],
		});
		await s.client.login(V.email, V.password);
		expect(s.client.lastServerTime()).toBeUndefined();
		const f = await s.client.getFolder("d");
		expect(f).toMatchObject({ uuid: "d", plainName: "Sub", parentUuid: "root-uuid", status: "TRASHED" });
		expect(s.client.lastServerTime()).toBe(Date.UTC(2026, 9, 1, 10, 0, 0));
	});

	it("delta sends updatedAt first, then only the cursor, always with limit=1000", async () => {
		const pages = [
			{ files: [fileDto({ uuid: "a" })], nextCursor: "c1" },
			{ files: [fileDto({ uuid: "b", status: "TRASHED" })], nextCursor: null },
		];
		const s = fakeServer({
			...loginRoutes(),
			"GET /drive/files/sync": () => [200, pages.shift()],
			"GET /drive/folders/sync": () => [200, { folders: [] }],
		});
		await s.client.login(V.email, V.password);
		const since = "2024-01-01T00:00:00.000Z";
		const { files, folders } = await s.client.delta(since);
		expect(files.map((f) => [f.uuid, f.status])).toEqual([
			["a", "EXISTS"],
			["b", "TRASHED"],
		]);
		expect(folders).toEqual([]);
		const q = s.calls("GET /drive/files/sync").map((r) => new URL(r.url).search);
		expect(q).toEqual([`?updatedAt=${encodeURIComponent(since)}&limit=1000`, "?cursor=c1&limit=1000"]);
	});
});
