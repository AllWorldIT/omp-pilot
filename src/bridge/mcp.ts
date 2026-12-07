// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// `out/mcp.js`: stdio MCP server that omp starts for each session (see bridgeOmpArgs). It always
// answers initialize / tools/list so omp starts normally; tools/call is forwarded to the VS Code
// window that has the session cwd open, or fails with a clear "not connected" message.
import * as readline from "node:readline";
import { type BridgeBinding, isRecord, isToolName, MCP_INSTRUCTIONS, pickWindows, readRegistry, TOOL_DEFS, type ToolArgs, validateArgs, verifyBridgeBinding } from "../shared/bridge";
import { pidAlive } from "../shared/launch";
import { stateRoot } from "../shared/protocol";
import { BridgeConnection } from "./client";
import { formatResult } from "./format";

stateRoot();

const cwd = process.env.OMP_PILOT_BRIDGE_CWD || process.cwd();
const NOT_CONNECTED = "VS Code is not connected: open this Pilot session's project in a VS Code window with ompPilot.vscodeTools enabled, then reconnect the session. Use omp's built-in tools (read, grep, find, lsp…) instead.";

let conn: BridgeConnection | undefined;
const binding: BridgeBinding = { sessionId: process.env.OMP_PILOT_BRIDGE_SESSION ?? "", cwd, sessionToken: process.env.OMP_PILOT_BRIDGE_SESSION_TOKEN ?? "" };

function send(msg: unknown): void {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

/** Reuses only a currently matching window, with authoritative session metadata rechecked. */
async function connection(): Promise<BridgeConnection | undefined> {
	let registered: BridgeBinding;
	try {
		registered = verifyBridgeBinding(binding);
	} catch {
		conn?.close();
		conn = undefined;
		return undefined;
	}
	const choices = pickWindows(readRegistry(), registered.cwd).filter(c => pidAlive(c.entry.pid));
	if (conn && !conn.closed && choices[0]?.entry.pid === conn.entry.pid) return conn;
	conn?.close();
	conn = undefined;
	for (const c of choices) {
		try {
			conn = await BridgeConnection.open(c.entry, registered);
			return conn;
		} catch {
			// A stale registry entry is normal; never print authentication material.
		}
	}
	return undefined;
}

async function callTool(params: unknown): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
	const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError } : {}) });
	const p = isRecord(params) ? params : {};
	const name = isToolName(p.name) ? p.name : undefined;
	let args: ToolArgs;
	if (!name) {
		return text(`Unknown tool: ${p.name === undefined ? "(none)" : String(p.name)}`, true);
	}
	try {
		args = validateArgs(name, p.arguments, cwd);
	} catch (err) {
		return text(`Invalid arguments: ${err instanceof Error ? err.message : String(err)}`, true);
	}
	const c = await connection();
	if (!c) return text(NOT_CONNECTED, true);
	try {
		const result = await c.call(name, args);
		return text(formatResult(result, cwd));
	} catch (err) {
		return text(`VS Code: ${err instanceof Error ? err.message : String(err)}`, true);
	}
}

async function handle(msg: unknown): Promise<void> {
	if (!isRecord(msg) || typeof msg.method !== "string") return;
	const id = msg.id;
	if (id === undefined || id === null) return; // notification
	const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
	switch (msg.method) {
		case "initialize": {
			const requested = isRecord(msg.params) && typeof msg.params.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18";
			reply({ protocolVersion: requested, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "omp-pilot", version: "1" }, instructions: MCP_INSTRUCTIONS });
			return;
		}
		case "ping":
			reply({});
			return;
		case "tools/list":
			reply({ tools: TOOL_DEFS });
			return;
		case "tools/call":
			reply(await callTool(msg.params));
			return;
		default:
			send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
	}
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on("line", line => {
	if (!line.trim()) return;
	let msg: unknown;
	try {
		msg = JSON.parse(line);
	} catch {
		send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
		return;
	}
	for (const m of Array.isArray(msg) ? msg : [msg]) {
		handle(m).catch(err => process.stderr.write(`bridge: ${String(err)}\n`));
	}
});
rl.on("close", () => {
	conn?.close();
	process.exit(0);
});
