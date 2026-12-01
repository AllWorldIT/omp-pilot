// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { BusySendAction } from "../shared/webview";

export interface ComposerDraft {
	text: string;
	revision?: string;
	selectedBusySendAction?: BusySendAction;
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Drafts belong to a session within one webview surface, never to dialog input fields. */
export function readComposerDraft(state: unknown, sessionId: string): ComposerDraft | undefined {
	const saved = record(state);
	const drafts = record(saved.composerDrafts);
	const entry = Object.hasOwn(drafts, sessionId) ? record(drafts[sessionId]) : {};
	const action = entry.selectedBusySendAction;
	const selectedBusySendAction = action === "steer" || action === "followUp" || action === "task" || action === "interrupt" ? action : undefined;
	if (typeof entry.text === "string") return { text: entry.text, revision: typeof entry.revision === "string" ? entry.revision : undefined, ...(selectedBusySendAction ? { selectedBusySendAction } : {}) };
	if (saved.sessionId === sessionId && typeof saved.draft === "string") return { text: saved.draft, revision: typeof saved.composerRevision === "string" ? saved.composerRevision : undefined };
	return undefined;
}

/** Preserve other sessions on every edit, including immediately before HTML replacement. */
export function writeComposerDraft(state: unknown, sessionId: string, draft: ComposerDraft): Record<string, unknown> {
	const { draft: _oldDraft, composerRevision: _oldRevision, ...saved } = record(state);
	return { ...saved, sessionId, composerDrafts: { ...record(saved.composerDrafts), [sessionId]: draft } };
}
