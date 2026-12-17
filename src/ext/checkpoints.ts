// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Checkpoints in a chat: restore the checkpoint before any prompt (files + conversation), undo the
// last turn, and redo what a restore replaced. The conversation side is omp's `branch` (the old
// transcript file stays intact, so redo switches back to it); files come from the host snapshots.
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { findPrompt, lastPrompt, planCheckpoint, promptText, type CheckpointFile } from "../shared/checkpoints";
import { readMeta } from "../shared/launch";
import { PLAN_PROMPT_PREFIX } from "../shared/permissions";
import { blobPath, type FileChange, type SessionMeta } from "../shared/protocol";
import type { SlimState, ToWebview } from "../shared/webview";
import type { HostClient } from "./client";
import { restoreCheckpoint } from "./checkpoint-restore";

/** What the chat panel lends the controller. */
export interface CheckpointHost {
	readonly sessionId: string;
	readonly client: Pick<HostClient, "connected" | "rpc"> | undefined;
	readonly state: SlimState | null;
	readonly resetGeneration: number;
	readonly changes: readonly FileChange[];
	readonly filesDisabled?: boolean;
	transcript(): Promise<unknown[]>;
	findUserEntry(text: string): Promise<string | undefined>;
	insertText(text: string): void;
	/** Shown after the operation's reset, including when it already arrived before the RPC resolved. */
	postAfterReset(msg: ToWebview, sinceGeneration?: number): void;
	post(msg: ToWebview): void;
}

interface RedoEntry {
	/** omp transcript before the restore (it keeps the rewound turns). */
	sessionFile: string;
	files: CheckpointFile[];
	prompt: string;
}

export class Checkpoints {
	private readonly redoStack: RedoEntry[] = [];

	constructor(private readonly host: CheckpointHost) {}

	private get meta(): SessionMeta | undefined {
		// A transcript reset can precede the Sessions view's cache refresh.
		return readMeta(this.host.sessionId);
	}

	get redoCount(): number {
		return this.redoStack.length;
	}

	/** A new prompt moves the conversation on: earlier restores can no longer be redone. */
	clearRedo(): void {
		if (!this.redoStack.length) return;
		this.redoStack.length = 0;
		this.publish();
	}

	private assertFilesAllowed(client: NonNullable<CheckpointHost["client"]>, meta: SessionMeta): void {
		const current = this.meta;
		if (this.host.filesDisabled || current?.reviewRestore || !client.connected || this.host.client !== client || current?.pid !== meta.pid) {
			throw new Error("Legacy checkpoint file operations are not allowed in the current session.");
		}
	}

	/** Restores the checkpoint before the prompt with `text`, or before the last prompt (undo last turn). */
	async restore(text?: string): Promise<void> {
		const meta = this.meta;
		if (this.host.filesDisabled || meta?.reviewRestore) {
			this.notice("warning", "Prompt checkpoint file restore is unavailable in a recorded-restore session. No files or conversation changed.");
			return;
		}
		const { client } = this.host;
		if (!client?.connected || !meta?.ompSessionFile) {
			this.notice("warning", "Resume the session first: checkpoints rewind the running conversation.");
			return;
		}
		const messages = await this.host.transcript();
		const index = text === undefined ? lastPrompt(messages) : findPrompt(messages, text);
		if (index < 0) {
			this.notice("warning", text === undefined ? "Nothing to undo: no prompt on the current branch." : "Could not find that prompt on the current branch.");
			return;
		}
		const prompt = promptText(messages, index);
		const plan = planCheckpoint(messages, this.host.changes, index);
		const sessionFile = meta.ompSessionFile;
		let resetGeneration = this.host.resetGeneration;
		const result = await restoreCheckpoint({
			files: plan.files,
			side: "before",
			readBlob: hash => fs.readFileSync(blobPath(this.host.sessionId, hash)),
			isDirty: hasDirtyDocument,
			assertAllowed: () => this.assertFilesAllowed(client, meta),
			confirm: async conflicts => {
				const detail = [
					plan.files.length ? `${plan.files.length} captured file${plan.files.length === 1 ? "" : "s"} go back to their content from before it: ${listNames(plan.files.map(f => this.rel(f.path)))}.` : "No captured file edits to revert.",
					"The conversation rewinds to before the prompt, which goes back into the composer.",
					conflicts.length ? `These current disk changes will be overwritten only if they remain unchanged: ${listNames(conflicts.map(file => this.rel(file)))}.` : "Any subsequent disk or unsaved editor changes will be preserved, not overwritten.",
					"A working turn is interrupted first. If it changes the captured files, retry to review the updated checkpoint.",
					"Shell-command changes are not tracked or rolled back. Redo restores only captured file snapshots; this is not an atomic filesystem rollback.",
				].join("\n\n");
				return (await vscode.window.showWarningMessage(text === undefined ? "Undo the last turn?" : "Restore the checkpoint before this prompt?", { modal: true, detail }, "Restore")) === "Restore";
			},
			settle: async () => {
				if ((this.meta?.status === "working" || this.host.state?.isStreaming) && !(await this.interrupt(client))) throw new Error("omp did not stop; nothing was restored.");
				if (this.meta?.ompSessionFile !== sessionFile) throw new Error("The conversation changed; retry on the current branch.");
				const current = await this.host.transcript();
				const currentIndex = text === undefined ? lastPrompt(current) : findPrompt(current, text);
				if (currentIndex !== index || promptText(current, currentIndex) !== prompt) throw new Error("The prompt changed while waiting; retry on the current branch.");
				return planCheckpoint(current, this.host.changes, currentIndex).files;
			},
			switchConversation: async revalidate => {
				const entryId = await this.host.findUserEntry(prompt);
				if (!entryId) throw new Error("Could not locate that prompt in omp's history; nothing was restored.");
				const current = this.meta;
				if (current?.status === "working" || this.host.state?.isStreaming || current?.ompSessionFile !== sessionFile) throw new Error("The conversation changed or started working; retry after it stops.");
				revalidate();
				resetGeneration = this.host.resetGeneration;
				const res = await client.rpc({ type: "branch", entryId });
				if (!res.success || isCancelled(res.data)) throw new Error(res.success ? "omp cancelled the rewind; nothing was restored." : String(res.error));
			},
		});
		if (result.status === "cancelled") return;
		if (result.status === "rejected") {
			this.notice("error", `Checkpoint not restored: ${result.error}`);
			return;
		}
		this.redoStack.push({ sessionFile, files: plan.files.filter(file => result.written.includes(file.path)), prompt });
		this.publish();
		this.host.insertText(prompt.replace(PLAN_PROMPT_PREFIX, ""));
		this.host.postAfterReset({
			type: "notice",
			level: result.failed.length ? "warning" : "info",
			text: `The conversation was rewound. Restored ${result.written.length} captured file${result.written.length === 1 ? "" : "s"}.${result.failed.length ? ` Partial restore: ${result.failed.map(f => `${this.rel(f.path)}: ${f.error}`).join("; ")}. No automatic filesystem rollback was attempted.` : ""} /redo returns the conversation and successfully restored captured snapshots only; shell changes are not rolled back.`,
		}, resetGeneration);
	}

	/** Undoes the newest restore: the earlier transcript comes back and its files are rewritten. */
	async redo(): Promise<void> {
		const meta = this.meta;
		if (this.host.filesDisabled || meta?.reviewRestore) {
			this.notice("warning", "Prompt checkpoint file redo is unavailable in a recorded-restore session. No files or conversation changed.");
			return;
		}
		const { client } = this.host;
		const entry = this.redoStack.at(-1);
		if (!entry) {
			this.notice("info", "Nothing to redo.");
			return;
		}
		if (!client?.connected || !meta) {
			this.notice("warning", "Resume the session first.");
			return;
		}
		if (meta.status === "working" || this.host.state?.isStreaming) {
			this.notice("warning", "omp is working. Wait for the turn to finish or use Stop current turn before redoing.");
			return;
		}
		const sessionFile = meta.ompSessionFile;
		let resetGeneration = this.host.resetGeneration;
		const result = await restoreCheckpoint({
			files: entry.files,
			side: "after",
			readBlob: hash => fs.readFileSync(blobPath(this.host.sessionId, hash)),
			isDirty: hasDirtyDocument,
			assertAllowed: () => this.assertFilesAllowed(client, meta),
			confirm: async conflicts => !conflicts.length || (await vscode.window.showWarningMessage("Redo the restored turns?", { modal: true, detail: `Overwrite these current disk changes only if they remain unchanged: ${listNames(conflicts.map(file => this.rel(file)))}. Subsequent changes and dirty editor buffers are preserved. Only captured file snapshots are restored, not shell changes.` }, "Redo")) === "Redo",
			settle: async () => {
				const current = this.meta;
				if (current?.status === "working" || this.host.state?.isStreaming) throw new Error("omp started working; stop it before redoing.");
				if (current?.ompSessionFile !== sessionFile || this.redoStack.at(-1) !== entry) throw new Error("The conversation changed; retry on the current branch.");
				return entry.files;
			},
			switchConversation: async revalidate => {
				if (!fs.existsSync(entry.sessionFile)) throw new Error("The earlier transcript is gone; cannot redo.");
				const current = this.meta;
				if (current?.status === "working" || this.host.state?.isStreaming || current?.ompSessionFile !== sessionFile) throw new Error("The conversation changed or started working; retry after it stops.");
				revalidate();
				resetGeneration = this.host.resetGeneration;
				const res = await client.rpc({ type: "switch_session", sessionPath: entry.sessionFile });
				if (!res.success || isCancelled(res.data)) throw new Error(res.success ? "omp cancelled the switch; nothing was redone." : String(res.error));
			},
		});
		if (result.status === "cancelled") return;
		if (result.status === "rejected") {
			this.notice("error", `Checkpoint not redone: ${result.error}`);
			return;
		}
		this.redoStack.pop();
		this.publish();
		this.host.post({ type: "clearComposerIf", text: entry.prompt.replace(PLAN_PROMPT_PREFIX, "") });
		this.host.postAfterReset({
			type: "notice",
			level: result.failed.length ? "warning" : "info",
			text: `The conversation is back. Redone ${result.written.length} captured file${result.written.length === 1 ? "" : "s"}.${result.failed.length ? ` Partial redo: ${result.failed.map(f => `${this.rel(f.path)}: ${f.error}`).join("; ")}. Newer conflicting files were preserved where possible; no automatic filesystem rollback was attempted.` : ""}`,
		}, resetGeneration);
	}

	private publish(): void {
		this.host.post({ type: "checkpoints", redo: this.redoStack.length });
	}

	private notice(level: "info" | "warning" | "error", text: string): void {
		this.host.post({ type: "notice", level, text });
	}

	private rel(file: string): string {
		return path.relative(this.meta?.cwd ?? "", file) || file;
	}

	private async interrupt(client: Pick<HostClient, "connected" | "rpc">): Promise<boolean> {
		const result = await client.rpc({ type: "abort" });
		if (!result.success) return false;
		for (let i = 0; i < 50; i++) {
			if (this.meta?.status !== "working" && !this.host.state?.isStreaming) return true;
			await sleep(200);
		}
		return false;
	}
}

function hasDirtyDocument(file: string): boolean {
	const matches = (document: { isDirty: boolean; uri: { scheme: string; fsPath: string } }): boolean => document.isDirty && document.uri.scheme === "file" && path.resolve(document.uri.fsPath) === path.resolve(file);
	return vscode.workspace.textDocuments.some(matches) || vscode.workspace.notebookDocuments.some(matches);
}

function isCancelled(data: unknown): boolean {
	return typeof data === "object" && data !== null && "cancelled" in data && data.cancelled === true;
}

function listNames(names: readonly string[]): string {
	return names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : names.join(", ");
}
