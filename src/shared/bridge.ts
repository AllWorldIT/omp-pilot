// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// VS Code bridge: lets omp sessions use VS Code's language features through an MCP server.
//   omp ──stdio MCP──> out/mcp.js ──JSONL socket──> extension (one socket per VS Code window)
// Each window registers a private token and socket. Connections also authenticate a registered
// Pilot session; its canonical cwd intersects the current window folders to bound read-only tools.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sessionDir as pilotSessionDir, stateRoot } from "./protocol";
import { privateSocketDir } from "./server-protocol";

export const BRIDGE_VERSION = 2;
/** MCP server name; omp exposes its tools as `mcp__vscode_<tool>`. */
export const MCP_SERVER_NAME = "vscode";

export function bridgeRoot(): string {
	return path.join(stateRoot(), "bridge");
}

/** Present while `ompPilot.vscodeTools` is off: hosts then start omp without the MCP server. */
export function bridgeDisabledFlag(): string {
	return path.join(bridgeRoot(), "disabled");
}

export function ensureBridgeRoot(): string {
	const dir = bridgeRoot();
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
	return dir;
}

/** Unix socket in the bridge dir (short tmp dir if that path is too long), named pipe on Windows. */
export function bridgeSocketPath(pid: number): string {
	if (process.platform === "win32") return `\\\\.\\pipe\\omp-pilot-bridge-${pid}-${crypto.randomBytes(6).toString("hex")}`;
	const preferred = path.join(bridgeRoot(), `${pid}.sock`);
	if (Buffer.byteLength(preferred) < 100) return preferred;
	return path.join(privateSocketDir(), `b${pid}.sock`);
}

/** One VS Code window serving the bridge. */
export interface BridgeEntry {
	version: number;
	pid: number;
	socket: string;
	token: string;
	/** Absolute workspace folder paths of the window. */
	folders: string[];
	/** Window / workspace name, for status output. */
	name: string;
	startedAt: number;
	/** Last time the window had focus (epoch ms); breaks ties between windows. */
	focusedAt: number;
}

/** The bridge's one JSON-object guard (wire frames, tool args, registry files). */
export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseEntry(raw: unknown): BridgeEntry | undefined {
	if (!isRecord(raw)) return undefined;
	const { version, pid, socket, token, folders, name, startedAt, focusedAt } = raw;
	if (version !== BRIDGE_VERSION || typeof pid !== "number" || typeof socket !== "string" || typeof token !== "string") return undefined;
	if (!Array.isArray(folders) || !folders.every(f => typeof f === "string")) return undefined;
	return {
		version,
		pid,
		socket,
		token,
		folders,
		name: typeof name === "string" ? name : "",
		startedAt: typeof startedAt === "number" ? startedAt : 0,
		focusedAt: typeof focusedAt === "number" ? focusedAt : 0,
	};
}

export function readRegistry(dir = bridgeRoot()): BridgeEntry[] {
	let files: string[];
	try {
		files = fs.readdirSync(dir).filter(f => /^\d+\.json$/.test(f));
	} catch {
		return [];
	}
	const out: BridgeEntry[] = [];
	for (const f of files) {
		try {
			const e = parseEntry(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
			if (e) out.push(e);
		} catch {
			/* half-written or removed meanwhile */
		}
	}
	return out;
}

function norm(p: string): string {
	const r = path.resolve(p);
	return process.platform === "win32" ? r.toLowerCase() : r;
}

/** True when `child` is `parent` or inside it. */
export function isInside(parent: string, child: string): boolean {
	const rel = path.relative(norm(parent), norm(child));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Existing local paths only; authorization fails closed when a path cannot be resolved. */
export function canonicalPath(file: string): string | undefined {
	if (!path.isAbsolute(file)) return undefined;
	try {
		return fs.realpathSync.native(file);
	} catch {
		return undefined;
	}
}

/** Only the intersection of a session subtree and related workspace folders is authorized. */
export function bridgeScopeRoots(cwd: string, folders: readonly string[]): string[] {
	const root = canonicalPath(cwd);
	if (!root) return [];
	return [...new Set(folders.flatMap(folder => {
		const canonical = canonicalPath(folder);
		if (!canonical) return [];
		if (isInside(canonical, root)) return [root];
		return isInside(root, canonical) ? [canonical] : [];
	}))];
}

/** Per-call read policy. Only language-server results may grant dependency preview access. */
export class BridgeReadScope {
	private readonly cwd: string;
	private readonly anchors = new Set<string>();
	private readonly derived = new Map<string, string>();

	constructor(cwd: string, private readonly folders: () => readonly string[]) {
		const canonical = canonicalPath(cwd);
		if (!canonical) throw new Error("Pilot session working directory is unavailable");
		this.cwd = canonical;
		this.roots();
	}

	private roots(): string[] {
		const roots = canonicalPath(this.cwd) === this.cwd ? bridgeScopeRoots(this.cwd, this.folders()) : [];
		if (!roots.length) throw new Error("VS Code is not connected to this Pilot session workspace; open its project folder and reconnect");
		return roots;
	}

	allows(file: string): boolean {
		const roots = this.roots();
		const canonical = canonicalPath(file);
		return canonical !== undefined && roots.some(root => isInside(root, canonical));
	}

	anchor(file: string): void {
		if (!this.allows(file)) throw new Error("Target is outside the authorized Pilot session workspace");
		this.anchors.add(file);
	}

	assertValid(): void {
		this.roots();
		for (const anchor of this.anchors) {
			if (!this.allows(anchor)) throw new Error("Pilot workspace target changed during the request; try again");
		}
	}

	/** Call only with a location produced by semantic navigation from an authorized anchor. */
	grantDerived(file: string): boolean {
		if (![...this.anchors].some(anchor => this.allows(anchor))) return false;
		const canonical = canonicalPath(file);
		if (!canonical) return false;
		this.derived.set(file, canonical);
		return true;
	}

	canRead(file: string): boolean {
		if (this.allows(file)) return true;
		return this.derived.get(file) === canonicalPath(file) && this.derived.has(file) && [...this.anchors].some(anchor => this.allows(anchor));
	}
}

export interface BridgeBinding {
	sessionId: string;
	cwd: string;
	sessionToken: string;
}

function sameSecret(actual: string, expected: string): boolean {
	const a = Buffer.from(actual);
	const b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Rechecks private launch binding against the authoritative Pilot session metadata. */
export function verifyBridgeBinding(raw: unknown): BridgeBinding {
	if (!isRecord(raw) || typeof raw.sessionId !== "string" || !/^[\w-]+$/.test(raw.sessionId) || typeof raw.cwd !== "string" || typeof raw.sessionToken !== "string") throw new Error("Invalid Pilot bridge session binding");
	const { sessionId, sessionToken } = raw;
	const dir = pilotSessionDir(sessionId);
	try {
		const meta: unknown = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
		const binding: unknown = JSON.parse(fs.readFileSync(path.join(dir, "vscode-bridge", "binding.json"), "utf8"));
		const cwd = canonicalPath(raw.cwd);
		if (!cwd || !isRecord(meta) || meta.id !== sessionId || typeof meta.cwd !== "string" || canonicalPath(meta.cwd) !== cwd || !isRecord(binding) || binding.version !== BRIDGE_VERSION || binding.sessionId !== sessionId || binding.cwd !== cwd || typeof binding.sessionToken !== "string" || !sameSecret(sessionToken, binding.sessionToken)) throw new Error("mismatch");
		return { sessionId, cwd, sessionToken };
	} catch {
		throw new Error("Pilot bridge session is not registered or its working directory has changed; reconnect the session");
	}
}

export interface WindowChoice {
	entry: BridgeEntry;
	/** Related canonical workspace subtree; unrelated windows are never returned. */
	matched: true;
}

/**
 * Related windows only: folders containing canonical cwd first (deepest wins), then folders
 * inside cwd, with recent focus breaking ties. No unrelated-window fallback is permitted.
 */
export function pickWindows(entries: BridgeEntry[], cwd: string): WindowChoice[] {
	const root = canonicalPath(cwd);
	if (!root) return [];
	const scored = entries.flatMap(entry => {
		let score = 0;
		for (const folder of entry.folders) {
			const f = canonicalPath(folder);
			if (!f) continue;
			if (isInside(f, root)) score = Math.max(score, 2_000_000 + norm(f).length);
			else if (isInside(root, f)) score = Math.max(score, 1_000_000);
		}
		return score ? [{ entry, score }] : [];
	});
	scored.sort((a, b) => b.score - a.score || b.entry.focusedAt - a.entry.focusedAt);
	return scored.map(s => ({ entry: s.entry, matched: true as const }));
}

// ---------- host side: register the MCP server for one session ----------

/**
 * Writes `<sessionDir>/vscode-bridge/.mcp.json` and returns the omp args that load it, or [] when
 * the bridge is disabled or the MCP script is missing. omp's `--config` overlays cannot declare MCP
 * servers; an `--extension` package dir is the per-process way to add one.
 */
export function bridgeOmpArgs(sessionDir: string, cwd: string, mcpScript: string, nodePath: string): string[] {
	const dir = path.join(sessionDir, "vscode-bridge");
	if (fs.existsSync(bridgeDisabledFlag()) || !fs.existsSync(mcpScript)) {
		fs.rmSync(dir, { recursive: true, force: true });
		return [];
	}
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const sessionId = path.basename(sessionDir);
	const root = canonicalPath(cwd);
	if (!/^[\w-]+$/.test(sessionId) || path.resolve(sessionDir) !== path.resolve(pilotSessionDir(sessionId)) || !root) throw new Error("Cannot bind VS Code tools to an unregistered Pilot session directory");
	const binding = { version: BRIDGE_VERSION, sessionId, cwd: root, sessionToken: crypto.randomBytes(24).toString("hex") };
	fs.writeFileSync(path.join(dir, "binding.json"), `${JSON.stringify(binding)}\n`, { mode: 0o600 });
	const config = {
		mcpServers: {
			[MCP_SERVER_NAME]: {
				type: "stdio",
				command: nodePath,
				args: [mcpScript],
				// The host may run under VS Code's Electron binary; make it behave as plain node.
				env: { ELECTRON_RUN_AS_NODE: "1", OMP_PILOT_BRIDGE_CWD: root, OMP_PILOT_BRIDGE_SESSION: sessionId, OMP_PILOT_BRIDGE_SESSION_TOKEN: binding.sessionToken, OMP_PILOT_HOME: stateRoot() },
				timeout: 60_000,
			},
		},
	};
	fs.writeFileSync(path.join(dir, ".mcp.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	return ["--extension", dir];
}

// ---------- wire protocol (MCP server <-> extension), JSONL ----------

export type BridgeRequest = { id: number; method: "hello"; params: BridgeBinding & { version: typeof BRIDGE_VERSION; token: string } } | { id: number; method: "call"; params: { tool: ToolName; args: ToolArgs } };

export type BridgeResponse = { id: number; result: unknown } | { id: number; error: string };

export function parseResponse(raw: unknown): BridgeResponse | undefined {
	if (!isRecord(raw) || typeof raw.id !== "number") return undefined;
	if (typeof raw.error === "string") return { id: raw.id, error: raw.error };
	if ("result" in raw) return { id: raw.id, result: raw.result };
	return undefined;
}

// ---------- tools ----------

export const TOOL_NAMES = [
	"workspace_symbols",
	"document_symbols",
	"definition",
	"type_definition",
	"implementations",
	"references",
	"hover",
	"signature_help",
	"call_hierarchy",
	"diagnostics",
	"editor_context",
	"symbol_docs",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export function isToolName(v: unknown): v is ToolName {
	return typeof v === "string" && (TOOL_NAMES as readonly string[]).includes(v);
}

/** Validated tool arguments. Positions are 1-based; paths absolute after `validateArgs`. */
export interface ToolArgs {
	path?: string;
	line?: number;
	column?: number;
	symbol?: string;
	query?: string;
	limit?: number;
	depth?: number;
	direction?: "incoming" | "outgoing" | "both";
	severity?: "error" | "warning" | "info" | "hint";
}

export const LIMITS = { defaultResults: 50, maxResults: 300, outlineEntries: 400, hoverChars: 6000, previewChars: 200, selectionChars: 4000, outputChars: 24_000 } as const;

const TARGET_PROPS = {
	path: { type: "string", description: "File path (relative to the session cwd or absolute)." },
	line: { type: "integer", minimum: 1, description: "1-based line." },
	column: { type: "integer", minimum: 1, description: "1-based column. Optional: pass `symbol` instead and it is located on `line`." },
	symbol: {
		type: "string",
		description: "Identifier to target (`Foo`, `foo.bar`, `Type::method`). Located on `line` if given, else in `path`, else via workspace symbol search.",
	},
};

interface ToolDef {
	name: ToolName;
	description: string;
	inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}

const target = (description: string, name: ToolName, extra: Record<string, unknown> = {}): ToolDef => ({
	name,
	description: `${description} Target with path+line(+column or symbol), path+symbol, or just symbol.`,
	inputSchema: { type: "object", properties: { ...TARGET_PROPS, ...extra }, additionalProperties: false },
});

const limitProp = { limit: { type: "integer", minimum: 1, maximum: LIMITS.maxResults, description: `Max results (default ${LIMITS.defaultResults}).` } };

export const TOOL_DEFS: ToolDef[] = [
	{
		name: "workspace_symbols",
		description: "Search symbols (classes, functions, methods, variables…) across the workspace by name via VS Code's language servers. Returns kind, name, container and path:line:col.",
		inputSchema: { type: "object", properties: { query: { type: "string", description: "Symbol name or prefix (fuzzy)." }, ...limitProp }, required: ["query"], additionalProperties: false },
	},
	{
		name: "document_symbols",
		description: "Outline of a file: nested symbols with kinds and line numbers.",
		inputSchema: {
			type: "object",
			properties: { path: TARGET_PROPS.path, depth: { type: "integer", minimum: 1, maximum: 10, description: "Nesting depth (default 3)." } },
			required: ["path"],
			additionalProperties: false,
		},
	},
	target("Go to definition of a symbol (works across files and into dependencies).", "definition"),
	target("Go to the type definition of a symbol (the declaration of its type).", "type_definition"),
	target("Find implementations of an interface / abstract member.", "implementations", limitProp),
	target("Find all references to a symbol, with the source line of each.", "references", limitProp),
	target("Hover info for a symbol: its type signature and documentation (JSDoc/docstrings, also for library APIs).", "hover"),
	target("Signature help (parameters and their docs) for a call. Target a position inside the call's parentheses, or a function name.", "signature_help"),
	target("Call hierarchy of a function: who calls it (incoming) and what it calls (outgoing).", "call_hierarchy", {
		direction: { type: "string", enum: ["incoming", "outgoing", "both"], description: "Default incoming." },
		...limitProp,
	}),
	{
		name: "diagnostics",
		description: "Errors/warnings from VS Code's language servers and linters for a file, or for the whole workspace under the session cwd when `path` is omitted.",
		inputSchema: {
			type: "object",
			properties: { path: TARGET_PROPS.path, severity: { type: "string", enum: ["error", "warning", "info", "hint"], description: "Minimum severity (default warning)." }, ...limitProp },
			additionalProperties: false,
		},
	},
	{
		name: "editor_context",
		description: "What the user has open in VS Code: active file, cursor/selection (with selected text) and the open editors.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "symbol_docs",
		description: "Read the documentation for a symbol by name: its definition location, signature and doc comment. For library APIs pass `path` of a file that uses the symbol.",
		inputSchema: { type: "object", properties: { symbol: TARGET_PROPS.symbol, path: TARGET_PROPS.path }, required: ["symbol"], additionalProperties: false },
	},
];

export const MCP_INSTRUCTIONS =
	"Read-only tools backed by the user's running VS Code. Explicit paths, workspace symbols, diagnostics and editor context are restricted to the registered Pilot session subtree intersected with this window's workspace folders. Semantic navigation may return dependency locations and bounded previews outside that subtree only when a language server derives them from an authorized in-scope anchor; outside paths cannot be used as explicit tool targets. Positions are 1-based. If VS Code is not connected, fall back to your built-in tools.";

function int(v: unknown, name: string, min: number, max: number): number | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error(`\`${name}\` must be an integer between ${min} and ${max}`);
	return v;
}

function str(v: unknown, name: string, max: number): string | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string") throw new Error(`\`${name}\` must be a string`);
	const t = v.trim();
	if (!t) return undefined;
	if (t.length > max || t.includes("\0")) throw new Error(`\`${name}\` is too long or invalid`);
	return t;
}

function oneOf<T extends string>(v: unknown, name: string, allowed: readonly T[]): T | undefined {
	if (v === undefined || v === null) return undefined;
	const hit = allowed.find(a => a === v);
	if (!hit) throw new Error(`\`${name}\` must be one of ${allowed.join(", ")}`);
	return hit;
}

/**
 * Validates raw tool arguments (from the model or from the socket) and resolves `path` against
 * `cwd`. Throws an Error with a model-readable message on bad input.
 */
export function validateArgs(tool: ToolName, raw: unknown, cwd: string): ToolArgs {
	const r = raw === undefined || raw === null ? {} : raw;
	if (!isRecord(r)) throw new Error("arguments must be an object");
	const p = str(r.path, "path", 4096);
	const args: ToolArgs = {
		path: p ? path.resolve(cwd, p.replace(/^~(?=$|[\\/])/, os.homedir())) : undefined,
		line: int(r.line, "line", 1, 10_000_000),
		column: int(r.column, "column", 1, 100_000),
		symbol: str(r.symbol, "symbol", 300),
		query: str(r.query, "query", 300),
		limit: int(r.limit, "limit", 1, LIMITS.maxResults),
		depth: int(r.depth, "depth", 1, 10),
		direction: oneOf(r.direction, "direction", ["incoming", "outgoing", "both"] as const),
		severity: oneOf(r.severity, "severity", ["error", "warning", "info", "hint"] as const),
	};
	for (const k of Object.keys(args) as Array<keyof ToolArgs>) if (args[k] === undefined) delete args[k];
	if (tool === "workspace_symbols" && !args.query) throw new Error("`query` is required");
	if (tool === "document_symbols" && !args.path) throw new Error("`path` is required");
	if (tool === "symbol_docs" && !args.symbol) throw new Error("`symbol` is required");
	const needsTarget = !["workspace_symbols", "document_symbols", "diagnostics", "editor_context", "symbol_docs"].includes(tool);
	if (needsTarget && !args.symbol && !(args.path && args.line)) throw new Error("pass `symbol`, or `path` and `line` (with `column` or `symbol`)");
	return args;
}

/** `foo.bar()`, `Type::method`, `a->b`, `Foo#bar`, `Foo<T>` → { name: "bar", qualifier: "foo" }. */
export function splitSymbol(symbol: string): { name: string; qualifier?: string } {
	const clean = symbol
		.trim()
		.replace(/\(.*\)$/, "")
		.replace(/<[^<>]*>/g, "")
		.replace(/[!?]+$/, "");
	const parts = clean.split(/::|->|[.#\\]/).filter(Boolean);
	const name = parts.pop() ?? clean;
	return { name, qualifier: parts.length ? parts.join(".") : undefined };
}

// ---------- tool results (extension → MCP server); 1-based positions, absolute paths ----------

export interface BLoc {
	path: string;
	line: number;
	col: number;
	endLine?: number;
	endCol?: number;
	/** Source text of `line` (trimmed, capped). */
	text?: string;
}

export interface BSym {
	name: string;
	kind: string;
	detail?: string;
	container?: string;
	loc: BLoc;
	children?: BSym[];
}

export interface BDiag {
	loc: BLoc;
	severity: "error" | "warning" | "info" | "hint";
	message: string;
	source?: string;
	code?: string;
}

export interface BSignature {
	label: string;
	doc?: string;
	params: Array<{ label: string; doc?: string }>;
}

export interface BCall {
	sym: BSym;
	/** Call sites. */
	at: BLoc[];
}

export interface BEditor {
	path: string;
	languageId: string;
	dirty: boolean;
	active?: boolean;
}

export type ToolResult =
	| { kind: "locations"; what: string; target?: BLoc; locations: BLoc[]; total: number }
	| { kind: "symbols"; query: string; symbols: BSym[]; total: number }
	| { kind: "outline"; path: string; symbols: BSym[]; total: number }
	| { kind: "hover"; target: BLoc; contents: string[] }
	| { kind: "signature"; target: BLoc; signatures: BSignature[]; activeSignature: number; activeParameter: number }
	| { kind: "calls"; target: BLoc; items: Array<{ sym: BSym; incoming?: BCall[]; outgoing?: BCall[] }>; total: number }
	| { kind: "diagnostics"; scope: string; items: BDiag[]; total: number }
	| {
			kind: "editor";
			active?: BEditor & { selections: Array<{ start: BLoc; end: BLoc }>; selectedText?: string; visible?: { from: number; to: number } };
			open: BEditor[];
	  }
	| { kind: "docs"; symbol: string; definition?: BSym; contents: string[]; signatures?: BSignature[] };
