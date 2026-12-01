// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentName } from "../../src/webview/attachment-name";

test("portable attachment basenames preserve normal names and replace filesystem syntax", () => {
	assert.equal(attachmentName("notes:today.txt"), "notes_today.txt");
	assert.equal(attachmentName("report 2026.pdf"), "report 2026.pdf");
	assert.equal(attachmentName("../a\\b\u0000.txt. "), ".._a_b_.txt");
	assert.equal(attachmentName(".."), "attachment");
	assert.equal(attachmentName("x".repeat(260)), "x".repeat(255));
});
