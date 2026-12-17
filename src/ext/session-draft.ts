// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { writePrivateJson } from "../shared/native-policy";
import { sessionDir } from "../shared/protocol";
import type { DraftAttachments, StoredDraft, ToWebview } from "../shared/webview";
import { isDraftAttachments, isStoredDraft, WEBVIEW_LIMITS } from "../shared/webview-message";

// JSON may escape each UTF-16 code unit as six bytes. Allow room for IDs, paths and keys.
const MAX_DRAFT_BYTES = 6 * WEBVIEW_LIMITS.text + 8192;
const MAX_TRAY_BYTES = Math.ceil(WEBVIEW_LIMITS.totalAttachmentBytes * 4 / 3) + WEBVIEW_LIMITS.attachments * (6 * WEBVIEW_LIMITS.path + 8192);
type DraftChange = Extract<ToWebview, { type: "draftChanged" | "draftAttachmentsChanged" }>;

function withoutItems(tray: DraftAttachments, removed: readonly string[]): DraftAttachments {
	const { images, files, ids } = tray;
	if (!removed.some(id => ids.includes(id))) return tray;
	return {
		images: images.filter((_, i) => !removed.includes(ids[i])),
		files: files.filter((_, i) => !removed.includes(ids[images.length + i])),
		ids: ids.filter(id => !removed.includes(id)),
	};
}

/** Apply only this surface's removals and additions to an independently edited tray. */
function mergeTray(current: DraftAttachments, previousIds: string[], edited: DraftAttachments): DraftAttachments {
	const kept = withoutItems(current, previousIds.filter(id => !edited.ids.includes(id)));
	const added = withoutItems(edited, [...previousIds, ...current.ids]);
	if (!added.ids.length) return kept;
	if (!kept.ids.length) return added;
	const ids = kept.ids.slice(0, kept.images.length);
	ids.push(...added.ids.slice(0, added.images.length), ...kept.ids.slice(kept.images.length), ...added.ids.slice(added.images.length));
	return { images: [...kept.images, ...added.images], files: [...kept.files, ...added.files], ids };
}

/** One writer per Pilot session in this window. Typing never rewrites inline data. */
export class SessionDraft implements vscode.Disposable {
	private readonly file: string;
	private readonly trayFile: string;
	private readonly changes = new vscode.EventEmitter<{ message: DraftChange; source?: vscode.Webview }>();
	readonly onDidChange = this.changes.event;
	private pending?: StoredDraft;
	private pendingTray?: DraftAttachments;
	private trayIds: string[] = [];
	private timer?: NodeJS.Timeout;
	private warned = false;

	constructor(private readonly sessionId: string) {
		const dir = sessionDir(sessionId);
		this.file = path.join(dir, "draft.json");
		this.trayFile = path.join(dir, "draft-attachments.json");
	}

	private load<T>(file: string, limit: number, valid: (value: unknown) => value is T): T | undefined {
		try {
			const stat = fs.lstatSync(file, { throwIfNoEntry: false });
			if (!stat) return;
			if (stat.isFile() && stat.size <= limit) {
				const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
				if (valid(value)) return value;
			}
		} catch {
			// Parse errors can contain private text. Never include them in diagnostics.
		}
		this.warn(`Could not restore ${path.basename(file)} for this session. Editing the draft may replace it.`);
	}

	read(): StoredDraft | null {
		return this.pending ?? this.load(this.file, MAX_DRAFT_BYTES, isStoredDraft) ?? null;
	}

	readAttachments(): DraftAttachments | undefined {
		const tray = this.pendingTray ?? this.load(this.trayFile, MAX_TRAY_BYTES, isDraftAttachments);
		this.trayIds = tray?.ids ?? [];
		return tray;
	}

	save(draft: StoredDraft, previousId?: string, source?: vscode.Webview): StoredDraft {
		// A delayed surface may replay a whole batch of native edits after a send.
		// Only advance from its actual base, never over a newer edit or clear.
		if (draft.id === draft.revision) {
			const current = this.read();
			if (current && (current.id !== previousId || current.revision === draft.id)) return current;
		}
		this.pending = draft;
		// Bound the write rate even during continuous input. Never delay a clear.
		if (draft.text) this.timer ??= setTimeout(() => this.flush(), 250);
		else this.flush();
		this.changes.fire({ source, message: { type: "draftChanged", sessionId: this.sessionId, draft, previousId } });
		return draft;
	}

	clearIf(id: string): void {
		const current = this.read();
		if (current?.id !== id || !current.text) return;
		// A blank record fences stale webview state and replayed native editor text.
		this.save({ id: randomUUID(), text: "", revision: current.revision }, id);
	}

	saveAttachments(tray: DraftAttachments, previousIds: string[], source: vscode.Webview): DraftAttachments {
		let next = tray;
		if (previousIds.length !== this.trayIds.length || previousIds.some((id, i) => id !== this.trayIds[i])) {
			// Only load inline bytes on a conflict. An admission may already have removed the entire tray.
			const current = this.readAttachments();
			next = current ? mergeTray(current, previousIds, tray) : withoutItems(tray, previousIds);
			if (next === current) return current;
			if (current && !isDraftAttachments(next)) {
				void vscode.window.showWarningMessage("The combined draft exceeds the attachment limit. Remove an attachment and try again.");
				return current;
			}
		}
		this.updateTray(next, source);
		return next;
	}

	acknowledgeAttachments(ids: string[]): void {
		const current = this.readAttachments();
		if (!current) return;
		const remaining = withoutItems(current, ids);
		if (remaining !== current) this.updateTray(remaining);
	}

	private updateTray(attachments: DraftAttachments, source?: vscode.Webview): void {
		const previousIds = this.trayIds;
		this.trayIds = attachments.ids;
		this.pendingTray = attachments;
		if (source && attachments.ids.length) this.timer ??= setTimeout(() => this.flush(), 250);
		else this.flush();
		this.changes.fire({ source, message: { type: "draftAttachmentsChanged", sessionId: this.sessionId, previousIds, attachments } });
	}

	flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.pending && this.write(this.file, this.pending)) this.pending = undefined;
		if (this.pendingTray && this.write(this.trayFile, this.pendingTray.ids.length ? this.pendingTray : null)) this.pendingTray = undefined;
		if (!this.pending && !this.pendingTray) this.warned = false;
	}

	private write(file: string, value: StoredDraft | DraftAttachments | null): boolean {
		try {
			// Atomic replacement in the existing directory; never recreate a removed session.
			if (value) writePrivateJson(file, value);
			else fs.rmSync(file, { force: true });
			return true;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
			this.warn(`Could not save ${path.basename(file)} for this session. Keep a copy of the draft before closing the chat.`);
			return false;
		}
	}

	private warn(message: string): void {
		if (!this.warned) void vscode.window.showWarningMessage(message);
		this.warned = true;
	}

	dispose(): void {
		this.flush();
		this.changes.dispose();
	}
}
