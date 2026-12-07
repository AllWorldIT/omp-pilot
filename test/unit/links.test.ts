// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// links.ts pulls in dom.ts, which calls the webview global `acquireVsCodeApi()` at load; the shim
// must be imported first. splitLine itself needs no DOM.
import "./webview-shim";
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchUncCitation, splitLine } from "../../src/webview/links";
import { resolveToolPath } from "../../src/webview/path-resolution";

test("splitLine: bare path", () => {
	assert.deepEqual(splitLine("src/a.ts"), { file: "src/a.ts", line: undefined, col: undefined });
});

test("splitLine: :line and :line:col", () => {
	assert.deepEqual(splitLine("src/a.ts:12"), { file: "src/a.ts", line: 12, col: undefined });
	assert.deepEqual(splitLine("/abs/b.py:3:7"), { file: "/abs/b.py", line: 3, col: 7 });
});

test("splitLine: :start-end range keeps only the start line", () => {
	assert.deepEqual(splitLine("a.ts:12-20"), { file: "a.ts", line: 12, col: undefined });
});

test("splitLine: #L anchor", () => {
	assert.deepEqual(splitLine("docs/x.md#L7"), { file: "docs/x.md", line: 7, col: undefined });
});

test("splitLine: Windows drive and UNC paths preserve the entire target", () => {
	const drive = String.raw`D:\work\src\main.ts`;
	const share = String.raw`\\server\share\release notes.md`;
	assert.deepEqual(splitLine(`${drive}:12:4`), { file: drive, line: 12, col: 4 });
	assert.deepEqual(splitLine(`${share}#L7-L9`), { file: share, line: 7, col: undefined });
});

test("the Markdown UNC matcher preserves a hidden share and stops at prose punctuation", () => {
	const reference = String.raw`\\server\build$\src\main.ts#L7`;
	assert.equal(matchUncCitation(`${reference}, then continue`), reference);
	assert.equal(matchUncCitation(String.raw`build$\src\main.ts#L7`), undefined);
});

test("edit tool targets preserve absolute paths and resolve relative and home paths", () => {
	const drive = String.raw`D:\work\src\main.ts`;
	const share = String.raw`\\server\share\src\main.ts`;
	const cwd = "/project";
	const home = "/home/test";
	assert.equal(resolveToolPath(drive, cwd, home), drive);
	assert.equal(resolveToolPath(share, cwd, home), share);
	assert.equal(resolveToolPath("/other/src/main.ts", cwd, home), "/other/src/main.ts");
	assert.equal(resolveToolPath("./src/main.ts", cwd, home), "/project/src/main.ts");
	assert.equal(resolveToolPath("~/src/main.ts", cwd, home), "/home/test/src/main.ts");
});
