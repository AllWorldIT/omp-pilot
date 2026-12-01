// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { slashCompletions } from "../../src/webview/components/composer/completion";

test("native aliases and subcommands preserve the exact selected spelling", () => {
	const commands = [{ name: "session", aliases: ["s"], description: "Session actions", source: "builtin" as const, subcommands: [{ name: "open", description: "Open session", usage: "<path>" }] }];
	assert.deepEqual(slashCompletions(commands, "s op"), [{ label: "/s open <path>", detail: "Open session", insert: "/s open", badge: "builtin" }]);
	assert.ok(slashCompletions(commands, "s").some(item => item.insert === "/s"));
});

test("completion uses canonical source metadata without replacing command identifiers", () => {
	const result = slashCompletions([{ name: "mcp:docs:find", source: "mcp_prompt", input: { hint: "query" } }], "docs");
	assert.deepEqual(result, [{ label: "/mcp:docs:find query", detail: undefined, insert: "/mcp:docs:find", badge: "mcp_prompt" }]);
});

test("a real command wins an alias collision without duplicate completion choices", () => {
	const result = slashCompletions([{ name: "open", source: "builtin" }, { name: "other", aliases: ["open"], source: "extension" }], "open");
	assert.deepEqual(result.map(item => [item.insert, item.badge]), [["/open", "builtin"]]);
});
