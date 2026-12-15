import { type App, Modal, Notice, Setting } from "obsidian";

import type { ArchivedVersion } from "../../sync/versions";
import { t } from "../i18n";
import { formatDate, versionCopyPath, type VersionRow, versionRows, type VersionsHost } from "../versions";
import { ConfirmModal } from "./modals";

/**
 * "Previous versions" of one vault file (§2 "Versions précédentes"): its archived versions, newest first, each
 * with a read-only preview (notes within this device's cap only) and a restore, over the file as a new version
 * or beside it as a copy. Restoring goes through the sync: the current version is archived, nothing is deleted.
 */
export class VersionsModal extends Modal {
	constructor(
		app: App,
		private readonly host: VersionsHost,
		private readonly path: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(t("versions.title", { name: this.path.slice(this.path.lastIndexOf("/") + 1) }));
		void this.showList();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async showList(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("p", { text: t("versions.intro") });
		const status = contentEl.createEl("p", { text: t("versions.loading") });
		let versions: ArchivedVersion[];
		try {
			versions = await this.host.list(this.path);
		} catch {
			status.setText(t("versions.load-failed"));
			return;
		}
		status.remove();
		if (versions.length === 0) {
			contentEl.createEl("p", { text: t("versions.empty") });
			return;
		}
		for (const row of versionRows(this.host.device, this.path, versions)) this.addRow(row);
	}

	private addRow(row: VersionRow): void {
		const setting = new Setting(this.contentEl).setName(row.title).setDesc(row.details);
		if (row.canPreview)
			setting.addButton((b) =>
				b.setButtonText(t("versions.preview")).onClick(() => void this.showPreview(row.version)),
			);
		if (!row.canRestore) {
			setting.setDesc(`${row.details} · ${t("versions.too-large")}`);
			return;
		}
		setting
			.addButton((b) =>
				b.setButtonText(t("versions.restore")).onClick(() => void this.restore(row.version, false)),
			)
			.addButton((b) =>
				b.setButtonText(t("versions.restore-copy")).onClick(() => void this.restore(row.version, true)),
			);
	}

	private async showPreview(v: ArchivedVersion): Promise<void> {
		let text: string | null;
		try {
			text = await this.host.preview(this.path, v);
		} catch {
			text = null;
		}
		if (text === null) {
			new Notice(t("versions.preview-failed"));
			return;
		}
		const { contentEl } = this;
		contentEl.empty();
		new Setting(contentEl)
			.setName(formatDate(Date.parse(v.modified)))
			.addButton((b) => b.setButtonText(t("versions.back")).onClick(() => void this.showList()));
		// Read-only, as plain text: never rendered (no embeds, scripts or links run from an old version).
		contentEl.createEl("pre", { text, cls: "obsidx-version-preview" });
	}

	private async restore(v: ArchivedVersion, asCopy: boolean): Promise<void> {
		const date = formatDate(Date.parse(v.modified));
		const copy = asCopy ? versionCopyPath(this.path, v.modified, (p) => this.host.exists(p)) : undefined;
		const ok = await ConfirmModal.ask(this.app, {
			title: t("versions.confirm-title"),
			body: [
				copy === undefined
					? t("versions.confirm-body", { path: this.path, date })
					: t("versions.confirm-copy-body", { date, copy }),
			],
			confirmText: t(asCopy ? "versions.restore-copy" : "versions.restore"),
		});
		if (!ok) return;
		const requested = this.host.restore({
			uuid: v.uuid,
			path: this.path,
			...(copy === undefined ? {} : { copyPath: copy }),
		});
		new Notice(t(requested ? "versions.requested" : "versions.not-ready"));
		if (requested) this.close();
	}
}
