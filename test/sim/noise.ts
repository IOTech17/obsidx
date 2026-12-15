/**
 * Unrelated account activity (§10 "bruit d'autres dossiers"): another
 * client creating, renaming, moving and trashing files and folders outside
 * the vault root, so the account-wide delta is full of foreign items,
 * second-precision ties and trashed foreign folders.
 */

import { InternxtHttpError } from "../../src/internxt/http";
import type { FileMeta } from "../../src/internxt/types";
import type { SimWorld } from "./device";
import type { Task } from "./scheduler";

export interface NoiseOptions {
	/** Mean gap between two actions, ms. Default 500. */
	meanGapMs?: number;
	/** Stop after this virtual instant. */
	until: number;
	/** Folder (under the account root) the noise lives in. Default "Other". */
	folder?: string;
}

/** Starts the noise actor; it ends at `until`. */
export function startNoise(world: SimWorld, opts: NoiseOptions): Task {
	const server = world.server;
	const rng = world.rng;
	const home = server.admin.mkdirp(opts.folder ?? "Other");
	const gap = opts.meanGapMs ?? 500;
	const conn = world.webClient("noise");
	const folders = [home];
	const files: FileMeta[] = [];
	let n = 0;
	return world.spawn("noise:actor", async (me) => {
		while (world.sched.now < opts.until) {
			// Choice 0 = longest gap: a zero-filled replay (shrinking) means the least noise.
			await world.sched.sleep(me, 2 * gap - rng.int(2 * gap, "noise-gap"));
			const folder = rng.pick(folders, "noise-folder");
			const file = files.length ? rng.pick(files, "noise-file") : undefined;
			try {
				switch (rng.int(6, "noise-op")) {
					case 0:
						files.push(
							await conn.uploadNew(
								folder,
								`n${n++}.md`,
								new TextEncoder().encode(`noise ${n}`),
								new Date(world.sched.now),
							),
						);
						break;
					case 1:
						if (file) await conn.renameFile(file.uuid, `n${n++}.md`);
						break;
					case 2:
						if (file) await conn.moveFile(file.uuid, folder);
						break;
					case 3:
						if (file) await conn.trash([{ uuid: file.uuid, type: "file" }]);
						break;
					case 4:
						folders.push((await conn.createFolder(folder, `d${n++}`)).uuid);
						break;
					case 5:
						if (folder !== home) await conn.trash([{ uuid: folder, type: "folder" }]);
						break;
				}
			} catch (e) {
				if (!(e instanceof InternxtHttpError)) throw e;
			}
		}
	});
}
