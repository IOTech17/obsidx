/**
 * Plugin entry: wires the Internxt client, the stored session, the vault adapters, the sync engine, the
 * controller and the UI (integration plan §1-§4). Only this folder imports `obsidian`.
 */
import { getLanguage, Notice, Platform, Plugin, TFile, type WorkspaceLeaf } from "obsidian";

import { UnauthorizedError } from "../internxt/api";
import { InternxtClient, TfaRequiredError } from "../internxt/client";
import { InternxtHttpError } from "../internxt/http";
import { runSelfTest } from "../internxt/selftest";
import { SyncEngine } from "../sync/engine";
import { classify } from "../sync/errors";
import { newOpId } from "../sync/journal";
import { deleteDb, kvDatabaseName, openIndexedDbKv } from "../sync/kv-indexeddb";
import { inspectRoot, openVault, recreateMarker } from "../sync/link";
import { makeInScope, type ScopeSettings } from "../sync/scope";
import type { DeviceProfile, KvStore, MassDeleteLimits, SyncRemote } from "../sync/types";
import { ObsidianEditorHost } from "./editor-host";
import { initI18n, t } from "./i18n";
import {
	type DeviceSettings,
	loadDeviceSettings,
	localInstanceStore,
	localStaleSecretFlag,
	localSuspensionStore,
	saveDeviceSettings,
} from "./local-state";
import {
	defaultDeviceName,
	deviceProfile,
	probeRemoteCaps,
	type TransferCaps,
	webClock,
	webRandomBytes,
	withCycleLock,
} from "./platform-info";
import { runPlatformProbe } from "./platform-probe";
import {
	appSecretStorage,
	memorySessionStore,
	pickSessionStore,
	resumeSession,
	type SessionBackends,
	type SessionStore,
} from "./session-store";
import { massDeleteLimits, migrateSettings, type ObsidxSettings, scopeSettings } from "./settings";
import { type ControllerHooks, type OpenResult, SyncController } from "./sync-controller";
import { obsidianTransport } from "./transport";
import { AttentionNotice, STOP_NOTICE } from "./ui/attention";
import { conflictOriginal } from "./ui/conflict-name";
import { ConflictsView, VIEW_TYPE_CONFLICTS } from "./ui/conflicts-view";
import { LogView, SyncLog, VIEW_TYPE_LOG } from "./ui/log-view";
import {
	ConfirmModal,
	LinkModal,
	LoginModal,
	type LoginRequest,
	type LoginResult,
	MassDeleteModal,
	ReportModal,
} from "./ui/modals";
import { defaultRootPath, formatRootPath } from "./ui/root-path";
import { ObsidxSettingTab } from "./ui/settings-tab";
import { StatusBar, type UiStatus } from "./ui/status-bar";
import { VersionsModal } from "./ui/versions-modal";
import { type LocalCaps, ObsidianVaultFs, probeLocalCaps } from "./vault-fs";
import { forgetLink, readRootPath, readVaultId, writeRootPath } from "./vault-link";
import { versionsHost } from "./versions";

const isConflict = (path: string): boolean => conflictOriginal(path) !== null;

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

export default class ObsidxPlugin extends Plugin {
	settings: ObsidxSettings = migrateSettings(null);
	client!: InternxtClient;
	controller!: SyncController;
	readonly syncLog = new SyncLog();
	private device: DeviceSettings = { deviceName: "", rememberMe: true, pluginCodeConsent: false };
	private fs!: ObsidianVaultFs;
	private host!: ObsidianEditorHost;
	private store!: SessionStore;
	/** The instanceId the session store is keyed on (§2). */
	private sessionInstance = "";
	private statusBar!: StatusBar;
	/** Persistent alert of a state needing the user (paused, stopped, auth), visible on mobile too. */
	private attention!: AttentionNotice;
	/** Remote root of the linked vault, or null when not linked. */
	private linkedRootPath: string[] | null = null;
	/** The open database of the running engine, for *Recréer le marqueur* and the previous versions. */
	private kv: KvStore | null = null;
	/** Device profile of the running engine (transfer caps), for the previous versions (§7). */
	private profile: DeviceProfile | null = null;
	/** Chunked-transfer capabilities of this mobile device, probed once per load (chunked-plan §4). */
	private localCaps: LocalCaps | null = null;
	/** Same, of the server through this transport; an "unknown" is probed again at the next engine build. */
	private remoteCaps: Pick<TransferCaps, "rangedDownload" | "etag"> | null = null;
	/** Scope and merge settings the engine was built with; a change rebuilds it. */
	private engineKey = "";
	private unloaded = false;

	/** The Internxt client; tests replace it. */
	protected createClient(): InternxtClient {
		return new InternxtClient(obsidianTransport);
	}

	/** IndexedDB of this window; tests replace it. */
	protected indexedDb(): IDBFactory {
		return indexedDB;
	}

	async onload(): Promise<void> {
		initI18n(getLanguage());
		this.settings = migrateSettings(await this.loadData());
		this.device = loadDeviceSettings(this.app);
		this.fs = new ObsidianVaultFs(this.app.vault.adapter);
		this.host = new ObsidianEditorHost(this.app, (ref) => {
			this.registerEvent(ref);
		});
		this.client = this.createClient();
		// A server item without a usable shape is dropped from listings and deltas (SEC-07): logged, and sync is
		// paused (§9 "Suspension"): the item may be a change the engine would miss.
		this.client.onInvalidItem(({ operation, uuid, reason }) => {
			this.syncLog.add(t("synclog.invalid-item", { operation, uuid: uuid ?? t("synclog.no-uuid"), reason }));
			this.controller.reportAnomaly(`${operation}: ${reason}`);
		});
		this.sessionInstance = this.ensureInstanceId();
		this.store = await pickSessionStore(this.device.rememberMe, this.sessionBackends(), this.sessionInstance);
		// Every new session (login, refreshed token) is saved; a dropped one is wiped (§2).
		const unsubscribe = this.client.onSessionChange((session) => {
			(session ? this.store.save(session) : this.store.clear()).catch((e: unknown) => {
				this.syncLog.add(t("synclog.session-store", { error: errorName(e) }));
			});
		});
		this.register(unsubscribe);
		this.engineKey = this.currentEngineKey();
		this.controller = this.buildController();

		this.registerView(VIEW_TYPE_CONFLICTS, (leaf) => new ConflictsView(leaf, isConflict));
		this.registerView(VIEW_TYPE_LOG, (leaf) => new LogView(leaf, this.syncLog));
		const ribbon = this.addRibbonIcon("refresh-cw", t("ribbon.sync"), () => {
			this.syncNow();
		});
		this.statusBar = new StatusBar(this.addStatusBarItem(), ribbon, (status, conflicts) => {
			this.onStatusClick(status, conflicts);
		});
		this.attention = new AttentionNotice((status) => {
			if (status.state !== "stopped") this.onStatusClick(status, 0);
		});
		this.register(() => {
			this.attention.hide();
		});
		this.register(
			this.controller.onStatus((s) => {
				this.setUiStatus(s);
				if (s.state === "idle") this.refreshConflictCount();
			}),
		);
		this.addSettingTab(new ObsidxSettingTab(this.app, this, this.settingsHost()));
		this.addCommands();
		this.registerTriggers();
		this.app.workspace.onLayoutReady(() => void this.startup());
	}

	onunload(): void {
		this.unloaded = true;
		void this.controller.stop();
	}

	// ------------------------------------------------------------ startup and session

	/** The instanceId of this vault registration, drawn on first run so the session can be keyed on it. */
	private ensureInstanceId(): string {
		const store = localInstanceStore(this.app);
		const id = store.load();
		if (id !== null) return id;
		const fresh = newOpId(webRandomBytes);
		store.save(fresh);
		return fresh;
	}

	/** Session backends of this platform: secretStorage from Obsidian 1.11.4, encrypted IndexedDB before (§2). */
	private sessionBackends(): SessionBackends {
		return {
			secrets: appSecretStorage(this.app),
			idb: this.indexedDb(),
			staleSecret: localStaleSecretFlag(this.app),
		};
	}

	private async startup(): Promise<void> {
		this.linkedRootPath = await this.linkedRoot();
		const resumed = await resumeSession(this.store, this.client, Date.now());
		if (this.unloaded) return;
		if (resumed === "auth") {
			this.setUiStatus({ state: "auth" });
			return;
		}
		if (resumed === "restored") {
			// Network failures stay quiet (the half-life refresh covers them); a rejected token asks for a login.
			this.client.refreshToken().catch(async (e: unknown) => {
				if (classify(e) !== "auth") return;
				this.client.logout();
				await this.controller.stop();
				this.setUiStatus({ state: "auth" });
			});
		}
		await this.controller.start();
	}

	private async linkedRoot(): Promise<string[] | null> {
		if ((await readVaultId(this.fs)) === null) return null;
		return (await readRootPath(this.fs)) ?? defaultRootPath(this.app.vault.getName());
	}

	/** openVault may draw a new instanceId (copied database, §1): the session follows it. */
	private async rekeySession(): Promise<void> {
		const id = localInstanceStore(this.app).load();
		if (id === null || id === this.sessionInstance) return;
		const old = this.store;
		this.sessionInstance = id;
		this.store = await pickSessionStore(this.device.rememberMe, this.sessionBackends(), id);
		if (this.client.isLoggedIn) await this.store.save(this.client.requireSession());
		await old.clear();
	}

	private openLogin(): void {
		new LoginModal(this.app, { email: this.settings.email, rememberMe: this.device.rememberMe }, (r) =>
			this.login(r),
		).open();
	}

	protected async login(r: LoginRequest): Promise<LoginResult> {
		if (!r.email) return { outcome: "bad-credentials" };
		if (r.rememberMe !== this.device.rememberMe) await this.setRememberMe(r.rememberMe);
		try {
			await this.client.login(r.email, r.password, r.tfa || undefined);
		} catch (e) {
			if (e instanceof TfaRequiredError) return { outcome: "tfa-required" };
			// Only the server's 401 means wrong credentials; anything else (network, crypto, platform) is a
			// failure whose type is shown and logged so it can be diagnosed. Never the message: it may carry server text.
			const detail = loginFailureDetail(e);
			this.syncLog.add(t("synclog.login-failed", { detail }));
			console.warn(`Internxt Drive Sync: login failed (${detail})`);
			return { outcome: e instanceof UnauthorizedError ? "bad-credentials" : "failed", detail };
		}
		if (r.email !== this.settings.email) {
			this.settings.email = r.email;
			await this.saveSettings();
		}
		new Notice(t("notice.login-ok"));
		this.controller.requestCycle("manual");
		return { outcome: "ok" };
	}

	private async logout(): Promise<void> {
		this.client.logout();
		await this.store.clear();
		await this.controller.stop("signed-out");
		new Notice(t("notice.logged-out"));
	}

	protected async setRememberMe(value: boolean): Promise<void> {
		this.device.rememberMe = value;
		saveDeviceSettings(this.app, this.device);
		// A session change (token refresh) during the switch lands here, never in a backend being wiped.
		this.store = memorySessionStore();
		this.store = await pickSessionStore(value, this.sessionBackends(), this.sessionInstance);
		if (value && this.client.isLoggedIn) await this.store.save(this.client.requireSession());
	}

	private deviceName(): string {
		return this.device.deviceName || defaultDeviceName();
	}

	// ------------------------------------------------------------ engine and controller

	private currentEngineKey(): string {
		return JSON.stringify([
			this.scopeHash(),
			this.settings.mergeMarkdown,
			massDeleteLimits(this.settings) ?? null,
			this.settings.proofDelaySec,
			this.settings.maxFileSizeMiB,
		]);
	}

	/** The effective scope: the settings plus this device's plugin-code consent (§8). */
	private scope(): ScopeSettings {
		return scopeSettings(this.settings, this.app.vault.configDir, this.device.pluginCodeConsent);
	}

	private scopeHash(): string {
		const s = this.scope();
		const config = Object.fromEntries(Object.entries(s.config).sort(([a], [b]) => a.localeCompare(b)));
		return JSON.stringify({ configDir: s.configDir, config, exclude: s.exclude });
	}

	private remote(): SyncRemote {
		return this.client;
	}

	/** Opens the linked vault and builds the engine (controller `open`). */
	private async openEngine(): Promise<OpenResult> {
		if (!this.client.isLoggedIn) return { ok: false, reason: "signed-out" };
		if ((await readVaultId(this.fs)) === null) return { ok: false, reason: "unlinked" };
		const idb = this.indexedDb();
		const opened: { close(): void }[] = [];
		const scopeHash = this.scopeHash();
		const linked = await openVault({
			remote: this.remote(),
			fs: this.fs,
			instance: localInstanceStore(this.app),
			openKv: async (name) => {
				const kv = await openIndexedDbKv(idb, name);
				opened.push(kv);
				return kv;
			},
			clock: webClock,
			randomBytes: webRandomBytes,
			accountRootUuid: this.client.requireSession().rootFolderUuid,
			vaultName: this.app.vault.getName(),
			rootPath: (await readRootPath(this.fs)) ?? defaultRootPath(this.app.vault.getName()),
			scopeHash,
		});
		const closeAll = (): void => {
			for (const kv of opened) kv.close();
		};
		if (!linked.ok) {
			closeAll();
			return { ok: false, reason: linked.reason };
		}
		await this.rekeySession();
		const inScope = makeInScope(this.scope());
		const caps = await this.transferCaps(linked.meta.vaultJsonUuid);
		const device = deviceProfile(
			this.deviceName(),
			linked.meta.caseSensitive,
			caps,
			this.settings.maxFileSizeMiB * 1024 * 1024,
		);
		const engine = new SyncEngine({
			remote: this.remote(),
			fs: new ObsidianVaultFs(this.app.vault.adapter, caps),
			host: this.host,
			kv: linked.kv,
			clock: webClock,
			device,
			inScope,
			scopeHash,
			randomBytes: webRandomBytes,
			mirrorText: linked.mirrorText,
			mergeMarkdown: this.settings.mergeMarkdown,
			proofDelayMs: this.settings.proofDelaySec * 1000,
			configDir: this.app.vault.configDir,
			...this.guardDeps(),
		});
		this.kv = linked.kv;
		this.profile = device;
		this.engineKey = this.currentEngineKey();
		return {
			ok: true,
			engine,
			lockName: `obsidx:${linked.meta.linkedVaultId}:${linked.meta.instanceId}`,
			inScope,
			close: () => {
				if (this.kv === linked.kv) {
					this.kv = null;
					this.profile = null;
				}
				closeAll();
			},
		};
	}

	/** The mass-delete guard of the settings (§6), off by default. */
	private guardDeps(): { massDelete?: MassDeleteLimits } {
		const limits = massDeleteLimits(this.settings);
		return limits ? { massDelete: limits } : {};
	}

	/**
	 * What the chunked paths need (local appendBinary and ranged or streamed read, ranged GET and ETag through
	 * requestUrl). Without all of them the profile keeps the whole-file caps: 20 MiB on mobile, 100 MiB − 1 on
	 * desktop (§7).
	 */
	private async transferCaps(markerUuid: string): Promise<TransferCaps> {
		this.localCaps ??= await probeLocalCaps(this.app.vault.adapter);
		let remote = this.remoteCaps;
		if (remote === null || remote.rangedDownload === "unknown" || remote.etag === "unknown") {
			remote = await probeRemoteCaps(this.client, markerUuid);
			this.remoteCaps = remote;
		}
		const caps: TransferCaps = { ...this.localCaps, ...remote };
		this.syncLog.add(t("synclog.transfer-caps", { caps: JSON.stringify(caps) }));
		return caps;
	}

	private buildController(): SyncController {
		const hooks: ControllerHooks = {
			// The status listener shows the persistent alert of auth and stopped (AttentionNotice).
			authRequired: () => undefined,
			massDeletePaused: (pauses) => {
				new MassDeleteModal(this.app, pauses, () => {
					this.controller.confirmMassDelete(pauses);
				}).open();
			},
			stopped: () => undefined,
			conflicts: (paths) => {
				new Notice(t("notice.conflicts", { count: paths.length }));
				this.refreshConflictCount();
			},
			merged: (paths) => {
				const [one] = paths;
				new Notice(
					paths.length === 1 && one !== undefined
						? t("notice.merged", { path: one })
						: t("notice.merged-many", { count: paths.length }),
				);
			},
			restores: (restored, blocked, notRun) => {
				if (restored.length > 0) new Notice(t("notice.restored", { paths: restored.join(", ") }));
				if (blocked.length > 0) new Notice(t("notice.restore-blocked", { paths: blocked.join(", ") }), 10000);
				if (notRun.length > 0) new Notice(t("notice.restore-not-run", { paths: notRun.join(", ") }), 10000);
			},
			foldersRecreated: (paths) => {
				new Notice(t("notice.folders-recreated", { count: paths.length, paths: paths.join(", ") }));
			},
			fileFolderCollisions: (paths) => {
				new Notice(t("notice.file-folder-collision", { paths: paths.join(", ") }), 15000);
			},
			failed: () => {
				new Notice(t("notice.error"));
			},
			// The status listener shows the persistent alert of the automatic pause (AttentionNotice).
			autoSuspended: () => undefined,
			syncSuspended: () => {
				new Notice(t("notice.suspended"));
			},
			log: (line) => {
				this.syncLog.add(line);
			},
		};
		return new SyncController({
			open: () => this.openEngine(),
			withLock: withCycleLock,
			recreateMarker: () => this.recreateMarker(),
			timers: {
				setTimeout: (fn, ms) => window.setTimeout(fn, ms),
				clearTimeout: (id) => {
					window.clearTimeout(id);
				},
				now: () => Date.now(),
			},
			isOnline: () => navigator.onLine,
			debounceMs: () => this.settings.debounceSec * 1000,
			suspension: localSuspensionStore(this.app),
			hooks,
		});
	}

	/** Recreates the remote marker (§6); called by the controller after the user confirmed. */
	private async recreateMarker(): Promise<void> {
		let kv = this.kv;
		let close: (() => void) | null = null;
		const vaultId = await readVaultId(this.fs);
		const instanceId = localInstanceStore(this.app).load();
		if (kv === null && vaultId !== null && instanceId !== null && this.client.isLoggedIn) {
			const opened = await openIndexedDbKv(this.indexedDb(), kvDatabaseName(vaultId, instanceId));
			kv = opened;
			close = () => {
				opened.close();
			};
		}
		try {
			const result =
				kv === null
					? "not-linked"
					: await recreateMarker({ remote: this.remote(), fs: this.fs, clock: webClock }, kv);
			const notices = {
				recreated: "notice.marker-recreated",
				"not-linked": "notice.marker-not-linked",
				"root-missing": "notice.marker-root-missing",
				foreign: "notice.marker-foreign",
			} as const;
			new Notice(t(notices[result]));
		} finally {
			close?.();
		}
	}

	private async confirmRecreateMarker(): Promise<void> {
		if (!this.client.isLoggedIn) {
			new Notice(t("notice.login-first"));
			return;
		}
		const ok = await ConfirmModal.ask(this.app, {
			title: t("marker.title"),
			body: [t("marker.body")],
			confirmText: t("marker.confirm"),
			warning: true,
		});
		if (ok) await this.controller.recreateMarker();
	}

	/** Rebuilds the engine when the scope, merge, guard, proof delay or file size settings changed (between cycles). */
	private async onSettingsSaved(): Promise<void> {
		const key = this.currentEngineKey();
		if (key === this.engineKey) return;
		this.engineKey = key;
		const state = this.controller.status().state;
		if (state !== "signed-out" && state !== "unlinked") await this.controller.rebuild();
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		await this.onSettingsSaved();
	}

	// ------------------------------------------------------------ link, relink, unlink (§4)

	private async openLink(): Promise<void> {
		if (!this.client.isLoggedIn) {
			new Notice(t("notice.login-first"));
			return;
		}
		// Already linked: choosing another folder is a relink (confirmation, then a fresh link state).
		if ((await readVaultId(this.fs)) !== null) {
			await this.relink();
			return;
		}
		await new Promise<void>((resolve) => {
			const modal = new LinkModal(this.app, {
				vaultName: this.app.vault.getName(),
				deviceName: this.deviceName(),
				inspect: (rootPath) =>
					inspectRoot(
						{
							remote: this.remote(),
							clock: webClock,
							accountRootUuid: this.client.requireSession().rootFolderUuid,
						},
						rootPath,
					),
				link: async ({ deviceName, rootPath }) => {
					await this.setDeviceName(deviceName);
					return this.link(rootPath);
				},
			});
			const onClose = modal.onClose.bind(modal);
			modal.onClose = () => {
				onClose();
				resolve();
			};
			modal.open();
		});
	}

	/** Links this vault to `rootPath` (created when missing), then syncs at once. */
	async link(rootPath: readonly string[]): Promise<boolean> {
		// openVault keeps an existing link whatever `rootPath` says: never report a folder it does not use.
		if ((await readVaultId(this.fs)) !== null) return false;
		await this.controller.stop("unlinked");
		const opened: { close(): void }[] = [];
		const idb = this.indexedDb();
		try {
			const linked = await openVault({
				remote: this.remote(),
				fs: this.fs,
				instance: localInstanceStore(this.app),
				openKv: async (name) => {
					const kv = await openIndexedDbKv(idb, name);
					opened.push(kv);
					return kv;
				},
				clock: webClock,
				randomBytes: webRandomBytes,
				accountRootUuid: this.client.requireSession().rootFolderUuid,
				vaultName: this.app.vault.getName(),
				rootPath,
				scopeHash: this.scopeHash(),
			});
			if (!linked.ok) return false;
		} finally {
			for (const kv of opened) kv.close();
		}
		await writeRootPath(this.fs, rootPath);
		this.linkedRootPath = [...rootPath];
		new Notice(t("notice.linked", { root: formatRootPath(rootPath) }));
		await this.controller.start(0);
		return true;
	}

	private async relink(): Promise<void> {
		// Logged out, the link modal cannot open: forgetting the link first would only unlink the vault.
		if (!this.client.isLoggedIn) {
			new Notice(t("notice.login-first"));
			return;
		}
		const ok = await ConfirmModal.ask(this.app, { title: t("relink.title"), body: [t("relink.body")] });
		if (!ok) return;
		await this.forgetLinkHere();
		await this.openLink();
	}

	/**
	 * Stops sync and forgets the link on this device, sync database included: a later link to the same remote
	 * folder must start from a first-sync union, never from a base that predates this device's changes (§6).
	 */
	private async forgetLinkHere(): Promise<void> {
		await this.controller.stop("unlinked");
		const vaultId = await readVaultId(this.fs);
		const instanceId = localInstanceStore(this.app).load();
		await forgetLink(this.fs);
		this.linkedRootPath = null;
		if (vaultId !== null && instanceId !== null)
			await deleteDb(this.indexedDb(), kvDatabaseName(vaultId, instanceId));
	}

	private async unlink(): Promise<void> {
		const ok = await ConfirmModal.ask(this.app, {
			title: t("unlink.title"),
			body: [t("unlink.body")],
			confirmText: t("unlink.confirm"),
			warning: true,
		});
		if (!ok) return;
		await this.forgetLinkHere();
		new Notice(t("notice.unlinked"));
	}

	private async setDeviceName(name: string): Promise<void> {
		if (name === this.device.deviceName) return;
		this.device.deviceName = name;
		saveDeviceSettings(this.app, this.device);
		const state = this.controller.status().state;
		if (state !== "signed-out" && state !== "unlinked") await this.controller.rebuild();
	}

	private settingsHost() {
		return {
			settings: this.settings,
			saveSettings: () => this.saveSettings(),
			isLoggedIn: () => this.client.isLoggedIn,
			login: async () => {
				this.openLogin();
				return Promise.resolve();
			},
			logout: () => this.logout(),
			getPluginCodeConsent: () => this.device.pluginCodeConsent,
			setPluginCodeConsent: (v: boolean) => {
				this.device.pluginCodeConsent = v;
				saveDeviceSettings(this.app, this.device);
			},
			getRememberMe: () => this.device.rememberMe,
			setRememberMe: (v: boolean) => this.setRememberMe(v),
			getDeviceName: () => this.deviceName(),
			setDeviceName: (v: string) => this.setDeviceName(v),
			linkedRoot: () => this.linkedRootPath,
			link: () => this.openLink(),
			relink: () => this.relink(),
			unlink: () => this.unlink(),
			syncNow: () => {
				this.syncNow();
			},
			getSuspension: () => this.controller.suspension(),
			setSuspended: (v: boolean) => {
				if (v) this.controller.suspend();
				else this.resumeSync();
			},
		};
	}

	/** Lifts the suspension of this device and runs a cycle (§9 "Suspension"). */
	private resumeSync(): void {
		if (this.controller.suspension() === null) return;
		this.controller.resume();
		new Notice(t("notice.resumed"));
	}

	/** Asks before resuming: an automatic pause explains why it happened (§9 "Suspension"). */
	private async confirmResume(): Promise<void> {
		const s = this.controller.suspension();
		if (s === null) return;
		const ok = await ConfirmModal.ask(this.app, {
			title: t("resume.title"),
			body: [s.reason === "anomaly" ? t("resume.body-anomaly", { detail: s.detail }) : t("resume.body")],
			confirmText: t("resume.confirm"),
		});
		if (ok) this.resumeSync();
	}

	// ------------------------------------------------------------ triggers, commands, views

	private syncNow(): void {
		if (!this.client.isLoggedIn) this.openLogin();
		else if (this.linkedRootPath === null) void this.openLink();
		else this.controller.requestCycle("manual");
	}

	private registerTriggers(): void {
		const { vault, workspace } = this.app;
		const changed = (path: string): void => {
			this.controller.notifyChange(path);
		};
		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(
				vault.on("create", (f) => {
					changed(f.path);
				}),
			);
			this.registerEvent(
				vault.on("modify", (f) => {
					changed(f.path);
				}),
			);
			this.registerEvent(
				vault.on("delete", (f) => {
					changed(f.path);
				}),
			);
			this.registerEvent(
				// Both sides: a move out of the scope is a change of the old, in-scope path.
				vault.on("rename", (f, oldPath) => {
					changed(f.path);
					changed(oldPath);
				}),
			);
		});
		this.registerEvent(
			workspace.on("editor-change", (_editor, info) => {
				if (info.file) changed(info.file.path);
			}),
		);
		this.registerDomEvent(activeDocument, "visibilitychange", () => {
			if (activeDocument.visibilityState !== "visible") return;
			this.controller.notifyVisible();
			// Mobile has no status bar: an unresolved pause, stop or expired session is shown again on resume.
			if (Platform.isMobile) this.attention.reshow();
		});
		this.registerDomEvent(window, "online", () => {
			this.controller.notifyOnline();
		});
	}

	private addCommands(): void {
		this.addCommand({
			id: "sync-now",
			name: t("cmd.sync-now"),
			callback: () => {
				this.syncNow();
			},
		});
		this.addCommand({
			id: "suspend-sync",
			name: t("cmd.suspend"),
			checkCallback: (checking) => {
				if (this.controller.suspension() !== null) return false;
				if (!checking) this.controller.suspend();
				return true;
			},
		});
		this.addCommand({
			id: "resume-sync",
			name: t("cmd.resume"),
			checkCallback: (checking) => {
				if (this.controller.suspension() === null) return false;
				if (!checking) this.resumeSync();
				return true;
			},
		});
		this.addCommand({
			id: "login",
			name: t("cmd.login"),
			callback: () => {
				this.openLogin();
			},
		});
		this.addCommand({ id: "logout", name: t("cmd.logout"), callback: () => void this.logout() });
		this.addCommand({ id: "link", name: t("cmd.link"), callback: () => void this.openLink() });
		this.addCommand({ id: "unlink", name: t("cmd.unlink"), callback: () => void this.unlink() });
		this.addCommand({
			id: "recreate-marker",
			name: t("cmd.recreate-marker"),
			callback: () => void this.confirmRecreateMarker(),
		});
		this.addCommand({
			id: "review-paused-deletions",
			name: t("cmd.review-paused-deletions"),
			callback: () => {
				this.controller.reviewPaused();
			},
		});
		this.addCommand({
			id: "open-conflicts",
			name: t("cmd.open-conflicts"),
			callback: () => void this.openView(VIEW_TYPE_CONFLICTS),
		});
		this.addCommand({ id: "open-log", name: t("cmd.open-log"), callback: () => void this.openView(VIEW_TYPE_LOG) });
		this.addCommand({
			id: "run-platform-probe",
			name: t("cmd.run-platform-probe"),
			callback: () => void this.platformProbe(),
		});
		this.addCommand({ id: "self-test", name: t("cmd.self-test"), callback: () => void this.selfTest() });
		this.addCommand({
			id: "previous-versions",
			name: t("cmd.versions"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				if (!checking) this.openVersions(file.path);
				return true;
			},
		});
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile)) return;
				menu.addItem((item) =>
					item
						.setTitle(t("versions.menu"))
						.setIcon("history")
						.onClick(() => {
							this.openVersions(file.path);
						}),
				);
			}),
		);
	}

	/**
	 * The previous versions of `path` (§2 "Versions précédentes"), once a vault is open with a session. Suspended,
	 * only a Notice (v3.35): a suspension at startup never opens the vault, so it is checked first.
	 */
	private openVersions(path: string): void {
		if (this.controller.suspension() !== null) {
			new Notice(t("notice.suspended"));
			return;
		}
		const { kv, profile } = this;
		if (!kv || !profile || !this.client.isLoggedIn) {
			new Notice(t("versions.not-ready"));
			return;
		}
		const host = versionsHost({
			kv,
			remote: this.remote(),
			device: profile,
			restore: (req) => this.controller.restoreVersion(req),
			exists: (p) => this.app.vault.getAbstractFileByPath(p) !== null,
		});
		new VersionsModal(this.app, host, path).open();
	}

	private onStatusClick(status: UiStatus, conflicts: number): void {
		if (status.state === "auth" || status.state === "signed-out") this.openLogin();
		else if (status.state === "unlinked") void this.openLink();
		else if (status.state === "paused") this.controller.reviewPaused();
		else if (status.state === "suspended") void this.confirmResume();
		else if (status.state === "stopped") new Notice(t(STOP_NOTICE[status.reason]), 0);
		else if (conflicts > 0) void this.openView(VIEW_TYPE_CONFLICTS);
		else this.controller.requestCycle("manual");
	}

	/** Status bar, ribbon badge and persistent alert. */
	private setUiStatus(s: UiStatus): void {
		this.statusBar.set(s);
		this.attention.set(s);
	}

	private refreshConflictCount(): void {
		this.statusBar.setConflicts(this.app.vault.getFiles().filter((f) => isConflict(f.path)).length);
	}

	private async openView(type: string): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(type)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	private async platformProbe(): Promise<void> {
		new Notice(t("notice.probe-running"));
		const report = await runPlatformProbe(this.app, this.client, this.store.kind);
		new ReportModal(this.app, report).open();
	}

	/** Same steps as `npm run poc`; reports in the console, never secrets. */
	private async selfTest(): Promise<void> {
		if (!this.client.isLoggedIn) {
			new Notice(t("notice.login-first"));
			return;
		}
		new Notice(t("notice.selftest-start"));
		const ok = await runSelfTest(this.client, ({ step, ok, detail }) => {
			const line = `${ok ? "PASS" : "FAIL"} ${step}: ${detail}`;
			if (ok) console.debug(`Internxt Drive Sync self-test: ${line}`);
			else console.warn(`Internxt Drive Sync self-test: ${line}`);
		});
		new Notice(ok ? t("notice.selftest-ok") : t("notice.selftest-failed"), 10000);
	}
}

/** Error type, HTTP status and failing step of a login error, without its message (no secrets, no server text). */
function loginFailureDetail(e: unknown): string {
	if (e instanceof InternxtHttpError) return `${e.name} ${String(e.status)} ${e.operation}`;
	if (e instanceof Error) {
		// Our own login errors and the JavaScript engine's (TypeError…) name a step or a property, never a value.
		const builtIn = e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError;
		if (e.message.startsWith("login: ") || builtIn) return `${e.name}: ${e.message.slice(0, 120)}`;
		return e.name;
	}
	return typeof e;
}
