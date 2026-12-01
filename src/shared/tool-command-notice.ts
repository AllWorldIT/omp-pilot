// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { ToolName } from "./bridge";

export interface ToolCommandChanges {
	added: string[];
	removed: string[];
}

/** OMP emits mount changes as an informational notice, not command or tool results. */
export function toolCommandChanges(notice: Record<string, unknown>): ToolCommandChanges | undefined {
	if (notice.source !== "toolCommands" || notice.level !== "info" || typeof notice.message !== "string") return;
	const match = /^Tool commands: (?:added ([\w.-]+(?:, [\w.-]+)*)(?:; removed ([\w.-]+(?:, [\w.-]+)*))?|removed ([\w.-]+(?:, [\w.-]+)*))$/u.exec(notice.message);
	if (!match || match[0] !== notice.message) return;
	const [, added, alsoRemoved, onlyRemoved] = match;
	return { added: added?.split(", ") ?? [], removed: (alsoRemoved ?? onlyRemoved)?.split(", ") ?? [] };
}

const VS_CODE_TOOL_PREFIX = "mcp__vscode_";
const VS_CODE_TOOL_LABELS: Record<ToolName, string> = {
	workspace_symbols: "Search workspace symbols",
	document_symbols: "Show document symbols",
	definition: "Go to definition",
	type_definition: "Go to type definition",
	implementations: "Find implementations",
	references: "Find references",
	hover: "Show hover information",
	signature_help: "Show signature help",
	call_hierarchy: "Show call hierarchy",
	diagnostics: "Show diagnostics",
	editor_context: "Show editor context",
	symbol_docs: "Show symbol documentation",
};

function isVSCodeTool(id: string): boolean {
	return id.startsWith(VS_CODE_TOOL_PREFIX);
}

/** The initial bridge mount can arrive after Pilot has finished initializing. */
export function isVSCodeToolRegistration({ added, removed }: ToolCommandChanges): boolean {
	return added.length > 0 && removed.length === 0 && added.every(isVSCodeTool);
}

export function toolCommandLabel(id: string): string {
	const vscode = isVSCodeTool(id);
	const name = vscode ? id.slice(VS_CODE_TOOL_PREFIX.length) : id.replace(/^mcp__/, "");
	if (vscode && Object.hasOwn(VS_CODE_TOOL_LABELS, name)) return VS_CODE_TOOL_LABELS[name as ToolName];
	const words = name.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[._-]+/g, " ").trim();
	if (!words) return vscode ? "VS Code tool" : "Tool";
	return vscode ? `VS Code ${words}` : words.charAt(0).toUpperCase() + words.slice(1);
}

export function toolCommandSummary({ added, removed }: ToolCommandChanges): string {
	const prefix = added.every(isVSCodeTool) && removed.every(isVSCodeTool) ? "VS Code " : "";
	const count = added.length || removed.length;
	const change = added.length ? `added${removed.length ? `, ${removed.length} removed` : ""}` : "removed";
	return `${count} ${prefix}tool${count === 1 ? "" : "s"} ${change}`;
}
