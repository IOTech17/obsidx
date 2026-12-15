import { type App, Modal, Notice, Setting } from "obsidian";

import type { DeleteUnit, MassDeletePause } from "../../sync/types";
import { t } from "../i18n";
import { cleanDeviceName, defaultRootPath, formatRootPath, parseRootPath } from "./root-path";

/** Copies `text` and confirms with a Notice; a refused clipboard is silent (the text stays selectable). */
export async function copyText(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		new Notice(t("notice.copied"));
	} catch {
		// Clipboard denied (focus lost, mobile permission): the <pre> can still be selected by hand.
	}
}

// ---------------------------------------------------------------- login

export interface LoginRequest {
	email: string;
	password: string;
	tfa: string;
	rememberMe: boolean;
}

type LoginOutcome = "ok" | "tfa-required" | "bad-credentials" | "failed";

/** A login outcome plus, on failure, a short technical detail (error type, HTTP status, step) that holds no secret. */
export interface LoginResult {
	outcome: LoginOutcome;
	detail?: string;
}

/**
 * Email, password, optional 2FA code and "remember me". The password and code live in this modal only while it is
 * open: they are handed to `submit` and wiped on close. Errors are shown from fixed strings, never server text.
 */
export class LoginModal extends Modal {
	private email: string;
	private rememberMe: boolean;
	private password = "";
	private tfa = "";

	constructor(
		app: App,
		init: { email: string; rememberMe: boolean },
		private readonly submit: (request: LoginRequest) => Promise<LoginResult>,
	) {
		super(app);
		this.email = init.email;
		this.rememberMe = init.rememberMe;
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle(t("login.title"));

		new Setting(contentEl).setName(t("login.email")).addText((c) => {
			c.inputEl.type = "email";
			c.inputEl.autocomplete = "username";
			c.setValue(this.email).onChange((v) => (this.email = v.trim()));
		});
		new Setting(contentEl)
			.setName(t("login.password"))
			.setDesc(t("login.password-desc"))
			.addText((c) => {
				c.inputEl.type = "password";
				c.inputEl.autocomplete = "current-password";
				c.onChange((v) => (this.password = v));
			});
		let tfaInput: HTMLInputElement | null = null;
		new Setting(contentEl)
			.setName(t("login.tfa"))
			.setDesc(t("login.tfa-desc"))
			.addText((c) => {
				tfaInput = c.inputEl;
				c.inputEl.autocomplete = "one-time-code";
				c.inputEl.inputMode = "numeric";
				c.onChange((v) => (this.tfa = v.trim()));
			});
		new Setting(contentEl)
			.setName(t("login.remember"))
			.setDesc(t("login.remember-desc"))
			.addToggle((c) => c.setValue(this.rememberMe).onChange((v) => (this.rememberMe = v)));

		const errorEl = contentEl.createDiv({ cls: "obsidx-error" });
		new Setting(contentEl).addButton((b) =>
			b
				.setButtonText(t("login.submit"))
				.setCta()
				.onClick(async () => {
					errorEl.setText("");
					b.setDisabled(true).setButtonText(t("login.busy"));
					let result: LoginResult;
					try {
						result = await this.submit({
							email: this.email,
							password: this.password,
							tfa: this.tfa,
							rememberMe: this.rememberMe,
						});
					} catch {
						result = { outcome: "failed" };
					}
					const { outcome, detail } = result;
					if (outcome === "ok") {
						this.close();
						return;
					}
					b.setDisabled(false).setButtonText(t("login.submit"));
					errorEl.setText(detail ? `${t(`login.${outcome}`)} (${detail})` : t(`login.${outcome}`));
					if (outcome === "tfa-required") tfaInput?.focus();
				}),
		);
	}

	onClose(): void {
		this.password = "";
		this.tfa = "";
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------- confirm

export interface ConfirmOptions {
	title: string;
	/** Paragraphs. */
	body: readonly string[];
	confirmText?: string;
	/** Red confirm button, for destructive or risky actions. */
	warning?: boolean;
}

/** Yes/no question; closing the modal any other way than the confirm button answers no. */
export class ConfirmModal extends Modal {
	private confirmed = false;

	constructor(
		app: App,
		private readonly options: ConfirmOptions,
		private readonly onResult: (confirmed: boolean) => void,
	) {
		super(app);
	}

	/** Opens the modal and resolves with the answer. */
	static ask(app: App, options: ConfirmOptions): Promise<boolean> {
		return new Promise((resolve) => {
			new ConfirmModal(app, options, resolve).open();
		});
	}

	onOpen(): void {
		const { contentEl, options } = this;
		this.setTitle(options.title);
		for (const p of options.body) contentEl.createEl("p", { text: p });
		new Setting(contentEl)
			.addButton((b) =>
				b.setButtonText(t("button.cancel")).onClick(() => {
					this.close();
				}),
			)
			.addButton((b) => {
				b.setButtonText(options.confirmText ?? t("button.confirm")).onClick(() => {
					this.confirmed = true;
					this.close();
				});
				if (options.warning) b.setClass("mod-warning");
				else b.setCta();
			});
	}

	onClose(): void {
		this.contentEl.empty();
		this.onResult(this.confirmed);
	}
}

// ---------------------------------------------------------------- mass delete (§6)

/** Shows the withheld deletions per side; `onConfirm` runs the cycle with `deleteConfirmed`. */
/** Loose files listed by name in the confirmation; the rest are counted. */
const LOOSE_SHOWN = 10;

/**
 * One line of the confirmation: a folder subtree, or the loose files (the first ten named), "other" when
 * `units` also lists folders.
 */
export function unitText(u: DeleteUnit, units: readonly DeleteUnit[]): string {
	if (u.kind === "folder") return t("massdelete.unit.folder", { path: u.path, count: u.count });
	const shown = u.paths.slice(0, LOOSE_SHOWN).join(", ");
	const more = u.paths.length - LOOSE_SHOWN;
	const paths = more > 0 ? t("massdelete.more", { paths: shown, count: more }) : shown;
	const other = units.some((x) => x.kind === "folder");
	if (u.paths.length === 1) return t(other ? "massdelete.unit.other-file" : "massdelete.unit.file", { paths });
	return t(other ? "massdelete.unit.other-files" : "massdelete.unit.files", { count: u.paths.length, paths });
}

export class MassDeleteModal extends Modal {
	constructor(
		app: App,
		private readonly pauses: readonly MassDeletePause[],
		private readonly onConfirm: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle(t("massdelete.title"));
		contentEl.createEl("p", { text: t("massdelete.body") });
		for (const p of this.pauses) {
			const vars = { planned: p.planned, recent: p.recent, threshold: Math.floor(p.threshold) };
			contentEl.createEl("p", { text: t(`massdelete.side.${p.side}`, vars) });
			const list = contentEl.createEl("ul");
			for (const u of p.units) list.createEl("li", { text: unitText(u, p.units) });
		}
		contentEl.createEl("p", { text: t("massdelete.scope") });
		contentEl.createEl("p", { text: t("massdelete.restore") });
		new Setting(contentEl)
			.addButton((b) =>
				b.setButtonText(t("massdelete.later")).onClick(() => {
					this.close();
				}),
			)
			.addButton((b) =>
				b
					.setButtonText(t("massdelete.confirm"))
					.setClass("mod-warning")
					.onClick(() => {
						this.close();
						this.onConfirm();
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------- link (integration plan §4)

/** What the chosen remote folder holds (`inspectRoot` in src/sync/link.ts). */
export type RootInspection = "absent" | "empty" | "linked" | "foreign" | "nested" | "contains-vault";

/** Two vaults must never share remote files: these roots cannot be linked. */
const REFUSED: ReadonlySet<RootInspection> = new Set(["nested", "contains-vault"]);

interface LinkRequest {
	deviceName: string;
	/** Folder segments below the account root. */
	rootPath: string[];
}

export interface LinkModalDeps {
	vaultName: string;
	/** Current device name (per device). */
	deviceName: string;
	inspect(rootPath: string[]): Promise<RootInspection>;
	/** Links and starts sync; resolves false (or throws) on failure. */
	link(request: LinkRequest): Promise<boolean>;
}

/**
 * First run: device name and remote root, then "Check" tells what linking will do. "Link" is enabled only once the
 * typed root was checked; a folder that has files but no marker needs an explicit acknowledgement of the union, and a
 * folder inside another vault or holding one cannot be linked.
 */
export class LinkModal extends Modal {
	private deviceInput = "";
	private rootInput = "";
	/** Inspection of `checkedRoot`, reset whenever the root input changes. */
	private inspection: RootInspection | null = null;
	private checkedRoot = "";
	private foreignAck = false;
	private busy = false;

	constructor(
		app: App,
		private readonly deps: LinkModalDeps,
	) {
		super(app);
		this.deviceInput = deps.deviceName;
		this.rootInput = formatRootPath(defaultRootPath(deps.vaultName));
	}

	onOpen(): void {
		this.setTitle(t("link.title"));
		this.render();
	}

	private canLink(): boolean {
		return (
			!this.busy &&
			this.inspection !== null &&
			!REFUSED.has(this.inspection) &&
			this.checkedRoot === this.rootInput &&
			cleanDeviceName(this.deviceInput) !== null &&
			(this.inspection !== "foreign" || this.foreignAck)
		);
	}

	private render(message?: string): void {
		const { contentEl } = this;
		contentEl.empty();

		new Setting(contentEl)
			.setName(t("link.device"))
			.setDesc(t("link.device-desc"))
			.addText((c) =>
				c.setValue(this.deviceInput).onChange((v) => {
					this.deviceInput = v;
					linkButton?.setDisabled(!this.canLink());
				}),
			);
		new Setting(contentEl)
			.setName(t("link.root"))
			.setDesc(t("link.root-desc"))
			.addText((c) =>
				c.setValue(this.rootInput).onChange((v) => {
					this.rootInput = v;
					linkButton?.setDisabled(!this.canLink());
				}),
			)
			.addButton((b) =>
				b
					.setButtonText(this.busy ? t("link.checking") : t("link.check"))
					.setDisabled(this.busy)
					.onClick(() => void this.check()),
			);

		const stateEl = contentEl.createDiv({ cls: "obsidx-link-state" });
		if (message !== undefined) stateEl.setText(message);
		else if (this.inspection !== null) stateEl.setText(t(`link.state.${this.inspection}`));

		if (this.inspection === "foreign" && message === undefined) {
			new Setting(contentEl).setName(t("link.foreign-ack")).addToggle((c) =>
				c.setValue(this.foreignAck).onChange((v) => {
					this.foreignAck = v;
					linkButton?.setDisabled(!this.canLink());
				}),
			);
		}

		let linkButton: { setDisabled(disabled: boolean): unknown } | null = null;
		new Setting(contentEl)
			.addButton((b) =>
				b.setButtonText(t("button.cancel")).onClick(() => {
					this.close();
				}),
			)
			.addButton((b) => {
				linkButton = b;
				b.setButtonText(this.busy ? t("link.busy") : t("link.submit"))
					.setCta()
					.setDisabled(!this.canLink())
					.onClick(() => void this.submit());
			});
	}

	private async check(): Promise<void> {
		const root = this.rootInput;
		const path = parseRootPath(root);
		this.inspection = null;
		this.foreignAck = false;
		if (!path) {
			this.render(t("link.root-invalid"));
			return;
		}
		this.busy = true;
		this.render();
		let message: string | undefined;
		try {
			this.inspection = await this.deps.inspect(path);
			this.checkedRoot = root;
		} catch {
			message = t("link.check-failed");
		}
		this.busy = false;
		this.render(message);
	}

	private async submit(): Promise<void> {
		const path = parseRootPath(this.checkedRoot);
		const deviceName = cleanDeviceName(this.deviceInput);
		if (!this.canLink() || !path || deviceName === null) return;
		this.busy = true;
		this.render();
		let ok = false;
		try {
			ok = await this.deps.link({ deviceName, rootPath: path });
		} catch {
			ok = false;
		}
		this.busy = false;
		if (ok) this.close();
		else this.render(t("link.failed"));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------- report

/** Copyable plain-text report (platform probe). The caller keeps secrets and file contents out of `text`. */
export class ReportModal extends Modal {
	constructor(
		app: App,
		private readonly text: string,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle(t("report.title"));
		contentEl.createEl("pre", { cls: "obsidx-report", text: this.text });
		new Setting(contentEl)
			.addButton((b) => b.setButtonText(t("button.copy")).onClick(() => void copyText(this.text)))
			.addButton((b) =>
				b.setButtonText(t("button.close")).onClick(() => {
					this.close();
				}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
