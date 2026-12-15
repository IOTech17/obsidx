import { setTooltip } from "obsidian";

import type { RootStop } from "../../sync/root-guard";
import { t } from "../i18n";
import type { Suspension } from "../sync-controller";

/** Controller state shown to the user (integration plan §3). */
export type UiStatus =
	| { state: "signed-out" }
	| { state: "unlinked" }
	| { state: "starting" }
	| { state: "idle" }
	| { state: "syncing"; done: number; total: number }
	| { state: "paused" }
	| { state: "stopped"; reason: RootStop }
	| { state: "auth" }
	| { state: "offline" }
	| { state: "error" }
	| { state: "suspended"; suspension: Suspension };

/** Status text (§9): idle / sync n/m / k conflicts / ⚠ paused / ⚠ remote not found / suspended. */
function statusText(status: UiStatus, conflicts: number): string {
	let text: string;
	if (status.state === "syncing")
		text =
			status.total > 0
				? t("status.syncing", { done: status.done, total: status.total })
				: t("status.syncing-start");
	else if (status.state === "suspended")
		text = t(status.suspension.reason === "anomaly" ? "status.suspended-anomaly" : "status.suspended");
	else text = t(`status.${status.state}`);
	if (conflicts > 0) {
		text += ` · ${conflicts === 1 ? t("status.conflict-one") : t("status.conflicts", { count: conflicts })}`;
	}
	return text;
}

/**
 * Status bar item plus the ribbon icon's tooltip and badge. Mobile has no status bar (`addStatusBarItem` elements
 * are not shown), so the ribbon tooltip carries the same text there and a badge marks a state needing the user;
 * the plugin adds a persistent Notice for those states (AttentionNotice).
 * A click on either calls `onClick` with the current status, so the plugin picks the action (log in, review the
 * paused deletions, open the conflicts…).
 */
export class StatusBar {
	private status: UiStatus = { state: "signed-out" };
	private conflicts = 0;

	constructor(
		private readonly itemEl: HTMLElement | null,
		private readonly ribbonEl: HTMLElement | null,
		onClick: (status: UiStatus, conflicts: number) => void,
	) {
		if (itemEl) {
			itemEl.addClass("obsidx-status", "mod-clickable");
			itemEl.addEventListener("click", () => {
				onClick(this.status, this.conflicts);
			});
		}
		this.render();
	}

	set(status: UiStatus): void {
		this.status = status;
		this.render();
	}

	setConflicts(count: number): void {
		this.conflicts = count;
		this.render();
	}

	private render(): void {
		const text = statusText(this.status, this.conflicts);
		const warn = ["paused", "stopped", "auth", "error", "suspended"].includes(this.status.state);
		if (this.itemEl) {
			this.itemEl.setText(text);
			this.itemEl.toggleClass("obsidx-status-warning", warn);
		}
		if (this.ribbonEl) {
			setTooltip(this.ribbonEl, `${t("ribbon.sync")}\n${text}`);
			// The badge is what shows a state needing the user on mobile, where there is no status bar.
			this.ribbonEl.toggleClass("obsidx-attention", warn);
		}
	}
}
