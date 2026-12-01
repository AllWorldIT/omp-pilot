// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { runTool } from "../../src/ext/bridge";
import { BRIDGE_VERSION, BridgeReadScope, type BridgeEntry, bridgeDisabledFlag, bridgeOmpArgs, bridgeScopeRoots, canonicalPath, pickWindows, verifyBridgeBinding } from "../../src/shared/bridge";
import { sessionDir } from "../../src/shared/protocol";

function fixture(t: { after(fn: () => void): void }) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-bridge-"));
	const previous = process.env.OMP_PILOT_HOME;
	process.env.OMP_PILOT_HOME = path.join(home, "state");
	const root = path.join(home, "project");
	const other = path.join(home, "other");
	fs.mkdirSync(root);
	fs.mkdirSync(other);
	t.after(() => {
		if (previous === undefined) delete process.env.OMP_PILOT_HOME;
		else process.env.OMP_PILOT_HOME = previous;
		Reflect.deleteProperty(globalThis, "bridgeVscode");
		fs.rmSync(home, { recursive: true, force: true });
	});
	return { home, root, other };
}

function entry(folder: string, pid: number, focusedAt = 0): BridgeEntry {
	return { version: BRIDGE_VERSION, pid, socket: "private", token: "private", folders: [folder], name: "test", startedAt: 0, focusedAt };
}

test("bridge selection denies unrelated windows and restricts descendant windows to their subtree", t => {
	const { root, other } = fixture(t);
	const child = path.join(root, "child");
	fs.mkdirSync(child);
	assert.deepEqual(pickWindows([entry(other, 1, 999)], root), []);
	assert.deepEqual(pickWindows([entry(other, 1, 999), entry(child, 2), entry(root, 3)], root).map(choice => choice.entry.pid), [3, 2]);
	assert.deepEqual(bridgeScopeRoots(root, [child, other]), [canonicalPath(child)]);
	assert.deepEqual(bridgeScopeRoots(child, [root, other]), [canonicalPath(child)]);
});

test("bridge launch binds registered session metadata and denies forged cwd, session and credentials", t => {
	const { root, other } = fixture(t);
	const dir = sessionDir("bridge-session");
	fs.mkdirSync(dir, { recursive: true });
	const script = path.join(root, "mcp.js");
	fs.writeFileSync(script, ["// fixture", ""].join("\n"));
	fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id: "bridge-session", cwd: root }));
	assert.deepEqual(bridgeOmpArgs(dir, root, script, process.execPath), ["--extension", path.join(dir, "vscode-bridge")]);
	const config = JSON.parse(fs.readFileSync(path.join(dir, "vscode-bridge", ".mcp.json"), "utf8"));
	const env = config.mcpServers.vscode.env;
	const alias = path.join(path.dirname(root), "project-alias");
	fs.symlinkSync(root, alias, "dir");
	const binding = { sessionId: env.OMP_PILOT_BRIDGE_SESSION, cwd: env.OMP_PILOT_BRIDGE_CWD, sessionToken: env.OMP_PILOT_BRIDGE_SESSION_TOKEN };
	assert.equal(verifyBridgeBinding({ ...binding, cwd: alias }).cwd, canonicalPath(root));
	assert.equal(verifyBridgeBinding(binding).cwd, canonicalPath(root));
	assert.throws(() => verifyBridgeBinding({ ...binding, cwd: other }), /not registered/);
	assert.throws(() => verifyBridgeBinding({ ...binding, sessionId: "other-session" }), /not registered/);
	assert.throws(() => verifyBridgeBinding({ ...binding, sessionId: "../bridge-session" }), /Invalid/);
	assert.throws(() => verifyBridgeBinding({ ...binding, sessionToken: "forged" }), /not registered/);
	fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id: "bridge-session", cwd: other }));
	assert.throws(() => verifyBridgeBinding(binding), /working directory has changed/);
	if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "vscode-bridge", "binding.json")).mode & 0o777, 0o600);
	fs.mkdirSync(path.dirname(bridgeDisabledFlag()), { recursive: true });
	fs.writeFileSync(bridgeDisabledFlag(), "");
	assert.deepEqual(bridgeOmpArgs(dir, root, script, process.execPath), []);
	assert.equal(fs.existsSync(path.join(dir, "vscode-bridge")), false);
});

test("bridge explicit targets reject symlink escapes and scope is revoked on folder changes", t => {
	const { root, other } = fixture(t);
	const inside = path.join(root, "inside.ts");
	const outside = path.join(other, "secret.ts");
	assert.equal(new BridgeReadScope(root, () => [root]).grantDerived(outside), false);
	fs.writeFileSync(inside, ["export const local = 1;", ""].join("\n"));
	fs.writeFileSync(outside, ["secret", ""].join("\n"));
	const link = path.join(root, "escape.ts");
	fs.symlinkSync(outside, link);
	let folders = [root];
	const scope = new BridgeReadScope(root, () => folders);
	assert.equal(scope.allows(link), false);
	assert.throws(() => scope.anchor(link), /outside/);
	scope.anchor(inside);
	assert.equal(scope.canRead(outside), false);
	assert.equal(scope.grantDerived(outside), true);
	assert.equal(scope.canRead(outside), true);
	assert.throws(() => scope.anchor(outside), /outside/);
	folders = [other];
	assert.throws(() => scope.canRead(outside), /not connected/);
});

class Position {
	constructor(readonly line: number, readonly character: number) {}
}
class Range {
	readonly isEmpty: boolean;
	constructor(readonly start: Position, readonly end: Position) { this.isEmpty = start.line === end.line && start.character === end.character; }
}
class Location {
	constructor(readonly uri: TestUri, readonly range: Range) {}
}
class TabInputText {
	constructor(readonly uri: TestUri) {}
}
class SymbolInformation {}
class DocumentSymbol {}
class MarkdownString {}
interface TestUri {
	scheme: string;
	fsPath: string;
	toString(): string;
}
function uri(file: string): TestUri {
	return { scheme: "file", fsPath: file, toString: () => `file://${file}` };
}

let moduleId = 0;
async function extensionBridge() {
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const output = await build({
		entryPoints: [path.resolve("src/ext/bridge.ts")], bundle: true, write: false, platform: "node", format: "esm",
		plugins: [{ name: "bridge-vscode", setup(build) {
			build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "bridge" }));
			build.onLoad({ filter: /.*/, namespace: "bridge" }, () => ({ contents: [
				"const api = Reflect.get(globalThis, 'bridgeVscode');",
				"export const { workspace, window, commands, languages, Position, Range, Location, TabInputText, SymbolInformation, DocumentSymbol, MarkdownString, SymbolKind, DiagnosticSeverity, Uri, ViewColumn, FileType } = api;",
			].join("\n"), loader: "js" }));
		} }],
	});
	// Static import cannot load VS Code here; this runtime-built module supplies the test host API.
	return await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0]!.text).toString("base64")}#${++moduleId}`) as { runTool: typeof runTool };
}

function vscodeFixture(root: string, other: string) {
	const reads: string[] = [];
	function document(file: string, lines: string[]) {
		const text = lines.join("\n");
		return { uri: uri(file), languageId: "typescript", isDirty: false, lineCount: lines.length, getText: () => { reads.push(file); return text; }, positionAt: (offset: number) => new Position(0, offset), lineAt: (line: number) => ({ text: lines[line] ?? "", firstNonWhitespaceCharacterIndex: 0 }) };
	}
	const file = path.join(root, "main.ts");
	const secret = path.join(other, "secret.ts");
	fs.writeFileSync(file, ["library();", ""].join("\n"));
	fs.writeFileSync(secret, ["secret library", ""].join("\n"));
	const localDoc = document(file, ["library();", ""]);
	const secretDoc = document(secret, ["secret library", ""]);
	const range = new Range(new Position(0, 0), new Position(0, 7));
	const selection = { ...range, active: range.start };
	const editor = (doc: typeof localDoc) => ({ document: doc, selection, selections: [selection], visibleRanges: [range] });
	const api = {
		Position, Range, Location, TabInputText, SymbolInformation, DocumentSymbol, MarkdownString,
		Uri: { file: uri },
		ViewColumn: { Active: -1, One: 1, Two: 2 },
		FileType: { File: 1, Directory: 2 },
		SymbolKind: { Class: 4, Interface: 10, Function: 11, Method: 5, Enum: 9, Struct: 22 },
		DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
		workspace: { workspaceFolders: [{ uri: uri(root) }], textDocuments: [localDoc, secretDoc], openTextDocument: async () => { throw new Error("Unexpected document open"); } },
		window: { activeTextEditor: editor(secretDoc), visibleTextEditors: [editor(secretDoc), editor(localDoc)], tabGroups: { all: [{ tabs: [file, secret].map(file => ({ input: new TabInputText(uri(file)), isDirty: false, isActive: false, group: { isActive: true } })) }] } },
		commands: { executeCommand: async (_name: string, ..._args: unknown[]): Promise<unknown> => [] },
		languages: { getDiagnostics: () => [file, secret].map(file => [uri(file), [{ severity: 0, message: `diagnostic ${path.basename(file)}`, range }]]) },
	};
	Reflect.set(globalThis, "bridgeVscode", api);
	return { api, file, secret, reads, range };
}

test("editor context and diagnostics exclude unrelated open files before reading content", async t => {
	const { root, other } = fixture(t);
	const f = vscodeFixture(root, other);
	const { runTool } = await extensionBridge();
	const context = await runTool("editor_context", {}, root);
	assert.equal(context.kind, "editor");
	if (context.kind !== "editor") return;
	assert.deepEqual(context.open.map(editor => editor.path), [f.file]);
	assert.equal(context.active?.path, f.file);
	assert.deepEqual(f.reads, [f.file]);
	const diagnostics = await runTool("diagnostics", {}, root);
	assert.equal(diagnostics.kind, "diagnostics");
	if (diagnostics.kind === "diagnostics") assert.deepEqual(diagnostics.items.map(item => item.loc.path), [f.file]);
	await assert.rejects(runTool("hover", { path: f.secret, line: 1 }, root), /outside/);
});

test("symbol docs fallback never reads unrelated documents and semantic results may preview dependencies", async t => {
	const { root, other } = fixture(t);
	const f = vscodeFixture(root, other);
	const dependency = path.join(other, "dependency.d.ts");
	fs.writeFileSync(dependency, ["export declare function library(): void;", ""].join("\n"));
	f.api.commands.executeCommand = async name => name === "vscode.executeDefinitionProvider" ? [new Location(uri(dependency), f.range)] : [];
	const { runTool } = await extensionBridge();
	await assert.rejects(runTool("symbol_docs", { symbol: "secret" }, root), /no symbol named/);
	assert.equal(f.reads.includes(f.secret), false);
	const definition = await runTool("definition", { path: f.file, line: 1 }, root);
	assert.equal(definition.kind, "locations");
	if (definition.kind === "locations") {
		assert.equal(definition.locations[0]?.path, dependency);
		assert.equal(definition.locations[0]?.text, "export declare function library(): void;");
	}
	await assert.rejects(runTool("hover", { path: dependency, line: 1 }, root), /outside/);
});

test("pending semantic requests lose access when workspace folders change", async t => {
	const { root, other } = fixture(t);
	const f = vscodeFixture(root, other);
	f.api.commands.executeCommand = async () => {
		f.api.workspace.workspaceFolders = [{ uri: uri(other) }];
		return [];
	};
	const { runTool } = await extensionBridge();
	await assert.rejects(runTool("hover", { path: f.file, line: 1 }, root), /scope changed|not connected/);
});

test("workspace symbols and editor tabs reject symlink escapes before reading content", async t => {
	const { root, other } = fixture(t);
	const f = vscodeFixture(root, other);
	const escape = path.join(root, "escape.ts");
	fs.symlinkSync(f.secret, escape);
	const escapedDoc = { ...f.api.workspace.textDocuments[1]!, uri: uri(escape) };
	f.api.workspace.textDocuments.unshift(escapedDoc);
	f.api.window.activeTextEditor = { ...f.api.window.activeTextEditor, document: escapedDoc };
	f.api.window.tabGroups.all[0]!.tabs.push({ input: new TabInputText(uri(escape)), isDirty: false, isActive: true, group: { isActive: true } });
	f.api.commands.executeCommand = async () => [f.file, f.secret, escape].map(file => ({ name: "library", kind: 11, location: new Location(uri(file), f.range) }));
	const { runTool } = await extensionBridge();
	const symbols = await runTool("workspace_symbols", { query: "library" }, root);
	assert.equal(symbols.kind, "symbols");
	if (symbols.kind === "symbols") assert.deepEqual(symbols.symbols.map(symbol => symbol.loc.path), [f.file]);
	const editor = await runTool("editor_context", {}, root);
	assert.equal(editor.kind, "editor");
	if (editor.kind === "editor") assert.deepEqual(editor.open.map(tab => tab.path), [f.file]);
	assert.equal(f.reads.includes(f.secret), false);
	await assert.rejects(runTool("document_symbols", { path: escape }, root), /outside/);
});

test("symlink targets are revalidated after language providers finish", async t => {
	const { root, other } = fixture(t);
	const f = vscodeFixture(root, other);
	const link = path.join(root, "alias.ts");
	fs.symlinkSync(f.file, link);
	f.api.workspace.textDocuments.push({ ...f.api.workspace.textDocuments[0]!, uri: uri(link) });
	f.api.commands.executeCommand = async () => {
		fs.unlinkSync(link);
		fs.symlinkSync(f.secret, link);
		return [];
	};
	const { runTool } = await extensionBridge();
	await assert.rejects(runTool("hover", { path: link, line: 1 }, root), /target changed|outside/);
});
