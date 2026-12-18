// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { readComposerDraft, writeComposerDraft } from "../../src/webview/composer-drafts";

test("switching a reused surface preserves each session draft and native composer revision", () => {
	let state = writeComposerDraft(undefined, "alpha", { text: "Alpha unsent prompt", revision: "native-alpha" });
	state = writeComposerDraft(state, "beta", { text: "Beta unsent prompt", revision: "native-beta" });
	assert.deepEqual(readComposerDraft(state, "alpha"), { text: "Alpha unsent prompt", revision: "native-alpha" });
	assert.deepEqual(readComposerDraft(state, "beta"), { text: "Beta unsent prompt", revision: "native-beta" });
	assert.equal(readComposerDraft(state, "gamma"), undefined);
});

test("clearing one session does not erase another and empty drafts keep applied revisions", () => {
	let state = writeComposerDraft(undefined, "alpha", { text: "Retained" });
	state = writeComposerDraft(state, "beta", { text: "", revision: "already-applied" });
	assert.deepEqual(readComposerDraft(state, "beta"), { text: "", revision: "already-applied" });
	assert.equal(readComposerDraft(state, "alpha")?.text, "Retained");
});

test("existing flat composer state hydrates only its own session then uses the keyed map", () => {
	const existing = { sessionId: "alpha", draft: "Saved before update", composerRevision: "native-old", otherSetting: true };
	const draft = readComposerDraft(existing, "alpha")!;
	assert.equal(readComposerDraft(existing, "beta"), undefined);
	const state = writeComposerDraft(existing, "alpha", draft);
	assert.deepEqual(readComposerDraft(state, "alpha"), { text: "Saved before update", revision: "native-old" });
	assert.equal(state.otherSetting, true);
	assert.equal(Object.hasOwn(state, "draft"), false);
});

test("session delivery selections survive saved-state restoration and empty admitted drafts", () => {
	let state = writeComposerDraft(undefined, "alpha", { text: "", selectedBusySendAction: "interrupt" });
	state = writeComposerDraft(state, "beta", { text: "Follow-up draft", selectedBusySendAction: "followUp" });
	const restored: unknown = JSON.parse(JSON.stringify(state));
	assert.equal(readComposerDraft(restored, "alpha")?.selectedBusySendAction, "interrupt");
	assert.equal(readComposerDraft(restored, "alpha")?.text, "");
	assert.equal(readComposerDraft(restored, "beta")?.selectedBusySendAction, "followUp");
	assert.equal(readComposerDraft(restored, "gamma"), undefined);
});

test("a retired task preference does not discard the saved draft or its revision", () => {
	const draft = { text: "Review @file", revision: "native-beta" };
	const existing = { composerDrafts: { beta: { ...draft, selectedBusySendAction: "task" } } };
	assert.deepEqual(readComposerDraft(existing, "beta"), draft);
});
