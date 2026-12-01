// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { after, test } from "node:test";
import * as ts from "typescript/unstable/ast";
import type * as TypeScript from "typescript/unstable/ast";
import type * as TypeScriptApi from "typescript/unstable/sync";
import {
	assertEventOutputCoverage,
	hostReplyFrameNames,
	nativeSessionEventNames,
	nestedEventPolicies,
	rpcFrameNames,
	rootEventPolicies,
	rpcSessionEventNames,
} from "./event-output-cases";

// Keep the native API external to esbuild so its worker/binary paths stay package-relative.
const { API } = createRequire(import.meta.url)("typescript/unstable/sync") as typeof TypeScriptApi;
const virtualRoot = path.resolve(".event-output-inventory");
const virtualFiles = new Map<string, string>();
const parser = new API({ fs: {
	readFile: filename => virtualFiles.get(filename),
	fileExists: filename => virtualFiles.has(filename) || undefined,
	directoryExists: filename => filename === virtualRoot || undefined,
} });
after(() => parser.close());
let parseSequence = 0;

function parse(text: string): TypeScript.SourceFile {
	// Each immutable input needs a distinct identity: open native documents cache their text.
	const virtualFilename = path.join(virtualRoot, `inventory-${parseSequence++}.ts`);
	virtualFiles.set(virtualFilename, text);
	const snapshot = parser.updateSnapshot({ openFiles: [virtualFilename], fileChanges: { created: [virtualFilename] } });
	try {
		const project = required(snapshot.getDefaultProjectForFile(virtualFilename), virtualFilename);
		return required(project.program.getSourceFile(virtualFilename), virtualFilename);
	} finally {
		snapshot.dispose();
	}
}

function source(specifier: string): TypeScript.SourceFile {
	// Resolve the published TypeScript without loading the Bun runtime.
	return parse(readFileSync(new URL(import.meta.resolve(specifier)), "utf8"));
}

function typeAliases(file: TypeScript.SourceFile): Map<string, TypeScript.TypeNode> {
	const aliases = new Map<string, TypeScript.TypeNode>();
	for (const statement of file.statements) {
		if (ts.isTypeAliasDeclaration(statement)) aliases.set(statement.name.text, statement.type);
	}
	return aliases;
}

function required<T>(value: T | undefined, context: string): T {
	assert.notEqual(value, undefined, `Authoritative declaration missing: ${context}`);
	return value!;
}

function propertyName(name: TypeScript.PropertyName): string {
	assert.ok(ts.isIdentifier(name) || ts.isStringLiteral(name), `Unsupported property name: ${name.getText()}`);
	return name.text;
}

/** Resolve only the union's own discriminant, never nested payload `type` fields. */
function discriminants(node: TypeScript.TypeNode, aliases: ReadonlyMap<string, TypeScript.TypeNode>): Set<string> | undefined {
	if (ts.isParenthesizedTypeNode(node)) return discriminants(node.type, aliases);
	if (ts.isUnionTypeNode(node)) {
		return new Set(node.types.flatMap(member => [...required(discriminants(member, aliases), member.getText())]));
	}
	if (ts.isIntersectionTypeNode(node)) {
		const parts = node.types.map(member => discriminants(member, aliases)).filter(part => part !== undefined);
		assert.ok(parts.length > 0, `Unclassified intersection: ${node.getText()}`);
		const first = parts[0]!;
		return new Set([...first].filter(name => parts.every(part => part.has(name))));
	}
	if (ts.isTypeLiteralNode(node)) {
		const member = node.members.find(member => ts.isPropertySignatureDeclaration(member) && propertyName(member.name) === "type");
		if (!member || !ts.isPropertySignatureDeclaration(member) || !member.type) return undefined;
		const types = ts.isUnionTypeNode(member.type) ? member.type.types : [member.type];
		const names = new Set<string>();
		for (const type of types) {
			assert.ok(ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal), `Non-literal event discriminant: ${type.getText()}`);
			names.add(type.literal.text);
		}
		return names;
	}
	if (ts.isTypeReferenceNode(node)) {
		const name = node.typeName.getText();
		if (name === "Exclude" || name === "Extract") {
			const args = required(node.typeArguments, name);
			assert.equal(args.length, 2, `${name} requires two arguments`);
			const base = required(discriminants(args[0]!, aliases), `${name} source`);
			const filter = required(discriminants(args[1]!, aliases), `${name} filter`);
			return new Set([...base].filter(value => name === "Exclude" ? !filter.has(value) : filter.has(value)));
		}
		const alias = aliases.get(name);
		if (alias) return discriminants(alias, aliases);
	}
	return undefined;
}

function unwrap(expression: TypeScript.Expression): TypeScript.Expression {
	if (ts.isSatisfiesExpression(expression) || ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression)) return unwrap(expression.expression);
	if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === "doc") {
		return unwrap(required(expression.arguments[0], "doc value"));
	}
	return expression;
}

class WireInventory {
	readonly definitions = new Map<string, TypeScript.Expression>();
	private readonly constants = new Map<string, TypeScript.Expression>();

	constructor(file: TypeScript.SourceFile, declaration: string) {
		for (const statement of file.statements) {
			if (!ts.isVariableStatement(statement)) continue;
			for (const item of statement.declarationList.declarations) {
				if (ts.isIdentifier(item.name) && item.initializer) this.constants.set(item.name.text, item.initializer);
			}
		}
		const root = unwrap(required(this.constants.get(declaration), declaration));
		assert.ok(ts.isObjectLiteralExpression(root), `${declaration} must remain a wire definition object`);
		for (const member of root.properties) {
			assert.ok(ts.isPropertyAssignment(member), `Unclassified wire definition: ${member.getText()}`);
			this.definitions.set(propertyName(member.name), member.initializer);
		}
	}

	private text(expression: TypeScript.Expression): string {
		const value = unwrap(expression);
		if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
		if (ts.isIdentifier(value)) return this.text(required(this.constants.get(value.text), value.text));
		if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === "join") {
			const array = value.expression.expression;
			assert.ok(ts.isArrayLiteralExpression(array), "Wire union join must use an explicit array");
			const separator = this.text(required(value.arguments[0], "join separator"));
			return array.elements.map(element => this.text(element)).join(separator);
		}
		throw new Error(`Unclassified wire DSL expression: ${value.getText()}`);
	}

	private object(name: string): TypeScript.ObjectLiteralExpression | undefined {
		const value = unwrap(required(this.definitions.get(name), name));
		if (ts.isObjectLiteralExpression(value)) return value;
		this.text(value); // Unknown wrappers must not silently hide a newly added frame.
		return undefined;
	}

	field(name: string, field: string): string | undefined {
		const object = this.object(name);
		if (!object) return undefined;
		const member = object.properties.find(member => ts.isPropertyAssignment(member) && propertyName(member.name) === field);
		if (!member || !ts.isPropertyAssignment(member)) return undefined;
		return this.text(member.initializer);
	}

	private literal(text: string): string {
		const parsed = parse(`type Discriminant = ${text};`);
		const alias = required(typeAliases(parsed).get("Discriminant"), "wire discriminant");
		assert.ok(ts.isLiteralTypeNode(alias) && ts.isStringLiteral(alias.literal), `Wire discriminant must be one string literal: ${text}`);
		return alias.literal.text;
	}

	objects(field: "type" | "method"): Set<string> {
		const names = new Set<string>();
		for (const name of this.definitions.keys()) {
			const value = this.field(name, field);
			if (value !== undefined) names.add(this.literal(value));
		}
		return names;
	}

	union(name: string, field: "type" | "method"): Set<string> {
		const direct = this.field(name, field);
		if (direct !== undefined) return new Set([this.literal(direct)]);
		const text = this.text(required(this.definitions.get(name), name));
		const parsed = parse(`type Union = ${text};`);
		const root = required(typeAliases(parsed).get("Union"), name);
		const members = ts.isUnionTypeNode(root) ? root.types : [root];
		return new Set(members.flatMap(member => {
			assert.ok(ts.isTypeReferenceNode(member) && ts.isIdentifier(member.typeName), `Unclassified ${name} member: ${member.getText()}`);
			return [...this.union(member.typeName.text, field)];
		}));
	}
}

// Inventory assertions intentionally do not claim rendering or control behavior.
// Behavioral suites must enumerate their own case data and assert real outcomes.
test("upstream AgentEvent discriminated union has no unclassified event additions", () => {
	const aliases = typeAliases(source("@oh-my-pi/pi-agent-core/types"));
	assertEventOutputCoverage("agent-event", required(discriminants(required(aliases.get("AgentEvent"), "AgentEvent"), aliases), "AgentEvent types"));
});

test("native AgentSessionEvent and root RpcAgentEvent have independently classified contracts", () => {
	const aliases = typeAliases(source("@oh-my-pi/pi-agent-core/types"));
	for (const [name, type] of typeAliases(source("@oh-my-pi/pi-coding-agent/session/agent-session-events"))) aliases.set(name, type);
	assertEventOutputCoverage("native-session-event", required(discriminants(required(aliases.get("AgentSessionEvent"), "AgentSessionEvent"), aliases), "session event types"));
	for (const [name, type] of typeAliases(source("@oh-my-pi/pi-coding-agent/session/loop-end-wire"))) aliases.set(name, type);
	assertEventOutputCoverage("rpc-session-event", required(discriminants(required(aliases.get("WireSessionEvent"), "WireSessionEvent"), aliases), "root wire event types"));
	const wire = new WireInventory(source("@oh-my-pi/pi-coding-agent/modes/rpc/wire/events"), "eventDefs");
	assertEventOutputCoverage("rpc-session-event", wire.objects("type"));
	assertEventOutputCoverage("rpc-session-event", wire.union("RpcAgentEvent", "type"));
});

test("upstream RPC wire frames separately classify server frames and host replies", () => {
	const wire = new WireInventory(source("@oh-my-pi/pi-coding-agent/modes/rpc/wire/frames"), "frameDefs");
	const inbound = wire.union("RpcInbound", "type");
	assertEventOutputCoverage("host-reply", inbound);
	assertEventOutputCoverage("rpc-frame", [...wire.objects("type")].filter(name => !inbound.has(name)));
	assert.equal(wire.field("SubagentEventPayload", "event"), "RpcAgentEvent", "Review the published nested schema separately from the task producer");
	const taskTypes = source("@oh-my-pi/pi-coding-agent/task/types");
	const payload = taskTypes.statements.find(statement => ts.isInterfaceDeclaration(statement) && statement.name.text === "SubagentEventPayload");
	assert.ok(payload && ts.isInterfaceDeclaration(payload), "Task producer's nested payload declaration is missing");
	const event = payload.members.find(member => ts.isPropertySignatureDeclaration(member) && propertyName(member.name) === "event");
	assert.ok(event && ts.isPropertySignatureDeclaration(event));
	assert.equal(event.type?.getText(), "AgentSessionEvent", "Actual nested payload is the native session event, not the root RPC projection");
	assert.deepEqual([...wire.union("RpcHostRequest", "type")].sort(), ["host_tool_call", "host_tool_cancel", "host_uri_cancel", "host_uri_request"]);
});

test("upstream AssistantMessageEvent has a named classification for every streaming variant", () => {
	const aliases = typeAliases(source("@oh-my-pi/pi-ai/types"));
	assertEventOutputCoverage("assistant-streaming", required(discriminants(required(aliases.get("AssistantMessageEvent"), "AssistantMessageEvent"), aliases), "assistant streaming types"));
});

test("upstream extension UI wire methods have no unclassified additions or omitted union members", () => {
	const wire = new WireInventory(source("@oh-my-pi/pi-coding-agent/modes/rpc/wire/frames"), "frameDefs");
	assertEventOutputCoverage("extension-ui", wire.objects("method"));
	assertEventOutputCoverage("extension-ui", wire.union("ExtensionUiRequest", "method"));
});

test("root and nested policies explicitly classify every event without treating RPC frames as nested session events", () => {
	assert.deepEqual(Object.keys(rootEventPolicies).sort(), [...rpcSessionEventNames, ...rpcFrameNames].sort());
	assert.deepEqual(Object.keys(nestedEventPolicies).sort(), [...nativeSessionEventNames, ...rpcFrameNames].sort());
	for (const name of nativeSessionEventNames) assert.notEqual(nestedEventPolicies[name], "unsupported");
	for (const name of rpcFrameNames) assert.equal(nestedEventPolicies[name], "unsupported", name);
	assert.deepEqual(hostReplyFrameNames, ["extension_ui_response", "host_tool_update", "host_tool_result", "host_uri_result"]);
});

test("coverage mapping rejects missing behavioral cases and unclassified additions", () => {
	assert.throws(() => assertEventOutputCoverage("rpc-session-event", rpcSessionEventNames.slice(1)), /agent_start/);
	assert.throws(() => assertEventOutputCoverage("rpc-session-event", [...rpcSessionEventNames, "agent_pause"]), /agent_pause/);
});

test("union inventory follows Exclude/Extract and intersections without counting nested payload discriminants", () => {
	const file = parse([
		'type AgentEvent = { type: "first"; payload: { type: "not_an_event" } } | { type: "last" } | { type: "dropped" };',
		'type SessionEvent = Exclude<AgentEvent, { type: "last" | "dropped" }> | (Extract<AgentEvent, { type: "last" }> & { outcome: string }) | ({ type: "added" } & ExtraPayload);',
	].join("\n"));
	const aliases = typeAliases(file);
	assert.deepEqual([...required(discriminants(required(aliases.get("SessionEvent"), "SessionEvent"), aliases), "fixture events")].sort(), ["added", "first", "last"]);
});

test("wire inventory resolves doc wrappers, constant discriminants and joined alias unions", () => {
	const file = parse([
		'const UI = "\'extension_ui_request\'";',
		'const frameDefs = {',
		'  First: doc({ type: UI, method: "\'first\'", payload: { type: "\'not_an_event\'" } }, "docs"),',
		'  Second: { type: UI, method: "\'second\'" },',
		'  Request: doc(["First", "Second"].join(" | "), "docs"),',
		'} satisfies WireDefs;',
	].join("\n"));
	const wire = new WireInventory(file, "frameDefs");
	assert.deepEqual([...wire.objects("type")], ["extension_ui_request"]);
	assert.deepEqual([...wire.union("Request", "method")], ["first", "second"]);
});

test("unknown union syntax fails closed instead of silently dropping event members", () => {
	const file = parse([
		'type Event = { type: "known" } | PreviouslyUnclassifiedEvent;',
		'const frameDefs = { Unknown: makeEventDefinition() };',
	].join("\n"));
	const aliases = typeAliases(file);
	assert.throws(() => discriminants(required(aliases.get("Event"), "Event"), aliases), /PreviouslyUnclassifiedEvent/);
	assert.throws(() => new WireInventory(file, "frameDefs").union("Unknown", "type"), /Unclassified wire DSL expression/);
});

type CaseValue = string | boolean | CaseValue[] | { [key: string]: CaseValue };

/** Read the actual registration loops; inventory/policy assertions never register coverage. */
function registeredCaseNames(filename: string): string[] {
	const file = parse(readFileSync(path.resolve(filename), "utf8"));
	const declarations = new Map<string, TypeScript.Expression>();
	const names: string[] = [];
	const collect = (node: TypeScript.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declarations.set(node.name.text, node.initializer);
		node.forEachChild(collect);
	};
	collect(file);
	type Environment = ReadonlyMap<string, CaseValue>;
	function value(expression: TypeScript.Expression, environment: Environment, resolving = new Set<string>()): CaseValue | undefined {
		const node = unwrap(expression);
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
		if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
		if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
		if (ts.isIdentifier(node)) {
			if (environment.has(node.text)) return environment.get(node.text);
			if (resolving.has(node.text)) return undefined;
			const initializer = declarations.get(node.text);
			if (!initializer) return undefined;
			return value(initializer, environment, new Set([...resolving, node.text]));
		}
		if (ts.isPropertyAccessExpression(node)) {
			const object = value(node.expression, environment, resolving);
			if (object && typeof object === "object" && !Array.isArray(object)) return object[node.name.text];
			return undefined;
		}
		if (ts.isConditionalExpression(node)) {
			const condition = value(node.condition, environment, resolving);
			return typeof condition === "boolean" ? value(condition ? node.whenTrue : node.whenFalse, environment, resolving) : undefined;
		}
		if (ts.isArrayLiteralExpression(node)) {
			const elements = node.elements.map(element => value(element, environment, resolving));
			return elements.every(element => element !== undefined) ? elements : undefined;
		}
		if (ts.isObjectLiteralExpression(node)) {
			const fields: { [key: string]: CaseValue } = {};
			for (const member of node.properties) {
				if (!ts.isPropertyAssignment(member)) continue;
				const field = value(member.initializer, environment, resolving);
				if (field !== undefined) fields[propertyName(member.name)] = field;
			}
			return fields;
		}
		return undefined;
	}
	function title(expression: TypeScript.Expression, environment: Environment): string | undefined {
		if (ts.isTemplateExpression(expression)) {
			let text = expression.head.text;
			for (const span of expression.templateSpans) {
				// The contract identifier precedes the scenario description. The latter may depend on runtime data.
				if (text.includes(":")) return text.split(":", 1)[0];
				const part = value(span.expression, environment);
				if (typeof part !== "string" && typeof part !== "boolean") return undefined;
				text += String(part) + span.literal.text;
			}
			return text.split(":", 1)[0];
		}
		const text = value(expression, environment);
		return typeof text === "string" ? text.split(":", 1)[0] : undefined;
	}
	const environment = new Map<string, CaseValue>();
	// The browser helper is serialized with this imported list as its actual argument, not asserted as coverage.
	let passesInvalidNestedFrames = false;
	const findArgument = (node: TypeScript.Node): void => {
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText() === "JSON" && node.expression.name.text === "stringify" && node.arguments[0]?.getText() === "rpcFrameNames") passesInvalidNestedFrames = true;
		node.forEachChild(findArgument);
	};
	findArgument(file);
	if (passesInvalidNestedFrames) environment.set("invalidNestedTypes", [...rpcFrameNames]);
	function visit(node: TypeScript.Node, scope: Environment): void {
		if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
			const declaration = node.initializer.declarations[0];
			const values = value(node.expression, scope);
			if (declaration && ts.isIdentifier(declaration.name) && Array.isArray(values)) {
				for (const item of values) visit(node.statement, new Map([...scope, [declaration.name.text, item]]));
			}
			return;
		}
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			const registration = ts.isIdentifier(callee) ? callee.text === "run" || callee.text === "test" : ts.isPropertyAccessExpression(callee) && callee.name.text === "test";
			if (registration && node.arguments[0]) {
				const name = title(node.arguments[0], scope);
				if (name) names.push(name);
			}
		}
		node.forEachChild(child => visit(child, scope));
	}
	visit(file, environment);
	return names;
}

test("actual runnable sibling registrations cover every root/nested event, frame, streaming variant and UI method", () => {
	const root = registeredCaseNames("test/unit/webview-events.browser.test.ts");
	const streaming = registeredCaseNames("test/unit/webview-streaming.browser.test.ts");
	const dialogs = registeredCaseNames("test/unit/webview-dialogs.browser.test.ts");
	const host = registeredCaseNames("test/host/event-output.test.ts");
	const rootNames = new Set([...root, ...streaming.flatMap(name => /^root ([a-z_]+)(?: message_update)?/.exec(name)?.[1] ?? [])]);
	const nestedNames = new Set(streaming.flatMap(name => /^nested ([a-z_]+)/.exec(name)?.[1] ?? []));
	// message_update cases identify the nested assistant variant after the event name.
	for (const family of ["root", "nested"]) {
		const variants = streaming.flatMap(name => new RegExp(`^${family} message_update assistant ([a-z_]+)$`).exec(name)?.[1] ?? []);
		assertEventOutputCoverage("assistant-streaming", variants);
	}
	assertEventOutputCoverage("rpc-session-event", rpcSessionEventNames.filter(name => rootNames.has(name)));
	assertEventOutputCoverage("native-session-event", nativeSessionEventNames.filter(name => nestedNames.has(name)));
	assertEventOutputCoverage("nested-only-session-event", root.flatMap(name => /^invalid root ([a-z_]+)$/.exec(name)?.[1] ?? []));
	const frameNames = new Set([...root, ...streaming, ...host.flatMap(name => /^host (host_(?:tool|uri)_[a-z_]+) explicitly fails unsupported capability/.exec(name)?.[1] ?? [])]);
	if (root.some(name => name.startsWith("extension_ui_request ")) || dialogs.some(name => name.startsWith("extension_ui_request."))) frameNames.add("extension_ui_request");
	assertEventOutputCoverage("rpc-frame", rpcFrameNames.filter(name => frameNames.has(name)));
	assertEventOutputCoverage("rpc-frame", streaming.flatMap(name => /^invalid nested ([a-z_]+)$/.exec(name)?.[1] ?? []));
	assertEventOutputCoverage("extension-ui", [...root, ...dialogs].flatMap(name => /^extension_ui_request[ .]([a-zA-Z_]+)$/.exec(name)?.[1] ?? []));
});
