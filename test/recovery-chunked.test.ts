/**
 * Crash recovery of the streaming paths (chunked-plan §5): a chunked op
 * restarts from scratch, its partial file is removed with the op, partial
 * files of dead ops are removed as orphans, and a streamed upload killed
 * before its `finish` leaves nothing registered.
 */

import { describe, expect, it, vi } from "vitest";

import { partialPath } from "../src/sync/executor";
import { tempName } from "../src/sync/paths";
import type { PlanOp } from "../src/sync/types";
import { flush, sha, World } from "./exec-harness";

/**
 * Streams non-notes above 8 bytes in 5-byte chunks and parts. The multipart path (100 MiB and more in
 * production, the server refusing it below, §11 V12) is lowered to streamed sources: same source contract.
 */
async function world(): Promise<World> {
	const w = new World({
		device: { chunkAbove: 8, maxNoteSize: 1024 },
		server: { minPartSize: 5, multipartMinSize: 0 },
	});
	restartChunks(w);
	await flush();
	return w;
}

/** After a restart the connection is new: keep the small transfer chunks and the lowered multipart threshold. */
function restartChunks(w: World): void {
	w.remote.chunkSize = 5;
	w.remote.partSize = 5;
	w.remote.multipartThreshold = 9;
}

const bin = (n: number, seed = 1): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);
const files = (w: World) => [...w.vault.files().keys()].sort();

async function recoverClean(w: World): Promise<void> {
	restartChunks(w);
	expect(await w.recover(w.localOrphans())).toEqual({ deferred: false });
	expect(w.violations()).toEqual([]);
}

describe("chunked download recovery", () => {
	async function absent() {
		const w = await world();
		const meta = w.remoteFile("a.bin", bin(23));
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null };
		return { w, op };
	}

	async function replace() {
		const w = await world();
		const { meta } = w.synced("a.bin", bin(20, 1));
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const t = w.remoteFile("a.bin", bin(31, 2));
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: t.uuid, expectedSha: sha(bin(20, 1)) };
		return { w, op };
	}

	it("crash between appends: the torn partial file goes with the op, drop", async () => {
		const { w, op } = await absent();
		const row = await w.runAndCrash(op, { label: /:fs:append$/, nth: 3 });
		expect(files(w)).toEqual([partialPath(row.opId)]);
		await recoverClean(w);
		expect(files(w)).toEqual([]);
		expect(w.journal()).toEqual([]);
	});

	it("crash inside an append (half a chunk written): same", async () => {
		const { w, op } = await replace();
		await w.runAndCrash(op, { label: /:fs:append:rest$/, nth: 2 });
		await recoverClean(w);
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.vault.files().get("a.bin")).toBe(sha(bin(20, 1)));
	});

	it("crash after the partial file became the temporary: existing 2b recovery, drop", async () => {
		const { w, op } = await replace();
		await w.runAndCrash(op, { label: /:fs:rename$/, after: true });
		expect(files(w).some((p) => p.includes(".obsidx-tmp-"))).toBe(true);
		await recoverClean(w);
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.vault.files().get("a.bin")).toBe(sha(bin(20, 1)));
	});

	it("crash after the temporary was placed: C", async () => {
		const { w, op } = await replace();
		// rename partial → tmp, rename p → displaced, rename tmp → p.
		await w.runAndCrash(op, { label: /:fs:rename$/, nth: 3, after: true });
		await recoverClean(w);
		expect(w.vault.files().get("a.bin")).toBe(sha(bin(31, 2)));
		expect(w.rows("base").get("a.bin")?.sha256).toBe(sha(bin(31, 2)));
		expect(files(w)).toEqual(["a.bin"]);
	});
});

describe("partial files of dead ops", () => {
	it("are removed unhashed; those of live ops and anything outside .obsidx/partial/ are kept", async () => {
		const w = await world();
		// A started op whose recovery waits (its temporary is not found yet): it stays live.
		const { meta } = w.synced("b.bin", bin(20));
		const now = w.clock.now();
		const liveId = "livelivelive";
		w.seedRows("journal", liveId, {
			opId: liveId,
			op: { kind: "new-version", path: "b.bin", predecessorUuid: meta.uuid, expectedSha: "x" },
			phase: "started",
			createdAt: now,
			startedAt: now,
		});
		const dead = partialPath("zzzzzzzzzzzz");
		const live = partialPath(liveId);
		for (const p of [dead, live, "keep.bin"]) w.vault.seed(p, bin(9));
		await flush();
		expect(await w.recover({ localTemps: [], displaced: [], partials: [dead, live, "keep.bin"] })).toEqual({
			deferred: true,
		});
		expect(files(w)).toEqual(["b.bin", "keep.bin", live].sort());
		expect(w.journal().map((o) => o.opId)).toEqual([liveId]);
	});
});

describe("streamed upload recovery", () => {
	it("crash between parts of a new version: nothing registered, dropped after the absence delay", async () => {
		const w = await world();
		const { meta } = w.synced("a.bin", bin(20, 1));
		const next = bin(26, 2);
		w.vault.seed("a.bin", next);
		const op: PlanOp = { kind: "new-version", path: "a.bin", predecessorUuid: meta.uuid, expectedSha: sha(next) };
		await w.runAndCrash(op, { label: /:uploadNew:part$/, nth: 3 });
		expect([...w.remoteTree().keys()].filter((p) => p.includes(".obsidx-tmp"))).toEqual([]);
		restartChunks(w);
		expect(await w.recover()).toEqual({ deferred: true });
		await w.advance(61_000);
		expect(await w.recover()).toEqual({ deferred: false });
		expect(w.journal()).toEqual([]);
		expect(w.vault.files().get("a.bin")).toBe(sha(next));
		expect(w.violations()).toEqual([]);
	});

	it("crash between parts of a direct upload: drop", async () => {
		const w = await world();
		w.vault.seed("a.bin", bin(23));
		await w.runAndCrash(
			{ kind: "upload", path: "a.bin", expectedSha: sha(bin(23)) },
			{ label: /:uploadNew:part$/ },
		);
		await recoverClean(w);
		expect(w.remoteFiles().size).toBe(0);
	});
});

/**
 * A session that falls back to the whole-file profile (old Obsidian, failed
 * capability probe): recovery never downloads or reads whole a file above
 * the cap, it leaves it, and its op, for a session or device that can.
 */
describe("recovery beyond the device's cap", () => {
	const DAY = 24 * 60 * 60 * 1000;

	/** The whole-file mobile profile with a 10-byte cap. */
	function wholeFile(w: World, maxFileSize = 10): void {
		const d: { chunkAbove?: number; maxNoteSize?: number } = w.device;
		delete d.chunkAbove;
		delete d.maxNoteSize;
		Object.assign(w.device, { mobile: true, maxUploadSize: maxFileSize, maxDownloadSize: maxFileSize });
	}

	function oldOrphan(w: World, target: string, bytes: Uint8Array): void {
		const meta = w.server.admin.upload(w.folder(""), tempName("zzzzzzzzzzzz", null, target), bytes);
		w.seedRows("remote", meta.uuid, {
			meta,
			firstSeenAt: w.clock.now() - DAY - 1000,
			observations: 1,
			unconfirmed: false,
		});
	}

	it("a remote orphan above the cap is neither downloaded nor touched", async () => {
		const w = new World({ device: { mobile: true, maxUploadSize: 10, maxDownloadSize: 10 } });
		oldOrphan(w, "a.bin", bin(50));
		await flush();
		const download = vi.spyOn(w.remote, "download");
		expect(await w.recover()).toEqual({ deferred: false });
		expect(download).not.toHaveBeenCalled();
		expect([...w.remoteTree().keys()]).toContain(tempName("zzzzzzzzzzzz", null, "a.bin"));
		// Left on purpose: residue (I6), never a loss.
		expect(w.violations().filter((v) => !v.startsWith("I6"))).toEqual([]);
	});

	it("a remote orphan under the cap next to a larger occupant: only the orphan is hashed, conflict name", async () => {
		const w = new World({ device: { mobile: true, maxUploadSize: 10, maxDownloadSize: 10 } });
		w.remoteFile("a.bin", bin(50));
		oldOrphan(w, "a.bin", bin(5, 3));
		await flush();
		const download = vi.spyOn(w.remote, "download");
		expect(await w.recover()).toEqual({ deferred: false });
		expect(download.mock.calls.map(([f]) => f.size)).toEqual([5]);
		const names = [...w.remoteTree().keys()];
		expect(names.some((n) => n.includes(".obsidx-tmp"))).toBe(false);
		expect(names.some((n) => n.includes("(conflit A "))).toBe(true);
	});

	it("a started chunked download over a large file is left started, then recovered by a chunked session", async () => {
		const w = await world();
		const { meta } = w.synced("a.bin", bin(20, 1));
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const t = w.remoteFile("a.bin", bin(31, 2));
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: t.uuid, expectedSha: sha(bin(20, 1)) };
		const row = await w.runAndCrash(op, { label: /:fs:append$/, nth: 3 });
		const chunked = { ...w.device };
		wholeFile(w);
		const reads = vi.spyOn(w.vault, "read");
		expect(await w.recover(w.localOrphans())).toEqual({ deferred: false });
		expect(reads).not.toHaveBeenCalled();
		expect(w.journal().map((o) => [o.opId, o.phase])).toEqual([[row.opId, "started"]]);
		expect(w.vault.files().get("a.bin")).toBe(sha(bin(20, 1)));

		Object.assign(w.device, chunked);
		await recoverClean(w);
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.vault.files().get("a.bin")).toBe(sha(bin(20, 1)));
	});

	it("a set-aside orphan that grows while it is hashed is left in place for the next cycle", async () => {
		const w = await world();
		const d = ".obsidx/displaced/yyyyyyyyyyyy-b.bin";
		w.vault.seed(d, bin(20));
		w.when(/:fs:readRange$/, () => {
			w.vault.userWrite(d, bin(25));
		});
		expect(await w.recover(w.localOrphans())).toEqual({ deferred: false });
		expect(files(w)).toEqual([d]);
		expect(w.vault.files().get(d)).toBe(sha(bin(25)));
		await recoverClean(w);
		expect(files(w).some((p) => p.startsWith("b (conflit A "))).toBe(true);
	});

	it("local temporaries and set-aside files above the cap are left in place, unread", async () => {
		const w = await world();
		wholeFile(w);
		w.vault.seed("a.bin.obsidx-tmp-zzzzzzzzzzzz", bin(20));
		w.vault.seed(".obsidx/displaced/yyyyyyyyyyyy-b.bin", bin(20, 2));
		w.vault.seed("c.bin.obsidx-tmp-xxxxxxxxxxxx", bin(5));
		const reads = vi.spyOn(w.vault, "read");
		expect(await w.recover(w.localOrphans())).toEqual({ deferred: false });
		expect(reads.mock.calls.map(([p]) => p)).toEqual(["c.bin.obsidx-tmp-xxxxxxxxxxxx"]);
		expect(files(w)).toEqual([".obsidx/displaced/yyyyyyyyyyyy-b.bin", "a.bin.obsidx-tmp-zzzzzzzzzzzz", "c.bin"]);
		// Left on purpose: residue (I6), never a loss.
		expect(w.violations().filter((v) => !v.startsWith("I6"))).toEqual([]);
	});
});
