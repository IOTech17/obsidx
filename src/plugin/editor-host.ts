/**
 * EditorHost over the Obsidian API (docs/SYNC_DESIGN.md §2 "Écritures locales
 * sûres" steps 1, 2a, 2c): indexed notes are written through `vault.process`,
 * renamed through `vault.rename` and trashed through `fileManager.trashFile`,
 * so open editors follow and Obsidian's index stays coherent.
 *
 * `vault.rename`, not `fileManager.renameFile`: a rename replayed from another
 * device must not rewrite links here, those edits arrive through sync too.
 */
import { type App, type EventRef, type TAbstractFile, TextFileView, TFile, TFolder } from "obsidian";

import type { EditorHost, VaultEvent } from "../sync/types";
import { FsError, toFsError } from "./vault-fs";

/** Thrown inside `vault.process` to abort the write; recognised by identity. */
const CHANGED = new Error("obsidx: note changed during the write");

const parentOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export class ObsidianEditorHost implements EditorHost {
	/** Exact path → device time of its last `editor-change`. */
	private readonly keystrokes = new Map<string, number>();

	constructor(
		private readonly app: App,
		/** `Plugin.registerEvent`: every subscription is dropped on unload. */
		private readonly registerEvent: (ref: EventRef) => void,
		private readonly now: () => number = () => Date.now(),
	) {
		registerEvent(
			app.workspace.on("editor-change", (_editor, info) => {
				const path = info.file?.path;
				if (path !== undefined) this.keystrokes.set(path, this.now());
			}),
		);
		registerEvent(
			app.vault.on("rename", (file, oldPath) => {
				this.rekey(oldPath, file.path);
			}),
		);
	}

	/** Moves keystroke times along a renamed file or folder. */
	private rekey(oldPath: string, newPath: string): void {
		for (const [p, t] of [...this.keystrokes]) {
			let moved: string | undefined;
			if (p === oldPath) moved = newPath;
			else if (p.startsWith(`${oldPath}/`)) moved = newPath + p.slice(oldPath.length);
			if (moved === undefined) continue;
			this.keystrokes.delete(p);
			this.keystrokes.set(moved, t);
		}
	}

	private views(path: string): TextFileView[] {
		const found: TextFileView[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (view instanceof TextFileView && view.file?.path === path) found.push(view);
		});
		return found;
	}

	private file(path: string): TFile {
		const f = this.app.vault.getFileByPath(path);
		if (f === null) throw new FsError("ENOENT", path);
		return f;
	}

	isIndexed(path: string): boolean {
		return this.app.vault.getFileByPath(path) !== null;
	}

	async flushOpenViews(path: string): Promise<void> {
		for (const view of this.views(path)) {
			try {
				await view.save();
			} catch (e) {
				throw toFsError(e, path);
			}
		}
	}

	openViewData(path: string): string[] {
		return this.views(path).map((v) => v.getViewData());
	}

	lastKeystroke(path: string): number | undefined {
		return this.keystrokes.get(path);
	}

	async readNote(path: string): Promise<string> {
		const f = this.file(path);
		try {
			return await this.app.vault.read(f);
		} catch (e) {
			throw toFsError(e, path);
		}
	}

	async processNote(path: string, expected: string, next: string, mtime?: number): Promise<"written" | "aborted"> {
		const f = this.file(path);
		const options = mtime === undefined ? undefined : { mtime };
		try {
			await this.app.vault.process(
				f,
				(data) => {
					if (data !== expected) throw CHANGED;
					return next;
				},
				options,
			);
			return "written";
		} catch (e) {
			if (e === CHANGED) return "aborted";
			throw toFsError(e, path);
		}
	}

	async renameIndexed(from: string, to: string): Promise<void> {
		const f = this.file(from);
		try {
			await this.ensureFolder(parentOf(to));
			await this.app.vault.rename(f, to);
		} catch (e) {
			throw toFsError(e, to);
		}
	}

	/** Creates the missing ancestors of `dir` through the vault, so its index knows them. */
	private async ensureFolder(dir: string): Promise<void> {
		if (dir === "") return;
		const parts = dir.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const p = parts.slice(0, i).join("/");
			if (this.app.vault.getAbstractFileByPath(p) !== null) continue;
			// On disk but not indexed yet (made through the adapter): the index catches up by itself.
			if (await this.app.vault.adapter.exists(p)) continue;
			await this.app.vault.createFolder(p);
		}
	}

	async trashFile(path: string): Promise<void> {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (f === null) throw new FsError("ENOENT", path);
		try {
			await this.app.fileManager.trashFile(f);
		} catch (e) {
			throw toFsError(e, path);
		}
	}

	/**
	 * File events, plus folder renames (`kind: "folder"`, §2 "Dossiers"): Obsidian then also reports every
	 * descendant, each with its own event. Folder creations and deletions are left to the scan. From layout-ready
	 * on (the vault load's `create` flood is skipped). Not routed through
	 * `registerEvent`: the engine attaches again on every rebuild, and the returned detach (called by the
	 * controller's stop, also on unload) is what drops them.
	 */
	onVaultEvent(listener: (event: VaultEvent) => void): () => void {
		const { vault, workspace } = this.app;
		let refs: EventRef[] = [];
		let live = true;
		const simple = (type: "create" | "modify" | "delete") => (file: TAbstractFile) => {
			if (file instanceof TFile) listener({ type, path: file.path });
		};
		workspace.onLayoutReady(() => {
			if (!live) return;
			refs = [
				vault.on("create", simple("create")),
				vault.on("modify", simple("modify")),
				vault.on("delete", simple("delete")),
				vault.on("rename", (file, oldPath) => {
					if (file instanceof TFile) listener({ type: "rename", path: file.path, oldPath });
					else if (file instanceof TFolder)
						listener({ type: "rename", path: file.path, oldPath, kind: "folder" });
				}),
			];
		});
		return () => {
			live = false;
			for (const ref of refs) vault.offref(ref);
			refs = [];
		};
	}
}
