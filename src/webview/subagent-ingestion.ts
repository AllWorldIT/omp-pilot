// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { effectiveTool, SubagentTranscriptStore, subagentTranscript, type SubagentEntry, type SubagentPlacement, type SubagentRowChange } from "../shared/subagent-transcript";
import { sameReceived } from "../shared/tool-result";
import { completeTaskEnvelopeOutput } from "../shared/transcript-presentation";
import { rec, str } from "./dom";
import { mergeSubagentFrame, subagentStatus, terminalSubagent } from "./subagent-lifecycle";
import { retainedPlacement } from "./subagent-placement";

type Agent = Record<string, unknown>;
type Delivery = { status: string; result: Agent; completeOutput: boolean };
type Owner = { store: SubagentTranscriptStore; deliveries: Map<string, SubagentEntry> };
type RenderChange = "metadata" | "duration" | undefined;


function deliveryKey(text: string, role?: SubagentEntry["deliveryRole"]): string {
	return `${role === "diagnostic" || role === "raw" ? role : "output"}:${text}`;
}
function textContent(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map(rec).filter(block => block?.type === "text").map(block => str(block?.text)).join("\n") : "";
}

/** The task-summary.md envelope itself contains text, not structured result metadata. */
function taskEnvelope(text: string, id: string): Delivery | undefined {
	const opening = '<task-result id="';
	const start = text.indexOf(opening);
	if (start < 0) return undefined;
	const end = text.lastIndexOf("\n</task-result>");
	if (end < start) return undefined;
	const envelope = text.slice(start, end);
	const header = /^<task-result id="([^"\n]+)" agent="([^"\n]*)" status="(completed|cancelled|merge failed|failed \(exit -?\d+\))"(?: model="[^"\n]*")?(?: fallback="true")? duration="[^"\n]*">\n/.exec(envelope);
	if (!header || header[1] !== id) return undefined;
	const body = envelope.slice(header[0].length);
	const output = /(?:^|\n)<(output|preview)(?: full-output="([^"\n]+)")?>\n([\s\S]*)\n<\/\1>(?=\n|$)/.exec(body);
	if (!output) return undefined;
	const error = /(?:^|\n)<error>([\s\S]*?)<\/error>(?=\n|$)/.exec(body)?.[1];
	const abortReason = /(?:^|\n)<abort-reason>([\s\S]*?)<\/abort-reason>(?=\n|$)/.exec(body)?.[1];
	const mergeSummary = /(?:^|\n)<merge-summary>([\s\S]*?)<\/merge-summary>(?=\n|$)/.exec(body)?.[1];
	const preview = output[1] === "preview";
	return {
		status: header[3] === "completed" ? "completed" : header[3] === "cancelled" ? "aborted" : "failed",
		completeOutput: !preview && output[1] === "output",
		result: { output: output[3], rawEnvelope: text, ...(mergeSummary ? { mergeSummary } : {}), ...(preview ? { preview: true, ...(output[2] ? { fullOutput: output[2] } : {}) } : {}), ...(error ? { error } : {}), ...(abortReason ? { abortReason } : {}) },
	};
}

/** A completed envelope is optional only when its full output and diagnostics already appear as deliveries. */
export function taskEnvelopeDependencies(id: string, text: string): string[] | undefined {
	if (!/^<task-result [^\n]* status="completed" duration=/.test(text)) return;
	const output = completeTaskEnvelopeOutput(text, id);
	if (!output?.trim()) return;
	const parsed = taskEnvelope(text, id)?.result;
	if (parsed) return [output, ...[parsed.error, parsed.abortReason, parsed.mergeSummary].filter((value): value is string => typeof value === "string")];
}

function* resultEvidence(result: Agent, completeOutput: boolean, placement?: SubagentPlacement): Generator<Omit<SubagentEntry, "id">> {
	const output = str(result.output);
	const role = result.preview === true ? "preview" : result.outputIsDiagnostic === true ? "diagnostic" : undefined;
	if (output) yield { kind: "delivery", text: output, ...(role ? { deliveryRole: role } : completeOutput ? { completeOutput: true } : {}), ...(typeof result.fullOutput === "string" ? { fullOutput: result.fullOutput } : {}), placement, done: true };
	for (const text of [result.stderr, result.error, result.abortReason, result.mergeSummary, rec(result.structuredOutput)?.error]) {
		if (typeof text === "string" && text) yield { kind: "delivery", text, deliveryRole: "diagnostic", placement, done: true };
	}
	if (result.structuredOutput !== undefined) yield { kind: "structured-delivery", structuredOutput: result.structuredOutput, placement, done: true };
	const envelope = str(result.rawEnvelope);
	if (envelope) yield { kind: "delivery", text: envelope, deliveryRole: "raw", placement, done: true };
}

function retainResult(store: SubagentTranscriptStore, result: Agent, completeOutput: boolean, placement?: SubagentPlacement): void {
	for (const entry of resultEvidence(result, completeOutput, placement)) {
		if (entry.kind === "delivery") store.appendOutput({ text: entry.text, completeOutput: entry.completeOutput, deliveryRole: entry.deliveryRole, fullOutput: entry.fullOutput }, placement);
		else store.appendStructuredOutput(entry.structuredOutput, placement);
	}
}

/** The catalogue includes a single result marker per owner; derive the same row keys before opening its page. */
export function retainedResultEntries(payload: Agent): SubagentEntry[] {
	const result = rec(payload.result);
	if (!result) return [];
	const placement = retainedPlacement(payload.resultPlacement) ?? retainedPlacement(payload.placement);
	const seen = new Set<string>();
	const entries: SubagentEntry[] = [];
	for (const entry of resultEvidence(result, result.preview !== true && result.truncated !== true, placement)) {
		const key = `${entry.deliveryRole ?? "output"}:${entry.text ?? ""}`;
		if (entry.text !== undefined) {
			if (seen.has(key)) continue;
			seen.add(key);
		}
		entries.push({ ...entry, id: `catalogue-result:${placement?.receipt ?? "unplaced"}:${entries.length}` });
	}
	return entries;
}

/** A raw event replaces its evidence; only the merged metadata can change the task view. */
function sameFrameMetadata(previous: Agent, next: Agent): boolean {
	// Count/action fields remain quiet; these are the progress fields projected in the transcript.
	const before = rec(previous.progress);
	const after = rec(next.progress);
	for (const key of ["status", "assignment", "task", "description", "parentAgentId", "parentToolCallId", "index", "extractedToolData", "retryFailure", "retryState"]) {
		if (!sameReceived(before?.[key], after?.[key])) return false;
	}
	for (const key of ["status", "agent", "assignment", "task", "description", "registryInactive", "detached", "parentAgentId", "parentToolCallId", "relationshipUnavailable", "index", "result", "error", "headerPlacement", "headerInPage", "transcriptIndex", "headerAnchor"]) {
		if (!sameReceived(previous[key], next[key])) return false;
	}
	return true;
}

/** Shared by live tool events, transcript replay and reconnect snapshots. */
export class SubagentIngestion {
	readonly states = new Map<string, Agent>();
	private readonly owners = new Map<string, Owner>();
	private readonly pending = new Map<string, Delivery[]>();
	private childRows = 0;
	private priorOutputs = 0;
	private priorDiagnostics = 0;
	private previews = 0;
	private backgroundJobs = 0;
	private deliveryIndex = 0;
	private pendingDeliveries = 0;
	/** The pinned strip consumes explicitly live, owned tool evidence, never replayed history. */
	liveTasks?: { taskRunning(id: string, progress: Agent): void; taskSettled(id: string): void };

	constructor(private readonly changed: (id: string, next: Agent, changes: SubagentRowChange[], metadata: RenderChange, live?: boolean) => void) {}

	clear(): void {
		this.states.clear();
		this.owners.clear();
		this.pending.clear();
		this.childRows = this.priorOutputs = this.priorDiagnostics = this.previews = this.backgroundJobs = 0;
		this.deliveryIndex = this.pendingDeliveries = 0;
	}

	scaleStats(): {
		childAgents: number; childRows: number; priorOutputs: number; priorDiagnostics: number; previewIndex: number; backgroundJobs: number;
		childDeliveryIndex: number; childPendingDeliveryOwners: number; childPendingDeliveries: number;
	} {
		return {
			childAgents: this.owners.size, childRows: this.childRows, priorOutputs: this.priorOutputs, priorDiagnostics: this.priorDiagnostics,
			previewIndex: this.previews, backgroundJobs: this.backgroundJobs, childDeliveryIndex: this.deliveryIndex,
			childPendingDeliveryOwners: this.pending.size, childPendingDeliveries: this.pendingDeliveries,
		};
	}

	/** Capture plain data when it will outlive the next receipt. */
	capture(id: string): Agent | undefined {
		const state = this.states.get(id);
		const owner = this.owners.get(id);
		if (state && owner) return { ...state, transcript: owner.store.capture() };
	}

	delivery(id: string, text: string, role?: SubagentEntry["deliveryRole"]): SubagentEntry | undefined {
		return this.owners.get(id)?.deliveries.get(deliveryKey(text, role));
	}

	private takeChanges(owner: Owner): SubagentRowChange[] {
		const changes = owner.store.takeChanges();
		const previousDeliveries = owner.deliveries.size;
		for (const { before, after } of changes) {
			if (before?.kind === "delivery" && before.text !== undefined) owner.deliveries.delete(deliveryKey(before.text, before.deliveryRole));
			this.childRows += Number(!!after) - Number(!!before);
			this.priorOutputs += (after?.priorOutputs?.length ?? 0) - (before?.priorOutputs?.length ?? 0);
			this.priorDiagnostics += (after?.priorDiagnostics?.length ?? 0) - (before?.priorDiagnostics?.length ?? 0);
			this.previews += Number(after?.preview !== undefined) - Number(before?.preview !== undefined);
			this.backgroundJobs += Number(!!str(after?.background?.jobId)) - Number(!!str(before?.background?.jobId));
			if (after?.kind === "delivery" && after.text !== undefined) owner.deliveries.set(deliveryKey(after.text, after.deliveryRole), after);
		}
		this.deliveryIndex += owner.deliveries.size - previousDeliveries;
		return changes;
	}

	/** Prove the complete native envelope's parsed output and diagnostics remain owned. */
	retainsDelivery(id: string, text: string): boolean {
		const agent = this.states.get(id);
		if (!agent) return false;
		if (!this.delivery(id, text, "raw")) return false;
		const completeOutput = completeTaskEnvelopeOutput(text, id);
		if (completeOutput === undefined) return false;
		const parsed = taskEnvelope(text, id);
		if (!parsed || parsed.result.preview === true || parsed.result.output !== completeOutput) return false;
		const result = rec(agent.result);
		if (result?.rawEnvelope === text && (result.preview === true || result.output !== completeOutput)) return false;
		if (!this.delivery(id, completeOutput)?.completeOutput) return false;
		return [parsed.result.error, parsed.result.abortReason, parsed.result.mergeSummary].every(value => typeof value !== "string" || !value || this.delivery(id, value, "diagnostic") !== undefined);
	}

	event(event: Record<string, unknown>, parentAgentId?: string, live = false): void {
		if (event.type === "subagent_lifecycle" || event.type === "subagent_progress" || event.type === "subagent_event") this.frame(rec(event.payload) ?? {}, event.type === "subagent_lifecycle", live);
		else if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") this.message(event.message, parentAgentId, live && event.type === "message_end");
		else if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
			const result = rec(event.type === "tool_execution_update" ? event.partialResult : event.result);
			this.toolResult(str(event.toolCallId), str(event.toolName), result?.details, parentAgentId, live);
		}
	}

	/** A retained start describes existing work; it must not restart a settled task. */
	snapshot(event: Record<string, unknown>, historical = false): void {
		const payload = rec(event.payload) ?? {};
		const lifecycle = event.type === "subagent_lifecycle" && payload.status !== "started";
		if (historical) this.olderSnapshot(payload, lifecycle);
		else this.frame(payload, lifecycle);
	}

	private olderSnapshot(payload: Agent, lifecycle: boolean): void {
		const id = str(rec(payload.progress)?.id) || str(payload.id);
		if (!id) return;
		const previous = this.states.get(id);
		if (!previous) { this.frame(payload, lifecycle, false, true); return; }
		const transcript = subagentTranscript(payload.transcript);
		const owner = this.owners.get(id)!;
		owner.store.mergeOlder(transcript.entries);
		const event = rec(payload.event);
		if (event) {
			const received = new SubagentTranscriptStore(undefined, false);
			received.event(event, retainedPlacement(payload.placement));
			owner.store.mergeOlder(received.current.entries);
		}
		owner.store.mergeOlder(retainedResultEntries(payload));
		const changes = this.takeChanges(owner);
		const oldProgress = rec(payload.progress);
		const progress = rec(previous.progress);
		const parentAgentId = str(payload.parentAgentId) || str(oldProgress?.parentAgentId);
		const parentToolCallId = str(payload.parentToolCallId) || str(oldProgress?.parentToolCallId);
		const addParent = parentAgentId && !previous.parentAgentId && !progress?.parentAgentId;
		const addCall = parentToolCallId && !previous.parentToolCallId && !progress?.parentToolCallId;
		const next = !previous.relationshipUnavailable && (addParent || addCall)
			? { ...previous, ...(addParent ? { parentAgentId } : {}), ...(addCall ? { parentToolCallId } : {}) } : previous;
		if (next === previous && !changes.length) return;
		if (next !== previous) this.states.set(id, next);
		this.changed(id, next, changes, next === previous ? undefined : "metadata");
		this.restoreNestedTasks(id, changes, true);
	}

	frame(payload: Agent, lifecycle: boolean, live = false, historical = false): Agent | undefined {
		const id = str(rec(payload.progress)?.id) || str(payload.id);
		if (!id) return;
		const prior = this.states.get(id);
		const previous = prior ?? {};
		let owner = this.owners.get(id);
		if (!owner) this.owners.set(id, owner = { store: new SubagentTranscriptStore(undefined, true, "observed-"), deliveries: new Map() });
		const { store } = owner;
		const previousTranscript = store.current;
		let next = mergeSubagentFrame(previous, payload, lifecycle);
		const previousStatus = subagentStatus(previous);
		const restarted = lifecycle && payload.status === "started" && terminalSubagent(previousStatus);
		if (restarted) next.progress = { ...rec(payload.progress), id, status: "running" };
		else if (previousStatus === "failed" || previousStatus === "aborted") next.progress = { ...rec(next.progress), status: previousStatus };
		if (restarted) store.restart();
		if (payload.transcript !== undefined) store.merge(payload.transcript);
		const nested = rec(payload.event);
		const placement = retainedPlacement(payload.placement);
		if (payload.event) store.event(nested ?? {}, placement);
		else store.snapshot(rec(payload.progress) ?? {}, placement);
		const result = rec(payload.result);
		if (result) {
			next.result = restarted ? result : { ...rec(previous.result), ...result };
			if (historical) store.mergeOlder(retainedResultEntries(payload));
			else retainResult(store, result, result.preview !== true && result.truncated !== true, retainedPlacement(payload.resultPlacement) ?? placement);
		} else if (restarted) delete next.result;
		const deliveries = this.pending.get(id);
		if (deliveries) {
			this.pending.delete(id);
			this.pendingDeliveries -= deliveries.length;
			for (const delivery of deliveries) next = this.mergeDelivery(next, delivery, store);
		}
		next.transcript = store.current;
		this.states.set(id, next);
		const changes = this.takeChanges(owner);
		const after = store.current;
		const before = previousTranscript;
		let metadata: RenderChange;
		if (!prior || !sameFrameMetadata(previous, next) || before.thinking !== after.thinking || before.goal !== after.goal || before.queue !== after.queue || before.todos !== after.todos) metadata = "metadata";
		else if (rec(previous.progress)?.durationMs !== rec(next.progress)?.durationMs) metadata = "duration";
		if (metadata || changes.length) this.changed(id, next, changes, metadata, live);
		if (!historical && nested && (String(nested.type).startsWith("message_") || String(nested.type).startsWith("tool_execution_"))) this.event(nested, id, live);
		else if (payload.transcript !== undefined) this.restoreNestedTasks(id, changes, historical);
		return next;
	}

	private restoreNestedTasks(id: string, changes: SubagentRowChange[], historical: boolean): void {
		// A restored nested task result also proves the scope of its child IDs.
		for (const { before, after } of changes) {
			if (after?.kind === "tool" && after.toolName === "task" && after.id.startsWith("tool:") && before?.result !== after.result) {
				this.toolResult(after.id.slice(5), "task", after.result?.details, id, false, historical);
			}
		}
	}

	toolResult(toolCallId: string, toolName: string, rawDetails: unknown, parentAgentId?: string, live = false, historical = false): void {
		const resolved = effectiveTool(toolName, undefined, rawDetails);
		toolName = resolved.toolName;
		const details = rec(resolved.details);
		if (!details) return;
		if (toolName === "task") {
			if (!toolCallId) return;
			const owner = { parentToolCallId: toolCallId, ...(parentAgentId ? { parentAgentId } : {}) };
			const owns = (id: string): boolean => {
				if (!id || id === parentAgentId) return false;
				const known = this.states.get(id);
				const progress = rec(known?.progress);
				const callId = str(known?.parentToolCallId) || str(progress?.parentToolCallId);
				const agentId = str(known?.parentAgentId) || str(progress?.parentAgentId);
				return (!callId || callId === toolCallId) && (!agentId || agentId === parentAgentId);
			};
			for (const raw of Array.isArray(details.progress) ? details.progress : []) {
				const progress = rec(raw);
				const id = str(progress?.id);
				if (!progress || !owns(id)) continue;
				if (historical) continue; // A historical progress report does not describe the child's current state.
				const next = this.frame({ ...owner, agent: progress.agent, task: progress.task, progress }, false);
				if (!live || !next) continue;
				const status = str(progress.status);
				if (terminalSubagent(status)) this.liveTasks?.taskSettled(id);
				else if (status === "running" && subagentStatus(next) === "running") this.liveTasks?.taskRunning(id, progress);
			}
			for (const raw of Array.isArray(details.results) ? details.results : []) {
				const result = rec(raw);
				const id = str(result?.id);
				if (!result || !owns(id)) continue;
				const status = result.aborted ? "aborted" : result.error || (typeof result.exitCode === "number" && result.exitCode !== 0) ? "failed" : "completed";
				const payload = { ...owner, id: result.id, agent: result.agent, task: result.task, description: result.description, result, progress: { id: result.id, status } };
				if (historical) this.olderSnapshot(payload, false);
				else this.frame(payload, false);
				if (live) this.liveTasks?.taskSettled(id);
			}
			return;
		}
		if (toolName !== "wait" || details.op !== "wait") return;
		for (const raw of Array.isArray(details.jobs) ? details.jobs : []) {
			const job = rec(raw);
			if (!job || job.type !== "task") continue;
			const id = str(job.agentUrlId) || str(job.id);
			const status = this.jobStatus(job.status);
			if (!id || !status) continue;
			const output = str(job.resultText);
			const error = str(job.errorText);
			const envelope = taskEnvelope(output || error, id);
			const structured = rec(job.structured);
			const result = envelope?.result ?? (!output && error ? { output: error, outputIsDiagnostic: true } : output ? { output } : {});
			this.deliver(id, {
				status: status === "completed" ? envelope?.status ?? status : status,
				completeOutput: envelope?.completeOutput ?? !!output,
				result: { ...result, ...(error && output && error !== output ? { stderr: error } : {}), ...(structured ? { structuredOutput: structured } : {}) },
			}, live);
		}
	}

	message(raw: unknown, parentAgentId?: string, live = false): void {
		const message = rec(raw);
		if (message?.role === "toolResult") {
			this.toolResult(str(message.toolCallId), str(message.toolName), message.details, parentAgentId, live);
			return;
		}
		if (message?.role !== "custom" || message.customType !== "async-result") return;
		const jobs = rec(message.details)?.jobs;
		if (!Array.isArray(jobs)) return;
		const text = textContent(message.content);
		for (const rawJob of jobs) {
			const job = rec(rawJob);
			if (!job || job.type !== "task") continue;
			const id = str(job.agentId) || str(job.jobId);
			const status = this.jobStatus(job.status);
			if (!id || !status) continue;
			// Batch separators are emitted by async-result.md, never inferred from a label.
			const jobId = str(job.jobId);
			const marker = `\n── Job ${jobId} `;
			const start = jobs.length > 1 ? text.indexOf(marker) : 0;
			const headerEnd = jobs.length > 1 ? text.indexOf("\n", start + 1) : text.indexOf("Resume your work using the result below.\n");
			const completeHeader = jobs.length === 1 || text.slice(start, headerEnd).endsWith(" ──");
			const bodyStart = jobs.length > 1 ? headerEnd + 1 : headerEnd < 0 ? -1 : headerEnd + "Resume your work using the result below.\n".length;
			const boundaries = jobs.map(rec).map(other => str(other?.jobId)).filter(other => other && other !== jobId).map(other => text.indexOf(`\n── Job ${other} `, Math.max(0, bodyStart))).filter(position => position >= 0);
			const next = boundaries.length ? Math.min(...boundaries) : -1;
			const closing = text.lastIndexOf("\n</system-notice>");
			const end = next >= 0 ? next : closing >= 0 ? closing : text.length;
			const body = start < 0 || headerEnd < 0 || !completeHeader || bodyStart < 0 || end < bodyStart ? "" : text.slice(bodyStart, end);
			const envelope = taskEnvelope(body, id);
			const schema = rec(job.schema);
			this.deliver(id, {
				status: status === "completed" ? envelope?.status ?? status : status,
				completeOutput: envelope?.completeOutput ?? !!body,
				result: { ...envelope?.result, ...(!envelope && body ? { output: body } : {}), ...(schema ? { structuredOutput: schema } : {}) },
			}, live);
		}
	}

	/** Async job cancellation is the subagent's aborted lifecycle state. */
	private jobStatus(value: unknown): string {
		return value === "cancelled" ? "aborted" : value === "completed" || value === "failed" ? value : "";
	}

	private mergeDelivery(agent: Agent, delivery: Delivery, store: SubagentTranscriptStore): Agent {
		const previousStatus = subagentStatus(agent);
		const status = terminalSubagent(previousStatus) && previousStatus !== "completed" ? previousStatus : delivery.status;
		const result = { ...rec(agent.result), ...delivery.result };
		if (delivery.completeOutput) { delete result.preview; delete result.fullOutput; }
		if (typeof delivery.result.output === "string" && delivery.result.outputIsDiagnostic !== true) delete result.outputIsDiagnostic;
		const next = mergeSubagentFrame(agent, { result, progress: { status } }, false);
		retainResult(store, delivery.result, delivery.completeOutput);
		return next;
	}

	private deliver(id: string, delivery: Delivery, live: boolean): void {
		if (live) this.liveTasks?.taskSettled(id);
		const previous = this.states.get(id);
		if (!previous) {
			// Results can precede retained lifecycle snapshots; never invent an orphan task.
			const pending = this.pending.get(id) ?? [];
			if (!pending.some(value => sameReceived(value, delivery))) {
				this.pending.set(id, [...pending, delivery]);
				this.pendingDeliveries++;
			}
			return;
		}
		const owner = this.owners.get(id)!;
		const next = this.mergeDelivery(previous, delivery, owner.store);
		const changes = this.takeChanges(owner);
		if (!changes.length && subagentStatus(next) === subagentStatus(previous) && sameReceived(next.result, previous.result)) return;
		this.states.set(id, next);
		this.changed(id, next, changes, "metadata");
	}
}
