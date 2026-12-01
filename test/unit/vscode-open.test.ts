// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { isSessionId } from "../../src/shared/vscode-open";

test("isSessionId: ids only, nothing a notification could render", () => {
	assert.equal(isSessionId("mw6aaja98f08a3"), true);
	assert.equal(isSessionId("ab_c-1"), true);
	for (const bad of ["", "[x](command:workbench.action.terminal.sendSequence)", "a b", "a/b", "x".repeat(129)]) assert.equal(isSessionId(bad), false, bad);
});

