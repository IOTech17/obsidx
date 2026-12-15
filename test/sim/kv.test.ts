/** InMemoryKvStore keeps the IndexedDB guarantees the engine relies on (§1, §2 step 6). */

import { describe, expect, it } from "vitest";

import type { BaseRow } from "../../src/sync/types";
import { InMemoryInstanceStore, InMemoryKvStore, KvOrigin } from "./kv";
import { type ActorRef, ManualSched, TransactionInactiveError } from "./scheduler";

const flush = () => new Promise<void>((r) => setImmediate(r));
const row = (sha: string): BaseRow => ({
	uuid: "u",
	folderUuid: "f",
	fileId: null,
	size: 0,
	rMtime: "t",
	updatedAt: "t",
	sha256: sha,
	verifyOnce: false,
});

function setup() {
	const sched = new ManualSched();
	let actor: ActorRef = sched.actor("app");
	const kv = new InMemoryKvStore(sched, () => actor);
	const restart = () => {
		actor = sched.actor("app");
	};
	return { sched, kv, restart, actor: () => actor };
}

describe("transactions", () => {
	it("commit all writes at once; reads inside see their own writes; getAll is key-ordered", async () => {
		const { kv } = setup();
		await kv.transact(async (tx) => {
			await tx.put("base", "b.md", row("2"));
			await tx.put("base", "a.md", row("1"));
			expect((await tx.get("base", "a.md"))?.sha256).toBe("1");
			await tx.delete("base", "b.md");
			expect((await tx.getAll("base")).map(([k]) => k)).toEqual(["a.md"]);
		});
		expect(kv.dump("base").map(([k]) => k)).toEqual(["a.md"]);
		expect(kv.commits).toBe(1);
	});

	it("a throwing callback aborts: nothing is written", async () => {
		const { kv } = setup();
		await expect(
			kv.transact(async (tx) => {
				await tx.put("base", "a.md", row("1"));
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(kv.dump("base")).toEqual([]);
	});

	it("a crash before commit loses the whole transaction and frees the lock", async () => {
		const { sched, kv, restart } = setup();
		await kv.transact(async (tx) => tx.put("base", "a.md", row("old")));
		sched.onPoint = (actor, label) => {
			if (label === "kv:commit") sched.crash(actor);
		};
		void kv.transact(async (tx) => {
			await tx.put("base", "a.md", row("new"));
			await tx.put("journal", "op1", {
				opId: "op1",
				op: { kind: "forget", path: "a.md" },
				phase: "done",
				createdAt: 0,
			});
		});
		await flush();
		sched.onPoint = undefined;
		restart();
		const after = await kv.read(async (tx) => [await tx.get("base", "a.md"), await tx.get("journal", "op1")]);
		expect(after[0]).toMatchObject({ sha256: "old" });
		expect(after[1]).toBeUndefined();
	});

	it("awaiting anything else inside a transaction throws TransactionInactiveError", async () => {
		const { sched, kv, actor } = setup();
		const err = await kv
			.transact(async (tx) => {
				await tx.put("base", "a.md", row("1"));
				await sched.sleep(actor(), 10);
			})
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(TransactionInactiveError);
		expect(kv.dump("base")).toEqual([]);
	});

	it("stores structured clones and refuses writes in a read transaction", async () => {
		const { kv } = setup();
		const r = row("1");
		await kv.transact(async (tx) => tx.put("base", "a.md", r));
		r.sha256 = "mutated";
		expect(kv.dump("base")[0]?.[1].sha256).toBe("1");
		await expect(kv.read(async (tx) => tx.put("base", "x", row("x")))).rejects.toThrow(/ReadOnly/);
	});

	it("serializes concurrent transactions", async () => {
		const { kv } = setup();
		const order: string[] = [];
		const t = (name: string) =>
			kv.transact(async (tx) => {
				order.push(`${name}:start`);
				await tx.get("base", "x");
				await tx.put("base", name, row(name));
				order.push(`${name}:end`);
			});
		await Promise.all([t("a"), t("b")]);
		expect(order).toEqual(["a:start", "a:end", "b:start", "b:end"]);
	});
});

it("KvOrigin: databases by name, shared by every vault of the origin, wiped together", async () => {
	const sched = new ManualSched();
	const a = sched.actor("vaultA");
	const b = sched.actor("vaultB");
	const origin = new KvOrigin(sched);
	await origin.open("obsidx/v1/i1", () => a).transact(async (tx) => tx.put("base", "x", row("1")));
	expect(await origin.open("obsidx/v1/i1", () => b).read(async (tx) => tx.get("base", "x"))).toMatchObject({
		sha256: "1",
	});
	expect(await origin.open("obsidx/v2/i9", () => b).read(async (tx) => tx.get("base", "x"))).toBeUndefined();
	expect(origin.names()).toEqual(["obsidx/v1/i1", "obsidx/v2/i9"]);
	origin.wipe();
	expect(origin.db("obsidx/v1/i1")?.dump("base")).toEqual([]);
});

it("InMemoryInstanceStore can be cleared (localStorage effacé)", () => {
	const s = new InMemoryInstanceStore();
	expect(s.load()).toBeNull();
	s.save("i1");
	expect(s.load()).toBe("i1");
	s.clear();
	expect(s.load()).toBeNull();
});
