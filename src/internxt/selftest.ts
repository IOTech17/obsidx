/**
 * End-to-end POC steps against the real Internxt account, shared by
 * scripts/poc.ts (Node) and the plugin's self-test command. Expects a
 * logged-in client. Reports only names, sizes, uuids and timings — never
 * session secrets.
 *
 * Everything is created under a fresh "obsidx-poc-<timestamp>" folder in the
 * root, which is moved to the trash at the end (even after a failure).
 */

import type { InternxtClient } from "./client";
import { InternxtHttpError } from "./http";
import { joinNameExt } from "./names";
import type { FileMeta } from "./types";

interface StepResult {
	step: string;
	ok: boolean;
	detail: string;
}

/** Called once per step, in order. */
export type StepReporter = (r: StepResult) => void;

/** Whole seconds: the backend may not keep milliseconds. */
const TEST_MTIME = new Date("2024-01-02T03:04:05.000Z");
const REPLACED_MTIME = new Date("2024-02-03T04:05:06.000Z");

function content(label: string, size: number): Uint8Array {
	const line = `obsidx POC ${label} — ${new Date().toISOString()}\n`;
	const text = line.repeat(Math.ceil(size / line.length));
	return new TextEncoder().encode(text).slice(0, size);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameTime(iso: string, expected: Date): boolean {
	return Date.parse(iso) === expected.getTime();
}

/**
 * Reads straight after a write can hit a lagging replica (seen in the first
 * real runs), so reads are retried until `ok` holds. Returns the value and
 * how long consistency took, which the sync engine design needs to know.
 */
async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<[T, number]> {
	const t0 = Date.now();
	let last: T | undefined;
	for (const delay of [0, 500, 1000, 2000, 4000, 8000, 16000]) {
		await new Promise((r) => setTimeout(r, delay));
		last = await read();
		if (ok(last)) return [last, Date.now() - t0];
	}
	throw new Error(`${what} (still wrong after ${Date.now() - t0} ms)`);
}

/**
 * A rename, move or replace of an item created moments ago can answer 404 from a lagging replica. DriveApi
 * no longer retries those (the item may have changed elsewhere meanwhile); these items are this test's own,
 * in its scratch folder, so a 404 is retried here.
 */
async function lagged<T>(write: () => Promise<T>): Promise<T> {
	for (const delay of [500, 1000, 2000, 4000]) {
		try {
			return await write();
		} catch (e) {
			if (!(e instanceof InternxtHttpError) || e.status !== 404) throw e;
			await new Promise((r) => setTimeout(r, delay));
		}
	}
	return write();
}

/** Runs every step; returns true when all passed. */
export async function runSelfTest(client: InternxtClient, report: StepReporter): Promise<boolean> {
	let allOk = true;
	/** Runs one step; a thrown error marks it FAIL and returns undefined. */
	const step = async <T>(name: string, fn: () => Promise<[T, string]>): Promise<T | undefined> => {
		try {
			const [value, detail] = await fn();
			report({ step: name, ok: true, detail });
			return value;
		} catch (e) {
			allOk = false;
			report({ step: name, ok: false, detail: e instanceof Error ? e.message : String(e) });
			return undefined;
		}
	};
	const check = (cond: boolean, msg: string): void => {
		if (!cond) throw new Error(msg);
	};

	// Backdated a little so server/client clock skew can't hide our changes.
	const since = new Date(Date.now() - 60_000).toISOString();
	const root = client.requireSession().rootFolderUuid;

	await step("list root", async () => {
		const { files, folders } = await client.list(root);
		return [null, `${folders.length} folders, ${files.length} files`];
	});

	const folder = await step("create folder", async () => {
		const f = await client.createFolder(root, `obsidx-poc-${Date.now()}`);
		return [f, `${f.plainName} (${f.uuid})`];
	});
	if (!folder) return false;

	try {
		const original = content("original", 1024);
		const file = await step("upload 1 KiB file", async () => {
			const f = await client.uploadNew(folder.uuid, "poc.md", original, TEST_MTIME);
			check(f.size === original.length, `size ${f.size}, expected ${original.length}`);
			return [f, `${joinNameExt(f.plainName, f.type)} (${f.uuid})`];
		});

		if (file) {
			await step("list and check size/mtime", async () => {
				const [{ files }, ms] = await eventually(
					() => client.list(folder.uuid),
					(r) => r.files.some((f) => f.uuid === file.uuid),
					"uploaded file not listed",
				);
				const listed = files.find((f) => f.uuid === file.uuid);
				if (!listed) throw new Error("uploaded file not listed");
				check(listed.size === original.length, `listed size ${listed.size}`);
				check(sameTime(listed.modificationTime, TEST_MTIME), `listed mtime ${listed.modificationTime}`);
				return [null, `size ${listed.size}, mtime ${listed.modificationTime}, visible after ${ms} ms`];
			});

			await step("download and compare", async () => {
				const bytes = await client.download(file);
				check(sameBytes(bytes, original), `downloaded ${bytes.length} bytes differ from uploaded`);
				return [null, `${bytes.length} bytes match`];
			});

			const replaced = await step("replace content", async () => {
				const next = content("replaced", 700);
				const meta = await lagged(() => client.replace(file.uuid, next, REPLACED_MTIME));
				check(meta.uuid === file.uuid, "uuid changed on replace");
				const [current, ms] = await eventually(
					() => client.getFile(file.uuid),
					(f) => f.size === next.length,
					`size after replace never became ${next.length} (replace response said ${meta.size})`,
				);
				const bytes = await client.download(current);
				check(sameBytes(bytes, next), "downloaded content is not the replacement");
				return [
					current,
					`${current.size} bytes, uuid kept, mtime ${current.modificationTime}, visible after ${ms} ms`,
				];
			});

			await step("rename file", async () => {
				await lagged(() => client.renameFile(file.uuid, "poc-renamed.txt"));
				const [meta, ms] = await eventually(
					() => client.getFile(file.uuid),
					(m) => joinNameExt(m.plainName, m.type) === "poc-renamed.txt",
					"name never became poc-renamed.txt",
				);
				return [null, `${joinNameExt(meta.plainName, meta.type)}, visible after ${ms} ms`];
			});

			await step("move into subfolder", async () => {
				const sub = await client.createFolder(folder.uuid, "sub");
				await lagged(() => client.moveFile(file.uuid, sub.uuid));
				const [, ms] = await eventually(
					() => client.list(sub.uuid),
					(r) => r.files.some((f) => f.uuid === file.uuid),
					"file not listed in subfolder",
				);
				return [null, `now in ${sub.uuid}, visible after ${ms} ms`];
			});

			await step("delta since start", async () => {
				const [{ files, folders }, ms] = await eventually(
					() => client.delta(since),
					(d) => d.files.some((f) => f.uuid === file.uuid) && d.folders.some((f) => f.uuid === folder.uuid),
					"test file or folder missing from delta",
				);
				const matches = files.filter((f: FileMeta) => f.uuid === file.uuid);
				const seen = matches[matches.length - 1];
				if (!seen) throw new Error("test file missing from delta");
				const expectedSize = replaced?.size ?? seen.size;
				check(seen.size === expectedSize, `delta size ${seen.size}`);
				return [null, `${files.length} files, ${folders.length} folders changed, visible after ${ms} ms`];
			});
		}
	} finally {
		await step("trash test folder", async () => {
			await client.trash([{ uuid: folder.uuid, type: "folder" }]);
			// A 200 alone proved nothing in the first real run: check the root listing.
			const [, ms] = await eventually(
				() => client.list(root),
				(r) => !r.folders.some((f) => f.uuid === folder.uuid && f.status === "EXISTS"),
				`${folder.plainName} still listed in root after trash`,
			);
			return [null, `${folder.plainName} gone from root after ${ms} ms`];
		});
	}
	return allOk;
}
