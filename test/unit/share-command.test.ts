// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { isNativeSharePrompt } from "../../src/shared/native-share";

test("native sharing accepts the exact name, colon arguments and whitespace arguments", () => {
	for (const prompt of ["/share", "/share:", "/share:gist", "/share ignored", "/share\tignored", "/share\nignored", "/share\u00a0ignored"]) {
		assert.equal(isNativeSharePrompt(prompt), true, JSON.stringify(prompt));
	}
});

test("native sharing does not match different names or a slash command away from the start", () => {
	for (const prompt of ["/Share", "/shareable", "/share-link", "/share.link", " /share", "//share", "Review this first\n/share"]) {
		assert.equal(isNativeSharePrompt(prompt), false, JSON.stringify(prompt));
	}
});
