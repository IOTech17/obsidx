/**
 * Local link state of the vault (integration plan §4): `.obsidx/vault-id` (written by link.ts) plus
 * `.obsidx/root`, the remote root chosen at link time, for display and for the next opens. Both stay on this
 * device: `.obsidx/` is never synced (§8).
 */
import { VAULT_ID_PATH } from "../sync/link";
import { MIRROR_PATH } from "../sync/mirror";
import type { VaultFs } from "../sync/types";

const ROOT_PATH = ".obsidx/root";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function readText(fs: VaultFs, path: string): Promise<string | null> {
	if (!(await fs.exists(path, true))) return null;
	return dec.decode(await fs.read(path)).trim();
}

/** The linked vault id, or null when this vault is not linked. */
export async function readVaultId(fs: VaultFs): Promise<string | null> {
	const id = await readText(fs, VAULT_ID_PATH);
	return id === null || id === "" ? null : id;
}

/** The remote root recorded at link time, or null (not linked, or linked before it was recorded). */
export async function readRootPath(fs: VaultFs): Promise<string[] | null> {
	const text = await readText(fs, ROOT_PATH);
	if (text === null) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((s) => typeof s === "string" && s !== ""))
			return parsed as string[];
	} catch {
		// unreadable: treated as unknown
	}
	return null;
}

export async function writeRootPath(fs: VaultFs, rootPath: readonly string[]): Promise<void> {
	if (await fs.exists(ROOT_PATH, true)) await fs.remove(ROOT_PATH);
	await fs.writeNew(ROOT_PATH, enc.encode(JSON.stringify(rootPath)));
}

/** Forgets the link on this device (relink, unlink): vault id, mirror and root. Files are untouched. */
export async function forgetLink(fs: VaultFs): Promise<void> {
	for (const path of [VAULT_ID_PATH, MIRROR_PATH, ROOT_PATH]) {
		if (await fs.exists(path, true)) await fs.remove(path);
	}
}
