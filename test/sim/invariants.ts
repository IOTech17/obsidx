/**
 * Invariant checkers I1–I7 of §10, as plain functions over observations.
 * Each returns a list of violations (empty = holds) so a scenario can
 * combine them; {@link assertInvariants} throws with all of them.
 *
 * They take plain data (maps, logs) rather than the fakes, so they also
 * work on snapshots taken mid-run. `collect*` helpers build that data from
 * the fakes.
 */

import type { JournalOp } from "../../src/sync/types";
import type { FakeInternxt, ServerEvent } from "./fake-internxt";
import type { FakeVault } from "./fake-vault";
import type { InMemoryKvStore } from "./kv";
import type { VersionLedger } from "./ledger";

export type Violations = string[];

/** Remote temporary (§1): `.obsidx-tmp-<opId>-…`; local temporaries contain `.obsidx-tmp` (§8). */
const isTemporary = (path: string) => path.includes(".obsidx-tmp");

/** Conflict copy name (§2 "Conflit"): `nom (conflit <appareil> <aaaa-mm-jj HHmm>).ext`. */
const CONFLICT_NAME = / \(conflit [^/]* \d{4}-\d{2}-\d{2} \d{4}\)(\.[^/.]*)?$/;

/**
 * Paths both sides compare in I2 (§8 always-excluded part): not `.obsidx/`,
 * `.trash/`, temporaries, `.obsidian/workspace*.json`,
 * `.obsidian/plugins/obsidx/data.json`, OS litter. The rest of `.obsidian/`
 * is left to the scenario's own scope (config checkboxes, mobile size limit),
 * which is ANDed with it.
 */
function defaultScope(path: string): boolean {
	if (path === ".obsidx" || path.startsWith(".obsidx/")) return false;
	if (path === ".trash" || path.startsWith(".trash/")) return false;
	if (/^\.obsidian\/workspace[^/]*\.json$/.test(path) || path === ".obsidian/plugins/obsidx/data.json") return false;
	if (isTemporary(path)) return false;
	const name = path.slice(path.lastIndexOf("/") + 1);
	return name !== ".DS_Store" && name !== "Thumbs.db";
}

// ------------------------------------------------------------------ I1

/**
 * A device file the engine keeps for itself under `.obsidx/` (base mirror,
 * vault-id, case probe and their temporaries): engine state, not a user
 * version, so I1 does not track it. `.obsidx/displaced/` holds user content
 * and stays tracked.
 */
function isEngineMetadata(where: string): boolean {
	return /^[^:]+:\.obsidx\/(?!displaced\/)/.test(where);
}

/** Every content with a live ledger record is still recoverable somewhere. */
export function checkNoLoss(ledger: VersionLedger, recoverable: ReadonlySet<string>): Violations {
	const out: Violations = [];
	for (const [sha, all] of ledger.required()) {
		const recs = all.filter((r) => !isEngineMetadata(r.where));
		if (recs.length === 0 || recoverable.has(sha)) continue;
		out.push(`I1 lost ${sha.slice(0, 12)} (was at ${recs.map((r) => `${r.where}@${r.at}`).join(", ")})`);
	}
	return out;
}

/** Union of what users can still get back: server (vault, archive, trash) and every device. */
export function collectRecoverable(server: FakeInternxt, vaults: Iterable<FakeVault>): Set<string> {
	const out = server.recoverableShas();
	for (const v of vaults) for (const sha of v.recoverableShas()) out.add(sha);
	return out;
}

// ------------------------------------------------------------------ I2

export interface DeviceView {
	name: string;
	/** Path → sha256 on the device's disk. */
	files: ReadonlyMap<string, string>;
	/** The device's scope (§8); combined with {@link defaultScope}. */
	inScope?: (path: string) => boolean;
	/** Case-insensitive disk: compare on folded paths. */
	caseInsensitive?: boolean;
	/** Folders on the device's disk; with `remoteFolders`, the folder trees are compared too. */
	folders?: Iterable<string>;
}

/** The config folder: its folders are not synced entities (§2 "Dossiers"), only its files are compared. */
const CONFIG_DIR = ".obsidian";

/**
 * Each device holds exactly the remote `path → sha` within its scope.
 * `ignore` lists paths excused by the I2 exception (orphan temporaries,
 * `~e~` retirements without successor, younger than 24 h).
 *
 * With `remoteFolders` and a device's `folders`, the folder trees are
 * strictly identical too (§2 "Dossiers"), empty folders included: every
 * in-scope folder outside the config folder is on both sides. The only
 * excuse is content out of the device's scope (too large, forbidden name,
 * suspended, a folder suspended there with its subtree) below a folder on
 * the side that holds it: that content keeps the folder there while its
 * deletion cannot propagate.
 */
export function checkConvergence(
	remote: ReadonlyMap<string, string | undefined>,
	devices: readonly DeviceView[],
	ignore: (path: string) => boolean = () => false,
	remoteFolders?: ReadonlySet<string>,
): Violations {
	const out: Violations = [];
	for (const d of devices) {
		const scope = (p: string) => defaultScope(p) && (d.inScope?.(p) ?? true) && !ignore(p);
		const key = (p: string) => (d.caseInsensitive ? p.toLowerCase() : p);
		const want = new Map<string, [string, string | undefined]>();
		for (const [p, sha] of remote) if (scope(p)) want.set(key(p), [p, sha]);
		const have = new Map<string, [string, string]>();
		for (const [p, sha] of d.files) if (scope(p)) have.set(key(p), [p, sha]);
		for (const [k, [p, sha]] of want) {
			const h = have.get(k);
			if (!h) out.push(`I2 ${d.name}: missing ${p}`);
			else if (h[1] !== sha) out.push(`I2 ${d.name}: ${p} differs from remote`);
		}
		for (const [k, [p]] of have) if (!want.has(k)) out.push(`I2 ${d.name}: extra ${p} (not on remote)`);
		if (remoteFolders && d.folders) {
			// Out-of-scope files and folders (a suspended subtree) hold their folders on the side that has them.
			const outside = (paths: Iterable<string>) => new Set([...paths].filter((p) => !scope(p)).map(key));
			const held = {
				remote: outside([...remote.keys(), ...remoteFolders]),
				local: outside([...d.files.keys(), ...d.folders]),
			};
			out.push(...folderViolations(d, remoteFolders, held, scope, key));
		}
	}
	return out;
}

/** Folder part of I2 for one device (see {@link checkConvergence}). */
function folderViolations(
	d: DeviceView,
	remoteFolders: ReadonlySet<string>,
	/** Folded paths out of the device's scope, per side: they hold their folders on that side. */
	held: { remote: ReadonlySet<string>; local: ReadonlySet<string> },
	scope: (p: string) => boolean,
	key: (p: string) => string,
): Violations {
	const out: Violations = [];
	const below = (keys: Iterable<string>, k: string): boolean => [...keys].some((f) => f.startsWith(`${k}/`));
	const synced = (p: string): boolean => scope(p) && p !== CONFIG_DIR && !p.startsWith(`${CONFIG_DIR}/`);
	const remote = new Map([...remoteFolders].filter(synced).map((p) => [key(p), p]));
	const local = new Map([...(d.folders ?? [])].filter(synced).map((p) => [key(p), p]));
	for (const [k, p] of remote)
		if (!local.has(k) && !below(held.remote, k)) out.push(`I2 ${d.name}: missing folder ${p}`);
	for (const [k, p] of local)
		if (!remote.has(k) && !below(held.local, k)) out.push(`I2 ${d.name}: extra folder ${p} (not on remote)`);
	return out;
}

/** `path → sha` of the remote vault (membership by folder chain), without `.obsidx/`. */
export function collectRemote(server: FakeInternxt, rootUuid: string): Map<string, string | undefined> {
	const out = new Map<string, string | undefined>();
	for (const [p, f] of server.tree(rootUuid)) if (!p.startsWith(".obsidx/")) out.set(p, f.sha);
	return out;
}

// ------------------------------------------------------------------ I3

/** Side effects of one cycle, measured as deltas of the fakes' counters. */
export interface CycleStats {
	remoteWrites: number;
	localWrites: number;
	/** Paths whose content was read (hashed) during the cycle. */
	readPaths: readonly string[];
}

/** At rest: no writes at all, and no path rehashed in two consecutive cycles. */
export function checkIdempotence(cycles: readonly CycleStats[]): Violations {
	const out: Violations = [];
	cycles.forEach((c, i) => {
		if (c.remoteWrites > 0) out.push(`I3 cycle ${i}: ${c.remoteWrites} remote write(s) at rest`);
		if (c.localWrites > 0) out.push(`I3 cycle ${i}: ${c.localWrites} local write(s) at rest`);
		const prev = cycles[i - 1];
		if (!prev) return;
		const before = new Set(prev.readPaths);
		const again = [...new Set(c.readPaths)].filter((p) => before.has(p));
		if (again.length > 0) out.push(`I3 cycle ${i}: rehashed again ${again.slice(0, 5).join(", ")}`);
	});
	return out;
}

/**
 * Counter snapshot of a device's fakes; diff two with {@link cycleStats}.
 * @public Harness API for the engine's I3 checks; no caller until the engine exists.
 */
export interface CounterSnapshot {
	remoteWrites: number;
	localWrites: number;
	reads: number;
}

/** @public See {@link CounterSnapshot}. */
export function snapshotCounters(remoteWrites: number, vault: FakeVault): CounterSnapshot {
	return { remoteWrites, localWrites: vault.stats.writes, reads: vault.stats.reads.length };
}

/** @public See {@link CounterSnapshot}. */
export function cycleStats(before: CounterSnapshot, after: CounterSnapshot, vault: FakeVault): CycleStats {
	return {
		remoteWrites: after.remoteWrites - before.remoteWrites,
		localWrites: after.localWrites - before.localWrites,
		readPaths: vault.stats.reads.slice(before.reads, after.reads),
	};
}

// ------------------------------------------------------------------ I4

/** Conflict copies (remote and every device, deduplicated by path) ≤ really concurrent pairs. */
export function checkConflictBound(paths: Iterable<string>, concurrentPairs: number): Violations {
	const copies = new Set([...paths].filter((p) => CONFLICT_NAME.test(p)));
	return copies.size <= concurrentPairs
		? []
		: [
				`I4 ${copies.size} conflict copies for ${concurrentPairs} concurrent pair(s): ${[...copies].slice(0, 5).join(", ")}`,
			];
}

// ------------------------------------------------------------------ I5

/** What a scenario's user meant, checked at the end. */
export type Intent =
	/** Deleted with no concurrent change: absent everywhere. */
	| { kind: "deleted"; path: string }
	/** Renamed (possibly concurrently with a delete of the old path): present at `to` everywhere. */
	| { kind: "renamed"; to: string }
	/** Left `device`'s scope: still on the remote and still on that device's disk. */
	| { kind: "scope-exit"; device: string; path: string };

export function checkIntents(
	intents: readonly Intent[],
	remote: ReadonlyMap<string, unknown>,
	devices: readonly DeviceView[],
): Violations {
	const out: Violations = [];
	for (const it of intents) {
		if (it.kind === "deleted") {
			if (remote.has(it.path)) out.push(`I5 deleted ${it.path} still on remote`);
			for (const d of devices) if (d.files.has(it.path)) out.push(`I5 deleted ${it.path} still on ${d.name}`);
		} else if (it.kind === "renamed") {
			if (!remote.has(it.to)) out.push(`I5 renamed ${it.to} missing on remote`);
			for (const d of devices)
				if (defaultScope(it.to) && (d.inScope?.(it.to) ?? true) && !d.files.has(it.to))
					out.push(`I5 renamed ${it.to} missing on ${d.name}`);
		} else {
			if (!remote.has(it.path)) out.push(`I5 scope exit on ${it.device} deleted ${it.path} on remote`);
			const d = devices.find((x) => x.name === it.device);
			if (d && !d.files.has(it.path)) out.push(`I5 scope exit deleted ${it.path} on ${it.device}`);
		}
	}
	return out;
}

// ------------------------------------------------------------------ I6

/** No temporary (remote or local), no `started` journal op, nothing in `.obsidx/displaced/`. */
export function checkNoResidue(input: {
	/** Every remote path under the root, `.obsidx/` included. */
	remotePaths: Iterable<string>;
	devices: readonly { name: string; paths: Iterable<string>; journal: Iterable<JournalOp> }[];
}): Violations {
	const out: Violations = [];
	for (const p of input.remotePaths) if (isTemporary(p)) out.push(`I6 remote temporary ${p}`);
	for (const d of input.devices) {
		for (const p of d.paths) {
			if (isTemporary(p)) out.push(`I6 ${d.name}: local temporary ${p}`);
			if (p.startsWith(".obsidx/displaced/")) out.push(`I6 ${d.name}: displaced ${p}`);
		}
		for (const op of d.journal)
			if (op.phase === "started") out.push(`I6 ${d.name}: op ${op.opId} (${op.op.kind}) still started`);
	}
	return out;
}

/**
 * Journal rows of every database of a device's origin.
 * @public Harness API for the engine's I6 checks; no caller until the engine exists.
 */
export function collectJournal(dbs: Iterable<InMemoryKvStore>): JournalOp[] {
	const out: JournalOp[] = [];
	for (const db of dbs) for (const [, op] of db.dump("journal")) out.push(op);
	return out;
}

// ------------------------------------------------------------------ I7

/** One executed deletion as observed by the harness (remote `~d~` retire or local D* trash). */
export interface ExecutedDelete {
	device: string;
	side: "local" | "remote";
	at: number;
	count: number;
}

/**
 * Mass-delete guard (§6): on a sliding 24 h window, per device and side,
 * executed deletions never exceed max(20, 5 % of `baseSize`) unless the
 * user confirmed inside that window before the excess.
 */
export function checkMassDeleteGuard(
	deletes: readonly ExecutedDelete[],
	confirmations: readonly { device: string; at: number }[],
	baseSize: number,
): Violations {
	const out: Violations = [];
	const limit = Math.max(20, Math.floor(0.05 * baseSize));
	const day = 24 * 3600 * 1000;
	const groups = new Map<string, ExecutedDelete[]>();
	for (const d of deletes) {
		const k = `${d.device}/${d.side}`;
		groups.set(k, [...(groups.get(k) ?? []), d]);
	}
	for (const [k, list] of groups) {
		const sorted = [...list].sort((a, b) => a.at - b.at);
		const device = k.slice(0, k.lastIndexOf("/"));
		for (const d of sorted) {
			const lastConfirm = Math.max(
				-Infinity,
				...confirmations.filter((c) => c.device === device && c.at <= d.at).map((c) => c.at),
			);
			const from = Math.max(d.at - day, lastConfirm);
			const total = sorted.filter((x) => x.at > from && x.at <= d.at).reduce((s, x) => s + x.count, 0);
			if (total > limit) {
				out.push(`I7 ${k}: ${total} deletions within 24 h (limit ${limit}) without confirmation at t=${d.at}`);
				break;
			}
		}
	}
	return out;
}

/**
 * Root markers (§2 step 2, §6): once `.obsidx/` or `vault.json` has been
 * trashed, deleted or moved away, no engine creates either again unless
 * `allowed` (the explicit *Recréer le marqueur* command).
 */
export function checkMarkersNotRecreated(
	events: readonly ServerEvent[],
	marker: { rootUuid: string; obsidxUuid: string; vaultJsonUuid: string },
	allowed: (e: ServerEvent) => boolean = () => false,
): Violations {
	const out: Violations = [];
	let lostAt: number | undefined;
	const obsidxFolders = new Set([marker.obsidxUuid]);
	for (const e of events) {
		const isMarker = e.uuid === marker.obsidxUuid || e.uuid === marker.vaultJsonUuid;
		const leaves =
			e.op === "trash" ||
			e.op === "delete" ||
			((e.op === "move" || e.op === "moveFolder" || e.op === "rename") &&
				(e.uuid === marker.obsidxUuid
					? e.parentUuid !== marker.rootUuid || e.name !== ".obsidx"
					: e.parentUuid !== marker.obsidxUuid || e.name !== "vault.json"));
		if (isMarker && leaves && lostAt === undefined) lostAt = e.seq;
		if (e.op === "createFolder" && e.parentUuid === marker.rootUuid && e.name === ".obsidx")
			obsidxFolders.add(e.uuid);
		if (lostAt === undefined || !e.engine || allowed(e)) continue;
		const recreates =
			(e.op === "createFolder" && e.parentUuid === marker.rootUuid && e.name === ".obsidx") ||
			((e.op === "uploadNew" || e.op === "rename" || e.op === "move") &&
				e.name === "vault.json" &&
				e.parentUuid !== null &&
				obsidxFolders.has(e.parentUuid));
		if (recreates) out.push(`I7 ${e.actor} recreated ${e.name} at t=${e.at} after the marker was lost`);
	}
	return out;
}

// ------------------------------------------------------------------ probe

/** `replace`, permanent deletes and moveFolder are never called by an engine (§0). */
export function checkForbiddenCalls(server: FakeInternxt): Violations {
	return server.forbidden.map((f) => `forbidden ${f.op} by ${f.actor} at t=${f.at} ${f.args}`);
}

/** Throws one error listing every violation. */
export function assertInvariants(...lists: Violations[]): void {
	const all = lists.flat();
	if (all.length > 0) throw new Error(`invariant violations:\n  ${all.join("\n  ")}`);
}
