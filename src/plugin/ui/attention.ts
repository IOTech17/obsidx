import { Notice } from "obsidian";

import type { RootStop } from "../../sync/root-guard";
import { type MessageKey, t } from "../i18n";
import type { UiStatus } from "./status-bar";

/** Message of each stop reason (§2 step 2, §6). */
export const STOP_NOTICE: Record<RootStop, MessageKey> = {
	"root-missing": "notice.stopped.root-missing",
	"root-emptied": "notice.stopped.root-emptied",
	"obsidx-missing": "notice.stopped.marker",
	"marker-missing": "notice.stopped.marker",
};

/** Text of the persistent alert of a state that needs the user, or null when it needs nothing. */
function alertText(status: UiStatus): string | null {
	if (status.state === "paused") return t("attention.paused");
	if (status.state === "auth") return t("attention.auth");
	// A manual suspension is the user's own choice: the status bar and the ribbon badge show it, no alert.
	if (status.state === "suspended" && status.suspension.reason === "anomaly")
		return t("attention.anomaly", { detail: status.suspension.detail });
	if (status.state === "stopped") return t(STOP_NOTICE[status.reason]);
	return null;
}

/** States in which nothing waits for the user any more: the alert goes away. */
const RESOLVED: ReadonlySet<UiStatus["state"]> = new Set(["idle", "signed-out", "unlinked"]);

/**
 * Whether the alert-free status `next` ends the alert of `pending`. Auth and stopped block sync: a cycle or a
 * restart after them comes from the user (login, sync now, recreate marker), so any other state ends them, and
 * they come back if they still apply. A pause does not block cycles: only a restart ends it (a rebuilt engine
 * drops its pauses).
 */
function resolves(pending: UiStatus, next: UiStatus): boolean {
	if (RESOLVED.has(next.state)) return true;
	return pending.state !== "paused" || next.state === "starting";
}

/**
 * Persistent Notice while sync waits for the user (paused deletions, stopped, session expired, automatic pause on
 * a server anomaly), so these states
 * are visible on mobile, where there is no status bar. Tapping it runs `onTap` (review, log in…). It is shown
 * once per state, kept through the states that do not resolve it (see {@link resolves}), hidden once resolved,
 * and shown again by {@link reshow} (mobile resume) until then.
 */
export class AttentionNotice {
	private notice: Notice | null = null;
	/** The state the alert is about, or null when nothing waits. */
	private pending: UiStatus | null = null;

	constructor(private readonly onTap: (status: UiStatus) => void) {}

	/** Follows the sync status. */
	set(status: UiStatus): void {
		if (alertText(status) === null) {
			if (this.pending === null || resolves(this.pending, status)) {
				this.pending = null;
				this.hide();
			}
			return;
		}
		const same = this.pending !== null && JSON.stringify(status) === JSON.stringify(this.pending);
		this.pending = status;
		if (!same) this.show();
	}

	/** Shows the alert again if its state is still unresolved (the user may have dismissed it). */
	reshow(): void {
		if (this.pending !== null) this.show();
	}

	hide(): void {
		this.notice?.hide();
		this.notice = null;
	}

	private show(): void {
		const status = this.pending;
		const text = status === null ? null : alertText(status);
		if (status === null || text === null) return;
		this.hide();
		const notice = new Notice(text, 0);
		notice.containerEl.addEventListener("click", () => {
			notice.hide();
			if (this.notice === notice) this.notice = null;
			this.onTap(status);
		});
		this.notice = notice;
	}
}
