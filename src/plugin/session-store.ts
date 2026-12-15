/**
 * Session persistence (integration plan §2). One JSON string
 * `{v:1, token, email, userId, bridgeUser, bucket, rootFolderUuid, mnemonic}`
 * per vault installation, never the password or the 2FA code, kept in the
 * first usable backend of:
 *  1. Obsidian's `app.secretStorage` (1.11.4+) under `obsidx-session-<instanceId>`;
 *  2. IndexedDB database `obsidx-session-<instanceId>`, AES-GCM encrypted under
 *     a non-extractable key stored next to it (Obsidian before 1.11.4);
 *  3. memory (nothing persists).
 * Never in data.json, localStorage or the vault, so nothing secret travels
 * with a synced or copied vault.
 *
 * Threat model: the token plus the mnemonic give full read and decrypt
 * access to the Drive. This keeps them out of everything that travels with
 * the vault (data.json, `.obsidx/`, Obsidian Sync, git, backups, folder
 * copies); it does not protect against code running as the same OS user, an
 * unlocked device or a rooted phone (which can use the IndexedDB key as well
 * as the app can). Probe P6 checks that `secretStorage` writes nothing into
 * the vault or the config folder; P5 that a non-extractable key survives a
 * restart in IndexedDB.
 *
 * After a stretch without secretStorage (Obsidian downgraded below 1.11.4),
 * the session it still holds is stale: the user may have logged out, logged
 * in again or turned "remember me" off meanwhile. A device flag (not secret)
 * records that stretch, and the next pick that reaches secretStorage wipes
 * that copy before using it.
 *
 * Errors thrown here never include a secret.
 */

import { type App, requireApiVersion } from "obsidian";

import { type InternxtClient, isSession, tokenStatus } from "../internxt/client";
import type { Session } from "../internxt/types";

/** Which backend a store writes to (shown by the platform probe). */
export type SessionBackendKind = "secret-storage" | "indexeddb" | "memory";

/** Where the session lives between runs. */
export interface SessionStore {
	readonly kind: SessionBackendKind;
	/** The stored session, or null when absent, wiped or unreadable. */
	load(): Promise<Session | null>;
	save(session: Session): Promise<void>;
	clear(): Promise<void>;
}

/** The part of Obsidian's `SecretStorage` (app.secretStorage, since 1.11.4) used here. */
export interface SecretBackend {
	setSecret(id: string, secret: string): void;
	getSecret(id: string): string | null;
}

/** `app.secretStorage` on Obsidian 1.11.4 and later, else undefined (it does not exist before). */
export function appSecretStorage(app: App): SecretBackend | undefined {
	return requireApiVersion("1.11.4") ? app.secretStorage : undefined;
}

const FORMAT_VERSION = 1;

/** Secret id of one vault installation; secretStorage ids are lowercase alphanumeric with dashes. */
export function sessionSecretId(instanceId: string): string {
	if (!/^[a-z0-9-]+$/.test(instanceId)) throw new Error("session store: invalid instance id");
	return `obsidx-session-${instanceId}`;
}

/** Serialized form; only the Session fields, whatever extra properties the object carries. */
function encode(s: Session): string {
	return JSON.stringify({
		v: FORMAT_VERSION,
		token: s.token,
		email: s.email,
		userId: s.userId,
		bridgeUser: s.bridgeUser,
		bucket: s.bucket,
		rootFolderUuid: s.rootFolderUuid,
		mnemonic: s.mnemonic,
	});
}

/** Session from a stored string; null for "", bad JSON, another version or a wrong shape. */
function decode(raw: string | null): Session | null {
	if (!raw) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isSession(parsed) || (parsed as { v?: unknown }).v !== FORMAT_VERSION) return null;
	const { token, email, userId, bridgeUser, bucket, rootFolderUuid, mnemonic } = parsed;
	return { token, email, userId, bridgeUser, bucket, rootFolderUuid, mnemonic };
}

/**
 * Store over `app.secretStorage`. There is no delete API: clear() writes an
 * empty string, which load() reads as absent.
 */
export function secretSessionStore(secrets: SecretBackend, instanceId: string): SessionStore {
	const id = sessionSecretId(instanceId);
	return {
		kind: "secret-storage",
		// Async so a throwing backend (missing or different on some platforms) rejects instead of throwing
		// synchronously into the caller, e.g. through InternxtClient's session listeners into login().
		load: async () => decode(secrets.getSecret(id)),
		save: async (session) => {
			secrets.setSecret(id, encode(session));
		},
		clear: async () => {
			secrets.setSecret(id, "");
		},
	};
}

/** Store for "remember me" off: the session lasts until the plugin unloads. */
export function memorySessionStore(): SessionStore {
	let held: Session | null = null;
	return {
		kind: "memory",
		load: () => Promise.resolve(held && { ...held }),
		save: (session) => {
			held = { ...session };
			return Promise.resolve();
		},
		clear: () => {
			held = null;
			return Promise.resolve();
		},
	};
}

// ------------------------------------------------------------------ IndexedDB fallback

const IDB_VERSION = 1;
const IDB_STORE = "session";
const KEY_ID = "key";
const SEALED_ID = "sealed";

/** The encrypted session as stored: a fresh 12-byte IV per save. */
interface SealedSession {
	v: number;
	iv: Uint8Array;
	data: ArrayBuffer;
}

function isSealed(x: unknown): x is SealedSession {
	if (typeof x !== "object" || x === null) return false;
	const r = x as Partial<SealedSession>;
	return r.v === FORMAT_VERSION && r.iv instanceof Uint8Array && r.iv.length === 12 && r.data instanceof ArrayBuffer;
}

/** Database of one vault installation; never the sync database (`obsidx/<vault>/<instance>`). */
export function sessionDatabaseName(instanceId: string): string {
	return sessionSecretId(instanceId);
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

function requestResult<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => {
			resolve(req.result);
		};
		req.onerror = () => {
			reject(req.error ?? new Error("IndexedDB request failed"));
		};
	});
}

function committed(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => {
			resolve();
		};
		tx.onerror = tx.onabort = () => {
			reject(tx.error ?? new Error("IndexedDB transaction aborted"));
		};
	});
}

/** Opens the session database; with `create` false a missing one is not created and null is returned. */
function openSessionDb(idb: IDBFactory, name: string, create: boolean): Promise<IDBDatabase | null> {
	return new Promise((resolve, reject) => {
		const req = idb.open(name, IDB_VERSION);
		let missing = false;
		req.onupgradeneeded = (e) => {
			if (!create && e.oldVersion === 0) {
				missing = true;
				req.transaction?.abort();
				return;
			}
			req.result.createObjectStore(IDB_STORE);
		};
		req.onsuccess = () => {
			const db = req.result;
			db.onversionchange = () => {
				db.close();
			};
			resolve(db);
		};
		req.onerror = () => {
			if (missing) resolve(null);
			else reject(req.error ?? new Error("IndexedDB open failed"));
		};
	});
}

async function readRecords(db: IDBDatabase): Promise<[unknown, unknown]> {
	const store = db.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE);
	return Promise.all([requestResult<unknown>(store.get(KEY_ID)), requestResult<unknown>(store.get(SEALED_ID))]);
}

/** Operations on one database run one at a time, so a clear() can never be undone by a save() in flight. */
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(name: string, op: () => Promise<T>): Promise<T> {
	const run = (queues.get(name) ?? Promise.resolve()).then(op);
	const tail = run.catch(() => undefined);
	queues.set(name, tail);
	void tail.then(() => {
		if (queues.get(name) === tail) queues.delete(name);
	});
	return run;
}

/**
 * Store over IndexedDB, for Obsidian versions without `secretStorage` (plan
 * §2 fallback). Database `obsidx-session-<instanceId>` holds an AES-GCM-256
 * `CryptoKey` generated non-extractable (stored by structured clone: its raw
 * bytes are never visible to script) and the ciphertext `{v, iv, data}`. The
 * additional data binds the format version and the instanceId, so a record
 * copied to another installation does not decrypt. Every save draws a new IV.
 * clear() deletes the whole database, key included: a ciphertext copied
 * before a logout can no longer be decrypted. A record that does not decrypt
 * or parse reads as absent and is wiped.
 */
export function idbSessionStore(idb: IDBFactory, instanceId: string): SessionStore {
	const name = sessionDatabaseName(instanceId);
	const additionalData = new TextEncoder().encode(`obsidx-session/v${FORMAT_VERSION}/${instanceId}`);
	const wipe = async (): Promise<void> => {
		await requestResult(idb.deleteDatabase(name));
	};

	const unseal = async (): Promise<Session | null> => {
		const db = await openSessionDb(idb, name, false);
		if (db === null) return null;
		let records: [unknown, unknown];
		try {
			records = await readRecords(db);
		} finally {
			db.close();
		}
		const [key, sealed] = records;
		if (key === undefined && sealed === undefined) return null;
		if (!(key instanceof CryptoKey) || !isSealed(sealed)) throw new Error("session store: unreadable record");
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: sealed.iv as Uint8Array<ArrayBuffer>, additionalData },
			key,
			sealed.data,
		);
		const session = decode(new TextDecoder().decode(plain));
		if (!session) throw new Error("session store: unreadable record");
		return session;
	};

	const seal = async (session: Session): Promise<void> => {
		const db = await openSessionDb(idb, name, true);
		if (db === null) throw new Error("session store: database not created");
		try {
			const [old] = await readRecords(db);
			const key =
				old instanceof CryptoKey
					? old
					: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const data = await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv, additionalData },
				key,
				new TextEncoder().encode(encode(session)),
			);
			// Key and ciphertext in one transaction: they are always a matching pair.
			const tx = db.transaction(IDB_STORE, "readwrite");
			const store = tx.objectStore(IDB_STORE);
			store.put(key, KEY_ID);
			store.put({ v: FORMAT_VERSION, iv, data } satisfies SealedSession, SEALED_ID);
			await committed(tx);
		} finally {
			db.close();
		}
	};

	return {
		kind: "indexeddb",
		load: () =>
			serialized(name, async () => {
				try {
					return await unseal();
				} catch {
					await wipe().catch(() => undefined);
					return null;
				}
			}),
		save: (session) =>
			serialized(name, async () => {
				try {
					await seal(session);
				} catch (e) {
					throw new Error(`session store: IndexedDB save failed (${errorName(e)})`);
				}
			}),
		clear: () =>
			serialized(name, async () => {
				try {
					await wipe();
				} catch (e) {
					throw new Error(`session store: IndexedDB clear failed (${errorName(e)})`);
				}
			}),
	};
}

// ------------------------------------------------------------------ choice

/** Device flag (local storage, not secret): the session left in secretStorage may be stale. */
export interface StaleSecretFlag {
	get(): boolean;
	set(stale: boolean): void;
}

/** What this platform offers; each is checked before use. */
export interface SessionBackends {
	secrets?: SecretBackend | undefined;
	idb?: IDBFactory | undefined;
	staleSecret?: StaleSecretFlag | undefined;
}

/**
 * The store for this device's "remember me" choice: the first usable of
 * secretStorage, encrypted IndexedDB, memory. With it on, a session found in
 * the other persistent backend (Obsidian upgraded to 1.11.4, say) moves into
 * the chosen one and the old copy is wiped. With it off, both persistent
 * backends are wiped (best effort) and a memory store is returned.
 * Whenever secretStorage is unusable, `staleSecret` is set; once it is usable
 * again, the copy it holds is wiped first (a logout made meanwhile stays a
 * logout) and the flag is lowered.
 */
export async function pickSessionStore(
	rememberMe: boolean,
	backends: SessionBackends,
	instanceId: string,
): Promise<SessionStore> {
	const persistent: SessionStore[] = [];
	const found = usableSecrets(backends.secrets);
	const secrets = found && (await clearStaleSecret(found, instanceId, backends.staleSecret)) ? found : null;
	if (!secrets) backends.staleSecret?.set(true);
	if (secrets) persistent.push(secretSessionStore(secrets, instanceId));
	if (backends.idb && webCryptoAvailable()) persistent.push(idbSessionStore(backends.idb, instanceId));
	const [preferred, ...others] = persistent;
	if (!rememberMe || !preferred) {
		await Promise.all(persistent.map((s) => s.clear().catch(() => undefined)));
		return memorySessionStore();
	}
	for (const other of others) await migrate(other, preferred);
	return preferred;
}

/** Moves a session from `from` into `to` (unless `to` holds one already) and wipes `from`; keeps it if `to` refuses it. */
async function migrate(from: SessionStore, to: SessionStore): Promise<void> {
	const found = await from.load().catch(() => null);
	if (!found) return;
	try {
		if (!(await to.load())) await to.save(found);
	} catch {
		return;
	}
	await from.clear().catch(() => undefined);
}

/** Wipes the secretStorage copy when flagged stale; false when that wipe failed (the copy must not be used). */
async function clearStaleSecret(
	secrets: SecretBackend,
	instanceId: string,
	flag: StaleSecretFlag | undefined,
): Promise<boolean> {
	if (!flag?.get()) return true;
	try {
		await secretSessionStore(secrets, instanceId).clear();
	} catch {
		return false;
	}
	flag.set(false);
	return true;
}

/** WebCrypto is missing outside secure contexts. */
function webCryptoAvailable(): boolean {
	return typeof (crypto.subtle as SubtleCrypto | undefined)?.generateKey === "function";
}

/** The secret storage if it exists and answers a read on this platform, else null. */
function usableSecrets(secrets: SecretBackend | undefined): SecretBackend | null {
	try {
		if (typeof secrets?.getSecret !== "function" || typeof secrets.setSecret !== "function") return null;
		secrets.getSecret("obsidx-probe");
		return secrets;
	} catch {
		return null;
	}
}

/**
 * Startup step of plan §2: loads the stored session into `client`.
 * "signed-out" when nothing is stored; "auth" (store cleared) when the token
 * has expired or the stored session is unusable, so the user must log in
 * again; "restored" otherwise. The background refresh is the caller's.
 */
export async function resumeSession(
	store: SessionStore,
	client: Pick<InternxtClient, "restore">,
	nowMs: number,
): Promise<"signed-out" | "auth" | "restored"> {
	const session = await store.load();
	if (!session) return "signed-out";
	if (tokenStatus(session.token, nowMs) !== "EXPIRED") {
		try {
			client.restore(session);
			return "restored";
		} catch {
			// invalid mnemonic: same as an expired session
		}
	}
	await store.clear();
	return "auth";
}

/**
 * Keeps `store` in step with the client: saves each new session (login,
 * refreshed token) and clears it when the client drops the session. Store
 * failures go to `onError`. Returns the unsubscribe function.
 */
export function persistSessionChanges(
	client: Pick<InternxtClient, "onSessionChange">,
	store: SessionStore,
	onError: (e: unknown) => void,
): () => void {
	return client.onSessionChange((session) => {
		(session ? store.save(session) : store.clear()).catch(onError);
	});
}
