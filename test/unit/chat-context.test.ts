// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import { createRequire } from "node:module";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import type { Uri } from "vscode";
import type * as ChatContext from "../../src/ext/chat-context";

type ProblemUri = Pick<Uri, "scheme" | "authority" | "fsPath" | "path" | "toString">;
type ProblemEntry = readonly [resource: ProblemUri, diagnostics: readonly {
	severity: number;
	message: string;
	range: { start: { line: number; character: number } };
}[]];

const workspace = path.resolve("problem-fixture");
const folder = path.join(workspace, "project");
const sibling = path.join(workspace, "project-sibling");
const authority = "ssh-remote+diagnostics";
const severity = { Error: 0, Warning: 1 };
let moduleId = 0;

function uri(scheme: string, fsPath: string, authority = ""): ProblemUri {
	const uriPath = fsPath.split(path.sep).join("/");
	const resourcePath = uriPath.startsWith("/") ? uriPath : `/${uriPath}`;
	return { scheme, authority, fsPath, path: resourcePath, toString: () => `${scheme}://${authority}${resourcePath}` };
}

function warning(resource: ProblemUri, message: string): ProblemEntry {
	return [resource, [{ severity: severity.Warning, message, range: { start: { line: 0, character: 0 } } }]];
}

async function expandProblems(t: TestContext, cwd: string | undefined, workspaceUri: ProblemUri | undefined, diagnostics: ProblemEntry[], remoteName?: string) {
	Reflect.set(globalThis, "chatContextVscode", {
		DiagnosticSeverity: severity,
		env: { remoteName },
		Uri: { file: (fsPath: string) => uri("file", fsPath) },
		workspace: { workspaceFolders: workspaceUri ? [{ uri: workspaceUri }] : undefined },
		languages: { getDiagnostics: () => diagnostics },
		window: { activeTextEditor: undefined, visibleTextEditors: [], activeTerminal: undefined },
		commands: { executeCommand: (id: string) => assert.fail(`Unexpected command while expanding @problems: ${id}`) },
	});
	t.after(() => { Reflect.deleteProperty(globalThis, "chatContextVscode"); });
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const output = await build({
		entryPoints: [path.resolve("src/ext/chat-context.ts")], bundle: true, write: false, platform: "node", format: "esm",
		plugins: [{ name: "chat-context-vscode", setup(build) {
			build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "chat-context" }));
			build.onLoad({ filter: /.*/, namespace: "chat-context" }, () => ({
				contents: [
					"const vscode = Reflect.get(globalThis, 'chatContextVscode');",
					"export const { DiagnosticSeverity, Uri, commands, env, languages, window, workspace } = vscode;",
				].join("\n"),
				loader: "js",
			}));
		} }],
	});
	// The Node runner loads the bundle with this fixture in place of VS Code's built-in module.
	const { expandContextMentions } = await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0]!.text).toString("base64")}#${++moduleId}`) as typeof ChatContext;
	return await expandContextMentions("Inspect @problems", cwd);
}

test("@Problems includes only local diagnostics inside the session folder even without an open workspace", async t => {
	const result = await expandProblems(t, folder, undefined, [
		warning(uri("file", path.join(folder, "..support", "inside.ts")), "local in-folder warning"),
		warning(uri("file", path.join(sibling, "outside.ts")), "sibling folder warning"),
		warning(uri("untitled", path.join(folder, "unsaved.ts")), "untitled document warning"),
		warning(uri("vscode-remote", path.join(folder, "other.ts"), authority), "foreign remote warning"),
	]);
	assert.match(result.text, /\*\*@problems\*\* · 0 errors, 1 warning in `project`/);
	assert.match(result.text, /\.\.support\/inside\.ts:1:1 warning: local in-folder warning/);
	assert.doesNotMatch(result.text, /sibling folder warning|untitled document warning|foreign remote warning/);
});

test("@Problems reports an unavailable session folder without including window diagnostics", async t => {
	const result = await expandProblems(t, undefined, uri("file", workspace), [
		warning(uri("file", path.join(folder, "inside.ts")), "window warning without scope"),
	]);
	assert.deepEqual(result.unavailable, [{ kind: "problems", reason: "the session folder is unavailable" }]);
	assert.doesNotMatch(result.text, /window warning without scope|no errors or warnings/);
});

test("@Problems reports no diagnostics in the session folder if all warnings are outside it", async t => {
	const result = await expandProblems(t, folder, uri("file", workspace), [
		warning(uri("file", path.join(sibling, "outside.ts")), "sibling folder warning"),
	]);
	assert.match(result.text, /\*\*@problems\*\* · no errors or warnings in `project`/);
	assert.match(result.text, /No errors or warnings for files in the session folder/i);
	assert.doesNotMatch(result.text, /sibling folder warning/);
});

test("@Problems scopes remote diagnostics by workspace authority and session folder", async t => {
	const file = path.join(folder, "inside.ts");
	const result = await expandProblems(t, folder, uri("vscode-remote", workspace, authority), [
		warning(uri("vscode-remote", file, authority), "remote in-folder warning"),
		warning(uri("vscode-remote", path.join(sibling, "outside.ts"), authority), "remote sibling warning"),
		warning(uri("vscode-remote", file, "ssh-remote+other"), "wrong authority warning"),
		warning(uri("file", file), "wrong scheme warning"),
	]);
	assert.match(result.text, /\*\*@problems\*\* · 0 errors, 1 warning in `project`/);
	assert.match(result.text, /inside\.ts:1:1 warning: remote in-folder warning/);
	assert.doesNotMatch(result.text, /remote sibling warning|wrong authority warning|wrong scheme warning/);
});

test("@Problems does not substitute local diagnostics for an unmatched remote folder", async t => {
	const result = await expandProblems(t, folder, uri("vscode-remote", sibling, authority), [
		warning(uri("file", path.join(folder, "local.ts")), "local text at the same path"),
	], "ssh-remote");
	assert.match(result.unavailable[0]?.reason ?? "", /remote session folder/);
	assert.doesNotMatch(result.text, /local text at the same path/);
});
