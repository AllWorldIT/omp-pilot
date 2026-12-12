// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

interface DebugTarget {
	id: string;
	type: string;
	url: string;
	webSocketDebuggerUrl?: string;
}

// The entry point and each suite are bundled separately in the same extension host.
// A registry symbol on the process shares the pin without inheriting it into another host.
const primaryKey = Symbol.for("omp.e2e.primaryWorkbench");
const host = process as NodeJS.Process & { [primaryKey]?: { id: string; port: number } };

export function isWorkbenchTarget(target: { type: string; url: string }): boolean {
	return target.type === "page" && target.url.startsWith("vscode-file://") && target.url.includes("/workbench/");
}

export function selectPrimaryWorkbench(targets: DebugTarget[], pinnedId?: string): DebugTarget {
	const matches = pinnedId === undefined
		? targets.filter(isWorkbenchTarget)
		: targets.filter(target => target.id === pinnedId);
	if (matches.length > 1) {
		throw new Error(pinnedId === undefined
			? `Cannot pin the primary desktop workbench: ambiguous targets ${matches.map(target => target.id).join(", ")}`
			: `Pinned desktop workbench ${pinnedId} is ambiguous`);
	}
	const target = matches[0];
	if (!target || !isWorkbenchTarget(target) || !target.id || !target.webSocketDebuggerUrl) {
		throw new Error(pinnedId === undefined ? "no debuggable workbench target found" : `Pinned desktop workbench ${pinnedId} is no longer available`);
	}
	return target;
}

async function listTargets(port: number): Promise<DebugTarget[]> {
	const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
	if (!response.ok) throw new Error(`DevTools target list returned HTTP ${response.status}`);
	return await response.json() as DebugTarget[];
}

/** Capture the only workbench in the owned editor before the suite can open other windows. */
export async function pinPrimaryWorkbench(): Promise<void> {
	if (host[primaryKey]) throw new Error("The primary desktop workbench is already pinned");
	const portFile = process.env.OMP_E2E_DEVTOOLS;
	if (!portFile) throw new Error("OMP_E2E_DEVTOOLS is not set; run via test/e2e-desktop/run.mjs");

	const deadline = Date.now() + 20_000;
	let lastError = "no debuggable workbench target found";
	while (Date.now() < deadline) {
		let port: number;
		let targets: DebugTarget[];
		try {
			port = Number((await readFile(portFile, "utf8")).split("\n", 1)[0]);
			if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid DevTools port");
			targets = await listTargets(port);
		} catch (error) {
			lastError = String(error);
			await sleep(100);
			continue;
		}

		const workbenches = targets.filter(isWorkbenchTarget);
		if (workbenches.length > 1) selectPrimaryWorkbench(targets);
		const workbench = workbenches[0];
		if (workbench?.id && workbench.webSocketDebuggerUrl) {
			host[primaryKey] = { id: workbench.id, port };
			return;
		}
		lastError = "no debuggable workbench target found";
		await sleep(100);
	}
	throw new Error(`Timed out pinning the primary desktop workbench from ${portFile}: ${lastError}`);
}

/** Resolve only the pinned renderer, even if another editor window becomes active. */
export async function primaryWorkbenchSocket(): Promise<string> {
	const primary = host[primaryKey];
	if (!primary) throw new Error("The primary desktop workbench has not been pinned");

	let targets: DebugTarget[];
	try {
		targets = await listTargets(primary.port);
	} catch (error) {
		throw new Error(`Cannot locate pinned desktop workbench ${primary.id}: ${String(error)}`, { cause: error });
	}
	return selectPrimaryWorkbench(targets, primary.id).webSocketDebuggerUrl!;
}
