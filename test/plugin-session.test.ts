/**
 * Session persistence (integration plan §2): secretStorage-backed store,
 * encrypted IndexedDB store, memory store, backend choice and migration,
 * remember-me, startup resume and refresh persistence, against a fake
 * SecretStorage, fake-indexeddb with Node's WebCrypto and the real
 * InternxtClient over a fake transport.
 */
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InternxtClient } from "../src/internxt/client";
import { type HttpRequest, makeResponse } from "../src/internxt/http";
import type { Session } from "../src/internxt/types";
import {
	appSecretStorage,
	idbSessionStore,
	memorySessionStore,
	persistSessionChanges,
	pickSessionStore,
	resumeSession,
	type SecretBackend,
	secretSessionStore,
	sessionDatabaseName,
	sessionSecretId,
	type StaleSecretFlag,
} from "../src/plugin/session-store";
import { App, mockState } from "./mocks/obsidian";

const T0 = 1_700_000_000_000;
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (nowMs: number, ttlS: number, tag = "") =>
	`${b64url({ alg: "HS256" })}.${b64url({ iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + ttlS, tag })}.sig`;

const session = (over: Partial<Session> = {}): Session => ({
	token: jwt(T0, 3600),
	email: "user@example.com",
	userId: "user-id",
	bridgeUser: "bridge@example.com",
	bucket: "bucket-id",
	rootFolderUuid: "root-uuid",
	mnemonic: MNEMONIC,
	...over,
});

/** In-memory SecretStorage with Obsidian's id rule; records every write. */
function fakeSecrets() {
	const map = new Map<string, string>();
	const writes: [string, string][] = [];
	const secrets: SecretBackend = {
		setSecret(id, secret) {
			if (!/^[a-z0-9-]+$/.test(id)) throw new Error("invalid id");
			writes.push([id, secret]);
			map.set(id, secret);
		},
		getSecret: (id) => map.get(id) ?? null,
	};
	return { secrets, map, writes };
}

/** In-memory stale-secret flag (local storage in the plugin). */
function fakeFlag(initial = false): StaleSecretFlag {
	let stale = initial;
	return {
		get: () => stale,
		set: (v) => {
			stale = v;
		},
	};
}

/** Client whose only route is the token refresh. */
function clientWithRefresh(reply: () => [number, unknown]) {
	const clock = { t: T0 };
	const transport = (req: HttpRequest) => {
		const [status, body] = new URL(req.url).pathname === "/drive/users/cli/refresh" ? reply() : [599, ""];
		return Promise.resolve(makeResponse(status, {}, new TextEncoder().encode(JSON.stringify(body)).buffer));
	};
	return { client: new InternxtClient(transport, "https://gw.test", { now: () => clock.t }), clock };
}

describe("secretSessionStore", () => {
	it("round-trips under obsidx-session-<instanceId>, storing only the Session fields", async () => {
		const f = fakeSecrets();
		const store = secretSessionStore(f.secrets, "abc123");
		expect(await store.load()).toBeNull();
		await store.save({ ...session(), password: "hunter2" } as Session);
		expect([...f.map.keys()]).toEqual(["obsidx-session-abc123"]);
		expect(f.map.get("obsidx-session-abc123")).not.toContain("hunter2");
		expect(JSON.parse(f.map.get("obsidx-session-abc123")!)).toMatchObject({ v: 1 });
		expect(await store.load()).toEqual(session());
	});

	it("clear writes an empty secret (no delete API), read back as absent", async () => {
		const f = fakeSecrets();
		const store = secretSessionStore(f.secrets, "abc123");
		await store.save(session());
		await store.clear();
		expect(f.map.get("obsidx-session-abc123")).toBe("");
		expect(await store.load()).toBeNull();
	});

	it("reads garbage, another version or a wrong shape as null", async () => {
		const f = fakeSecrets();
		const store = secretSessionStore(f.secrets, "abc123");
		const id = "obsidx-session-abc123";
		for (const raw of [
			"not json",
			"null",
			"42",
			JSON.stringify({ ...session(), v: 2 }),
			JSON.stringify({ ...session() }),
			JSON.stringify({ ...session(), v: 1, mnemonic: 5 }),
		]) {
			f.map.set(id, raw);
			expect(await store.load(), raw).toBeNull();
		}
	});

	it("keeps installations apart and rejects ids secretStorage would refuse", async () => {
		const f = fakeSecrets();
		await secretSessionStore(f.secrets, "one").save(session());
		expect(await secretSessionStore(f.secrets, "two").load()).toBeNull();
		expect(sessionSecretId("a-1")).toBe("obsidx-session-a-1");
		expect(() => secretSessionStore(f.secrets, "Bad/Id")).toThrow("invalid instance id");
		expect(() => secretSessionStore(f.secrets, "")).toThrow("invalid instance id");
	});
});

describe("memorySessionStore", () => {
	it("holds a copy until cleared", async () => {
		const store = memorySessionStore();
		expect(await store.load()).toBeNull();
		const s = session();
		await store.save(s);
		s.token = "mutated";
		expect((await store.load())?.token).toBe(session().token);
		await store.clear();
		expect(await store.load()).toBeNull();
	});
});

describe("pickSessionStore (remember me)", () => {
	it("on: persists in secretStorage", async () => {
		const f = fakeSecrets();
		const store = await pickSessionStore(true, { secrets: f.secrets }, "abc");
		await store.save(session());
		expect(await secretSessionStore(f.secrets, "abc").load()).toEqual(session());
	});

	it("falls back to memory when this platform has no usable secret storage", async () => {
		const missing = await pickSessionStore(true, {}, "abc");
		await missing.save(session());
		expect(await missing.load()).toEqual(session());

		const broken = {
			getSecret: (): string | null => {
				throw new TypeError("not available");
			},
			setSecret: (): void => {
				throw new TypeError("not available");
			},
		};
		const store = await pickSessionStore(true, { secrets: broken }, "abc");
		await store.save(session());
		expect(await store.load()).toEqual(session());
	});

	it("a secret storage whose writes throw rejects instead of throwing synchronously", async () => {
		const f = fakeSecrets();
		f.secrets.setSecret = () => {
			throw new TypeError("write failed");
		};
		const store = secretSessionStore(f.secrets, "abc");
		let p: Promise<void> | undefined;
		expect(() => {
			p = store.save(session());
		}).not.toThrow();
		await expect(p).rejects.toThrow("write failed");
	});

	it("off: wipes the stored session and persists nothing", async () => {
		const f = fakeSecrets();
		await secretSessionStore(f.secrets, "abc").save(session());
		const store = await pickSessionStore(false, { secrets: f.secrets }, "abc");
		expect(f.map.get("obsidx-session-abc")).toBe("");
		const before = f.writes.length;
		await store.save(session());
		expect(await store.load()).toEqual(session());
		expect(f.writes).toHaveLength(before);
	});
});

// ---------------------------------------------------------------- IndexedDB fallback

interface Sealed {
	v: number;
	iv: Uint8Array;
	data: ArrayBuffer;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => {
			resolve(req.result);
		};
		req.onerror = () => {
			reject(req.error ?? new Error("request failed"));
		};
	});
}

async function dbNames(idb: IDBFactory): Promise<string[]> {
	return (await idb.databases()).map((d) => d.name ?? "");
}

/** Runs `fn` on the session database's object store (the test opens it raw, as an attacker with the files would). */
async function rawStore<T>(
	idb: IDBFactory,
	instanceId: string,
	mode: IDBTransactionMode,
	fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
	const db = await idbRequest(idb.open(sessionDatabaseName(instanceId)));
	try {
		return await idbRequest(fn(db.transaction("session", mode).objectStore("session")));
	} finally {
		db.close();
	}
}

const rawGet = async (idb: IDBFactory, instanceId: string, key: string): Promise<unknown> =>
	rawStore<unknown>(idb, instanceId, "readonly", (s) => s.get(key));
const rawPut = (idb: IDBFactory, instanceId: string, key: string, value: unknown) =>
	rawStore(idb, instanceId, "readwrite", (s) => s.put(value, key));

describe("idbSessionStore", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("round-trips, encrypted under a non-extractable key, in its own database", async () => {
		const idb = new IDBFactory();
		const store = idbSessionStore(idb, "abc123");
		expect(store.kind).toBe("indexeddb");
		expect(await store.load()).toBeNull();
		expect(await dbNames(idb)).toEqual([]);
		await store.save({ ...session(), password: "hunter2" } as Session);
		expect(await dbNames(idb)).toEqual(["obsidx-session-abc123"]);
		expect(await store.load()).toEqual(session());

		const sealed = (await rawGet(idb, "abc123", "sealed")) as Sealed;
		expect(sealed.v).toBe(1);
		expect(sealed.iv).toHaveLength(12);
		const bytes = new TextDecoder("latin1").decode(sealed.data);
		for (const plain of [MNEMONIC, "abandon", "user@example.com", "hunter2", session().token])
			expect(bytes).not.toContain(plain);
		expect(await idbSessionStore(idb, "other").load()).toBeNull();
	});

	it("the stored key cannot be exported", async () => {
		const idb = new IDBFactory();
		await idbSessionStore(idb, "abc").save(session());
		const key = (await rawGet(idb, "abc", "key")) as CryptoKey;
		expect(key).toBeInstanceOf(CryptoKey);
		expect(key.extractable).toBe(false);
		expect(key.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
		await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
		await expect(crypto.subtle.exportKey("jwk", key)).rejects.toThrow();
	});

	it("draws a fresh IV on every save and keeps the key", async () => {
		const idb = new IDBFactory();
		const store = idbSessionStore(idb, "abc");
		await store.save(session());
		const first = (await rawGet(idb, "abc", "sealed")) as Sealed;
		const key1 = (await rawGet(idb, "abc", "key")) as CryptoKey;
		await store.save(session());
		const second = (await rawGet(idb, "abc", "sealed")) as Sealed;
		expect(Array.from(second.iv)).not.toEqual(Array.from(first.iv));
		expect(new Uint8Array(second.data)).not.toEqual(new Uint8Array(first.data));
		// Same key: the first key still decrypts the second ciphertext.
		const additionalData = new TextEncoder().encode("obsidx-session/v1/abc");
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: second.iv as Uint8Array<ArrayBuffer>, additionalData },
			key1,
			second.data,
		);
		expect(JSON.parse(new TextDecoder().decode(plain))).toMatchObject({ v: 1, mnemonic: MNEMONIC });
		expect(await store.load()).toEqual(session());
	});

	it("a tampered ciphertext, IV, version or wrong shape reads as null and wipes the database", async () => {
		const tamper: ((s: Sealed) => unknown)[] = [
			(s) => {
				const data = new Uint8Array(s.data.slice(0));
				data[0] = (data[0] ?? 0) ^ 1;
				return { ...s, data: data.buffer };
			},
			(s) => {
				const iv = s.iv.slice();
				iv[3] = (iv[3] ?? 0) ^ 1;
				return { ...s, iv };
			},
			(s) => ({ ...s, v: 2 }),
			(s) => ({ ...s, iv: s.iv.slice(0, 8) }),
			() => "garbage",
		];
		for (const [i, change] of tamper.entries()) {
			const idb = new IDBFactory();
			const store = idbSessionStore(idb, "abc");
			await store.save(session());
			await rawPut(idb, "abc", "sealed", change((await rawGet(idb, "abc", "sealed")) as Sealed));
			expect(await store.load(), `case ${i}`).toBeNull();
			expect(await dbNames(idb), `case ${i}`).toEqual([]);
		}
	});

	it("a record copied from another installation does not decrypt (AAD binds the instanceId)", async () => {
		const idb = new IDBFactory();
		await idbSessionStore(idb, "one").save(session());
		const two = idbSessionStore(idb, "two");
		await two.save(session({ email: "two@example.com" }));
		// Copy both key and ciphertext of "one" into "two": only the additional data differs.
		await rawPut(idb, "two", "key", await rawGet(idb, "one", "key"));
		await rawPut(idb, "two", "sealed", await rawGet(idb, "one", "sealed"));
		expect(await two.load()).toBeNull();
		expect(await dbNames(idb)).toEqual(["obsidx-session-one"]);
		expect(await idbSessionStore(idb, "one").load()).toEqual(session());
	});

	it("a key alone, a ciphertext alone or a plaintext that is not a session read as null and are wiped", async () => {
		const idb = new IDBFactory();
		const store = idbSessionStore(idb, "abc");
		await store.save(session());
		await rawStore(idb, "abc", "readwrite", (s) => s.delete("sealed"));
		expect(await store.load()).toBeNull();
		expect(await dbNames(idb)).toEqual([]);

		await store.save(session());
		await rawStore(idb, "abc", "readwrite", (s) => s.delete("key"));
		expect(await store.load()).toBeNull();
		expect(await dbNames(idb)).toEqual([]);

		await store.save(session());
		const key = (await rawGet(idb, "abc", "key")) as CryptoKey;
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const additionalData = new TextEncoder().encode("obsidx-session/v1/abc");
		const data = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData },
			key,
			new TextEncoder().encode('{"v":1}'),
		);
		await rawPut(idb, "abc", "sealed", { v: 1, iv, data });
		expect(await store.load()).toBeNull();
		expect(await dbNames(idb)).toEqual([]);
	});

	it("clear deletes key and ciphertext: a copy taken before can no longer be decrypted", async () => {
		const idb = new IDBFactory();
		const store = idbSessionStore(idb, "abc");
		await store.save(session());
		const copied = await rawGet(idb, "abc", "sealed");
		await store.clear();
		expect(await dbNames(idb)).toEqual([]);
		expect(await store.load()).toBeNull();

		// A later login draws a new key; the old ciphertext put back does not decrypt under it.
		await store.save(session({ email: "later@example.com" }));
		await rawPut(idb, "abc", "sealed", copied);
		expect(await store.load()).toBeNull();
		await store.clear();
		await store.clear();
	});

	it("runs operations in call order: a clear issued after a save wins", async () => {
		const idb = new IDBFactory();
		const store = idbSessionStore(idb, "abc");
		const saved = store.save(session());
		const cleared = store.clear();
		const loaded = store.load();
		await Promise.all([saved, cleared]);
		expect(await loaded).toBeNull();
		expect(await dbNames(idb)).toEqual([]);
	});

	it("failures reject with the error type only, never a secret", async () => {
		const idb = new IDBFactory();
		const store = idbSessionStore(idb, "abc");
		vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(new Error(`boom ${MNEMONIC} ${session().token}`));
		const err = await store.save(session()).then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(Error);
		expect(String(err)).toBe("Error: session store: IndexedDB save failed (Error)");

		const failingDelete = new IDBFactory();
		vi.spyOn(failingDelete, "deleteDatabase").mockImplementation(() => {
			throw new DOMException(`no ${MNEMONIC}`, "InvalidStateError");
		});
		const clearErr = await idbSessionStore(failingDelete, "abc")
			.clear()
			.then(
				() => null,
				(e: unknown) => e,
			);
		expect(String(clearErr)).toBe("Error: session store: IndexedDB clear failed (InvalidStateError)");
		expect(String(clearErr)).not.toContain("abandon");
	});

	it("rejects ids that would not make a safe database name", () => {
		expect(sessionDatabaseName("a-1")).toBe("obsidx-session-a-1");
		expect(() => idbSessionStore(new IDBFactory(), "../x")).toThrow("invalid instance id");
	});
});

describe("pickSessionStore (backend choice and migration)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		mockState.apiVersion = "1.13.1";
	});

	it("prefers secretStorage, then encrypted IndexedDB, then memory", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		expect((await pickSessionStore(true, { secrets: f.secrets, idb }, "abc")).kind).toBe("secret-storage");
		expect((await pickSessionStore(true, { idb }, "abc")).kind).toBe("indexeddb");
		expect((await pickSessionStore(true, { secrets: undefined, idb: undefined }, "abc")).kind).toBe("memory");

		vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
		expect((await pickSessionStore(true, { idb }, "abc")).kind).toBe("memory");
	});

	it("without secretStorage the session survives a new store over the same IndexedDB", async () => {
		const idb = new IDBFactory();
		await (await pickSessionStore(true, { idb }, "abc")).save(session());
		expect(await (await pickSessionStore(true, { idb }, "abc")).load()).toEqual(session());
	});

	it("migrates an IndexedDB session into secretStorage once it exists (Obsidian upgraded) and wipes the old copy", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		await idbSessionStore(idb, "abc").save(session());
		const store = await pickSessionStore(true, { secrets: f.secrets, idb }, "abc");
		expect(store.kind).toBe("secret-storage");
		expect(await store.load()).toEqual(session());
		expect(await dbNames(idb)).toEqual([]);
		const writes = f.writes.length;
		await pickSessionStore(true, { secrets: f.secrets, idb }, "abc");
		expect(f.writes).toHaveLength(writes);
	});

	it("keeps the session already in secretStorage and wipes a stale IndexedDB copy", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		await secretSessionStore(f.secrets, "abc").save(session({ email: "current@example.com" }));
		await idbSessionStore(idb, "abc").save(session({ email: "stale@example.com" }));
		const store = await pickSessionStore(true, { secrets: f.secrets, idb }, "abc");
		expect((await store.load())?.email).toBe("current@example.com");
		expect(await dbNames(idb)).toEqual([]);
	});

	it("keeps the IndexedDB copy when secretStorage refuses the migrated session", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		await idbSessionStore(idb, "abc").save(session());
		f.secrets.setSecret = () => {
			throw new Error("keychain locked");
		};
		await pickSessionStore(true, { secrets: f.secrets, idb }, "abc");
		expect(await idbSessionStore(idb, "abc").load()).toEqual(session());
	});

	it("uses IndexedDB when secretStorage throws (a session left in it is unreadable, so nothing migrates that way)", async () => {
		const idb = new IDBFactory();
		const broken: SecretBackend = {
			getSecret: () => {
				throw new TypeError("not available");
			},
			setSecret: () => {
				throw new TypeError("not available");
			},
		};
		const store = await pickSessionStore(true, { secrets: broken, idb }, "abc");
		expect(store.kind).toBe("indexeddb");
		await store.save(session());
		expect(await idbSessionStore(idb, "abc").load()).toEqual(session());
	});

	it("remember me off wipes both persistent backends and keeps the session in memory only", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		await secretSessionStore(f.secrets, "abc").save(session());
		await idbSessionStore(idb, "abc").save(session());
		const store = await pickSessionStore(false, { secrets: f.secrets, idb }, "abc");
		expect(store.kind).toBe("memory");
		expect(f.map.get("obsidx-session-abc")).toBe("");
		expect(await dbNames(idb)).toEqual([]);
		await store.save(session());
		expect(await dbNames(idb)).toEqual([]);
		expect(f.map.get("obsidx-session-abc")).toBe("");
	});

	it("a logout made while secretStorage was unreachable (Obsidian downgraded) stays a logout after the upgrade", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		const flag = fakeFlag();
		await secretSessionStore(f.secrets, "abc").save(session({ email: "old@example.com" }));
		const downgraded = await pickSessionStore(true, { secrets: undefined, idb, staleSecret: flag }, "abc");
		expect(downgraded.kind).toBe("indexeddb");
		expect(flag.get()).toBe(true);
		await downgraded.save(session());
		await downgraded.clear();
		const upgraded = await pickSessionStore(true, { secrets: f.secrets, idb, staleSecret: flag }, "abc");
		expect(upgraded.kind).toBe("secret-storage");
		expect(await upgraded.load()).toBeNull();
		expect(f.map.get("obsidx-session-abc")).toBe("");
		expect(flag.get()).toBe(false);
	});

	it("a session made while secretStorage was unreachable replaces the stale one there", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		const flag = fakeFlag();
		await secretSessionStore(f.secrets, "abc").save(session({ email: "old@example.com" }));
		await (
			await pickSessionStore(true, { idb, staleSecret: flag }, "abc")
		).save(session({ email: "new@example.com" }));
		const store = await pickSessionStore(true, { secrets: f.secrets, idb, staleSecret: flag }, "abc");
		expect((await store.load())?.email).toBe("new@example.com");
		expect(await dbNames(idb)).toEqual([]);
	});

	it("remember me off while secretStorage is unreachable also flags its copy", async () => {
		const f = fakeSecrets();
		const flag = fakeFlag();
		await secretSessionStore(f.secrets, "abc").save(session());
		await pickSessionStore(false, { idb: new IDBFactory(), staleSecret: flag }, "abc");
		await pickSessionStore(true, { secrets: f.secrets, staleSecret: flag }, "abc");
		expect(f.map.get("obsidx-session-abc")).toBe("");
	});

	it("never uses a flagged secretStorage copy it could not wipe; the flag stays up", async () => {
		const f = fakeSecrets();
		const idb = new IDBFactory();
		const flag = fakeFlag(true);
		await secretSessionStore(f.secrets, "abc").save(session({ email: "old@example.com" }));
		f.secrets.setSecret = () => {
			throw new Error("keychain locked");
		};
		const store = await pickSessionStore(true, { secrets: f.secrets, idb, staleSecret: flag }, "abc");
		expect(store.kind).toBe("indexeddb");
		expect(await store.load()).toBeNull();
		expect(flag.get()).toBe(true);
	});

	it("leaves an unflagged secretStorage session alone", async () => {
		const f = fakeSecrets();
		const flag = fakeFlag();
		await secretSessionStore(f.secrets, "abc").save(session());
		const store = await pickSessionStore(true, { secrets: f.secrets, staleSecret: flag }, "abc");
		expect(await store.load()).toEqual(session());
		expect(flag.get()).toBe(false);
	});

	it("appSecretStorage: app.secretStorage from Obsidian 1.11.4, undefined before", () => {
		const app = new App();
		expect(appSecretStorage(app as never)).toBe(app.secretStorage);
		mockState.apiVersion = "1.10.3";
		expect(appSecretStorage(app as never)).toBeUndefined();
	});
});

describe("resumeSession", () => {
	it("signed-out when nothing is stored", async () => {
		const { client } = clientWithRefresh(() => [500, {}]);
		expect(await resumeSession(memorySessionStore(), client, T0)).toBe("signed-out");
		expect(client.isLoggedIn).toBe(false);
	});

	it("restores a valid (or refresh-due) session", async () => {
		const { client } = clientWithRefresh(() => [500, {}]);
		const store = memorySessionStore();
		await store.save(session());
		expect(await resumeSession(store, client, T0 + 3000_000)).toBe("restored");
		expect(client.requireSession()).toEqual(session());
	});

	it("EXPIRED token: clears the store and asks for a new login", async () => {
		const { client } = clientWithRefresh(() => [500, {}]);
		const f = fakeSecrets();
		const store = secretSessionStore(f.secrets, "abc");
		await store.save(session());
		expect(await resumeSession(store, client, T0 + 3601_000)).toBe("auth");
		expect(client.isLoggedIn).toBe(false);
		expect(await store.load()).toBeNull();
	});

	it("unusable stored mnemonic: clears the store and asks for a new login", async () => {
		const { client } = clientWithRefresh(() => [500, {}]);
		const store = memorySessionStore();
		await store.save(session({ mnemonic: "zebra ".repeat(12).trim() }));
		expect(await resumeSession(store, client, T0)).toBe("auth");
		expect(await store.load()).toBeNull();
	});
});

describe("persistSessionChanges", () => {
	it("a refresh persists the new token; a dropped session clears the store", async () => {
		const refreshed = jwt(T0, 3600, "new");
		const { client } = clientWithRefresh(() => [200, { token: "legacy", newToken: refreshed }]);
		const f = fakeSecrets();
		const store = secretSessionStore(f.secrets, "abc");
		await store.save(session());
		expect(await resumeSession(store, client, T0)).toBe("restored");
		const errors: unknown[] = [];
		const off = persistSessionChanges(client, store, (e) => errors.push(e));

		await client.refreshToken();
		await Promise.resolve();
		expect((await store.load())?.token).toBe(refreshed);

		client.logout();
		await Promise.resolve();
		expect(await store.load()).toBeNull();

		off();
		client.restore(session());
		await client.refreshToken();
		await Promise.resolve();
		expect(await store.load()).toBeNull();
		expect(errors).toEqual([]);
	});

	it("reports store failures without leaking the session", async () => {
		const { client } = clientWithRefresh(() => [200, { token: "legacy", newToken: jwt(T0, 3600, "new") }]);
		client.restore(session());
		const failing = memorySessionStore();
		failing.save = () => Promise.reject(new Error("secret storage unavailable"));
		const errors: unknown[] = [];
		persistSessionChanges(client, failing, (e) => errors.push(e));
		await client.refreshToken();
		await new Promise((r) => setTimeout(r, 0));
		expect(errors).toHaveLength(1);
		expect(String(errors[0])).not.toContain(MNEMONIC);
	});
});
