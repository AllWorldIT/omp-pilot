// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export type AssistantPhase = "commentary" | "final" | "assistant";

/** Narrow received records without cloning their payloads. */
export function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function explicitPhase(value: Record<string, unknown>): AssistantPhase | undefined {
	for (const phase of [value.phase, value.channel]) {
		if (phase === "commentary") return "commentary";
		if (phase === "final" || phase === "final_answer") return "final";
	}
	// Native TextSignatureV1 is structured phase metadata, not a reasoning signature.
	if (value.type === "text" && typeof value.textSignature === "string") {
		try {
			const signature = record(JSON.parse(value.textSignature));
			if (signature?.v === 1 && typeof signature.id === "string" && Object.keys(signature).every(key => key === "v" || key === "id" || key === "phase")) {
				if (signature.phase === "commentary") return "commentary";
				if (signature.phase === "final_answer") return "final";
			}
		} catch { /* Legacy opaque text signatures have no presentation phase. */ }
	}
	return undefined;
}

/** Classify explicit received phases only; stop reasons and prose are not phases. */
export function assistantPhase(message: unknown): AssistantPhase {
	const value = record(message);
	if (!value) return "assistant";
	const direct = explicitPhase(value);
	if (direct) return direct;
	let phase: AssistantPhase | undefined;
	if (Array.isArray(value.content)) {
		for (const raw of value.content) {
			const block = record(raw);
			const next = block && explicitPhase(block);
			if (!next) continue;
			if (phase && next !== phase) return "assistant";
			phase = next;
		}
	}
	return phase ?? "assistant";
}

/** Use the provider's words as a literal task headline, not an activity label. */
export function taskThinkingSummaryText(text: string): string {
	return text.replace(/\*\*(.*?)\*\*/gs, "$1").trim();
}

// Explicit replay/transport bookkeeping, not a blacklist of unfamiliar result fields.
const BOOKKEEPING: Record<string, true> = {
	textSignature: true, thinkingSignature: true, thoughtSignature: true, signature: true, encrypted_content: true, encryptedContent: true,
	providerMetadata: true, providerPayload: true, providerData: true, providerDetails: true, responseMetadata: true, requestMetadata: true,
	openaiResponsesHistory: true, anthropicRequestControls: true, anthropicMessage: true, anthropicCompaction: true,
	rawBlock: true, customWireName: true, namespace: true, itemId: true, usage: true, cost: true, api: true, provider: true, model: true, timestamp: true,
};

/** Shallow readable extras: nested values remain the exact received references. */
export function readableFields(value: Record<string, unknown>, excluded: readonly string[]): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).filter(([key]) => !Object.hasOwn(BOOKKEEPING, key) && !excluded.includes(key)));
}

export interface ServerToolProjection {
	label: string;
	evidence: Record<string, unknown>;
}

const SERVER_TYPES: Record<string, true> = { server_tool_use: true, web_search_tool_result: true, web_search_result: true, web_search_tool_result_error: true, web_fetch_tool_result: true, web_fetch_result: true, web_fetch_tool_result_error: true };

/** Readable provider evidence only; original wire records remain untouched for diagnostics. */
export function projectServerTool(value: unknown): ServerToolProjection | undefined {
	const wrapper = record(value);
	if (wrapper?.type !== "anthropicServerTool") return;
	const server = record(wrapper.block);
	const project = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(project);
		const node = record(value);
		if (!node) return value;
		const known = typeof node.type === "string" && Object.hasOwn(SERVER_TYPES, node.type);
		return Object.fromEntries(Object.entries(node).filter(([key]) => !known || !(Object.hasOwn(BOOKKEEPING, key) || key === "encrypted_index")).map(([key, child]) => [key, project(child)]));
	};
	const extras = readableFields(wrapper, ["type", "block"]);
	const evidence = server ? { block: project(server), ...extras } : { ...extras, ...(wrapper.block === undefined ? {} : { block: wrapper.block }) };
	return { label: `Provider server-tool evidence${typeof server?.name === "string" ? ` · ${server.name}` : typeof server?.type === "string" ? ` · ${server.type}` : ""}`, evidence };
}

export interface OutputEvidenceFact {
	kind: "truncation" | "minimized" | "artifactError" | "limits" | "pagedSource";
	value: unknown;
}

export interface OutputAvailability {
	/** Absence of native omission metadata does not prove complete capture. */
	status: "unknown" | "partial" | "transformed";
	meta?: Record<string, unknown>;
	source?: Record<string, unknown>;
	facts: OutputEvidenceFact[];
}

/** Explicit native OutputMeta facts, referencing original records without copying output. */
export function outputAvailability(details: unknown): OutputAvailability {
	const outer = record(details);
	const inner = record(record(outer?.xdev)?.inner);
	const meta = record(inner?.meta) ?? record(outer?.meta);
	const facts: OutputEvidenceFact[] = [];
	let status: OutputAvailability["status"] = "unknown";
	const minimized = record(meta?.minimized);
	if (minimized && typeof minimized.filter === "string" && typeof minimized.inputBytes === "number" && typeof minimized.outputBytes === "number" && typeof minimized.artifactId === "string") {
		facts.push({ kind: "minimized", value: minimized });
		status = "transformed";
	}
	const truncation = record(meta?.truncation);
	if (truncation && typeof truncation.direction === "string" && ["head", "tail", "middle"].includes(truncation.direction) && typeof truncation.truncatedBy === "string" && ["lines", "bytes", "middle"].includes(truncation.truncatedBy)) {
		facts.push({ kind: "truncation", value: truncation });
		status = "partial";
	}
	if (typeof meta?.artifactError === "string" && ["open", "write", "flush", "end"].includes(meta.artifactError)) {
		facts.push({ kind: "artifactError", value: meta.artifactError });
		status = "partial";
	}
	const limits = record(meta?.limits);
	if (limits && ["matchLimit", "resultLimit", "headLimit", "columnTruncated"].some(key => record(limits[key]))) {
		facts.push({ kind: "limits", value: limits });
		status = "partial";
	}
	if (meta?.pagedSource === true) {
		facts.push({ kind: "pagedSource", value: meta.pagedSource });
		status = "partial";
	}
	const source = record(meta?.source);
	const knownSource = source && typeof source.type === "string" && ["path", "url", "internal", "report"].includes(source.type) && typeof source.value === "string" ? source : undefined;
	return { status, ...(meta ? { meta } : {}), ...(knownSource ? { source: knownSource } : {}), facts };
}

/**
 * Canonical JSON for bounded schema projections only, never arbitrary transcript text.
 * Unsupported/cyclic/oversized data returns undefined rather than being coerced or executed.
 */
export function canonicalJson(value: unknown): string | undefined {
	const ancestors = new Set<object>();
	let budget = 32 * 1024;
	let nodes = 4096;
	const encode = (input: unknown, depth: number): string | undefined => {
		if (--nodes < 0 || depth > 32 || budget < 0) return undefined;
		if (input === null || typeof input === "boolean" || typeof input === "string" || typeof input === "number") {
			if (typeof input === "number" && !Number.isFinite(input)) return undefined;
			if (typeof input === "string" && input.length > budget) return undefined;
			const text = JSON.stringify(input);
			budget -= text.length;
			return budget < 0 ? undefined : text;
		}
		if (typeof input !== "object" || ancestors.has(input)) return undefined;
		const prototype = Object.getPrototypeOf(input);
		if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null) return undefined;
		ancestors.add(input);
		if (Array.isArray(input) && input.length > nodes) { ancestors.delete(input); return undefined; }
		const keys = Array.isArray(input) ? Array.from({ length: input.length }, (_, index) => String(index)) : Object.keys(input).sort();
		if (keys.length > nodes) { ancestors.delete(input); return undefined; }
		const parts: string[] = [];
		for (const key of keys) {
			const descriptor = Object.getOwnPropertyDescriptor(input, key);
			if (!descriptor || !("value" in descriptor)) { ancestors.delete(input); return undefined; }
			const encoded = encode(descriptor.value, depth + 1);
			if (encoded === undefined) { ancestors.delete(input); return undefined; }
			const prefix = Array.isArray(input) ? "" : `${JSON.stringify(key)}:`;
			budget -= prefix.length + 1;
			if (budget < 0) { ancestors.delete(input); return undefined; }
			parts.push(prefix + encoded);
		}
		ancestors.delete(input);
		return Array.isArray(input) ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
	};
	try { return encode(value, 0); } catch { return undefined; }
}

export type EvalOutputPart =
	| { kind: "text"; source: Record<string, unknown>; start: number; end: number }
	| { kind: "view"; source: Record<string, unknown>; entry: Record<string, unknown>; start: number; end: number };

export interface EvalCellProjection {
	cell: Record<string, unknown>;
	index: number;
	parts: EvalOutputPart[];
}

function evalCells(details: unknown): Record<string, unknown>[] | undefined {
	const cells = record(details)?.cells;
	if (!Array.isArray(cells)) return undefined;
	const result: Record<string, unknown>[] = [];
	for (const raw of cells) {
		const cell = record(raw);
		if (!cell || typeof cell.index !== "number" || !Number.isInteger(cell.index) || typeof cell.code !== "string" || typeof cell.output !== "string" || typeof cell.status !== "string" || !["pending", "running", "complete", "error"].includes(cell.status)) return undefined;
		result.push(cell);
	}
	return result;
}

function knownEvalView(entry: Record<string, unknown>): boolean {
	if (Object.keys(entry).some(key => key !== "text" && key !== "view")) return false;
	const view = record(entry.view);
	if (!view || canonicalJson(view) === undefined) return false;
	if (view.kind === "json") return Object.hasOwn(view, "value") && Object.keys(view).every(key => key === "kind" || key === "value");
	if (view.kind === "markdown") return typeof view.text === "string" && Object.keys(view).every(key => key === "kind" || key === "text");
	if (view.kind !== "table" || Object.keys(view).some(key => !["kind", "columns", "rows"].includes(key))) return false;
	return Array.isArray(view.columns) && view.columns.every(raw => {
		const column = record(raw);
		return column && typeof column.head === "string" && (column.numeric === undefined || typeof column.numeric === "boolean") && Object.keys(column).every(key => key === "head" || key === "numeric");
	}) && Array.isArray(view.rows) && view.rows.every(row => Array.isArray(row) && row.every(value => typeof value === "string"));
}

/** Native EvalViewEntry replaces only its exact ordered span within its own cell. */
export function projectEvalOutput(details: unknown): EvalCellProjection[] | undefined {
	const cells = evalCells(details);
	return cells?.map(cell => {
		const output = cell.output as string;
		const parts: EvalOutputPart[] = [];
		let cursor = 0;
		for (const raw of Array.isArray(cell.views) ? cell.views : []) {
			const entry = record(raw);
			if (!entry || typeof entry.text !== "string" || !entry.text || !knownEvalView(entry)) continue;
			const start = output.indexOf(entry.text, cursor);
			if (start < 0) continue;
			if (start > cursor) parts.push({ kind: "text", source: cell, start: cursor, end: start });
			cursor = start + entry.text.length;
			parts.push({ kind: "view", source: cell, entry, start, end: cursor });
		}
		if (cursor < output.length) parts.push({ kind: "text", source: cell, start: cursor, end: output.length });
		return { cell, index: cell.index as number, parts };
	});
}

/** Exact native final aggregate only. Unknown blocks/extra diagnostics are never deduplicated. */
export function equivalentEvalOutput(content: unknown, details: unknown): boolean {
	const cells = evalCells(details);
	const value = record(details);
	if (!cells?.length || !value || !Array.isArray(content) || content.length !== 1) return false;
	const block = record(content[0]);
	if (!block || block.type !== "text" || typeof block.text !== "string" || Object.keys(readableFields(block, ["type", "text"])).length) return false;
	if (cells.some(cell => cell.status !== "complete" && cell.status !== "error")) return false;
	const segments: string[] = [];
	if (typeof value.notice === "string" && value.notice) segments.push(value.notice, "\n\n");
	let outputs = 0;
	for (const cell of cells) {
		if (!cell.output) continue;
		if (outputs++) segments.push("\n\n");
		segments.push(cell.output as string);
	}
	const failed = cells.find(cell => cell.status === "error");
	if (failed) {
		if (typeof failed.exitCode !== "number" || !Number.isFinite(failed.exitCode)) return false;
		if (outputs) segments.push("\n\n");
		segments.push(`Command exited with code ${failed.exitCode}`);
	} else if (!outputs) segments.push("(no output)");
	let cursor = 0;
	for (const segment of segments) {
		if (!block.text.startsWith(segment, cursor)) return false;
		cursor += segment.length;
	}
	return cursor === block.text.length;
}

export type WaitOutputPart =
	| { kind: "text"; source: Record<string, unknown>; start: number; end: number }
	| { kind: "job"; source: Record<string, unknown>; job: Record<string, unknown>; start: number; end: number };

/**
 * Reference only exact native wait-report result fences. Consumers may substitute an owner
 * link only after proving that owner's retained delivery equals job.resultText. Envelope
 * text, errors and late diagnostics remain separate text spans, never globally deduplicated.
 */
export function projectWaitOutput(content: unknown, details: unknown): WaitOutputPart[] | undefined {
	const value = record(details);
	if (value?.op !== "wait" || !Array.isArray(value.jobs) || !Array.isArray(content)) return undefined;
	const jobs: Record<string, unknown>[] = [];
	const ids = new Set<string>();
	for (const raw of value.jobs) {
		const job = record(raw);
		if (!job || typeof job.id !== "string" || !job.id || ids.has(job.id) || typeof job.type !== "string" || !["task", "bash", "eval"].includes(job.type) || typeof job.status !== "string" || !["running", "completed", "failed", "cancelled"].includes(job.status) || typeof job.label !== "string") return undefined;
		ids.add(job.id);
		jobs.push(job);
	}
	const parts: WaitOutputPart[] = [];
	for (const raw of content) {
		const source = record(raw);
		if (!source || source.type !== "text" || typeof source.text !== "string" || Object.keys(readableFields(source, ["type", "text"])).length) return undefined;
		const text = source.text;
		const completed = jobs.filter(job => job.status !== "running");
		const prefix = `## Completed (${completed.length})\n\n`;
		const projected: WaitOutputPart[] = [];
		let cursor = 0;
		let position = 0;
		let valid = completed.length > 0;
		if (Array.isArray(value.cancelled) && value.cancelled.length) {
			const cancelledPrefix = `## Cancelled (${value.cancelled.length})\n\n`;
			valid = text.startsWith(cancelledPrefix);
			position = cancelledPrefix.length;
			for (const rawOutcome of value.cancelled) {
				const outcome = record(rawOutcome);
				if (!valid || !outcome || typeof outcome.id !== "string" || !outcome.id || typeof outcome.status !== "string") { valid = false; break; }
				const end = text.indexOf("\n", position);
				if (end < 0) { valid = false; break; }
				const line = text.slice(position, end);
				const id = outcome.id;
				const matches = outcome.status === "cancelled"
					? line === `- Cancelled background job ${id}.` || line === `- Cancelled agent ${id} (killed session, dropped registration).`
					: outcome.status === "not_found"
						? line === `- Background job not found: ${id}` || line === `- Cannot cancel yourself (${id}).` || line === `- Agent ${id} was not spawned by you and cannot be cancelled.`
						: outcome.status === "already_completed" && (["completed", "failed", "cancelled"].some(status => line === `- Background job ${id} is already ${status}.`) || line.startsWith(`- Agent ${id} could not be fully cancelled: `) && line.endsWith("."));
				if (!matches) { valid = false; break; }
				position = end + 1;
			}
			if (text[position] !== "\n") valid = false;
			position++;
		}
		valid = valid && text.startsWith(prefix, position);
		position += prefix.length;
		for (const job of completed) {
			// Unknown structured projections cannot be skipped safely to find the next section.
			if (!valid || job.structured || job.intent !== undefined && typeof job.intent !== "string" || job.resultText !== undefined && typeof job.resultText !== "string" || job.errorText !== undefined && typeof job.errorText !== "string") { valid = false; break; }
			const header = `### ${job.id} [${job.type}] — ${job.status}\n${job.intent ? `Intent: ${job.intent}\n` : ""}Label: ${job.label}\n`;
			if (!text.startsWith(header, position)) { valid = false; break; }
			position += header.length;
			if (typeof job.agentUrlId === "string" && job.agentUrlId) {
				for (const handles of [`Agent: agent://${job.agentUrlId}, history://${job.agentUrlId}\n`, `Agent: history://${job.agentUrlId}\n`]) {
					if (text.startsWith(handles, position)) { position += handles.length; break; }
				}
			}
			if (job.status !== "cancelled") {
				const end = text.indexOf("\n", position);
				if (end < 0) { valid = false; break; }
				const delivery = text.slice(position, end);
				if (delivery !== "Delivery: already delivered or recovered." && delivery !== "Delivery: delivered directly to wait." && delivery !== "Delivery: delivered by this wait — it finished while you were waiting." && !/^Delivery: handed over by this snapshot(?: \(it finished [^\n]+ before this call\))? — this snapshot superseded its queued completion push\.$/.test(delivery) && !/^Delivery: not auto-delivered; recovered by this snapshot(?: — it had already finished [^\n]+ before this call)?\.$/.test(delivery)) { valid = false; break; }
				position = end + 1;
			}
			if (typeof job.resultText === "string" && job.resultText) {
				const start = position;
				const closing = start + 4 + job.resultText.length;
				if (!text.startsWith("```\n", start) || !text.startsWith(job.resultText, start + 4) || !text.startsWith("\n```", closing) || closing + 4 < text.length && text[closing + 4] !== "\n") { valid = false; break; }
				position = closing + 4;
				if (job.type === "task") {
					if (start > cursor) projected.push({ kind: "text", source, start: cursor, end: start });
					projected.push({ kind: "job", source, job, start, end: position });
					cursor = position;
				}
				if (text[position] === "\n") position++;
			}
			if (typeof job.errorText === "string" && job.errorText) {
				const error = `Error: ${job.errorText}`;
				if (!text.startsWith(error, position)) { valid = false; break; }
				position += error.length;
				if (text[position] === "\n") position++;
			}
			// buildJobResult inserts one blank line between completed sections. Never search
			// past an unparsed bash/eval payload that might itself contain a task report.
			if (text[position] === "\n") position++;
		}
		if (!valid) {
			if (text.length) parts.push({ kind: "text", source, start: 0, end: text.length });
			continue;
		}
		parts.push(...projected);
		if (cursor < text.length) parts.push({ kind: "text", source, start: cursor, end: text.length });
	}
	return parts;
}

// Native utils/format.ts formatting is part of the wait report's wire text contract.
function nativeDuration(ms: number): string {
	if (ms <= 0) return "0ms";
	if (ms < 1000) return `${Math.floor(ms)}ms`;
	if (ms < 60000) {
		const tenths = Math.round(ms / 100);
		return tenths < 600 ? `${(tenths / 10).toFixed(1)}s` : "1m";
	}
	if (ms < 3600000) return `${Math.floor(ms / 60000)}m${Math.floor(ms % 60000 / 1000) ? `${Math.floor(ms % 60000 / 1000)}s` : ""}`;
	if (ms < 86400000) return `${Math.floor(ms / 3600000)}h${Math.floor(ms % 3600000 / 60000) ? `${Math.floor(ms % 3600000 / 60000)}m` : ""}`;
	return `${Math.floor(ms / 86400000)}d${Math.floor(ms % 86400000 / 3600000) ? `${Math.floor(ms % 86400000 / 3600000)}h` : ""}`;
}

function nativeNumber(value: number): string {
	if (value < 1000) return String(value);
	const trim = (number: number): string => number.toFixed(1).replace(/\.0$/, "");
	if (value < 10000) return `${trim(value / 1000)}K`;
	if (value < 1000000) return `${Math.round(value / 1000)}K`;
	if (value < 10000000) return `${trim(value / 1000000)}M`;
	if (value < 1000000000) return `${Math.round(value / 1000000)}M`;
	if (value < 10000000000) return `${trim(value / 1000000000)}B`;
	return `${Math.round(value / 1000000000)}B`;
}

/**
 * Identity for exact native all-running polls, ignoring only documented elapsed timing.
 * Undefined means the report is not proven equivalent; callers must not group undefined keys.
 * Unknown fields and changed progress/output remain part of the identity.
 */
export function waitPollIdentity(content: unknown, details: unknown): string | undefined {
	const value = record(details);
	if (value?.op !== "wait" || !Array.isArray(value.jobs) || !value.jobs.length || !Array.isArray(content) || content.length !== 1) return undefined;
	if (value.cancelled !== undefined && (!Array.isArray(value.cancelled) || value.cancelled.length)) return undefined;
	if (value.agents !== undefined && (!Array.isArray(value.agents) || value.agents.length)) return undefined;
	const source = record(content[0]);
	if (!source || source.type !== "text" || typeof source.text !== "string") return undefined;
	const rows = [`## Still Running (${value.jobs.length})`, ""];
	const normalized: Record<string, unknown>[] = [];
	const ids = new Set<string>();
	for (const raw of value.jobs) {
		const job = record(raw);
		if (!job || typeof job.id !== "string" || !job.id || ids.has(job.id) || typeof job.type !== "string" || !["task", "bash", "eval"].includes(job.type) || job.status !== "running" || typeof job.label !== "string" || typeof job.durationMs !== "number" || !Number.isFinite(job.durationMs) || job.intent !== undefined && typeof job.intent !== "string") return undefined;
		ids.add(job.id);
		for (const key of ["requests", "cost", "contextTokens", "contextWindow", "completionPercent"]) if (job[key] !== undefined && (typeof job[key] !== "number" || !Number.isFinite(job[key]))) return undefined;
		if (job.stage !== undefined && typeof job.stage !== "string") return undefined;
		const progress: string[] = [];
		if (job.type === "task") {
			if (typeof job.requests === "number" && job.requests > 0) progress.push(`${job.requests} req`);
			if (typeof job.cost === "number" && job.cost > 0) progress.push(job.cost < 0.005 ? "<$0.01" : `$${job.cost.toFixed(2)}`);
			if (typeof job.contextTokens === "number" && job.contextTokens > 0) progress.push(`ctx ${nativeNumber(job.contextTokens)}${typeof job.contextWindow === "number" && job.contextWindow > 0 ? `/${nativeNumber(job.contextWindow)}` : ""}`);
			if (job.completionPercent !== undefined) progress.push(`~${job.completionPercent}%`);
			if (typeof job.stage === "string" && job.stage) progress.push(`stage: ${job.stage.replace(/\s+/g, " ")}`);
		}
		const suffix = progress.length ? ` — ${nativeDuration(job.durationMs)} · ${progress.join(" · ")}` : "";
		rows.push(`- \`${job.id}\` [${job.type}] — ${job.intent ? `${job.intent} — ` : ""}${job.label}${suffix}`);
		const { durationMs: _duration, ...stable } = job;
		normalized.push(stable);
	}
	if (source.text !== rows.join("\n").trimEnd()) return undefined;
	return canonicalJson({ content: [{ ...source, text: "native-all-running-poll" }], details: { ...value, jobs: normalized } });
}

/**
 * Whole native task-summary envelope only; previews and unknown sections are not equivalent.
 * This proves output shape, not delivery ownership: consumers must independently retain and
 * compare every received diagnostic before substituting a link for the complete envelope.
 */
export function completeTaskEnvelopeOutput(rawEnvelope: unknown, id: string): string | undefined {
	if (typeof rawEnvelope !== "string") return undefined;
	const header = /^<task-result id="([^"\n]+)" agent="[^"\n]*" status="(?:completed|cancelled|merge failed|failed \(exit -?\d+\))" duration="[^"\n]*">\n/.exec(rawEnvelope);
	if (!header || header[1] !== id || !rawEnvelope.endsWith("\n</task-result>")) return undefined;
	const body = rawEnvelope.slice(header[0].length, -"\n</task-result>".length);
	// Reject unknown markup instead of assuming an unrendered section is bookkeeping.
	// Older OMP renderers emit one blank line after the header; newer ones omit it.
	// Never trim the output capture, whose whitespace is received data.
	const match = /^\n?(?:<abort-reason>([^<>]*)<\/abort-reason>\n)?(?:<error>([^<>]*)<\/error>\n)?<output>\n([\s\S]*)\n<\/output>(?:\n<merge-summary>\n([^<>]*)\n<\/merge-summary>)?$/.exec(body);
	if (!match || /<\/?(?:task-result|output|preview|meta|error|abort-reason|merge-summary)(?:[\s>])/.test(match[3])) return undefined;
	return match[3];
}
