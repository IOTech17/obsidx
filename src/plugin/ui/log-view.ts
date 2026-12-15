import { ItemView, type WorkspaceLeaf } from "obsidian";

import { t } from "../i18n";
import { copyText } from "./modals";

export const VIEW_TYPE_LOG = "obsidx-log";
const MAX_LINES = 500;

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

/**
 * In-memory ring buffer of the last 500 sync log lines (§5 "journal des derniers cycles"). Callers log op kinds,
 * paths, counts and error names only: never tokens, mnemonic, email, uuids or file contents. Nothing is persisted.
 */
export class SyncLog {
	private readonly entries: string[] = [];
	private readonly listeners = new Set<() => void>();

	add(message: string, at = new Date()): void {
		this.entries.push(`${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())} ${message}`);
		if (this.entries.length > MAX_LINES) this.entries.splice(0, this.entries.length - MAX_LINES);
		for (const cb of this.listeners) cb();
	}

	lines(): readonly string[] {
		return this.entries;
	}

	clear(): void {
		this.entries.length = 0;
		for (const cb of this.listeners) cb();
	}

	/** Calls `cb` after every change; returns the unsubscribe function. */
	onChange(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}
}

/** Shows the SyncLog, newest line last, with copy and clear buttons. */
export class LogView extends ItemView {
	private unsubscribe: (() => void) | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly log: SyncLog,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_LOG;
	}

	getDisplayText(): string {
		return t("log.title");
	}

	getIcon(): string {
		return "scroll-text";
	}

	async onOpen(): Promise<void> {
		this.unsubscribe = this.log.onChange(() => {
			this.render();
		});
		this.render();
		return Promise.resolve();
	}

	async onClose(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.contentEl.empty();
		return Promise.resolve();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("obsidx-log");
		const text = this.log.lines().join("\n");
		const bar = contentEl.createDiv({ cls: "obsidx-log-actions" });
		bar.createEl("button", { text: t("button.copy") }).addEventListener("click", () => void copyText(text));
		bar.createEl("button", { text: t("log.clear") }).addEventListener("click", () => {
			this.log.clear();
		});
		if (text === "") {
			contentEl.createDiv({ cls: "obsidx-empty", text: t("log.empty") });
			return;
		}
		const pre = contentEl.createEl("pre", { cls: "obsidx-log-lines", text });
		pre.scrollTop = pre.scrollHeight;
	}
}
