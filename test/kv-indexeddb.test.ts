/**
 * KvStore over IndexedDB (§1 "État local"), against fake-indexeddb. Each test
 * gets its own IDBFactory (an isolated origin); nothing patches globals.
 */

import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";

import { deleteDb, kvDatabaseName, openIndexedDbKv } from "../src/sync/kv-indexeddb";
import type { BaseRow, KvStore, Meta } from "../src/sync/types";

const STORES = ["base", "engineWrites", "folderBase", "folders", "journal", "meta", "remote", "retirements"];
const DB = kvDatabaseName("vault-1", "inst-1");

function baseRow(sha256: string): BaseRow {
	return {
		uuid: `u-${sha256}`,
		folderUuid: "f-root",
		fileId: "file-1",
		size: 3,
		rMtime: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		sha256,
		verifyOnce: false,
	};
}

function meta(pendingDeletes: Meta["pendingDeletes"] = {}): Meta {
	return {
		rootUuid: "root",
		obsidxUuid: "obsidx",
		vaultJsonUuid: "vault-json",
		linkedVaultId: "vault-1",
		instanceId: "inst-1",
		caseSensitive: true,
		deltaHighWater: { files: null, folders: null },
		lastFullReconcile: null,
		pendingDeletes,
		deleteWindow: [],
		scopeHash: "scope",
	};
}

/** Settles an IDBRequest (raw access, independent of the module under test). */
function settle<R>(request: IDBRequest<R>): Promise<R> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => {
			resolve(request.result);
		};
		request.onerror = () => {
			reject(request.error ?? new Error("request failed"));
		};
	});
}

/** Opens `name` raw, running `upgrade` on a version change; the caller closes it. */
function rawOpen(
	factory: IDBFactory,
	name: string,
	version?: number,
	upgrade?: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
	const request = version === undefined ? factory.open(name) : factory.open(name, version);
	request.onupgradeneeded = () => upgrade?.(request.result);
	return settle(request);
}

/** Version and sorted store names of database `name`. */
async function schemaOf(factory: IDBFactory, name: string): Promise<{ version: number; stores: string[] }> {
	const db = await rawOpen(factory, name);
	const result = { version: db.version, stores: [...db.objectStoreNames].sort() };
	db.close();
	return result;
}

/** Committed rows of `store`, read through a fresh connection. */
async function rows(factory: IDBFactory, store: "base" | "meta"): Promise<[string, unknown][]> {
	const kv = await openIndexedDbKv(factory, DB);
	const all = await kv.read((tx) => tx.getAll(store));
	kv.close();
	return all;
}

/**
 * A factory whose connections record their transactions, so that a test can
 * crash the page: the browser aborts every transaction that has not committed.
 */
function crashableFactory(): { factory: IDBFactory; crash: () => void } {
	const inner = new IDBFactory();
	const live: IDBTransaction[] = [];
	const record = (request: IDBOpenDBRequest) => {
		request.addEventListener("success", () => {
			const db = request.result;
			const transaction = db.transaction.bind(db);
			Object.defineProperty(db, "transaction", {
				value: (stores: string[], mode: IDBTransactionMode) => {
					const tx = transaction(stores, mode);
					live.push(tx);
					return tx;
				},
			});
		});
		return request;
	};
	const factory: IDBFactory = {
		open: (name: string, version?: number) =>
			record(version === undefined ? inner.open(name) : inner.open(name, version)),
		deleteDatabase: (name: string) => inner.deleteDatabase(name),
		cmp: (a: unknown, b: unknown) => inner.cmp(a, b),
		databases: () => inner.databases(),
	};
	const crash = () => {
		for (const tx of live.splice(0)) {
			try {
				tx.abort();
			} catch {
				// Already committed: a crash cannot undo it.
			}
		}
	};
	return { factory, crash };
}

describe("database naming (§1)", () => {
	it("names the database obsidx/<linkedVaultId>/<instanceId>", () => {
		expect(kvDatabaseName("abc", "xyz")).toBe("obsidx/abc/xyz");
	});

	it("keeps two installations of the same origin apart", async () => {
		const factory = new IDBFactory();
		const a = await openIndexedDbKv(factory, kvDatabaseName("vault-1", "inst-a"));
		const b = await openIndexedDbKv(factory, kvDatabaseName("vault-1", "inst-b"));
		await a.transact((tx) => tx.put("base", "a.md", baseRow("aaa")));
		expect(await b.read((tx) => tx.get("base", "a.md"))).toBeUndefined();
		expect(await a.read((tx) => tx.get("base", "a.md"))).toEqual(baseRow("aaa"));
		a.close();
		b.close();
		const names = (await factory.databases()).map((d) => d.name).sort();
		expect(names).toEqual(["obsidx/vault-1/inst-a", "obsidx/vault-1/inst-b"]);
	});
});

describe("schema", () => {
	it("creates a fresh database at version 1 with every store", async () => {
		const factory = new IDBFactory();
		const kv = await openIndexedDbKv(factory, DB);
		kv.close();
		expect(await schemaOf(factory, DB)).toEqual({ version: 1, stores: STORES });
	});

	it("reopens an existing database without an upgrade", async () => {
		const factory = new IDBFactory();
		const first = await openIndexedDbKv(factory, DB);
		await first.transact((tx) => tx.put("meta", "meta", meta()));
		first.close();
		const second = await openIndexedDbKv(factory, DB);
		expect(await second.read((tx) => tx.get("meta", "meta"))).toEqual(meta());
		second.close();
		expect((await schemaOf(factory, DB)).version).toBe(1);
	});

	it("adds missing stores one version up and keeps existing rows", async () => {
		const factory = new IDBFactory();
		const old = await rawOpen(factory, DB, 1, (db) => db.createObjectStore("base"));
		await settle(old.transaction("base", "readwrite").objectStore("base").put(baseRow("old"), "kept.md"));
		old.close();
		const kv = await openIndexedDbKv(factory, DB);
		expect(await kv.read((tx) => tx.getAll("base"))).toEqual([["kept.md", baseRow("old")]]);
		await kv.transact((tx) => tx.put("journal", "op1", { opId: "op1" } as never));
		kv.close();
		expect(await schemaOf(factory, DB)).toEqual({ version: 2, stores: STORES });
	});

	it("accepts a newer version left by a later release (downgrade) without touching it", async () => {
		const factory = new IDBFactory();
		const newer = await rawOpen(factory, DB, 7, (db) => {
			for (const s of [...STORES, "future"]) db.createObjectStore(s);
		});
		newer.close();
		const kv = await openIndexedDbKv(factory, DB);
		await kv.transact((tx) => tx.put("base", "a.md", baseRow("a")));
		kv.close();
		expect(await schemaOf(factory, DB)).toEqual({ version: 7, stores: [...STORES, "future"].sort() });
	});

	it("rejects rows with a non-string key (foreign database)", async () => {
		const factory = new IDBFactory();
		const foreign = await rawOpen(factory, DB, 1, (db) => {
			for (const s of STORES) db.createObjectStore(s);
		});
		await settle(foreign.transaction("base", "readwrite").objectStore("base").put(baseRow("n"), 42));
		foreign.close();
		const kv = await openIndexedDbKv(factory, DB);
		await expect(kv.read((tx) => tx.getAll("base"))).rejects.toThrow("unexpected number key");
		kv.close();
	});
});

describe("rows", () => {
	it("puts, gets, lists in key order and deletes", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		await kv.transact(async (tx) => {
			await tx.put("base", "b.md", baseRow("b"));
			await tx.put("base", "a.md", baseRow("a"));
			await tx.put("base", "c.md", baseRow("c"));
		});
		expect(await kv.read((tx) => tx.get("base", "missing.md"))).toBeUndefined();
		await kv.transact((tx) => tx.delete("base", "c.md"));
		await kv.transact((tx) => tx.delete("base", "never-existed.md"));
		expect(await kv.read((tx) => tx.getAll("base"))).toEqual([
			["a.md", baseRow("a")],
			["b.md", baseRow("b")],
		]);
		expect(await kv.read((tx) => tx.getAll("remote"))).toEqual([]);
		kv.close();
	});

	it("sees its own uncommitted writes inside the transaction", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		const seen = await kv.transact(async (tx) => {
			await tx.put("base", "a.md", baseRow("a"));
			const one = await tx.get("base", "a.md");
			await tx.delete("base", "a.md");
			return { one, after: await tx.getAll("base") };
		});
		expect(seen).toEqual({ one: baseRow("a"), after: [] });
		kv.close();
	});

	it("stores structured clones, never shared references", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		const row = baseRow("a");
		await kv.transact((tx) => tx.put("base", "a.md", row));
		row.sha256 = "mutated";
		const read = await kv.read((tx) => tx.get("base", "a.md"));
		expect(read?.sha256).toBe("a");
		if (read) read.size = 99;
		expect((await kv.read((tx) => tx.get("base", "a.md")))?.size).toBe(3);
		kv.close();
	});

	it("rejects a value that cannot be cloned and writes nothing", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		const bad = { ...baseRow("x"), fn: () => 1 } as unknown as BaseRow;
		await expect(
			kv.transact(async (tx) => {
				await tx.put("base", "ok.md", baseRow("ok"));
				await tx.put("base", "bad.md", bad);
			}),
		).rejects.toThrow();
		expect(await kv.read((tx) => tx.getAll("base"))).toEqual([]);
		kv.close();
	});
});

describe("path keys are plain keys (no prototype pollution)", () => {
	const keys = ["__proto__", "constructor", "hasOwnProperty", "toString", "prototype"];

	it("stores, lists and deletes keys named like Object.prototype members", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		await kv.transact(async (tx) => {
			for (const k of keys) await tx.put("base", k, baseRow(k));
		});
		for (const k of keys) expect(await kv.read((tx) => tx.get("base", k))).toEqual(baseRow(k));
		expect((await kv.read((tx) => tx.getAll("base"))).map(([k]) => k)).toEqual([...keys].sort());
		await kv.transact((tx) => tx.delete("base", "__proto__"));
		expect(await kv.read((tx) => tx.get("base", "__proto__"))).toBeUndefined();
		expect(await kv.read((tx) => tx.get("base", "constructor"))).toEqual(baseRow("constructor"));
		expect(({} as Record<string, unknown>).sha256).toBeUndefined();
		kv.close();
	});

	it("keeps an own __proto__ path inside meta.pendingDeletes", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		const pending = JSON.parse('{"__proto__": {"uuid": "u1", "firstAt": 5}}') as Meta["pendingDeletes"];
		await kv.transact((tx) => tx.put("meta", "meta", meta(pending)));
		const read = await kv.read((tx) => tx.get("meta", "meta"));
		const deletes = read?.pendingDeletes ?? {};
		expect(Object.keys(deletes)).toEqual(["__proto__"]);
		expect(Object.getOwnPropertyDescriptor(deletes, "__proto__")?.value).toEqual({ uuid: "u1", firstAt: 5 });
		expect(({} as Record<string, unknown>).uuid).toBeUndefined();
		kv.close();
	});
});

describe("transactions are all-or-nothing", () => {
	it("resolves with the callback's result once committed, durable across connections", async () => {
		const factory = new IDBFactory();
		const kv = await openIndexedDbKv(factory, DB);
		const result = await kv.transact(async (tx) => {
			await tx.put("base", "a.md", baseRow("a"));
			await tx.put("meta", "meta", meta());
			return 42;
		});
		expect(result).toBe(42);
		kv.close();
		expect(await rows(factory, "base")).toEqual([["a.md", baseRow("a")]]);
		expect(await rows(factory, "meta")).toEqual([["meta", meta()]]);
	});

	it("a throwing callback aborts every write of the transaction and rethrows", async () => {
		const factory = new IDBFactory();
		const kv = await openIndexedDbKv(factory, DB);
		await kv.transact((tx) => tx.put("base", "kept.md", baseRow("kept")));
		const boom = new Error("boom");
		await expect(
			kv.transact(async (tx) => {
				await tx.put("base", "a.md", baseRow("a"));
				await tx.delete("base", "kept.md");
				await tx.put("meta", "meta", meta());
				throw boom;
			}),
		).rejects.toBe(boom);
		kv.close();
		expect(await rows(factory, "base")).toEqual([["kept.md", baseRow("kept")]]);
		expect(await rows(factory, "meta")).toEqual([]);
	});

	it("a synchronous throw before any request aborts too", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		await expect(
			kv.transact(() => {
				throw new Error("sync");
			}),
		).rejects.toThrow("sync");
		expect(await kv.read((tx) => tx.getAll("base"))).toEqual([]);
		kv.close();
	});

	it("a crash before commit loses the uncommitted writes, committed ones survive", async () => {
		const { factory, crash } = crashableFactory();
		const kv = await openIndexedDbKv(factory, DB);
		await kv.transact((tx) => tx.put("base", "committed.md", baseRow("c")));
		const crashed = kv.transact(async (tx) => {
			await tx.put("base", "lost.md", baseRow("l"));
			await tx.put("meta", "meta", meta());
			// The page dies here: the browser aborts the uncommitted transaction.
			crash();
			return "unreachable commit";
		});
		await expect(crashed).rejects.toThrow();
		expect(await rows(factory, "base")).toEqual([["committed.md", baseRow("c")]]);
		expect(await rows(factory, "meta")).toEqual([]);
	});

	it("serializes concurrent read-modify-write transactions", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		await kv.transact((tx) => tx.put("base", "n", baseRow("0")));
		const bump = () =>
			kv.transact(async (tx) => {
				const row = await tx.get("base", "n");
				await tx.put("base", "n", baseRow(String(Number(row?.sha256) + 1)));
			});
		await Promise.all([bump(), bump(), bump()]);
		expect((await kv.read((tx) => tx.get("base", "n")))?.sha256).toBe("3");
		kv.close();
	});

	it("a read transaction refuses writes", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		await expect(kv.read((tx) => tx.put("base", "a.md", baseRow("a")))).rejects.toMatchObject({
			name: "ReadOnlyError",
		});
		await expect(kv.read((tx) => tx.delete("base", "a.md"))).rejects.toMatchObject({ name: "ReadOnlyError" });
		expect(await kv.read((tx) => tx.getAll("base"))).toEqual([]);
		kv.close();
	});

	it("rejects a KvTx call made after awaiting foreign I/O (transaction inactive)", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		await expect(
			kv.transact(async (tx) => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				await tx.put("base", "late.md", baseRow("late"));
			}),
		).rejects.toThrow(/TransactionInactive/);
		expect(await kv.read((tx) => tx.getAll("base"))).toEqual([]);
		kv.close();
	});
});

describe("connection lifecycle", () => {
	it("close() makes later transactions reject", async () => {
		const kv = await openIndexedDbKv(new IDBFactory(), DB);
		kv.close();
		await expect(kv.read((tx) => tx.getAll("base"))).rejects.toThrow();
	});

	it("deleteDb closes the open store and removes the database", async () => {
		const factory = new IDBFactory();
		const kv: KvStore = await openIndexedDbKv(factory, DB);
		await kv.transact((tx) => tx.put("base", "a.md", baseRow("a")));
		await deleteDb(factory, DB);
		await expect(kv.read((tx) => tx.getAll("base"))).rejects.toThrow();
		expect(await factory.databases()).toEqual([]);
		expect(await rows(factory, "base")).toEqual([]);
	});

	it("deleting a database that does not exist succeeds", async () => {
		await expect(deleteDb(new IDBFactory(), "obsidx/none/none")).resolves.toBeUndefined();
	});

	it("rejects when the open request fails, with its error or a generic one", async () => {
		const failing = (error: DOMException | null) =>
			({
				open: () => {
					const request = { error, onerror: null as (() => void) | null } as unknown as IDBOpenDBRequest;
					queueMicrotask(() => {
						request.onerror?.call(request, new Event("error"));
					});
					return request;
				},
			}) as unknown as IDBFactory;
		const blocked = new DOMException("disk full", "UnknownError");
		await expect(openIndexedDbKv(failing(blocked), DB)).rejects.toBe(blocked);
		await expect(openIndexedDbKv(failing(null), DB)).rejects.toThrow("IndexedDB request failed");
	});
});
