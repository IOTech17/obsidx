import { debounce, ItemView, type TFile, type WorkspaceLeaf } from "obsidian";

import { t } from "../i18n";
import { conflictOriginal } from "./conflict-name";
import { ConfirmModal } from "./modals";

export const VIEW_TYPE_CONFLICTS = "obsidx-conflicts";

/**
 * Conflict copies of the vault (§5), newest first, each with: open, side by side with the note it was made from,
 * and move to the trash (after confirmation, through `fileManager.trashFile`, so the user's trash setting applies).
 * The list is rebuilt from the vault on vault events; the plugin keeps no reference to the view.
 */
export class ConflictsView extends ItemView {
	private readonly refresh = debounce(
		() => {
			this.render();
		},
		300,
		true,
	);

	constructor(
		leaf: WorkspaceLeaf,
		/** `isConflictPath` from src/sync/paths.ts. */
		private readonly isConflict: (path: string) => boolean,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_CONFLICTS;
	}

	getDisplayText(): string {
		return t("conflicts.title");
	}

	getIcon(): string {
		return "git-compare";
	}

	async onOpen(): Promise<void> {
		const { vault } = this.app;
		const refresh = (): void => {
			this.refresh();
		};
		this.registerEvent(vault.on("create", refresh));
		this.registerEvent(vault.on("delete", refresh));
		this.registerEvent(vault.on("rename", refresh));
		this.render();
		return Promise.resolve();
	}

	async onClose(): Promise<void> {
		this.refresh.cancel();
		this.contentEl.empty();
		return Promise.resolve();
	}

	private conflicts(): TFile[] {
		return this.app.vault
			.getFiles()
			.filter((f) => this.isConflict(f.path))
			.sort((a, b) => b.stat.mtime - a.stat.mtime || a.path.localeCompare(b.path));
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("obsidx-conflicts");
		const files = this.conflicts();
		if (files.length === 0) {
			contentEl.createDiv({ cls: "obsidx-empty", text: t("conflicts.empty") });
			return;
		}
		const list = contentEl.createEl("ul", { cls: "obsidx-conflict-list" });
		for (const file of files) {
			const item = list.createEl("li", { cls: "obsidx-conflict" });
			item.createDiv({ cls: "obsidx-conflict-path", text: file.path });
			item.createDiv({ cls: "obsidx-conflict-date", text: new Date(file.stat.mtime).toLocaleString() });
			const actions = item.createDiv({ cls: "obsidx-conflict-actions" });
			actions
				.createEl("button", { text: t("button.open") })
				.addEventListener("click", () => void this.app.workspace.getLeaf("tab").openFile(file));
			const originalPath = conflictOriginal(file.path);
			const original = originalPath === null ? null : this.app.vault.getFileByPath(originalPath);
			if (original) {
				actions
					.createEl("button", { text: t("button.compare") })
					.addEventListener("click", () => void this.compare(original, file));
			}
			actions
				.createEl("button", { cls: "mod-warning", text: t("button.trash") })
				.addEventListener("click", () => void this.trash(file));
		}
	}

	/** The note and its conflict copy in two panes of a new split. */
	private async compare(original: TFile, copy: TFile): Promise<void> {
		const left = this.app.workspace.getLeaf("tab");
		await left.openFile(original);
		const right = this.app.workspace.createLeafBySplit(left, "vertical");
		await right.openFile(copy);
	}

	private async trash(file: TFile): Promise<void> {
		const ok = await ConfirmModal.ask(this.app, {
			title: t("conflicts.trash-title"),
			body: [t("conflicts.trash-body", { path: file.path })],
			confirmText: t("button.trash"),
			warning: true,
		});
		if (ok) await this.app.fileManager.trashFile(file);
	}
}
