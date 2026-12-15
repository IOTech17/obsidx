/**
 * Streaming paths of the executor (chunked-plan §5): on a profile with
 * `chunkAbove`, a large non-note file is downloaded through
 * `.obsidx/partial/<opId>` and the 2b temporary, uploaded from a ByteSource
 * sealed before anything is registered, and hashed in ranges, never read whole.
 */

import { describe, expect, it, vi } from "vitest";

import { InternxtHttpError } from "../src/internxt/http";
import type { ByteSource } from "../src/internxt/types";
import { OpAborted } from "../src/sync/errors";
import { execute, partialPath } from "../src/sync/executor";
import { displacedPath } from "../src/sync/local-write";
import { hashLocal, IO_CHUNK } from "../src/sync/stream";
import type { PlanOp } from "../src/sync/types";
import { enc, flush, sha, World } from "./exec-harness";
import { BridgeGuard } from "./sim/bridge";
import { SimNetworkError } from "./sim/fake-internxt";

/**
 * A world whose device streams non-notes above 8 bytes; the fake transfers 5-byte chunks and parts. The
 * multipart path (100 MiB and more in production, the server refusing it below, §11 V12) is lowered to
 * streamed sources here unless `multipart` is false: the source contract is the same at any size.
 */
async function world(multipart = true): Promise<World> {
	const w = new World({
		device: { chunkAbove: 8, maxNoteSize: 1024 },
		server: { minPartSize: 5, ...(multipart ? { multipartMinSize: 0 } : {}) },
	});
	w.remote.chunkSize = 5;
	w.remote.partSize = 5;
	if (multipart) w.remote.multipartThreshold = 9;
	await flush();
	return w;
}

/** Runs `p` while advancing virtual time (retry back-offs sleep on the clock). */
async function withTime<T>(w: World, p: Promise<T>): Promise<T> {
	const state = { done: false };
	void p.finally(() => (state.done = true)).catch(() => undefined);
	for (let i = 0; i < 50 && !state.done; i++) await w.advance(20_000);
	return p;
}

const bin = (n: number, seed = 1): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);

/** Paths read whole by the engine (`fs.read`) from now on. */
function wholeReads(w: World): () => string[] {
	const spy = vi.spyOn(w.vault, "read");
	return () => spy.mock.calls.map(([p]) => p);
}

const files = (w: World) => [...w.vault.files().keys()].sort();

describe("chunked download", () => {
	it("absent path: appended to the partial file, renamed to the temporary, placed; nothing read or fetched whole", async () => {
		const w = await world();
		const bytes = bin(23);
		const meta = w.remoteFile("a.bin", bytes);
		const reads = wholeReads(w);
		expect(await w.run({ kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null })).toBe("done");
		expect(w.vault.files().get("a.bin")).toBe(sha(bytes));
		expect(w.rows("base").get("a.bin")).toMatchObject({ uuid: meta.uuid, sha256: sha(bytes) });
		expect(w.remote.callLog).toContain("downloadTo");
		expect(w.remote.callLog).not.toContain("download");
		expect(w.labels.filter((l) => l.endsWith(":fs:append"))).toHaveLength(5);
		expect(reads()).toEqual([]);
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.journal().map((o) => o.phase)).toEqual(["done"]);
		expect(w.violations()).toEqual([]);
	});

	it("notes and small files keep the whole-buffer path", async () => {
		const w = await world();
		const note = w.remoteFile("n.md", "a note longer than eight bytes");
		const small = w.remoteFile("s.bin", bin(8));
		expect(await w.run({ kind: "download", path: "n.md", uuid: note.uuid, expectedSha: null })).toBe("done");
		expect(await w.run({ kind: "download", path: "s.bin", uuid: small.uuid, expectedSha: null })).toBe("done");
		expect(w.remote.callLog).not.toContain("downloadTo");
		expect(w.labels.filter((l) => l.endsWith(":fs:append"))).toEqual([]);
		expect(w.vault.text("n.md")).toBe("a note longer than eight bytes");
	});

	it("replaces the expected version: set aside, verified in ranges, removed; engineWrites recorded", async () => {
		const w = await world();
		const old = bin(20, 1);
		const { meta } = w.synced("a.bin", old);
		const next = bin(31, 2);
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const t = w.remoteFile("a.bin", next);
		const reads = wholeReads(w);
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: t.uuid, expectedSha: sha(old) };
		expect(await w.run(op)).toBe("done");
		expect(w.vault.files().get("a.bin")).toBe(sha(next));
		expect(w.rows("engineWrites").get("a.bin")?.written.sha256).toBe(sha(next));
		expect(reads()).toEqual([]);
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.violations()).toEqual([]);
	});

	it("a local edit made during the download is kept as a conflict copy, never lost", async () => {
		const w = await world();
		const old = bin(20, 1);
		const { meta } = w.synced("a.bin", old);
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const next = bin(31, 2);
		const t = w.remoteFile("a.bin", next);
		const edit = bin(17, 9);
		w.when(
			/:downloadTo:chunk$/,
			() => {
				w.vault.userWrite("a.bin", edit);
			},
			2,
		);
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: t.uuid, expectedSha: sha(old) };
		expect(await w.run(op)).toBe("done");
		expect(w.vault.files().get("a.bin")).toBe(sha(next));
		expect([...w.vault.files().values()]).toContain(sha(edit));
		expect(w.violations()).toEqual([]);
	});

	it("a failure mid-stream removes the partial file and leaves the vault untouched", async () => {
		const w = await world();
		const meta = w.remoteFile("a.bin", bin(23));
		w.remote.downloadFault = { afterChunks: 2, error: new Error("boom") };
		await expect(w.run({ kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null })).rejects.toThrow(
			"boom",
		);
		expect(w.labels.filter((l) => l.endsWith(":fs:append"))).toHaveLength(2);
		expect(files(w)).toEqual([]);
		// The unknown error leaves the op started: recovery drops it.
		expect(await w.recover()).toEqual({ deferred: false });
		expect(w.journal()).toEqual([]);
		expect(w.violations()).toEqual([]);
	});

	it("a network error mid-stream restarts the download from scratch", async () => {
		const w = await world();
		const bytes = bin(23);
		const meta = w.remoteFile("a.bin", bytes);
		w.remote.downloadFault = { afterChunks: 3, error: new SimNetworkError("downloadTo", false) };
		const run = w.run({ kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null });
		expect(await withTime(w, run)).toBe("done");
		expect(w.vault.files().get("a.bin")).toBe(sha(bytes));
		expect(w.labels.filter((l) => l.endsWith(":fs:append"))).toHaveLength(3 + 5);
		expect(files(w)).toEqual(["a.bin"]);
	});

	it("a torn append (size differs once verified) aborts without touching the vault", async () => {
		const w = await world();
		const meta = w.remoteFile("a.bin", bin(23));
		const append = w.vault.append.bind(w.vault);
		vi.spyOn(w.vault, "append").mockImplementationOnce((p, b) => append(p, b.subarray(1)));
		expect(await w.run({ kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null })).toBe("aborted");
		expect(files(w)).toEqual([]);
		expect(w.journal()).toEqual([]);
	});

	it("a corrupted append (same size, other bytes) fails the temporary's re-hash: removed, A", async () => {
		const w = await world();
		const meta = w.remoteFile("a.bin", bin(23));
		const append = w.vault.append.bind(w.vault);
		vi.spyOn(w.vault, "append").mockImplementationOnce((p, b) =>
			append(
				p,
				b.map((x) => x ^ 1),
			),
		);
		expect(await w.run({ kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null })).toBe("aborted");
		expect(files(w)).toEqual([]);
		expect(w.journal()).toEqual([]);
	});

	it("a path taken during the download is stale: the partial file is removed", async () => {
		const w = await world();
		const meta = w.remoteFile("a.bin", bin(23));
		w.when(
			/:downloadTo:chunk$/,
			() => {
				w.vault.userWrite("a.bin", bin(3));
			},
			1,
		);
		expect(await w.run({ kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null })).toBe("aborted");
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.vault.files().get("a.bin")).toBe(sha(bin(3)));
		expect(w.violations()).toEqual([]);
	});

	it("leftovers of an earlier attempt (partial, temporary) are replaced", async () => {
		const w = await world();
		const bytes = bin(23);
		const meta = w.remoteFile("a.bin", bytes);
		const row = await w.plan({ kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null });
		w.vault.seed(partialPath(row.opId), bin(4));
		w.vault.seed(`a.bin.obsidx-tmp-${row.opId}`, bin(4));
		expect(await execute(row, await w.ctx())).toBe("done");
		expect(w.vault.files().get("a.bin")).toBe(sha(bytes));
		expect(files(w)).toEqual(["a.bin"]);
	});

	it("N,N compare: hashed from the stream, adopted, nothing written", async () => {
		const w = await world();
		const bytes = bin(23);
		const meta = w.remoteFile("a.bin", bytes);
		w.vault.seed("a.bin", bytes);
		const writes = w.vault.stats.writes;
		const reads = wholeReads(w);
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null, compareOnly: true };
		expect(await w.run(op)).toBe("done");
		expect(w.rows("base").get("a.bin")).toMatchObject({ uuid: meta.uuid, sha256: sha(bytes) });
		expect(w.vault.stats.writes).toBe(writes);
		expect(w.remote.callLog).toContain("downloadTo");
		expect(reads()).toEqual([]);
	});

	it('a restored version (§2 "Versions précédentes") streams too: never read whole, base row kept for a new version', async () => {
		const w = await world();
		const cur = bin(20, 1);
		const { meta } = w.synced("a.bin", cur);
		const old = bin(31, 2);
		const version = w.remoteFile("old.bin", old);
		const reads = wholeReads(w);
		const op: PlanOp = {
			kind: "download",
			path: "a.bin",
			uuid: version.uuid,
			expectedSha: sha(cur),
			restore: true,
		};
		expect(await w.run(op)).toBe("done");
		expect(w.vault.files().get("a.bin")).toBe(sha(old));
		expect(w.remote.callLog).toContain("downloadTo");
		expect(w.remote.callLog).not.toContain("download");
		expect(reads()).toEqual([]);
		expect(w.rows("base").get("a.bin")).toMatchObject({ uuid: meta.uuid, sha256: sha(cur), verifyOnce: true });
		expect(w.rows("engineWrites").size).toBe(0);
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.violations()).toEqual([]);
	});
});

/** What `uploadNew` was given from now on. */
function spyUploads(w: World): () => (Uint8Array | ByteSource)[] {
	const spy = vi.spyOn(w.remote, "uploadNew");
	return () => spy.mock.calls.map((c) => c[2]);
}

describe("streamed file below 100 MiB: read in ranges, sent as one body (multipart is refused, §11 V12)", () => {
	it(
		"upload: the source is read once in IO_CHUNK ranges, sealed, sent single-part, committed",
		{ timeout: 30_000 },
		async () => {
			const w = await world(false);
			const bytes = new Uint8Array(IO_CHUNK + 5).fill(3, 10);
			w.vault.seed("a.bin", bytes, w.clock.now() - 10_000);
			const uploads = spyUploads(w);
			const reads = wholeReads(w);
			const ranges = vi.spyOn(w.vault, "readRange");
			expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(bytes) })).toBe("done");
			expect(uploads().every((u) => !(u instanceof Uint8Array))).toBe(true);
			expect(reads()).toEqual([]);
			expect(ranges.mock.calls.map(([, o, l]) => [o, l])).toEqual([
				[0, IO_CHUNK],
				[IO_CHUNK, 5],
			]);
			expect(w.remote.callLog.filter((c) => c.startsWith("uploadNew:"))).toEqual([]);
			expect(w.server.openUploads()).toBe(0);
			expect(w.server.blob(w.rows("base").get("a.bin")?.fileId ?? null)).toEqual(bytes);
			expect(w.violations()).toEqual([]);
		},
	);

	it(
		"edited while it is read: the seal aborts before anything is sent, nothing registered",
		{ timeout: 30_000 },
		async () => {
			const w = await world(false);
			const bytes = new Uint8Array(IO_CHUNK + 5).fill(3, 10);
			w.vault.seed("a.bin", bytes);
			const read = w.vault.readRange.bind(w.vault);
			let calls = 0;
			vi.spyOn(w.vault, "readRange").mockImplementation(async (p, offset, length) => {
				if (++calls === 2) w.vault.userWrite("a.bin", new Uint8Array(IO_CHUNK + 5).fill(4));
				return read(p, offset, length);
			});
			expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(bytes) })).toBe("aborted");
			expect(w.remoteFiles().size).toBe(0);
			expect(w.remote.callLog).not.toContain("uploadNew");
			expect(w.journal()).toEqual([]);
		},
	);
});

describe("streamed multipart upload (100 MiB and more; threshold lowered here)", () => {
	it("upload: one pass over a ByteSource, sealed, then committed with the stat", async () => {
		const w = await world();
		const bytes = bin(23);
		w.vault.seed("a.bin", bytes, w.clock.now() - 10_000);
		const uploads = spyUploads(w);
		const reads = wholeReads(w);
		expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(bytes) })).toBe("done");
		expect(uploads().every((u) => !(u instanceof Uint8Array))).toBe(true);
		expect(reads()).toEqual([]);
		expect(w.labels.filter((l) => l.endsWith(":fs:readRange"))).toHaveLength(5);
		const row = w.rows("base").get("a.bin");
		expect(row).toMatchObject({ sha256: sha(bytes), lSize: 23 });
		expect(w.server.blob(row?.fileId ?? null)).toEqual(bytes);
		expect(w.violations()).toEqual([]);
	});

	it("parts larger than IO_CHUNK are read in IO_CHUNK ranges", { timeout: 30_000 }, async () => {
		const w = await world();
		w.remote.partSize = IO_CHUNK + 16;
		w.server.opts.minPartSize = IO_CHUNK;
		const bytes = new Uint8Array(IO_CHUNK + 32).fill(7, 100);
		w.vault.seed("a.bin", bytes);
		const ranges = vi.spyOn(w.vault, "readRange");
		expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(bytes) })).toBe("done");
		expect(ranges.mock.calls.map(([, o, l]) => [o, l])).toEqual([
			[0, IO_CHUNK],
			[IO_CHUNK, 16],
			[IO_CHUNK + 16, 16],
		]);
		expect(w.server.blob(w.rows("base").get("a.bin")?.fileId ?? null)).toEqual(bytes);
	});

	it("upload of a file that is not the expected version: the seal aborts, nothing registered", async () => {
		const w = await world();
		w.vault.seed("a.bin", bin(23));
		expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(bin(23, 5)) })).toBe("aborted");
		expect(w.remoteFiles().size).toBe(0);
		expect(w.journal()).toEqual([]);
	});

	it("upload edited mid-stream: nothing registered, A", async () => {
		const w = await world();
		const bytes = bin(23);
		w.vault.seed("a.bin", bytes);
		w.when(
			/:uploadNew:part$/,
			() => {
				w.vault.userWrite("a.bin", bin(23, 3));
			},
			3,
		);
		expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(bytes) })).toBe("aborted");
		expect(w.remoteFiles().size).toBe(0);
		expect(w.journal()).toEqual([]);
		expect(w.violations()).toEqual([]);
	});

	it("upload of a file that shrinks mid-stream: a short read aborts, nothing registered, A", async () => {
		const w = await world();
		const bytes = bin(23);
		w.vault.seed("a.bin", bytes);
		w.when(
			/:uploadNew:part$/,
			() => {
				w.vault.userWrite("a.bin", bin(5, 3));
			},
			1,
		);
		expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(bytes) })).toBe("aborted");
		expect(w.remoteFiles().size).toBe(0);
		expect(w.journal()).toEqual([]);
		expect(w.violations()).toEqual([]);
	});

	it("new version: the temporary is streamed, then claimed", async () => {
		const w = await world();
		const { meta } = w.synced("a.bin", bin(20, 1));
		const next = bin(26, 2);
		w.vault.seed("a.bin", next);
		const uploads = spyUploads(w);
		const op: PlanOp = { kind: "new-version", path: "a.bin", predecessorUuid: meta.uuid, expectedSha: sha(next) };
		expect(await w.run(op)).toBe("done");
		expect(uploads().some((u) => u instanceof Uint8Array)).toBe(false);
		expect(w.rows("base").get("a.bin")?.sha256).toBe(sha(next));
		expect([...w.archive().keys()]).toHaveLength(1);
		expect(w.violations()).toEqual([]);
	});

	it("new version edited mid-stream: no temporary on the server, A (not left started)", async () => {
		const w = await world();
		const { meta } = w.synced("a.bin", bin(20, 1));
		const next = bin(26, 2);
		w.vault.seed("a.bin", next);
		w.when(
			/:uploadNew:part$/,
			() => {
				w.vault.userWrite("a.bin", bin(26, 4));
			},
			2,
		);
		const op: PlanOp = { kind: "new-version", path: "a.bin", predecessorUuid: meta.uuid, expectedSha: sha(next) };
		expect(await w.run(op)).toBe("aborted");
		expect(w.journal()).toEqual([]);
		expect([...w.remoteTree().keys()].filter((p) => p.includes(".obsidx-tmp"))).toEqual([]);
		expect(w.remoteFiles().get("a.bin")).toBeDefined();
		expect(w.violations()).toEqual([]);
	});

	it("conflict copy of a large file: hashed in ranges, uploaded from a source", async () => {
		const w = await world();
		const { meta } = w.synced("a.bin", bin(20, 1));
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const theirs = w.remoteFile("a.bin", bin(21, 2));
		const ours = bin(22, 3);
		w.vault.seed("a.bin", ours);
		const uploads = spyUploads(w);
		const reads = wholeReads(w);
		const op: PlanOp = {
			kind: "conflict",
			path: "a.bin",
			conflictPath: "a (conflict).bin",
			theirsUuid: theirs.uuid,
			oursSha: sha(ours),
		};
		expect(await w.run(op)).toBe("done");
		expect(uploads().some((u) => u instanceof Uint8Array)).toBe(false);
		expect(reads()).toEqual([]);
		expect([...w.remoteFiles().values()]).toHaveLength(2);
		expect(w.violations()).toEqual([]);
	});
});

describe("chunked local checks", () => {
	it("local trash hashes a large file in ranges", async () => {
		const w = await world();
		const bytes = bin(23);
		w.synced("a.bin", bytes);
		const reads = wholeReads(w);
		const op: PlanOp = { kind: "local-trash", path: "a.bin", expectedSha: sha(bytes), cause: "delete" };
		expect(await w.run(op)).toBe("done");
		expect(w.vault.files().has("a.bin")).toBe(false);
		expect(reads()).toEqual([]);
		expect(w.violations()).toEqual([]);
	});

	it("local trash of a changed large file aborts", async () => {
		const w = await world();
		w.synced("a.bin", bin(23));
		w.vault.seed("a.bin", bin(23, 4));
		const op: PlanOp = { kind: "local-trash", path: "a.bin", expectedSha: sha(bin(23)), cause: "delete" };
		expect(await w.run(op)).toBe("aborted");
		expect(w.vault.files().has("a.bin")).toBe(true);
	});

	it("local trash of a file that grows while it is hashed in ranges aborts (never the hash of a prefix)", async () => {
		const w = await world();
		const bytes = bin(23);
		w.synced("a.bin", bytes);
		w.when(/:fs:readRange$/, () => {
			w.vault.userWrite("a.bin", Uint8Array.from([...bytes, 1, 2, 3]));
		});
		const op: PlanOp = { kind: "local-trash", path: "a.bin", expectedSha: sha(bytes), cause: "delete" };
		expect(await w.run(op)).toBe("aborted");
		expect(w.vault.files().get("a.bin")).toBe(sha(Uint8Array.from([...bytes, 1, 2, 3])));
	});

	it("a set-aside file that grows while it is hashed is kept as a conflict copy, not removed", async () => {
		const w = await world();
		const old = bin(20, 1);
		const { meta } = w.synced("a.bin", old);
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const next = bin(31, 2);
		const t = w.remoteFile("a.bin", next);
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: t.uuid, expectedSha: sha(old) };
		const row = await w.plan(op);
		const displaced = displacedPath(row.opId, "a.bin");
		const grown = Uint8Array.from([...old, 9, 9]);
		let grew = false;
		// Another program still writing through its handle on the renamed file.
		for (let nth = 1; nth <= 20; nth++) {
			w.when(
				/:fs:readRange$/,
				() => {
					if (grew || !w.vault.files().has(displaced)) return;
					grew = true;
					w.vault.userWrite(displaced, grown);
				},
				nth,
			);
		}
		expect(await execute(row, await w.ctx())).toBe("done");
		expect(grew).toBe(true);
		expect(w.vault.files().get("a.bin")).toBe(sha(next));
		expect(w.vault.files().has(displaced)).toBe(false);
		expect([...w.vault.files().values()]).toContain(sha(grown));
		expect(w.violations()).toEqual([]);
	});

	it("the set-aside file of a large binary is named as for small ones", () => {
		expect(displacedPath("abcdefghijkl", "a.bin")).toBe(".obsidx/displaced/abcdefghijkl-a.bin");
		expect(partialPath("abcdefghijkl")).toBe(".obsidx/partial/abcdefghijkl");
	});
});

describe("upload cap enforced where the upload runs (§7): a file that grew past it since the plan", () => {
	/** Uploads at most 30 bytes (the 20 MB mobile cap, scaled down); streams above 8 unless `chunked` is false. */
	async function capped(chunked = true): Promise<World> {
		const w = new World({ device: { ...(chunked ? { chunkAbove: 8 } : {}), maxUploadSize: 30 } });
		w.remote.chunkSize = 5;
		await flush();
		return w;
	}

	/** Every local read from now on: whole reads and the lengths of range reads. */
	function localReads(w: World): () => { whole: string[]; ranges: number[] } {
		const whole = wholeReads(w);
		const ranges = vi.spyOn(w.vault, "readRange");
		return () => ({ whole: whole(), ranges: ranges.mock.calls.map(([, , l]) => l) });
	}

	for (const chunked of [true, false]) {
		const profile = chunked ? "chunked" : "whole-file";
		it(`upload (${profile}): aborts before reading it, nothing sent or registered`, async () => {
			const w = await capped(chunked);
			const planned = bin(20);
			w.vault.seed("a.bin", bin(60, 2));
			const uploads = spyUploads(w);
			const reads = localReads(w);
			expect(await w.run({ kind: "upload", path: "a.bin", expectedSha: sha(planned) })).toBe("aborted");
			expect(uploads()).toEqual([]);
			expect(reads()).toEqual({ whole: [], ranges: [] });
			expect(w.remoteFiles().size).toBe(0);
			expect(w.journal()).toEqual([]);
			expect(w.violations()).toEqual([]);
		});
	}

	it("new version: aborts before reading it, no temporary, the remote version kept", async () => {
		const w = await capped();
		const { meta } = w.synced("a.bin", bin(20, 1));
		w.vault.seed("a.bin", bin(60, 2));
		const uploads = spyUploads(w);
		const reads = localReads(w);
		const op: PlanOp = {
			kind: "new-version",
			path: "a.bin",
			predecessorUuid: meta.uuid,
			expectedSha: sha(bin(26)),
		};
		expect(await w.run(op)).toBe("aborted");
		expect(uploads()).toEqual([]);
		expect(reads().whole).toEqual([]);
		expect(reads().ranges.every((l) => l <= IO_CHUNK)).toBe(true);
		expect([...w.remoteTree().keys()].filter((p) => p.includes(".obsidx-tmp"))).toEqual([]);
		expect(w.remoteFiles().get("a.bin")).toBeDefined();
		expect(w.rows("base").get("a.bin")?.uuid).toBe(meta.uuid);
		expect(w.journal()).toEqual([]);
		expect(w.violations()).toEqual([]);
	});

	it("N,N compare that turns into a conflict: aborted before the rename, no conflict copy sent", async () => {
		const w = await capped();
		const meta = w.remoteFile("a.bin", bin(20, 1));
		const grown = bin(60, 2);
		w.vault.seed("a.bin", grown);
		const uploads = spyUploads(w);
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null, compareOnly: true };
		expect(await w.run(op)).toBe("aborted");
		expect(uploads()).toEqual([]);
		expect(files(w)).toEqual(["a.bin"]);
		expect(w.vault.files().get("a.bin")).toBe(sha(grown));
		expect([...w.remoteFiles().keys()]).toEqual(["a.bin"]);
		expect(w.journal()).toEqual([]);
		expect(w.violations()).toEqual([]);
	});

	it("conflict copy that grew after the rename (recovery): A, kept locally, never read or sent", async () => {
		const w = await capped();
		const { meta } = w.synced("a.bin", bin(20, 1));
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const theirs = w.remoteFile("a.bin", bin(21, 2));
		const ours = bin(22, 3);
		w.vault.seed("a.bin", ours);
		const c = "a (conflict).bin";
		const op: PlanOp = {
			kind: "conflict",
			path: "a.bin",
			conflictPath: c,
			theirsUuid: theirs.uuid,
			oursSha: sha(ours),
		};
		await w.runAndCrash(op, { label: /:host:rename$/, after: true });
		const grown = bin(60, 4);
		w.vault.userWrite(c, grown);
		const uploads = spyUploads(w);
		const reads = localReads(w);
		await w.recover();
		expect(uploads()).toEqual([]);
		expect(reads()).toEqual({ whole: [], ranges: [] });
		expect(w.vault.files().get(c)).toBe(sha(grown));
		expect([...w.remoteFiles().keys()]).toEqual(["a.bin"]);
		expect(w.journal()).toEqual([]);
	});
});

describe("read cap enforced where a local file is read (§7, mobile OOM): never read whole above it", () => {
	/**
	 * A whole-file mobile profile scaled down: reads and moves at most 30 bytes, no streaming path. The
	 * bridge guard fails any payload above 30 bytes, as the Android bridge would.
	 */
	async function wholeFile(): Promise<World> {
		const w = new World({ device: { mobile: true, maxUploadSize: 30, maxDownloadSize: 30, maxNoteSize: 30 } });
		w.vault.bridge = new BridgeGuard("A", { wholeCap: 30, chunk: 5 });
		await flush();
		return w;
	}

	it("N,N compare of a file that grew past the cap since the plan: aborted, never read", async () => {
		const w = await wholeFile();
		const meta = w.remoteFile("a.bin", bin(20, 1));
		const grown = bin(60, 2);
		w.vault.seed("a.bin", grown);
		const reads = wholeReads(w);
		const op: PlanOp = { kind: "download", path: "a.bin", uuid: meta.uuid, expectedSha: null, compareOnly: true };
		expect(await w.run(op)).toBe("aborted");
		expect(reads()).toEqual([]);
		expect(w.vault.bridge?.violations).toEqual([]);
		expect(w.vault.files().get("a.bin")).toBe(sha(grown));
		expect(w.rows("base").has("a.bin")).toBe(false);
		expect(w.journal()).toEqual([]);
		expect(w.violations()).toEqual([]);
	});

	it("download over a local version that grew past the cap: aborted, never read, nothing written", async () => {
		const w = await wholeFile();
		const old = bin(20, 1);
		const { meta } = w.synced("a.bin", old);
		w.server.admin.move(meta.uuid, w.server.accountRoot, `${meta.uuid}-a.bin`);
		const t = w.remoteFile("a.bin", bin(21, 3));
		const grown = bin(60, 2);
		w.vault.userWrite("a.bin", grown);
		const reads = wholeReads(w);
		expect(await w.run({ kind: "download", path: "a.bin", uuid: t.uuid, expectedSha: sha(old) })).toBe("aborted");
		expect(reads()).toEqual([]);
		expect(w.vault.bridge?.violations).toEqual([]);
		expect(w.vault.files().get("a.bin")).toBe(sha(grown));
		expect(w.journal()).toEqual([]);
	});

	it("local trash of a file that grew past the cap: aborted, never read, kept", async () => {
		const w = await wholeFile();
		const bytes = bin(20);
		w.synced("a.bin", bytes);
		w.vault.userWrite("a.bin", bin(60, 2));
		const reads = wholeReads(w);
		const op: PlanOp = { kind: "local-trash", path: "a.bin", expectedSha: sha(bytes), cause: "delete" };
		expect(await w.run(op)).toBe("aborted");
		expect(reads()).toEqual([]);
		expect(w.vault.bridge?.violations).toEqual([]);
		expect(w.vault.files().has("a.bin")).toBe(true);
	});

	it("lost race on a note that grew past the cap: the temporary keeps its bytes under a conflict name, the note is not read", async () => {
		const w = await wholeFile();
		const { meta } = w.synced("a.md", "v1");
		w.vault.seed("a.md", "v2");
		w.remoteNewVersion("a.md", meta, "theirs");
		const big = "x".repeat(60);
		w.when(/:getFile$/, () => {
			w.vault.userWrite("a.md", enc(big));
		});
		const op = { kind: "new-version", path: "a.md", predecessorUuid: meta.uuid, expectedSha: sha("v2") } as const;
		expect(await w.run(op)).toBe("aborted");
		expect([...w.remoteFiles().values()].sort()).toEqual(["theirs", "v2"]);
		expect(w.vault.bridge?.violations).toEqual([]);
		expect(w.vault.text("a.md")).toBe(big);
		expect(w.violations()).toEqual([]);
	});

	it("hashLocal refuses a whole read above the cap (OpAborted), before reading", async () => {
		const w = await wholeFile();
		w.vault.seed("a.bin", bin(60));
		const reads = wholeReads(w);
		await expect(hashLocal(w.vault, w.device, "a.bin", 60)).rejects.toBeInstanceOf(OpAborted);
		expect(reads()).toEqual([]);
	});
});

describe("§11 lag: a streamed upload into a folder created moments ago", () => {
	/** A world on a replica 1.5 s behind (a new folder answers 404 at first), and the waits of the op. */
	async function lagging(multipart: boolean): Promise<{ w: World; waits: () => number[] }> {
		const w = await world(multipart);
		await w.advance(5000);
		vi.spyOn(w.server, "viewTime").mockImplementation(() => w.sched.now - 1500);
		const sleep = vi.spyOn(w.clock, "sleep");
		return { w, waits: () => sleep.mock.calls.map(([ms]) => ms) };
	}
	const uploadCalls = (w: World) => w.remote.callLog.filter((c) => c.startsWith("uploadNew"));

	it("multipart: only the file entry is sent again, with the same fileId; parts sent and the source read once", async () => {
		const { w, waits } = await lagging(true);
		const bytes = bin(23);
		w.vault.seed("new/a.bin", bytes, w.clock.now() - 10_000);
		const ranges = vi.spyOn(w.vault, "readRange");
		const entries = vi.spyOn(w.server, "createEntry");
		const op: PlanOp = { kind: "upload", path: "new/a.bin", expectedSha: sha(bytes) };
		expect(await withTime(w, w.run(op))).toBe("done");
		expect(waits()).toEqual([500, 1000]);
		expect(uploadCalls(w)).toEqual([
			"uploadNew:start",
			...Array<string>(5).fill("uploadNew:part"),
			"uploadNew:finish",
			"uploadNew",
			"uploadNew",
			"uploadNew",
		]);
		expect(ranges).toHaveBeenCalledTimes(5);
		expect(new Set(entries.mock.calls.map((c) => c[3])).size).toBe(1);
		expect(w.server.openUploads()).toBe(0);
		expect(w.server.blob(w.rows("base").get("new/a.bin")?.fileId ?? null)).toEqual(bytes);
		expect(w.violations()).toEqual([]);
	});

	it("single part: the source is read once, only the last call is sent again", { timeout: 30_000 }, async () => {
		const { w, waits } = await lagging(false);
		const bytes = new Uint8Array(IO_CHUNK + 5).fill(3, 10);
		w.vault.seed("new/a.bin", bytes, w.clock.now() - 10_000);
		const ranges = vi.spyOn(w.vault, "readRange");
		const op: PlanOp = { kind: "upload", path: "new/a.bin", expectedSha: sha(bytes) };
		expect(await withTime(w, w.run(op))).toBe("done");
		expect(waits()).toEqual([500, 1000]);
		expect(uploadCalls(w)).toEqual(["uploadNew", "uploadNew", "uploadNew"]);
		expect(ranges).toHaveBeenCalledTimes(2);
		expect(w.server.blob(w.rows("base").get("new/a.bin")?.fileId ?? null)).toEqual(bytes);
		expect(w.violations()).toEqual([]);
	});

	it("a 404 on the bytes themselves, or on a folder not created this cycle, keeps its meaning: no wait", async () => {
		const { w, waits } = await lagging(true);
		const bytes = bin(23);
		w.vault.seed("new/a.bin", bytes, w.clock.now() - 10_000);
		vi.spyOn(w.server, "finishUpload").mockImplementationOnce(() => {
			throw new InternxtHttpError("finish upload", 404, "NoSuchUpload", undefined);
		});
		const op: PlanOp = { kind: "upload", path: "new/a.bin", expectedSha: sha(bytes) };
		expect(await withTime(w, w.run(op))).toBe("aborted");
		expect(uploadCalls(w).filter((c) => c === "uploadNew")).toEqual([]);
		// A folder known before the cycle, deleted for good meanwhile (V4): the entry's 404 aborts at once.
		const old = w.folder("old");
		w.server.admin.trash([{ uuid: old, type: "folder" }]);
		w.server.admin.deletePermanently({ uuid: old, type: "folder" });
		w.vault.seed("old/b.bin", bytes, w.clock.now() - 10_000);
		const entry = vi.spyOn(w.server, "createEntry");
		expect(await withTime(w, w.run({ kind: "upload", path: "old/b.bin", expectedSha: sha(bytes) }))).toBe(
			"aborted",
		);
		expect(entry).toHaveBeenCalledTimes(1);
		expect(waits()).toEqual([]);
	});
});
