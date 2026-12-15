/**
 * Previous versions (§2 "Versions précédentes"): matching archived versions to a vault path (local index of
 * retirements, else "probable" by name), this device's preview and restore limits (§7), and the pure logic of
 * the modal (rows, copy name, host).
 */

import { afterEach, describe, expect, it } from "vitest";

import type { FileMeta } from "../src/internxt/types";
import { initI18n } from "../src/plugin/i18n";
import { formatDate, formatSize, versionCopyPath, versionRows, versionsHost } from "../src/plugin/versions";
import type { DeviceProfile, FolderRow, KvStore, KvTx, RemoteRow, RetirementRow, StoreName } from "../src/sync/types";
import {
	type ArchivedVersion,
	findVersions,
	listVersions,
	previewable,
	previewText,
	restorable,
	type VersionRows,
} from "../src/sync/versions";

const MiB = 1024 * 1024;
const ROOT = "root";
const OBSIDX = "obsidx";
const ARCHIVE = "archive";
const DOCS = "docs";

const desktop: DeviceProfile = {
	platform: "linux",
	caseSensitive: true,
	mobile: false,
	maxUploadSize: 1024 * MiB,
	maxDownloadSize: 1024 * MiB,
	chunkAbove: 8 * MiB,
	name: "Desktop",
};

const phone: DeviceProfile = {
	platform: "android",
	caseSensitive: true,
	mobile: true,
	maxUploadSize: 1024 * MiB,
	maxDownloadSize: 1024 * MiB,
	maxSinglePartUpload: 20_000_000,
	chunkAbove: 8 * MiB,
	maxNoteSize: 20 * MiB,
	name: "Phone",
};

function folder(parentUuid: string | null, name: string): FolderRow {
	return { parentUuid, name, status: "EXISTS", updatedAt: "2026-09-01T00:00:00.000Z", unconfirmed: false };
}

let seq = 0;

/** A file row; `name` with extension, in folder `folderUuid`. */
function file(uuid: string, name: string, opts: Partial<FileMeta> = {}): RemoteRow {
	const dot = name.lastIndexOf(".");
	const meta: FileMeta = {
		uuid,
		fileId: `f${String(seq++)}`,
		plainName: dot > 0 ? name.slice(0, dot) : name,
		type: dot > 0 ? name.slice(dot + 1) : "",
		size: 10,
		bucket: "b",
		folderUuid: ARCHIVE,
		creationTime: "2026-09-01T00:00:00.000Z",
		modificationTime: "2026-09-01T00:00:00.000Z",
		updatedAt: "2026-09-02T00:00:00.000Z",
		status: "EXISTS",
		...opts,
	};
	return { meta, firstSeenAt: 0, observations: 2, unconfirmed: false };
}

/** Archive name of a version of `original` (§1). */
function archived(original: string, reason: "e" | "d", uuid: string): string {
	const dot = original.lastIndexOf(".");
	const stem = dot > 0 ? original.slice(0, dot) : original;
	const ext = dot > 0 ? original.slice(dot) : "";
	return `${stem}~${reason}~0123456789abcdef~${uuid.slice(0, 8).padEnd(8, "0")}~abcdef01${ext}`;
}

function rows(files: RemoteRow[], retirements: Record<string, RetirementRow> = {}, caseSensitive = true): VersionRows {
	return {
		remote: new Map(files.map((f) => [f.meta.uuid, f])),
		folders: new Map([
			[ROOT, folder(null, "vault")],
			[OBSIDX, folder(ROOT, ".obsidx")],
			[ARCHIVE, folder(OBSIDX, "archive")],
			[DOCS, folder(ROOT, "docs")],
		]),
		retirements: new Map(Object.entries(retirements)),
		meta: { rootUuid: ROOT, obsidxUuid: OBSIDX, caseSensitive },
	};
}

const at = (iso: string): number => Date.parse(iso);

describe("findVersions", () => {
	it("ties a version this device archived to its path; another device's by name, as probable", () => {
		const r = rows(
			[
				file("e1", archived("a.md", "e", "e1"), { modificationTime: "2026-09-03T00:00:00.000Z", size: 5 }),
				file("p1", archived("a.md", "d", "p1"), { modificationTime: "2026-09-02T00:00:00.000Z" }),
			],
			{ e1: { path: "docs/a.md", at: at("2026-09-04T10:00:00.000Z"), reason: "e", device: "Desktop" } },
		);
		expect(findVersions(r, "docs/a.md")).toEqual([
			{
				uuid: "e1",
				size: 5,
				modified: "2026-09-03T00:00:00.000Z",
				archivedAt: at("2026-09-04T10:00:00.000Z"),
				reason: "e",
				match: "exact",
				device: "Desktop",
			},
			{
				uuid: "p1",
				size: 10,
				modified: "2026-09-02T00:00:00.000Z",
				archivedAt: at("2026-09-02T00:00:00.000Z"),
				reason: "d",
				match: "probable",
			},
		]);
	});

	it("never shows a namesake this device archived from another path, nor other names or live files", () => {
		const r = rows(
			[
				file("x1", archived("a.md", "e", "x1")),
				file("b1", archived("b.md", "e", "b1")),
				file("live", "a.md", { folderUuid: DOCS }),
				file("trashed", archived("a.md", "e", "trashed"), { status: "TRASHED" }),
				file("other", "a.md", { folderUuid: OBSIDX }),
				file("tmp", archived("a.md", "e", "tmp"), { folderUuid: "elsewhere" }),
			],
			{ x1: { path: "other/a.md", at: 1, reason: "e", device: "Desktop" } },
		);
		expect(findVersions(r, "docs/a.md")).toEqual([]);
		expect(findVersions(r, "other/a.md").map((v) => v.uuid)).toEqual(["x1"]);
		expect(findVersions(r, "b.md").map((v) => [v.uuid, v.match])).toEqual([["b1", "probable"]]);
	});

	it("matches paths and names by case only on a case-insensitive vault", () => {
		const files = [file("e1", archived("A.md", "e", "e1")), file("p1", archived("a.MD", "e", "p1"))];
		const index = {
			e1: {
				path: "Docs/A.md",
				at: Date.parse("2026-09-03T00:00:00.000Z"),
				reason: "e" as const,
				device: "Desktop",
			},
		};
		expect(findVersions(rows(files, index, false), "docs/a.md").map((v) => v.uuid)).toEqual(["e1", "p1"]);
		expect(findVersions(rows(files, index, true), "docs/a.md")).toEqual([]);
		expect(findVersions(rows(files, index, true), "Docs/A.md").map((v) => v.uuid)).toEqual(["e1"]);
	});

	it("sorts newest content first, then latest archived, then exact before probable", () => {
		const same = "2026-09-05T00:00:00.000Z";
		const r = rows(
			[
				file("old", archived("a.md", "e", "old"), { modificationTime: "2026-09-01T00:00:00.000Z" }),
				file("prob", archived("a.md", "e", "prob"), { modificationTime: same, updatedAt: same }),
				file("ex", archived("a.md", "e", "ex"), { modificationTime: same }),
				file("late", archived("a.md", "e", "late"), {
					modificationTime: same,
					updatedAt: "2026-09-09T00:00:00.000Z",
				}),
			],
			{ ex: { path: "a.md", at: at(same), reason: "e", device: "Desktop" } },
		);
		expect(findVersions(r, "a.md").map((v) => v.uuid)).toEqual(["late", "ex", "prob", "old"]);
	});

	it("an unreadable server date counts as archived at 0", () => {
		const r = rows([file("p1", archived("a.md", "e", "p1"), { updatedAt: "garbage" })]);
		expect(findVersions(r, "a.md")[0]?.archivedAt).toBe(0);
	});

	it("a missing content date falls back to updatedAt, then to the archive time: never NaN shown or named", () => {
		initI18n("en");
		const r = rows(
			[
				file("noMod", archived("a.md", "e", "noMod"), { modificationTime: "" }),
				file("none", archived("a.md", "e", "none"), { modificationTime: "", updatedAt: "" }),
				file("dated", archived("a.md", "e", "dated"), { modificationTime: "2026-09-03T00:00:00.000Z" }),
			],
			{ none: { path: "a.md", at: at("2026-08-01T00:00:00.000Z"), reason: "e", device: "Desktop" } },
		);
		const vs = findVersions(r, "a.md");
		expect(vs.map((v) => [v.uuid, v.modified])).toEqual([
			["dated", "2026-09-03T00:00:00.000Z"],
			["noMod", "2026-09-02T00:00:00.000Z"],
			["none", "2026-08-01T00:00:00.000Z"],
		]);
		for (const row of versionRows(desktop, "a.md", vs)) expect(row.title).not.toContain("NaN");
		for (const v of vs) expect(versionCopyPath("a.md", v.modified, () => false)).not.toContain("NaN");
	});
});

/** Map-backed read-only database. */
function kvOf(data: Partial<Record<StoreName, Map<string, unknown>>>): KvStore {
	const tx: KvTx = {
		get: (store, key) => Promise.resolve(data[store]?.get(key) as never),
		getAll: (store) => Promise.resolve([...(data[store] ?? new Map<string, unknown>())] as never),
		put: () => Promise.reject(new Error("read only")),
		delete: () => Promise.reject(new Error("read only")),
	};
	return { read: (fn) => fn(tx), transact: (fn) => fn(tx) };
}

describe("listVersions", () => {
	it("reads the stores in one transaction; nothing before the vault is linked", async () => {
		const r = rows([file("p1", archived("a.md", "e", "p1"))]);
		const linked = kvOf({
			remote: r.remote as Map<string, unknown>,
			folders: r.folders as Map<string, unknown>,
			retirements: new Map(),
			meta: new Map([["meta", r.meta]]),
		});
		expect((await listVersions(linked, "a.md")).map((v) => v.uuid)).toEqual(["p1"]);
		expect(await listVersions(kvOf({ remote: r.remote as Map<string, unknown> }), "a.md")).toEqual([]);
	});
});

describe("preview and restore limits (§7)", () => {
	it("previews notes only, within the note and download caps of this device", () => {
		expect(previewable(desktop, "a.md", { size: 50 * MiB })).toBe(true);
		expect(previewable(desktop, "a.pdf", { size: 10 })).toBe(false);
		expect(previewable(phone, "a.md", { size: 20 * MiB })).toBe(true);
		expect(previewable(phone, "a.md", { size: 20 * MiB + 1 })).toBe(false);
	});

	it("restores what this device can both download and send back", () => {
		expect(restorable(desktop, "v.mp4", { size: 150 * MiB })).toBe(true);
		expect(restorable(desktop, "v.mp4", { size: 1024 * MiB + 1 })).toBe(false);
		expect(restorable(phone, "a.md", { size: 20 * MiB + 1 })).toBe(false);
		expect(restorable(phone, "p.jpg", { size: 19_000_000 })).toBe(true);
		// The phone gap: too large for one body, too small for a multipart upload.
		expect(restorable(phone, "p.jpg", { size: 50 * MiB })).toBe(false);
		expect(restorable(phone, "v.mp4", { size: 150 * MiB })).toBe(true);
	});

	it("previewText reads the current size first and never downloads a version over the cap", async () => {
		const downloads: string[] = [];
		const remote = (size: number) => ({
			getFile: (uuid: string) => Promise.resolve(file(uuid, archived("a.md", "e", uuid), { size }).meta),
			download: (meta: FileMeta) => {
				downloads.push(meta.uuid);
				return Promise.resolve(new TextEncoder().encode("# été\n"));
			},
		});
		expect(await previewText(remote(6), phone, "a.md", "ok")).toBe("# été\n");
		expect(await previewText(remote(20 * MiB + 1), phone, "a.md", "big")).toBeNull();
		expect(await previewText(remote(6), phone, "a.png", "bin")).toBeNull();
		expect(downloads).toEqual(["ok"]);
	});
});

describe("versions modal logic", () => {
	afterEach(() => {
		initI18n("en");
	});

	const version = (over: Partial<ArchivedVersion> = {}): ArchivedVersion => ({
		uuid: "u1",
		size: 1536,
		modified: new Date(2026, 8, 1, 9, 5).toISOString(),
		archivedAt: new Date(2026, 8, 2, 14, 30).getTime(),
		reason: "e",
		match: "exact",
		device: "Desktop",
		...over,
	});

	it("formats dates in local time and sizes in base 1024", () => {
		expect(formatDate(new Date(2026, 0, 2, 3, 4).getTime())).toBe("2026-01-02 03:04");
		expect([0, 1023, 1024, 1536, MiB, 150 * MiB].map(formatSize)).toEqual([
			"0 B",
			"1023 B",
			"1.0 KB",
			"1.5 KB",
			"1.0 MB",
			"150.0 MB",
		]);
	});

	it("rows give size, reason, archive date, device, probable, and what this device can do", () => {
		initI18n("en");
		const [exact, probable] = versionRows(desktop, "a.md", [
			version(),
			version({ reason: "d", match: "probable", device: undefined }),
		]);
		expect(exact).toMatchObject({
			title: "2026-09-01 09:05",
			details: "1.5 KB · replaced · archived 2026-09-02 14:30 · Desktop",
			canPreview: true,
			canRestore: true,
		});
		expect(probable?.details).toBe(
			"1.5 KB · deleted · archived 2026-09-02 14:30 · device unknown · probable: same name, archived by another device",
		);
		initI18n("fr");
		expect(versionRows(desktop, "a.md", [version()])[0]?.details).toBe(
			"1.5 KB · remplacée · archivée le 2026-09-02 14:30 · Desktop",
		);
		const [big] = versionRows(phone, "p.jpg", [version({ size: 50 * MiB })]);
		expect(big).toMatchObject({ canPreview: false, canRestore: false });
	});

	it("names a copy beside the file with the version date, no colon, numbered while taken", () => {
		initI18n("fr");
		const modified = new Date(2026, 8, 1, 9, 5).toISOString();
		const first = "docs/a (version du 2026-09-01 0905).md";
		expect(versionCopyPath("docs/a.md", modified, () => false)).toBe(first);
		const taken = new Set([first, "docs/a (version du 2026-09-01 0905 2).md"]);
		expect(versionCopyPath("docs/a.md", modified, (p) => taken.has(p))).toBe(
			"docs/a (version du 2026-09-01 0905 3).md",
		);
		initI18n("en");
		expect(versionCopyPath("Makefile", modified, () => false)).toBe("Makefile (version of 2026-09-01 0905)");
	});

	it("the host lists, previews and restores through the engine pieces", async () => {
		const requests: unknown[] = [];
		const r = rows([file("p1", archived("a.md", "e", "p1"))]);
		const host = versionsHost({
			kv: kvOf({
				remote: r.remote as Map<string, unknown>,
				folders: r.folders as Map<string, unknown>,
				meta: new Map([["meta", r.meta]]),
			}),
			remote: {
				getFile: (uuid) => Promise.resolve(file(uuid, archived("a.md", "e", uuid)).meta),
				download: () => Promise.resolve(new TextEncoder().encode("old")),
			},
			device: phone,
			restore: (req) => {
				requests.push(req);
				return true;
			},
			exists: (p) => p === "a.md",
		});
		const [v] = await host.list("a.md");
		if (!v) throw new Error("no version");
		expect(await host.preview("a.md", v)).toBe("old");
		expect(host.restore({ uuid: v.uuid, path: "a.md" })).toBe(true);
		expect(requests).toEqual([{ uuid: "p1", path: "a.md" }]);
		expect([host.exists("a.md"), host.exists("b.md")]).toEqual([true, false]);
		expect(host.device).toBe(phone);
	});
});
