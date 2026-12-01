// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { supportedLinkKind } from "../../src/shared/link-kind";
import { fileLinkPosition, resolveArtifactPath } from "../../src/shared/link-policy";

test("link policy preserves explicit web, file, native read and editor path links", () => {
	for (const value of ["https://example.org/docs#section", "http://localhost:1234/"]) assert.equal(supportedLinkKind(value), "web");
	assert.equal(supportedLinkKind("file:///work/a.ts#L12"), "file");
	for (const value of ["skill://review", "agent://worker", "artifact://123:10-12", "local://notes/a.md", "omp://", "mcp://server/resource", "proc://job/streams", "history://session", "ssh://host/path"]) assert.equal(supportedLinkKind(value), "native");
	for (const value of ["src/a.ts:12:3", "/work/a.ts#L3", "C:\\work\\a.ts:12"]) assert.equal(supportedLinkKind(value), "path");
	assert.deepEqual(fileLinkPosition("src/a.ts:12:3"), { file: "src/a.ts", line: 12, column: 3 });
	assert.deepEqual(fileLinkPosition("a.ts:12-20"), { file: "a.ts", line: 12 });
	assert.deepEqual(fileLinkPosition("a.ts#L7-L10"), { file: "a.ts", line: 7 });
});

test("link policy never dispatches transcript commands, executable devices or arbitrary application schemes", () => {
	for (const value of ["command:ompPilot.login", "command:ompPilot.doctor", "javascript:alert(1)", "data:text/html,hello", "vscode://file/path", "vscode-insiders://file/path", "mailto:user@example.org", "unknown://resource", "xd://bash", "xd://read", "out://", "COMMAND:ompPilot.login", "command%3AompPilot.login", "https://", "https://user:password@example.org/", " https://example.org/", "https://example.org/\n", "local://bad%xx"]) assert.equal(supportedLinkKind(value), undefined, value);
});

test("artifact paths decode once and reject traversal and canonical symlink escapes even below missing parents", async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pilot-link-policy-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const root = path.join(dir, "session");
	const outside = path.join(dir, "outside");
	await fs.mkdir(root);
	await fs.mkdir(outside);
	await fs.writeFile(path.join(root, "note space.txt"), ["current", ""].join("\n"));
	assert.equal(await resolveArtifactPath(root, "note%20space.txt"), await fs.realpath(path.join(root, "note space.txt")));
	assert.equal(await resolveArtifactPath(root, "missing/child.txt"), path.join(await fs.realpath(root), "missing", "child.txt"));
	for (const relative of ["../outside/file", "%2e%2e/outside/file", "%2foutside/file", "..%5coutside/file", "bad%00name", "bad%xx", "C:/outside"]) await assert.rejects(resolveArtifactPath(root, relative));
	await fs.symlink(outside, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(resolveArtifactPath(root, "escape/not-created/child.txt"), /escapes/);
	await fs.symlink(path.join(root, "not-created"), path.join(root, "dangling"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(resolveArtifactPath(root, "dangling/child.txt"), /dangling/);
	await fs.mkdir(path.join(root, "nested"));
	await fs.symlink(path.join(root, "nested"), path.join(root, "inside"), process.platform === "win32" ? "junction" : "dir");
	assert.equal(await resolveArtifactPath(root, "inside/new.txt"), path.join(await fs.realpath(root), "nested", "new.txt"));
});
