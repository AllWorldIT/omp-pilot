// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type * as DirtyContext from "../../src/ext/dirty-context";
import type { DirtyContextSource } from "../../src/ext/dirty-context";

let moduleId = 0;

async function dirtyModule() {
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const output = await build({
		entryPoints: [path.resolve("src/ext/dirty-context.ts")], bundle: true, write: false, platform: "node", format: "esm",
		plugins: [{ name: "dirty-vscode", setup(build) {
			build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "dirty" }));
			build.onLoad({ filter: /.*/, namespace: "dirty" }, () => ({ contents: ["export const workspace = Reflect.get(globalThis, 'dirtyWorkspace');", "export const Uri = { file: fsPath => ({ scheme: 'file', fsPath }) };"].join("\n"), loader: "js" }));
		} }],
	});
	// Unit tests supply the VS Code-only module at a generated loading boundary.
	return await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0]!.text).toString("base64")}#${++moduleId}`) as typeof DirtyContext;
}

test("dirty context includes scoped current text/notebook contents with no save or source writes", async t => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pilot-dirty-context-"));
	t.after(() => fs.rm(cwd, { recursive: true, force: true }));
	const file = path.join(cwd, "unsaved%20.ts");
	const notebookFile = path.join(cwd, "book.ipynb");
	const onDisk = ["old disk contents", ""].join("\n");
	const current = ["  current text  ", "\tindent", "", "last"].join("\n");
	await fs.writeFile(file, onDisk);
	await fs.writeFile(notebookFile, ["{}", ""].join("\n"));
	let saves = 0;
	const source: DirtyContextSource = {
		textDocuments: [
			{ uri: { scheme: "file", fsPath: file }, isDirty: true, getText: () => current },
			{ uri: { scheme: "file", fsPath: `${cwd}-other/unrelated.ts` }, isDirty: true, getText: () => "PRIVATE OUTSIDE" },
			{ uri: { scheme: "file", fsPath: path.join(cwd, "clean.ts") }, isDirty: false, getText: () => "CLEAN CONTENT" },
			{ uri: { scheme: "untitled", fsPath: path.join(cwd, "untitled") }, isDirty: true, getText: () => "UNSCOPED CONTENT" },
		],
		notebookDocuments: [{ uri: { scheme: "file", fsPath: notebookFile }, isDirty: true, getCells: () => [{ kind: 2, document: { languageId: "python", getText: () => ["print('unsaved')", ""].join("\n") } }, { kind: 1, document: { languageId: "markdown", getText: () => "unsaved notebook notes" } }] }],
	};
	Reflect.set(source.textDocuments[0], "save", () => { saves++; });
	Reflect.set(source.notebookDocuments[0], "save", () => { saves++; });
	Reflect.set(globalThis, "dirtyWorkspace", { ...source, getConfiguration: () => ({ get: (_key: string, defaultValue: boolean) => defaultValue }) });
	t.after(() => { Reflect.deleteProperty(globalThis, "dirtyWorkspace"); });
	const { prepareDirtyContext, dirtyContextFrom } = await dirtyModule();
	const context = await prepareDirtyContext(cwd);
	assert.ok(context.includes(current));
	assert.match(context, /UNSAVED/);
	assert.match(context, /source files were NOT saved/);
	assert.match(context, /notebook backing cells/);
	assert.match(context, /print\('unsaved'\)/);
	assert.match(context, /unsaved notebook notes/);
	assert.doesNotMatch(context, /PRIVATE OUTSIDE|CLEAN CONTENT|UNSCOPED CONTENT/);
	assert.equal(saves, 0);
	assert.equal(await fs.readFile(file, "utf8"), onDisk);
	assert.equal(await fs.readFile(notebookFile, "utf8"), ["{}", ""].join("\n"));
	assert.equal(await dirtyContextFrom(source, undefined), "");
	assert.equal(await dirtyContextFrom({ textDocuments: [], notebookDocuments: [] }, cwd), "");
});

test("dirty context bounds documents/current contents and rejects symlink escapes", async t => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pilot-dirty-bounds-"));
	const outside = await fs.mkdtemp(path.join(os.tmpdir(), "pilot-dirty-outside-"));
	t.after(async () => { await fs.rm(cwd, { recursive: true, force: true }); await fs.rm(outside, { recursive: true, force: true }); });
	await fs.symlink(outside, path.join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
	const { dirtyContextFrom, DIRTY_CONTEXT_LIMITS } = await dirtyModule();
	const textDocuments = Array.from({ length: 25 }, (_, i) => ({ uri: { scheme: "file", fsPath: path.join(cwd, `file${i}.txt`) }, isDirty: true, getText: () => "x".repeat(50_000) }));
	textDocuments.unshift({ uri: { scheme: "file", fsPath: path.join(cwd, "linked", "missing.txt") }, isDirty: true, getText: () => "OUTSIDE SECRET" });
	const context = await dirtyContextFrom({ textDocuments, notebookDocuments: [] }, cwd);
	assert.doesNotMatch(context, /OUTSIDE SECRET/);
	assert.match(context, /truncated/);
	assert.match(context, /additional unsaved buffers omitted/);
	assert.ok(context.length < DIRTY_CONTEXT_LIMITS.totalChars + 512);
	assert.ok((context.match(/--- UNSAVED/g) ?? []).length <= DIRTY_CONTEXT_LIMITS.documents);
});

test("disabling dirty-buffer attachment returns no text or notebook context before collecting contents", async t => {
	let textReads = 0;
	let notebookReads = 0;
	let collectionReads = 0;
	const cwd = path.resolve("dirty-opt-out");
	const source: DirtyContextSource = {
		textDocuments: [{ uri: { scheme: "file", fsPath: path.join(cwd, "private.ts") }, isDirty: true, getText: () => { textReads++; return ["unsaved private text", ""].join("\n"); } }],
		notebookDocuments: [{ uri: { scheme: "file", fsPath: path.join(cwd, "private.ipynb") }, isDirty: true, getCells: () => { notebookReads++; return [{ kind: 2, document: { languageId: "python", getText: () => "private notebook cell" } }]; } }],
	};
	Reflect.set(globalThis, "dirtyWorkspace", {
		get textDocuments() { collectionReads++; return source.textDocuments; },
		get notebookDocuments() { collectionReads++; return source.notebookDocuments; },
		getConfiguration: (section: string, resource: { fsPath: string }) => {
			assert.equal(section, "ompPilot");
			assert.equal(resource.fsPath, cwd);
			return { get: (key: string, defaultValue: boolean) => {
				assert.equal(key, "attachDirtyBuffers");
				assert.equal(defaultValue, true);
				return false;
			} };
		},
	});
	t.after(() => { Reflect.deleteProperty(globalThis, "dirtyWorkspace"); });
	const { prepareDirtyContext } = await dirtyModule();
	assert.equal(await prepareDirtyContext(cwd), "");
	assert.equal(collectionReads, 0);
	assert.equal(textReads, 0);
	assert.equal(notebookReads, 0);
});
