/**
 * Terminal helpers shared by scripts/poc.ts and scripts/probe.ts: prompts,
 * interactive login and the optional OBSIDX_DEBUG HTTP trace. Never prints
 * secrets.
 */
import { createInterface } from "node:readline/promises";

import { type InternxtClient, TfaRequiredError } from "../src/internxt/client";
import { fetchTransport, type HttpTransport } from "../src/internxt/http";

async function ask(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await rl.question(question)).trim();
	} finally {
		rl.close();
	}
}

/** Reads a line without echoing it (raw TTY mode); falls back to {@link ask} when piped. */
function askHidden(question: string): Promise<string> {
	const stdin = process.stdin;
	if (!stdin.isTTY) return ask(question);
	process.stdout.write(question);
	return new Promise((resolve, reject) => {
		let value = "";
		const done = (err?: Error) => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			process.stdout.write("\n");
			if (err) reject(err);
			else resolve(value);
		};
		const onData = (chunk: Buffer) => {
			for (const ch of chunk.toString("utf8")) {
				if (ch === "\r" || ch === "\n") {
					done();
					return;
				}
				if (ch === "\u0003") {
					done(new Error("aborted"));
					return;
				}
				if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
				else value += ch;
			}
		};
		stdin.setRawMode(true);
		stdin.resume();
		stdin.on("data", onData);
	});
}

/** Prompts for email, password (hidden) and, if the account needs it, the 2FA code. */
export async function login(client: InternxtClient): Promise<void> {
	const email = await ask("Internxt email: ");
	const password = await askHidden("Password: ");
	try {
		await client.login(email, password);
	} catch (e) {
		if (!(e instanceof TfaRequiredError)) throw e;
		await client.login(email, password, await ask("2FA code: "));
	}
}

/** fetchTransport; with OBSIDX_DEBUG=1 traces method, path (no query string, no bodies), status and duration. */
export function cliTransport(): HttpTransport {
	return process.env.OBSIDX_DEBUG
		? async (req) => {
				const t = Date.now();
				const path = new URL(req.url).pathname;
				const res = await fetchTransport(req);
				console.error(`  [http] ${req.method} ${path} -> ${res.status} (${Date.now() - t} ms)`);
				return res;
			}
		: fetchTransport;
}
