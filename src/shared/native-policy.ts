// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as path from "node:path";
import { isPermissionMode, nativeApprovalMode, permissionModeOf, type NativeApprovalMode, type PermissionMode } from "./permissions";

export const POLICY_CONTRACT_VERSION = 1;
export const POLICY_SYNC_COMMAND = "omp-pilot-policy-sync";
export const POLICY_BUNDLE = "omp-policy.mjs";

export interface PolicyState {
	contractVersion: number;
	sessionId: string;
	nonce: string;
	revision: number;
	cwd: string;
	hostPid: number;
	mode?: PermissionMode;
	blocked: boolean;
}

export interface PolicyAck extends PolicyState {
	ompPid: number;
	ompSessionId: string;
	nativeMode?: NativeApprovalMode;
	error?: string;
	quiescent?: boolean;
	extensionNonce: string;
}

export function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function readPolicyState(file: string): PolicyState {
	const value = record(JSON.parse(fs.readFileSync(file, "utf8")));
	if (!value || value.contractVersion !== POLICY_CONTRACT_VERSION || typeof value.sessionId !== "string" || !value.sessionId ||
		typeof value.nonce !== "string" || value.nonce.length < 32 || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 ||
		typeof value.cwd !== "string" || !value.cwd || !Number.isSafeInteger(value.hostPid) || Number(value.hostPid) < 1 ||
		typeof value.blocked !== "boolean" || (value.mode !== undefined && !isPermissionMode(value.mode))) throw new Error("Missing or invalid Pilot policy state");
	return value as unknown as PolicyState;
}

export function writePrivateJson(file: string, value: unknown): void {
	const temporary = `${file}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
		fs.renameSync(temporary, file);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

/** Scalar extraction mirrors OMP's object-layer merge, including an explicit null reset. */
export function effectiveNativeMode(state: unknown): NativeApprovalMode {
	const mirror = record(state);
	if (!mirror) throw new Error("OMP settings mirror is unavailable");
	let mode: unknown;
	for (const name of ["global", "project", "configOverlay", "overrides"]) {
		const layer = record(mirror[name]);
		if (!layer) throw new Error(`OMP settings mirror lacks ${name}`);
		if (!Object.hasOwn(layer, "tools") || layer.tools === undefined) continue;
		const tools = record(layer.tools);
		if (!tools) { mode = undefined; continue; }
		if (Object.hasOwn(tools, "approvalMode") && tools.approvalMode !== undefined) mode = tools.approvalMode;
	}
	if (mode === undefined || mode === null) return "yolo";
	if (mode !== "always-ask" && mode !== "always-ask-cached" && mode !== "write" && mode !== "yolo") throw new Error("OMP returned an unsupported native approval mode");
	return mode;
}

export function acknowledgedMode(ack: PolicyAck): PermissionMode {
	const mode = ack.mode ?? permissionModeOf(ack.nativeMode);
	if (!mode || ack.nativeMode !== nativeApprovalMode(mode)) throw new Error("OMP effective approval mode does not match Pilot policy");
	return mode;
}

export function matchesPolicyAck(value: unknown, state: PolicyState, ompPid: number, ompSessionId: string): value is PolicyAck {
	const ack = record(value);
	return !!ack && ["contractVersion", "sessionId", "nonce", "revision", "cwd", "hostPid", "mode", "blocked"].every(key => ack[key] === (state as unknown as Record<string, unknown>)[key]) &&
		ack.ompPid === ompPid && ack.ompSessionId === ompSessionId && typeof ack.extensionNonce === "string" && ack.extensionNonce.length >= 16 && (ack.mode !== "plan" || ack.quiescent === true);
}

export interface PolicyToolInfo {
	name: string;
	sourceInfo?: { source?: string; path?: string };
	mcpServerName?: string;
}

/** Deliberately narrower than native read tiers: no remote routing, executable converters or devices. */
export function safePlanTool(tool: PolicyToolInfo | undefined, input: unknown, cwd: string): boolean {
	if (!tool || tool.sourceInfo?.source !== "builtin" || tool.sourceInfo.path !== `<builtin:${tool.name}>` || tool.mcpServerName !== undefined) return false;
	const args = record(input);
	if (!args) return false;
	if (!["read", "grep", "glob", "find", "ast_grep"].includes(tool.name)) return false;
	const paths = args.path === undefined && tool.name !== "read" ? ["."] : typeof args.path === "string" ? args.path.split(";") : [];
	if (!paths.length) return false;
	return paths.every(raw => {
		const target = raw.trim();
		// Native read recognizes aliases and schemes; reject them all rather than trusting a name.
		// OMP rewrites these spellings before resolution; never inspect a different literal file.
		if (!target || raw !== target || /[\u0000-\u001f\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(target) || target.startsWith("@") || target.startsWith(":") || target.startsWith("~")) return false;
		if (target.includes(":") && !/^[a-z]:[\\/]/i.test(target) && !/^[^:]+\.[a-z0-9]+:(?:\d+(?:[-+,]\d+)*|raw)(?::raw)?$/i.test(target)) return false;
		if (target.includes("://") || target.startsWith("www.") || /\.(?:pdf|docx?|pptx?|xlsx?|epub|odt|ods|odp|svgz?|ipynb|zip|tar|t[bgx]z|gz|bz2|xz|7z|rar|zst|cpio|iso)(?:[^a-z0-9]|$)/i.test(target)) return false;
		if (tool.name !== "read") return true;
		// No suffix/glob recovery: inspect the exact object OMP will read, before native dispatch.
		if (/[?*\[\]{}\\]/.test(target)) return false;
		let absolute = path.resolve(cwd, target);
		try {
			if (!fs.existsSync(absolute)) absolute = path.resolve(cwd, target.replace(/:(?:\d+(?:[-+,]\d+)*|raw)(?::raw)?$/i, ""));
			if (fs.realpathSync(absolute) !== absolute) return false; // Includes symlinked parents.
			const stat = fs.lstatSync(absolute);
			if (stat.isDirectory()) return true;
			if (!stat.isFile() || stat.size > 1024 * 1024) return false;
			const descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
			try {
				const opened = fs.fstatSync(descriptor);
				if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > 1024 * 1024) return false;
				const bytes = Buffer.alloc(opened.size + 1);
				const count = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
				if (count !== opened.size) return false;
				const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
				// Binary/SQLite magic and disguised SVG/PDF must never reach write-capable readers.
				return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) && !/<svg\b|%PDF-/i.test(text) && text.slice(257, 262) !== "ustar";
			} finally { fs.closeSync(descriptor); }
		} catch { return false; }
	});
}

/** OMP's direct shell/agent control commands do not all pass through tool_call. */
export function planCommandProblem(cmd: Record<string, unknown>): string | undefined {
	if (typeof cmd.type !== "string") return "Invalid OMP command";
	if (cmd.type.startsWith("get_") || ["abort", "abort_bash", "abort_python", "live_stop", "set_model", "set_thinking_level", "set_session_name", "set_ask_dialog", "negotiate_protocol", "set_subagent_subscription"].includes(cmd.type)) return undefined;
	if (["prompt", "steer", "follow_up", "abort_and_prompt"].includes(cmd.type) && typeof cmd.message === "string" && !/^\s*[/!$]/.test(cmd.message)) return undefined;
	return "Plan mode denies direct execution, commands and delegated-agent control";
}
