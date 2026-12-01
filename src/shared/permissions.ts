// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// OMP owns approvals. Pilot selects the native session mode; Plan adds a deny-only tool gate.
export const PERMISSION_MODES = ["ask", "cached", "edits", "plan", "auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export type NativeApprovalMode = "always-ask" | "always-ask-cached" | "write" | "yolo";

export const PERMISSION_MODE_INFO: Record<PermissionMode, { label: string; detail: string }> = {
	ask: { label: "Ask", detail: "Ask before edits and commands" },
	cached: { label: "Ask and remember", detail: "Remember file and folder approvals" },
	edits: { label: "Edits", detail: "Allow workspace edits; ask before commands" },
	plan: { label: "Plan", detail: "Read-only; no execution, writes or delegation" },
	auto: { label: "Auto", detail: "Auto-approve; safety prompts remain" },
};

/** File snapshots only; this list does not authorize any tool. */
export const EDIT_TOOLS: Readonly<Record<string, true>> = { edit: true, write: true, ast_edit: true, notebook: true, apply_patch: true };
export const PLAN_PROMPT_PREFIX = "[Plan mode: read-only. Explore and propose a plan. Writes, execution and delegation are denied.]\n\n";

export function nativeApprovalMode(mode: PermissionMode): NativeApprovalMode {
	return mode === "cached" ? "always-ask-cached" : mode === "edits" ? "write" : mode === "auto" ? "yolo" : "always-ask";
}

export function isPermissionMode(value: unknown): value is PermissionMode {
	return typeof value === "string" && PERMISSION_MODES.some(m => m === value);
}

/** The permission mode an `--approval-mode` value (omp's or ours) or omp's `tools.approvalMode` stands for. */
export function permissionModeOf(value: unknown): PermissionMode | undefined {
	switch (value) {
		case "ask":
		case "always-ask":
			return "ask";
		case "cached":
		case "always-ask-cached":
			return "cached";
		case "edits":
		case "write":
			return "edits";
		case "plan":
			return "plan";
		case "auto":
		case "yolo":
			return "auto";
	}
	return undefined;
}

const AUTO_APPROVE_FLAGS: Readonly<Record<string, true>> = { "--auto-approve": true, "--yolo": true };

/** Native yolo flags force Auto even alongside an explicit approval mode. */
export function permissionModeInArgs(args: readonly string[]): PermissionMode | undefined {
	let mode: PermissionMode | undefined;
	let autoApprove = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--approval-mode") mode = permissionModeOf(args[++i]) ?? mode;
		else if (arg.startsWith("--approval-mode=")) mode = permissionModeOf(arg.slice("--approval-mode=".length)) ?? mode;
		else if (AUTO_APPROVE_FLAGS[arg]) autoApprove = true;
	}
	return autoApprove ? "auto" : mode;
}

/** Remove only recognized native approval flags; preserve unrelated configuration and order. */
export function withoutApprovalArgs(args: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--approval-mode") i++;
		else if (!arg.startsWith("--approval-mode=") && !AUTO_APPROVE_FLAGS[arg]) out.push(arg);
	}
	return out;
}

