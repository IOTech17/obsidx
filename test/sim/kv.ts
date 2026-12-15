/**
 * In-memory stand-ins for IndexedDB and localStorage (§1 "État local").
 *
 * InMemoryKvStore keeps IndexedDB's guarantees that the engine relies on:
 *  - a transaction is all-or-nothing: its writes are buffered and applied at
 *    commit; a crash (the actor's epoch dies) before commit loses them all;
 *  - transactions are serialized (one readwrite at a time, like IndexedDB
 *    on overlapping stores); a dead holder's lock is released, as the
 *    browser aborts the transactions of a killed page;
 *  - values are structured clones (no shared references with the caller);
 *  - awaiting anything but KvTx calls inside a transaction throws
 *    TransactionInactiveError (IndexedDB auto-commits at the next task),
 *    enforced by the scheduler.
 *
 * {@link KvOrigin} is one IndexedDB origin (one Obsidian install): databases
 * by name, shared by every vault of that install (§1, §10 "deux vaults sur
 * une même origine").
 */

import type { InstanceStore, KvStore, KvTx, StoreName, StoreRows } from "../../src/sync/types";
import type { ActorRef, Sched } from "./scheduler";

const STORES: readonly StoreName[] = [
	"base",
	"remote",
	"folders",
	"journal",
	"engineWrites",
	"folderBase",
	"retirements",
	"meta",
];
const DELETED = Symbol("deleted");

export class InMemoryKvStore implements KvStore {
	/** Committed transactions so far. */
	commits = 0;
	private data = new Map<StoreName, Map<string, unknown>>();
	private holder: ActorRef | null = null;

	constructor(
		private readonly sched: Sched,
		private readonly actor: () => ActorRef,
	) {
		this.wipe();
	}

	read<T>(fn: (tx: KvTx) => Promise<T>): Promise<T> {
		return this.run(fn, false, this.actor());
	}

	transact<T>(fn: (tx: KvTx) => Promise<T>): Promise<T> {
		return this.run(fn, true, this.actor());
	}

	/** The same database used by another actor (another vault of the same origin). */
	as(actor: () => ActorRef): KvStore {
		return {
			read: (fn) => this.run(fn, false, actor()),
			transact: (fn) => this.run(fn, true, actor()),
		};
	}

	/** "IndexedDB effacée" (§6): every store becomes empty. */
	wipe(): void {
		this.data = new Map(STORES.map((s) => [s, new Map<string, unknown>()]));
	}

	/** Committed rows of a store, in key order (for checkers; no interleaving). */
	dump<S extends StoreName>(store: S): [string, StoreRows[S]][] {
		const m = this.data.get(store) as Map<string, StoreRows[S]>;
		return [...m.entries()]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, v]) => [k, structuredClone(v)]);
	}

	private async run<T>(fn: (tx: KvTx) => Promise<T>, writable: boolean, me: ActorRef): Promise<T> {
		while (this.holder && this.sched.isAlive(this.holder)) await this.sched.point(me, "kv:wait", { kv: true });
		this.holder = me;
		this.sched.setTxnOpen(me, true);
		const buffer = new Map<string, unknown>();
		const k = (store: StoreName, key: string) => `${store}\u0000${key}`;
		const tx: KvTx = {
			get: async <S extends StoreName>(store: S, key: string) => {
				await this.sched.point(me, `kv:get:${store}`, { kv: true });
				const b = buffer.get(k(store, key));
				if (b === DELETED) return undefined;
				const v = b !== undefined ? b : this.data.get(store)?.get(key);
				return v === undefined ? undefined : (structuredClone(v) as StoreRows[S]);
			},
			getAll: async <S extends StoreName>(store: S) => {
				await this.sched.point(me, `kv:getAll:${store}`, { kv: true });
				const merged = new Map(this.data.get(store));
				for (const [bk, v] of buffer) {
					const [s, key] = bk.split("\u0000") as [string, string];
					if (s !== store) continue;
					if (v === DELETED) merged.delete(key);
					else merged.set(key, v);
				}
				return [...merged.entries()]
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([key, v]) => [key, structuredClone(v) as StoreRows[S]] as [string, StoreRows[S]]);
			},
			put: async <S extends StoreName>(store: S, key: string, value: StoreRows[S]) => {
				if (!writable) throw new Error("ReadOnlyError: put in a read transaction");
				await this.sched.point(me, `kv:put:${store}`, { kv: true });
				buffer.set(k(store, key), structuredClone(value));
			},
			delete: async (store: StoreName, key: string) => {
				if (!writable) throw new Error("ReadOnlyError: delete in a read transaction");
				await this.sched.point(me, `kv:delete:${store}`, { kv: true });
				buffer.set(k(store, key), DELETED);
			},
		};
		try {
			const result = await fn(tx);
			// Last chance to crash before the commit is durable.
			await this.sched.point(me, "kv:commit", { kv: true });
			for (const [bk, v] of buffer) {
				const [s, key] = bk.split("\u0000") as [StoreName, string];
				const m = this.data.get(s) as Map<string, unknown>;
				if (v === DELETED) m.delete(key);
				else m.set(key, v);
			}
			if (writable && buffer.size > 0) this.commits++;
			return result;
		} finally {
			this.sched.setTxnOpen(me, false);
			if (this.holder === me) this.holder = null;
		}
	}
}

/** One IndexedDB origin: databases by name (`obsidx/<linkedVaultId>/<instanceId>`, §1). */
export class KvOrigin {
	private readonly dbs = new Map<string, InMemoryKvStore>();

	constructor(private readonly sched: Sched) {}

	/** Opens (creating if needed) database `name` for `actor`. */
	open(name: string, actor: () => ActorRef): KvStore {
		let db = this.dbs.get(name);
		if (!db) {
			db = new InMemoryKvStore(this.sched, actor);
			this.dbs.set(name, db);
		}
		return db.as(actor);
	}

	/** The database itself, for checkers (undefined if never opened). */
	db(name: string): InMemoryKvStore | undefined {
		return this.dbs.get(name);
	}

	names(): string[] {
		return [...this.dbs.keys()].sort();
	}

	/** "IndexedDB effacée" (§6, §10): every database of the origin is emptied. */
	wipe(): void {
		for (const db of this.dbs.values()) db.wipe();
	}
}

/** localStorage entry holding the instanceId (§1 "Identités d'installation"). */
export class InMemoryInstanceStore implements InstanceStore {
	private value: string | null = null;

	load(): string | null {
		return this.value;
	}

	save(instanceId: string): void {
		this.value = instanceId;
	}

	/** "localStorage effacé" (§10). */
	clear(): void {
		this.value = null;
	}
}
