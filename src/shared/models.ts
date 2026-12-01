// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// OMP's model catalog, native set_model RPC and Pilot's private launcher default.
// OMP's own modelRoles.default applies whenever Pilot's override is unset.
import { execFile } from "node:child_process";
import * as path from "node:path";
import { isRecord } from "./bridge";
import { HostConnection } from "./host-conn";
import { findOmp, ompSearchDirs, readLauncherSettings } from "./launch";
import type { SessionMeta } from "./protocol";
import { parseConfigValue, readFlags, readLaunchArgs, setLaunchModel } from "./session-config";
import { THINKING_LEVELS } from "./thinking";
import { spawnTarget } from "./win-spawn";

export interface ModelEntry {
	/** `provider/id`: what `--model`, `set_model` and the default take. */
	selector: string;
	provider: string;
	/** omp's model id within the provider. */
	id: string;
	name: string;
	contextWindow?: number;
	reasoning?: boolean;
	input?: string[];
	/** The OMP Pilot default model. */
	default: boolean;
}

export interface ModelList {
	models: ModelEntry[];
	/** The OMP Pilot default (launcher.json), or null: omp's own default applies. */
	default: string | null;
	/** omp's configured default (`modelRoles.default`), when it could be read. */
	ompDefault: string | null;
}

/** Chat models from `omp models --json` output; throws when it isn't that shape. */
export function parseModels(json: string, defaultModel?: string): ModelEntry[] {
	const data: unknown = JSON.parse(json);
	if (!isRecord(data) || !Array.isArray(data.models)) throw new Error("unexpected `omp models --json` output");
	const out: ModelEntry[] = [];
	for (const m of data.models) {
		if (!isRecord(m) || (m.kind !== undefined && m.kind !== "chat")) continue;
		if (typeof m.provider !== "string" || !m.provider || typeof m.id !== "string" || !m.id) continue;
		const selector = typeof m.selector === "string" && m.selector ? m.selector : `${m.provider}/${m.id}`;
		out.push({
			selector,
			provider: m.provider,
			id: m.id,
			name: typeof m.name === "string" && m.name ? m.name : m.id,
			...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
			...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
			...(Array.isArray(m.input) ? { input: m.input.filter((i): i is string => typeof i === "string") } : {}),
			default: selector === defaultModel,
		});
	}
	return out;
}

function runOmp(omp: string, args: string[], cwd: string): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	// `.cmd` shims go through cmd.exe with every argument escaped: `search` comes from remote clients.
	const target = spawnTarget(omp, args);
	// Windows spells it `Path`: replace that key rather than adding a second one.
	const env = { ...process.env };
	const pathKey = Object.keys(env).find(k => k.toUpperCase() === "PATH") ?? "PATH";
	env[pathKey] = ompSearchDirs().join(path.delimiter);
	execFile(
		target.file,
		target.args,
		{ cwd, env, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments },
		(err, stdout, stderr) => (err ? reject(new Error(`omp ${args.join(" ")}: ${stderr.trim().split("\n").pop() || err.message}`)) : resolve(stdout)),
	);
	return promise;
}

/** omp's chat models (`search`: `omp models find <search>`), the OMP Pilot default marked. */
export async function listModels(cwd: string, search?: string): Promise<ModelList> {
	const settings = readLauncherSettings();
	const omp = findOmp(settings.ompPath);
	if (!omp) throw new Error("Could not find OMP. Install omp or set the ompPilot.path executable setting in VS Code.");
	const [listing, roles] = await Promise.all([
		runOmp(omp, search ? ["models", "find", search, "--json"] : ["models", "--json"], cwd),
		runOmp(omp, ["config", "get", "modelRoles", "--json"], cwd).then(parseConfigValue, () => undefined),
	]);
	const ompDefault = isRecord(roles) && typeof roles.default === "string" && roles.default ? roles.default : null;
	return { models: parseModels(listing, settings.model), default: settings.model ?? null, ompDefault };
}

/** A session's model: the running omp's, else the one its next resume starts with. */
export function sessionModel(meta: SessionMeta): string | null {
	if (meta.status !== "stopped" && meta.model) return meta.model;
	return readFlags(readLaunchArgs(meta.id) ?? []).model ?? meta.model ?? null;
}

export interface ModelSelector {
	provider: string;
	modelId: string;
}

export function splitSelector(selector: string): ModelSelector {
	const slash = selector.indexOf("/");
	if (slash <= 0 || slash === selector.length - 1) throw new Error(`A model is provider/id (OMP Pilot: Browse Models lists them), not "${selector}"`);
	return { provider: selector.slice(0, slash), modelId: selector.slice(slash + 1) };
}

/** Exact configured selector, with OMP's trailing thinking suffix and literal-id guard. */
export function resolveModelSelector(selector: string, models: readonly ModelEntry[]): { model: ModelEntry; thinkingLevel?: string } | undefined {
	let target: ModelSelector;
	try {
		target = splitSelector(selector.trim());
	} catch {
		return undefined;
	}
	const literal = models.find(model => model.provider === target.provider && model.id === target.modelId);
	if (literal) return { model: literal };
	const colon = target.modelId.lastIndexOf(":");
	if (colon <= 0) return undefined;
	const thinkingLevel = target.modelId.slice(colon + 1);
	if (!THINKING_LEVELS.some(level => level === thinkingLevel)) return undefined;
	const id = target.modelId.slice(0, colon);
	const model = models.find(candidate => candidate.provider === target.provider && candidate.id === id);
	return model ? { model, thinkingLevel } : undefined;
}

/**
 * Switches a session's model: a running omp now (its host keeps it for the next resume), a stopped
 * session from its next resume on. Throws when omp refuses the model.
 */
export async function setSessionModel(meta: SessionMeta, selector: string): Promise<"live" | "next-resume"> {
	const target = splitSelector(selector);
	if (meta.status === "stopped" || !meta.socket) {
		setLaunchModel(meta.id, selector);
		return "next-resume";
	}
	const { conn } = await HostConnection.open(meta.socket, "omp-pilot-model");
	try {
		const res = await conn.rpc({ type: "set_model", ...target });
		if (!res.success) throw new Error(String(res.error ?? `omp refused the model ${selector}`));
	} finally {
		conn.close();
	}
	return "live";
}
