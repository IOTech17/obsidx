/**
 * {@link KvStore} over IndexedDB (§1 "État local").
 *
 * One database per vault installation, named {@link kvDatabaseName}
 * (`obsidx/<linkedVaultId>/<instanceId>`), with one object store per
 * {@link StoreName} and string keys stored out of line (rows are never
 * spread into objects keyed by path, so `__proto__` is an ordinary key).
 *
 * Every `read`/`transact` is one IndexedDB transaction over all the stores:
 * all-or-nothing, serialized with the other read-write transactions by the
 * browser, aborted by a crash (a killed page loses its uncommitted writes).
 * As in IndexedDB, the callback must only await {@link KvTx} calls: awaiting
 * anything else lets the transaction auto-commit, after which further calls
 * reject with `TransactionInactiveError`.
 *
 * The factory is injected (Obsidian's `window.indexedDB`, or fake-indexeddb
 * in tests), so this module touches no global.
 */

import type { KvStore, KvTx, StoreName, StoreRows } from "./types";

/** Every store of the schema; a `Record` so that a new {@link StoreName} cannot be forgotten. */
const STORE_SET: Record<StoreName, true> = {
	base: true,
	remote: true,
	folders: true,
	journal: true,
	engineWrites: true,
	folderBase: true,
	retirements: true,
	meta: true,
};
const STORES = Object.keys(STORE_SET) as StoreName[];

/** Database name of one vault installation (§1 "Base IndexedDB `obsidx/<linkedVaultId>/<instanceId>`"). */
export function kvDatabaseName(linkedVaultId: string, instanceId: string): string {
	return `obsidx/${linkedVaultId}/${instanceId}`;
}

/**
 * Opens (creating if needed) database `name` and returns it as a KvStore.
 *
 * Schema upgrades are additive: the database is opened at its current
 * version (a newer version left by a later plugin release is accepted), and
 * if a store is missing it is reopened one version higher to create the
 * missing stores. A fresh database is thus created at version 1. Existing
 * rows are never touched. The connection closes itself when another
 * connection asks for a version change (upgrade or {@link deleteDb}).
 */
export async function openIndexedDbKv(factory: IDBFactory, name: string): Promise<KvStore & { close(): void }> {
	let db = await openDb(factory, name);
	if (STORES.some((store) => !db.objectStoreNames.contains(store))) {
		const next = db.version + 1;
		db.close();
		db = await openDb(factory, name, next);
	}
	const conn = db;
	conn.onversionchange = () => {
		conn.close();
	};
	return {
		read: (fn) => runTransaction(conn, "readonly", fn),
		transact: (fn) => runTransaction(conn, "readwrite", fn),
		close: () => {
			conn.close();
		},
	};
}

/** Deletes database `name` (orphan clean-up, §1). Open KvStores on it close themselves first. */
export async function deleteDb(factory: IDBFactory, name: string): Promise<void> {
	await requestResult(factory.deleteDatabase(name));
}

/** Opens `name` (at `version` if given) and creates the missing stores during the upgrade. */
function openDb(factory: IDBFactory, name: string, version?: number): Promise<IDBDatabase> {
	const request = version === undefined ? factory.open(name) : factory.open(name, version);
	request.onupgradeneeded = () => {
		createMissingStores(request.result);
	};
	return requestResult(request);
}

/** Additive schema migration: creates every store the database lacks. */
function createMissingStores(db: IDBDatabase): void {
	for (const store of STORES) {
		if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
	}
}

/**
 * Runs `fn` in one transaction over every store. Resolves with `fn`'s result
 * once the transaction has committed; if `fn` throws, aborts the transaction
 * (nothing is written) and rejects with `fn`'s error; if the transaction
 * aborts on its own (request error, closed connection), rejects with its error.
 */
async function runTransaction<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (tx: KvTx) => Promise<T>): Promise<T> {
	const tx = db.transaction(STORES, mode);
	const committed = transactionDone(tx);
	let result: T;
	try {
		result = await fn(kvTx(tx));
	} catch (error) {
		abortQuietly(tx);
		await committed.catch(() => undefined);
		throw error;
	}
	await committed;
	return result;
}

/** Settles when `tx` commits (resolve) or aborts (reject). */
function transactionDone(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => {
			resolve();
		};
		tx.onabort = () => {
			reject(tx.error ?? new Error("IndexedDB transaction aborted"));
		};
	});
}

/** Aborts `tx` unless it already finished (auto-committed or aborted), in which case abort() throws. */
function abortQuietly(tx: IDBTransaction): void {
	try {
		tx.abort();
	} catch {
		// Already finished: nothing left to abort.
	}
}

/** The KvTx view of one IndexedDB transaction. */
function kvTx(tx: IDBTransaction): KvTx {
	return {
		get: async <S extends StoreName>(store: S, key: string) =>
			(await requestResult(tx.objectStore(store).get(key))) as StoreRows[S] | undefined,
		getAll: async <S extends StoreName>(store: S) => {
			const os = tx.objectStore(store);
			const [keys, values] = await Promise.all([requestResult(os.getAllKeys()), requestResult(os.getAll())]);
			return values.map((value, i): [string, StoreRows[S]] => [stringKey(keys[i]), value as StoreRows[S]]);
		},
		put: async <S extends StoreName>(store: S, key: string, value: StoreRows[S]) => {
			await requestResult(tx.objectStore(store).put(value, key));
		},
		delete: async (store: StoreName, key: string) => {
			await requestResult(tx.objectStore(store).delete(key));
		},
	};
}

/** Keys are always strings (paths, uuids, opIds, "meta"); anything else means a foreign database. */
function stringKey(key: IDBValidKey | undefined): string {
	if (typeof key !== "string") throw new Error(`IndexedDB: unexpected ${typeof key} key`);
	return key;
}

/** Promise of an IDBRequest's result (callers run inside async functions, so a synchronous IDB throw rejects too). */
function requestResult<R>(request: IDBRequest<R>): Promise<R> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => {
			resolve(request.result);
		};
		request.onerror = () => {
			reject(request.error ?? new Error("IndexedDB request failed"));
		};
	});
}
