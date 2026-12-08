// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { DIALOG_METHODS, type HostToClient, type OmpFrame, type UiRequest } from "../shared/protocol";
import { reducePresentation, SubagentPresentationStore } from "../shared/presentation";
import { retainHostRow, RuntimeEventStore } from "../shared/host-events";
import { assistantStreamAttempt, toolPreviewStream } from "../shared/assistant-stream";
import { matchesAssistantRetry, retryStatus } from "../shared/assistant-retry";

type Snapshot = Extract<HostToClient, { t: "snapshot" }>;
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Current control state and attach seed, reduced before subscribers observe each incoming frame. */
export class HostSnapshot {
	private state: Snapshot | undefined;
	private subagents = new SubagentPresentationStore();
	private childCapture?: OmpFrame[];
	private captured?: Snapshot;
	resetGeneration = 0;
	private readonly completedMessages = new Map<string, number>();
	private endedTools = new Set<string>();
	private runtime = new RuntimeEventStore();

	/** Paged connections keep the immutable attach page, not a second transcript reducer. */
	get current(): Snapshot | undefined {
		const snapshot = this.state;
		if (!snapshot) return;
		return this.captured ??= {
			...snapshot,
			messages: snapshot.messages.slice(),
			runningTools: snapshot.runningTools.map(tool => ({ ...tool })),
			pendingUi: snapshot.pendingUi.slice(),
			changes: snapshot.changes.slice(),
			subagents: snapshot.transcriptPage ? snapshot.subagents : this.childCapture ??= this.subagents.capture(),
			runtimeEvents: this.runtime.capture(),
		};
	}

	get meta(): Snapshot["meta"] | undefined {
		return this.state?.meta;
	}

	get conversationId(): Snapshot["conversationId"] {
		return this.state?.conversationId;
	}

	get contextActionGuards(): boolean {
		return this.state?.contextActionGuards === true;
	}

	get pendingUi(): UiRequest[] {
		return this.state?.pendingUi ?? [];
	}

	get transcriptGeneration(): number | undefined {
		return this.state?.transcriptPage?.generation;
	}

	get changes(): Snapshot["changes"] | undefined {
		return this.state?.changes;
	}

	/** Read retained sizes without materializing the captured snapshot. */
	scaleStats() {
		const state = this.state;
		return {
			mirrorMessages: state?.messages.length ?? 0, mirrorRuntimeEvents: this.runtime.size,
			mirrorPageRows: state?.transcriptPage?.messages.length ?? 0, mirrorPageEvents: state?.transcriptPage?.runtimeEvents.length ?? 0,
			mirrorPageSubagents: state?.transcriptPage?.subagents.length ?? 0, mirrorRunningTools: state?.runningTools.length ?? 0,
			mirrorPendingUi: state?.pendingUi.length ?? 0, mirrorChanges: state?.changes.length ?? 0, mirrorCommands: state?.commands.length ?? 0,
			mirrorCompletedMessages: this.completedMessages.size, mirrorEndedTools: this.endedTools.size,
		};
	}

	clear(): void {
		this.state = undefined;
		this.captured = undefined;
		this.childCapture = undefined;
		this.subagents = new SubagentPresentationStore();
		this.runtime = new RuntimeEventStore();
		this.completedMessages.clear();
		this.endedTools.clear();
	}

	private restoreTranscript(message: Snapshot | Extract<HostToClient, { t: "reset" }>): void {
		const { transcriptPage } = message;
		this.subagents = new SubagentPresentationStore(transcriptPage ? undefined : message.subagents);
		this.runtime = new RuntimeEventStore(transcriptPage ? undefined : message.runtimeEvents);
		this.childCapture = undefined;
		this.completedMessages.clear();
		this.endedTools = new Set((transcriptPage?.runtimeEvents ?? message.runtimeEvents ?? []).filter(event => event.type === "tool_execution_end").map(event => String(event.toolCallId)));
		if (!transcriptPage) for (let index = 0; index < message.messages.length; index++) {
			const id = record(message.messages[index])?.messageId;
			if (typeof id === "string") this.completedMessages.set(id, index);
		}
	}

	accept(message: HostToClient): void {
		this.captured = undefined;
		if (message.t === "snapshot") {
			this.restoreTranscript(message);
			this.state = { ...message, messages: message.transcriptPage ? [] : message.messages.slice(), runningTools: message.runningTools.map(tool => ({ ...tool })), pendingUi: message.pendingUi.slice(), changes: message.changes.slice(), presentation: structuredClone(message.presentation), subagents: [], runtimeEvents: undefined };
			return;
		}
		const snapshot = this.state;
		if (!snapshot) return;
		switch (message.t) {
			case "reset":
				this.resetGeneration++;
				this.restoreTranscript(message);
				Object.assign(snapshot, { messages: message.transcriptPage ? [] : message.messages.slice(), state: message.state, inflight: message.inflight, runningTools: message.runningTools.map(tool => ({ ...tool })), pendingUi: message.pendingUi?.slice() ?? snapshot.pendingUi, presentation: structuredClone(message.presentation), conversationId: message.conversationId, transcriptPage: message.transcriptPage });
				return;
			case "state": snapshot.state = message.state; return;
			case "meta": snapshot.meta = message.meta; return;
			case "queue": snapshot.queue = message.queue; return;
			case "recorded_review": snapshot.review = message.review; return;
			case "change": {
				const index = snapshot.changes.findIndex(change => change.toolCallId === message.change.toolCallId);
				if (index < 0) snapshot.changes.push(message.change);
				else snapshot.changes[index] = message.change;
				return;
			}
			case "ui_resolved": snapshot.pendingUi = snapshot.pendingUi.filter(request => request.id !== message.id); return;
			case "event": this.event(message.ev); return;
		}
	}

	private event(event: OmpFrame): void {
		const snapshot = this.state!;
		const paged = snapshot.transcriptPage !== undefined;
		if (event.type === "tool_execution_start" && this.endedTools.has(String(event.toolCallId))) return;
		snapshot.presentation = reducePresentation(snapshot.presentation, event);
		if (!paged) {
			if (this.subagents.apply(event)) this.childCapture = undefined;
			this.runtime.retain(event);
		}
		if (event.type === "message_update" || event.type === "message_end") {
			const abandoned = record(event.message)?.pilotAbandonedToolPreviews;
			if (Array.isArray(abandoned) && abandoned.length) {
				const attempt = assistantStreamAttempt(event.message);
				const retracted = new Set<string>();
				for (const tool of snapshot.runningTools) {
					const owner = toolPreviewStream(tool.preview);
					if (tool.previewOnly && owner && owner.messageId === event.messageId && owner.attempt < attempt && abandoned.includes(tool.toolCallId)) retracted.add(tool.toolCallId);
				}
				if (retracted.size) {
					snapshot.runningTools = snapshot.runningTools.filter(tool => !retracted.has(tool.toolCallId));
					if (!paged) for (const id of retracted) this.runtime.retractPreview(id);
				}
			}
		}
		if (!paged && retainHostRow(snapshot.messages, event)) return;
		switch (event.type) {
			case "message_start":
			case "message_update":
				if (typeof event.messageId !== "string" || !this.completedMessages.has(event.messageId)) snapshot.inflight = { messageId: typeof event.messageId === "string" ? event.messageId : "", message: event.message };
				return;
			case "message_end": {
				const id = typeof event.messageId === "string" ? event.messageId : undefined;
				if (!paged) {
					if (this.runtime.wrongBackgroundResult(event.message) || id && this.completedMessages.has(id)) return;
					const retainedId = id ?? record(event.message)?.messageId;
					if (typeof retainedId === "string") this.completedMessages.set(retainedId, snapshot.messages.length);
					snapshot.messages.push(id && record(event.message) ? { ...record(event.message), messageId: id } : event.message);
				}
				if (!snapshot.inflight || id === undefined || snapshot.inflight.messageId === id) snapshot.inflight = null;
				return;
			}
			case "auto_retry_start": {
				const id = event.pilotRetryMessageId;
				if (!paged && typeof id === "string") {
					const index = this.completedMessages.get(id);
					if (index === undefined) return;
					const message = record(snapshot.messages[index]);
					if (message && matchesAssistantRetry(message, event)) {
						snapshot.messages[index] = { ...message, pilotRetryStatus: retryStatus(event) };
					}
				}
				return;
			}
			case "tool_execution_start":
				if (typeof event.toolCallId === "string" && typeof event.toolName === "string") {
					const previous = snapshot.runningTools.find(tool => tool.toolCallId === event.toolCallId);
					if (previous) delete previous.previewOnly;
					const next = { ...previous, toolCallId: event.toolCallId, toolName: event.toolName, args: event.args, ...(typeof event.intent === "string" ? { intent: event.intent } : {}) };
					if (previous) Object.assign(previous, next);
					else snapshot.runningTools.push(next);
				}
				return;
			case "tool_execution_update":
			case "tool_stream_update": {
				if (this.endedTools.has(String(event.toolCallId))) return;
				let tool = snapshot.runningTools.find(tool => tool.toolCallId === event.toolCallId);
				if (!tool) {
					tool = { toolCallId: String(event.toolCallId), toolName: String(event.toolName ?? "tool"), args: event.args };
					if (event.type === "tool_stream_update") tool.previewOnly = true;
					snapshot.runningTools.push(tool);
				}
				if (event.type === "tool_stream_update") tool.preview = event;
				else { delete tool.previewOnly; tool.partialResult = event.partialResult; }
				if (event.args !== undefined) tool.args = event.args;
				return;
			}
			case "tool_execution_end": this.endedTools.add(String(event.toolCallId)); snapshot.runningTools = snapshot.runningTools.filter(tool => tool.toolCallId !== event.toolCallId); return;
			case "available_commands_update": snapshot.commands = Array.isArray(event.commands) ? event.commands : []; return;
			case "extension_ui_request": {
				if (typeof event.method !== "string") return;
				if (Object.hasOwn(DIALOG_METHODS, event.method) && typeof event.id === "string") {
					if (!snapshot.pendingUi.some(request => request.id === event.id)) snapshot.pendingUi.push(event as UiRequest);
				} else if (event.method === "cancel" && typeof event.targetId === "string") snapshot.pendingUi = snapshot.pendingUi.filter(request => request.id !== event.targetId);
			}
		}
	}

}
