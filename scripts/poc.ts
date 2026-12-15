/**
 * Node end-to-end check against the real Internxt API.
 *
 *   npm run poc                          run the POC steps (src/internxt/selftest.ts)
 *   npm run poc -- --download <fileUuid> download + decrypt one file, print size/sha256
 *
 * Prompts for email, password (hidden) and, if the account needs it, the
 * 2FA code. Never prints secrets.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { InternxtClient } from "../src/internxt/client";
import { joinNameExt } from "../src/internxt/names";
import { runSelfTest } from "../src/internxt/selftest";
import { cliTransport, login } from "./cli";

function parseArgs(argv: string[]): { download?: string } {
	const i = argv.indexOf("--download");
	if (i === -1) return {};
	const uuid = argv[i + 1];
	if (!uuid) throw new Error("usage: npm run poc -- --download <fileUuid>");
	return { download: uuid };
}

async function main(): Promise<number> {
	const args = parseArgs(process.argv.slice(2));
	const client = new InternxtClient(cliTransport());

	const t0 = Date.now();
	try {
		await login(client);
		console.log(`PASS  login (${Date.now() - t0} ms)`);
	} catch (e) {
		console.log(`FAIL  login: ${e instanceof Error ? e.message : String(e)}`);
		return 1;
	}

	if (args.download) {
		const meta = await client.getFile(args.download);
		const bytes = await client.download(meta);
		console.log(`file:   ${joinNameExt(meta.plainName, meta.type)}`);
		console.log(`size:   ${bytes.length} bytes (drive says ${meta.size})`);
		console.log(`sha256: ${bytesToHex(sha256(bytes))}`);
		return bytes.length === meta.size ? 0 : 1;
	}

	const ok = await runSelfTest(client, ({ step, ok, detail }) => {
		console.log(`${ok ? "PASS" : "FAIL"}  ${step}: ${detail}`);
	});
	console.log(ok ? "\nAll steps passed." : "\nSome steps failed.");
	return ok ? 0 : 1;
}

main().then(
	(code) => process.exit(code),
	(e: unknown) => {
		console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
		process.exit(1);
	},
);
