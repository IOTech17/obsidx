import { type App, type Plugin, PluginSettingTab, Setting } from "obsidian";

import type { ConfigSync } from "../../sync/scope";
import { t } from "../i18n";
import {
	clampDebounce,
	clampMaxFileSize,
	clampProofDelay,
	type ObsidxSettings,
	parseDeleteLimit,
	parseExcludes,
} from "../settings";
import type { Suspension } from "../sync-controller";
import { ConfirmModal } from "./modals";
import { cleanDeviceName, formatRootPath } from "./root-path";

/**
 * What the settings tab needs from the plugin. Account and link actions open their own modals and flows; the tab
 * only re-renders when they settle. Per-device values (device name, remember me) are not in data.json.
 */
export interface SettingsHost {
	readonly settings: ObsidxSettings;
	/** Saves data.json; the plugin rebuilds the engine between cycles when the scope or merge setting changed. */
	saveSettings(): Promise<void>;
	isLoggedIn(): boolean;
	/** Opens the login modal; resolves when it closes. */
	login(): Promise<void>;
	logout(): Promise<void>;
	/** This device confirmed syncing plugin code (local storage, never data.json). */
	getPluginCodeConsent(): boolean;
	setPluginCodeConsent(value: boolean): void;
	getRememberMe(): boolean;
	setRememberMe(value: boolean): Promise<void>;
	getDeviceName(): string;
	setDeviceName(value: string): Promise<void>;
	/** Remote root segments of the linked vault, or null when this vault is not linked. */
	linkedRoot(): readonly string[] | null;
	/** Opens the link modal; resolves when it closes. */
	link(): Promise<void>;
	/** After confirmation: forgets the link here, then opens the link modal. */
	relink(): Promise<void>;
	/** After confirmation: stops sync and erases this device's sync state. */
	unlink(): Promise<void>;
	syncNow(): void;
	/** The suspension of sync on this device (§9 "Suspension"), or null. */
	getSuspension(): Suspension | null;
	/** Suspends (true) or resumes (false, runs a cycle) sync on this device. */
	setSuspended(value: boolean): void;
}

const CATEGORIES: readonly (keyof ConfigSync)[] = [
	"settings",
	"appearance",
	"hotkeys",
	"themes",
	"plugins",
	"pluginData",
];

export class ObsidxSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		plugin: Plugin,
		private readonly host: SettingsHost,
	) {
		super(app, plugin);
	}

	// Obsidian before 1.13 renders the tab through display(). Refreshes call render() directly: display() is
	// deprecated since 1.13 and update() does not exist before it.
	display(): void {
		this.render();
	}

	/** Fields saved when committed (blur), not per keystroke; also committed when the tab closes. */
	private commits: (() => void)[] = [];

	hide(): void {
		this.flush();
		this.containerEl.empty();
	}

	private flush(): void {
		const commits = this.commits;
		this.commits = [];
		for (const commit of commits) commit();
	}

	/** Calls `commit` on blur and when the tab is hidden or redrawn. */
	private onCommit(input: HTMLElement, commit: () => void): void {
		input.addEventListener("blur", commit);
		this.commits.push(commit);
	}

	private async save(): Promise<void> {
		await this.host.saveSettings();
	}

	/** Runs `action`, then redraws the tab (login, link and the like change what it shows). */
	private after(action: () => Promise<void>): () => Promise<void> {
		return async () => {
			await action();
			this.render();
		};
	}

	private render(): void {
		const { containerEl, host } = this;
		const { settings } = host;
		this.flush();
		containerEl.empty();

		// Account.
		new Setting(containerEl).setName(t("settings.account")).setHeading();
		new Setting(containerEl).setName(t("settings.email")).addText((c) => {
			c.inputEl.type = "email";
			c.setValue(settings.email).onChange(async (v) => {
				settings.email = v.trim();
				await this.save();
			});
		});
		const loggedIn = host.isLoggedIn();
		new Setting(containerEl)
			.setName(t("settings.session"))
			.setDesc(loggedIn ? t("settings.session.in") : t("settings.session.out"))
			.addButton((b) => {
				b.setButtonText(loggedIn ? t("settings.logout") : t("settings.login")).onClick(
					this.after(() => (loggedIn ? host.logout() : host.login())),
				);
				if (!loggedIn) b.setCta();
			});
		new Setting(containerEl)
			.setName(t("settings.remember"))
			.setDesc(t("settings.remember-desc"))
			.addToggle((c) =>
				c.setValue(host.getRememberMe()).onChange(async (v) => {
					await host.setRememberMe(v);
				}),
			);

		// Vault.
		new Setting(containerEl).setName(t("settings.vault")).setHeading();
		const root = host.linkedRoot();
		const linkSetting = new Setting(containerEl)
			.setName(t("settings.link"))
			.setDesc(root ? t("settings.link.to", { root: formatRootPath(root) }) : t("settings.link.none"));
		if (root) {
			linkSetting
				.addButton((b) => b.setButtonText(t("settings.relink")).onClick(this.after(() => host.relink())))
				.addButton((b) =>
					b
						.setButtonText(t("settings.unlink"))
						.setClass("mod-warning")
						.onClick(this.after(() => host.unlink())),
				);
		} else {
			linkSetting.addButton((b) =>
				b
					.setButtonText(t("settings.link.button"))
					.setCta()
					.setDisabled(!loggedIn)
					.onClick(this.after(() => host.link())),
			);
		}
		new Setting(containerEl)
			.setName(t("settings.device"))
			.setDesc(t("settings.device-desc"))
			.addText((c) => {
				c.setValue(host.getDeviceName());
				// Saved on blur only: a half-typed name is never used for a conflict copy.
				this.onCommit(c.inputEl, () => {
					const name = cleanDeviceName(c.getValue());
					if (name === null) c.setValue(host.getDeviceName());
					else if (name !== host.getDeviceName()) void host.setDeviceName(name);
				});
			});

		// Sync.
		new Setting(containerEl).setName(t("settings.sync")).setHeading();
		new Setting(containerEl)
			.setName(t("settings.debounce"))
			.setDesc(t("settings.debounce-desc"))
			.addText((c) => {
				c.inputEl.type = "number";
				c.setValue(String(settings.debounceSec));
				this.onCommit(c.inputEl, () => {
					const sec = clampDebounce(c.getValue());
					if (sec !== null && sec !== settings.debounceSec) {
						settings.debounceSec = sec;
						void this.save();
					}
					c.setValue(String(settings.debounceSec));
				});
			});
		new Setting(containerEl)
			.setName(t("settings.merge"))
			.setDesc(t("settings.merge-desc"))
			.addToggle((c) =>
				c.setValue(settings.mergeMarkdown).onChange(async (v) => {
					settings.mergeMarkdown = v;
					await this.save();
				}),
			);
		new Setting(containerEl)
			.setName(t("settings.proof-delay"))
			.setDesc(t("settings.proof-delay-desc"))
			.addText((c) => {
				c.inputEl.type = "number";
				c.setValue(String(settings.proofDelaySec));
				this.onCommit(c.inputEl, () => {
					const sec = clampProofDelay(c.getValue());
					if (sec !== null && sec !== settings.proofDelaySec) {
						settings.proofDelaySec = sec;
						void this.save();
					}
					c.setValue(String(settings.proofDelaySec));
				});
			});
		new Setting(containerEl)
			.setName(t("settings.max-file-size"))
			.setDesc(t("settings.max-file-size-desc"))
			.addText((c) => {
				c.inputEl.type = "number";
				c.setValue(String(settings.maxFileSizeMiB));
				this.onCommit(c.inputEl, () => {
					const mib = clampMaxFileSize(c.getValue());
					if (mib !== null && mib !== settings.maxFileSizeMiB) {
						settings.maxFileSizeMiB = mib;
						void this.save();
					}
					c.setValue(String(settings.maxFileSizeMiB));
				});
			});
		this.renderGuard(containerEl);
		new Setting(containerEl).setName(t("settings.sync-now")).addButton((b) =>
			b
				.setButtonText(t("settings.sync-now"))
				.setDisabled(!loggedIn || !root)
				.onClick(() => {
					host.syncNow();
				}),
		);
		const suspension = host.getSuspension();
		new Setting(containerEl)
			.setName(t("settings.suspend"))
			.setDesc(
				suspension?.reason === "anomaly"
					? t("settings.suspended-anomaly", { detail: suspension.detail })
					: t("settings.suspend-desc"),
			)
			.addToggle((c) =>
				c.setValue(suspension !== null).onChange((v) => {
					host.setSuspended(v);
					this.render();
				}),
			);

		// Config folder (§8): per device, all off by default; plugin code only after an explicit confirmation.
		new Setting(containerEl)
			.setName(t("settings.config"))
			.setDesc(t("settings.config-desc", { dir: this.app.vault.configDir }))
			.setHeading();
		for (const key of CATEGORIES) {
			// Plugin code counts as on only with this device's own confirmation (a data.json box alone is ignored).
			const isOn = (): boolean => settings.config[key] && (key !== "plugins" || host.getPluginCodeConsent());
			new Setting(containerEl)
				.setName(t(`settings.config.${key}`))
				.setDesc(t(`settings.config.${key}-desc`))
				.addToggle((c) =>
					c.setValue(isOn()).onChange(async (v) => {
						if (isOn() === v) return;
						if (key === "plugins") {
							if (v && !(await this.confirmPluginCode())) {
								c.setValue(false);
								return;
							}
							host.setPluginCodeConsent(v);
						}
						settings.config = { ...settings.config, [key]: v };
						await this.save();
					}),
				);
		}

		// Exclusions (§8).
		new Setting(containerEl).setName(t("settings.exclude")).setHeading();
		new Setting(containerEl)
			.setDesc(t("settings.exclude-desc"))
			.setClass("obsidx-exclude")
			.addTextArea((c) => {
				c.setValue(settings.exclude.join("\n"));
				c.inputEl.rows = 6;
				// Saved on blur: every keystroke would change the scope hash and forget rows (§6).
				this.onCommit(c.inputEl, () => {
					const globs = parseExcludes(c.getValue());
					if (globs.join("\n") !== settings.exclude.join("\n")) {
						settings.exclude = globs;
						void this.save();
					}
					c.setValue(settings.exclude.join("\n"));
				});
			});
	}

	/** Mass-delete guard (§6): off by default; its limits are shown only when it is on. */
	private renderGuard(containerEl: HTMLElement): void {
		const { settings } = this.host;
		new Setting(containerEl)
			.setName(t("settings.guard"))
			.setDesc(t("settings.guard-desc"))
			.addToggle((c) =>
				c.setValue(settings.massDelete.enabled).onChange(async (v) => {
					settings.massDelete = { ...settings.massDelete, enabled: v };
					await this.save();
					this.render();
				}),
			);
		if (!settings.massDelete.enabled) return;
		for (const kind of ["count", "percent"] as const) {
			new Setting(containerEl)
				.setName(t(`settings.guard.${kind}`))
				.setDesc(t(`settings.guard.${kind}-desc`))
				.addText((c) => {
					c.inputEl.type = "number";
					const shown = (): string => String(settings.massDelete[kind] ?? "");
					c.setValue(shown());
					// Saved on blur: a half-typed limit never reaches the engine.
					this.onCommit(c.inputEl, () => {
						const v = parseDeleteLimit(c.getValue(), kind);
						if (v !== undefined && v !== settings.massDelete[kind]) {
							settings.massDelete = { ...settings.massDelete, [kind]: v };
							void this.save();
						}
						c.setValue(shown());
					});
				});
		}
	}

	private confirmPluginCode(): Promise<boolean> {
		return ConfirmModal.ask(this.app, {
			title: t("plugins.title"),
			body: [t("plugins.body1"), t("plugins.body2")],
			confirmText: t("plugins.confirm"),
			warning: true,
		});
	}
}
