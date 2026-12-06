// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { subagentTranscript } from "../../../shared/subagent-transcript";
import { sameReceived } from "../../../shared/tool-result";
import { h, rec, str } from "../../dom";
import { terminalSubagent } from "../../subagent-lifecycle";
import { createSpinner, workingSpinner } from "../../spinner";
import { formatToolDuration } from "../transcript/tool-duration";
import type { OmpFrame, RunningTool, TaskQueue } from "../../../shared/protocol";

interface TaskRow {
	el: HTMLLIElement;
	queued: boolean;
	title: HTMLSpanElement;
	brief: HTMLSpanElement;
	activity: HTMLSpanElement;
	elapsed: HTMLSpanElement;
	lastActivity: HTMLSpanElement;
	lastActivityAt?: number;
	assistantOutput?: { id: unknown; blocks: unknown[] };
	startedAt: number | undefined;
	reportedDuration?: number;
	description?: string;
	thinking?: string;
	phase?: string;
	progress?: string;
	recentOutput?: unknown[];
	recentTools?: unknown[];
	tools?: Map<string, string>;
	inferred?: boolean;
}

function setText(node: HTMLElement, value: string): void {
	if (node.textContent !== value) node.textContent = value;
}

function compact(value: unknown): string {
	return str(value).trim();
}

function displayableThinking(value: unknown): string {
	const message = rec(value);
	if (message?.role !== "assistant" || message.display === false || !Array.isArray(message.content)) return "";
	for (let i = message.content.length - 1; i >= 0; i--) {
		const block = rec(message.content[i]);
		if (block?.type !== "thinking" || block.display === false || block.narration === true) continue;
		const text = compact(block.thinking);
		if (text) return text;
	}
	return "";
}

function snapshotThinking(payload: Record<string, unknown>): string {
	const entries = subagentTranscript(payload.transcript).entries;
	for (let i = entries.length - 1; i >= 0; i--) {
		const text = displayableThinking(entries[i].message);
		if (text) return text;
	}
	return "";
}

function toolActivity(toolName: unknown, intent?: unknown): string {
	const name = compact(toolName);
	return compact(intent) || (name ? `Using ${name}` : "");
}

function progressActivity(progress: Record<string, unknown>): string {
	const percent = progress.completionPercent;
	return compact(progress.currentToolIntent) || compact(progress.stage) || toolActivity(progress.currentTool) ||
		(typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? `${percent}% complete` : "") || compact(progress.lastIntent);
}

function observeAssistantOutput(row: TaskRow, event: Record<string, unknown>, message: Record<string, unknown> | undefined): boolean {
	if (message?.role !== "assistant" || message.display === false || !Array.isArray(message.content)) return false;
	const id = event.messageId || message.timestamp;
	const blocks = message.content;
	const previous = row.assistantOutput?.id === id ? row.assistantOutput?.blocks : undefined;
	row.assistantOutput = { id, blocks };
	return blocks.some((value, index) => {
		const block = rec(value);
		if (!block || block.display === false) return false;
		const before = rec(previous?.[index]);
		return block.type === "text" ? !!str(block.text) && (before?.display === false || block.text !== before?.text)
			: block.type === "image" && (before?.display === false || block.data !== before?.data);
	});
}

export function createActiveTasks(focusComposer: () => void) {
	const spinner = createSpinner({ ...workingSpinner, message: "" });
	const count = h("span", { class: "active-task-count" });
	const firstTitle = h("span", { class: "active-task-preview" });
	const queueRows = new Map<string, TaskRow>();
	const agentRows = new Map<string, TaskRow>();
	const settledAgents = new Set<string>();
	const inactiveAgents = new Set<string>();
	const list = h("ul", { class: "active-task-list", tabindex: "0", "aria-label": "Running background tasks" });
	const el = h("details", { class: "active-tasks", hidden: true },
		h("summary", {}, h("span", { class: "todo-chevron", "aria-hidden": "true" }),
			h("span", { class: "active-task-spinner", "aria-hidden": "true" }, spinner.el),
			h("strong", {}, "Background tasks"), count, firstTitle), list);
	let available = false;
	let rootTaskId: string | undefined;

	function rowFor(rows: Map<string, TaskRow>, id: string): TaskRow {
		let row = rows.get(id);
		if (!row) {
			const queued = rows === queueRows;
			const name = h("span", { class: "active-task-name" });
			const brief = h("span", { class: "active-task-brief dim", hidden: true });
			const detail = h("span", { class: "active-task-activity dim" });
			const lastActivity = h("span", { class: "active-task-last-activity" });
			const elapsed = h("span", { class: "active-task-elapsed" });
			const timers = h("span", { class: "active-task-timers dim", title: "Time since last activity / Total duration" },
				h("span", { class: "sr-only" }, "Time since last activity: "), lastActivity,
				h("span", { "aria-hidden": "true" }, " / "), h("span", { class: "sr-only" }, "; Total duration: "), elapsed);
			const item = h("li", {}, name, timers, brief, detail);
			row = { el: item, queued, title: name, brief, activity: detail, lastActivity, elapsed, startedAt: undefined };
			rows.set(id, row);
			if (queued) list.insertBefore(item, agentRows.values().next().value?.el ?? null);
			else list.append(item);
		}
		return row;
	}

	function renderRow(row: TaskRow, title = row.title.textContent ?? ""): void {
		const preferred = row.queued ? row.phase : row.thinking || row.phase;
		let tool: string | undefined;
		if (!preferred && row.tools) for (const activity of row.tools.values()) tool = activity;
		const activity = preferred || tool || row.thinking || row.progress || "Working…";
		setText(row.title, title);
		setText(row.activity, activity);
		if (row.activity.title !== activity) row.activity.title = activity;
	}

	function elapsedSince(start: number | undefined, now: number): string {
		if (start === undefined) return "—";
		const seconds = Math.max(0, Math.floor((now - start) / 1000));
		return seconds === 0 ? "0s" : formatToolDuration(seconds * 1000);
	}

	function renderElapsed(row: TaskRow, now: number): void {
		setText(row.lastActivity, elapsedSince(row.lastActivityAt, now));
		setText(row.elapsed, elapsedSince(row.startedAt, now));
	}

	function tick(): void {
		if (!el.open || el.hidden) return;
		const now = Date.now();
		for (const row of queueRows.values()) renderElapsed(row, now);
		for (const row of agentRows.values()) renderElapsed(row, now);
	}

	function render(): void {
		const total = queueRows.size + agentRows.size;
		const visible = available && total > 0;
		if (el.hidden !== !visible) {
			if (visible) spinner.start();
			else {
				if (el.contains(document.activeElement)) focusComposer();
				spinner.stop();
			}
			el.hidden = !visible;
		}
		if (!total) el.open = false;
		if (visible) {
			setText(count, `${total} running`);
			const first = queueRows.values().next().value ?? agentRows.values().next().value;
			const name = first?.title.textContent ?? "";
			setText(firstTitle, name);
			if (firstTitle.title !== name) firstTitle.title = name;
		}
	}

	function rootRow(): TaskRow | undefined {
		return rootTaskId === undefined ? undefined : queueRows.get(rootTaskId);
	}

	function queue(queue: TaskQueue | null): void {
		const running = new Set<string>();
		const now = Date.now();
		for (const task of queue?.tasks ?? []) if (task.status === "running") {
			running.add(task.id);
			const row = rowFor(queueRows, task.id);
			const startedAt = Number.isFinite(task.startedAt) ? task.startedAt : undefined;
			if (row.startedAt !== startedAt) {
				row.thinking = row.phase = undefined;
				row.lastActivityAt = undefined;
				row.assistantOutput = undefined;
				row.tools?.clear();
				row.startedAt = startedAt;
			}
			renderRow(row, compact(task.title) || task.id);
			renderElapsed(row, now);
		}
		rootTaskId = running.values().next().value;
		for (const [id, row] of queueRows) if (!running.has(id)) {
			row.el.remove();
			queueRows.delete(id);
		}
		render();
	}

	function setRootActivity(activity: string): void {
		const row = rootRow();
		if (!row || row.phase === activity) return;
		row.phase = activity;
		renderRow(row);
	}

	function resetRootActivity(): void {
		const row = rootRow();
		if (!row) return;
		row.thinking = row.phase = undefined;
		row.tools?.clear();
		renderRow(row);
	}

	function receiveActivity(row: TaskRow, event: Record<string, unknown>, restarted = false): void {
		let changed = false;
		let activity = true;
		switch (event.type) {
			case "message_start":
			case "message_update":
			case "message_end": {
				const message = rec(event.message);
				const thinking = displayableThinking(message) || undefined;
				changed = (thinking !== undefined || restarted) && thinking !== row.thinking;
				if (changed) row.thinking = thinking;
				activity = observeAssistantOutput(row, event, message) || (changed && thinking !== undefined && message?.stopReason !== "error" && message?.stopReason !== "aborted");
				break;
			}
			case "tool_execution_start": {
				const id = str(event.toolCallId);
				const label = toolActivity(event.toolName, event.intent);
				if (!id || !label) return;
				(row.tools ??= new Map()).set(id, label);
				changed = true;
				break;
			}
			case "tool_execution_end":
				if (!str(event.toolCallId)) return;
				changed = row.tools?.delete(str(event.toolCallId)) ?? false;
				break;
			case "tool_execution_update":
				if (!str(event.toolCallId)) return;
				break;
			default: return;
		}
		if (changed) renderRow(row);
		if (activity) {
			const now = Date.now();
			row.lastActivityAt = now;
			renderElapsed(row, now);
		}
	}

	function rootEvent(event: OmpFrame, restarted = false): void {
		const row = rootRow();
		if (row) receiveActivity(row, event, restarted);
	}

	function restoreRootActivity(inflight: unknown, tools: readonly RunningTool[], messages: readonly unknown[], mode?: "restarted" | "stale"): void {
		const row = rootRow();
		if (!row) return;
		if (mode !== "stale") {
			const message = rec(inflight);
			let thinking = row.startedAt !== undefined && typeof message?.timestamp === "number" && message.timestamp < row.startedAt ? "" : displayableThinking(message);
			if (!thinking && mode !== "restarted" && row.startedAt !== undefined) {
				for (let i = messages.length - 1; i >= 0; i--) {
					const message = rec(messages[i]);
					if (message?.role !== "assistant" || typeof message.timestamp !== "number") continue;
					if (message.timestamp < row.startedAt) break;
					thinking = displayableThinking(message);
					if (thinking) break;
				}
			}
			if (thinking || mode === "restarted") row.thinking = thinking || undefined;
		}
		row.tools?.clear();
		for (const tool of tools) {
			if (tool.previewOnly) continue;
			const activity = toolActivity(tool.toolName, tool.intent);
			if (activity) (row.tools ??= new Map()).set(tool.toolCallId, activity);
		}
		renderRow(row);
	}

	function removeAgent(id: string): void {
		agentRows.get(id)?.el.remove();
		agentRows.delete(id);
	}

	/** Native lifecycle/progress and host registry reconciliation take precedence over task-tool progress. */
	function applySubagent(frame: OmpFrame, snapshot = false): string | undefined {
		const payload = rec(frame.payload);
		if (!payload) return;
		if (frame.type === "subagent_event") {
			if (!snapshot) {
				const row = agentRows.get(str(payload.id));
				const event = rec(payload.event);
				if (row && event) receiveActivity(row, event);
			}
			return;
		}
		const lifecycle = frame.type === "subagent_lifecycle";
		if (!lifecycle && frame.type !== "subagent_progress") return;
		const progress = rec(payload.progress);
		const registryInactive = payload.registryInactive;
		const id = lifecycle ? str(payload.id) : str(progress?.id) || (snapshot || typeof registryInactive === "boolean" ? str(payload.id) : "");
		if (!id) return;
		const status = (lifecycle ? str(payload.status) : str(progress?.status)) || (snapshot ? str(payload.status) : "");
		const started = !snapshot && lifecycle && status === "started";
		const terminal = terminalSubagent(status);
		if (terminal) settledAgents.add(id);
		if (started || registryInactive === false) inactiveAgents.delete(id);
		else if (registryInactive === true) inactiveAgents.add(id);
		if (terminal || status === "pending" || inactiveAgents.has(id)) {
			removeAgent(id);
			return;
		}
		if (status !== "started" && status !== "running") return;
		// Registry presence alone cannot reopen a settled task.
		if (started || (snapshot && registryInactive !== false)) settledAgents.delete(id);
		if (settledAgents.has(id)) return;
		const row = rowFor(agentRows, id);
		row.inferred = false;
		updateAgentRow(id, row, progress, payload, snapshot);
		return id;
	}

	function updateAgentRow(id: string, row: TaskRow, progress: Record<string, unknown> | undefined, payload?: Record<string, unknown>, snapshot = false): void {
		row.description = compact(progress?.description) || compact(payload?.description) || row.description;
		const brief = row.description || compact(payload?.task) || compact(progress?.task) || row.brief.textContent || "";
		setText(row.brief, brief);
		if (row.brief.title !== brief) row.brief.title = brief;
		row.brief.hidden = !brief;
		const now = Date.now();
		if (progress) {
			const label = progressActivity(progress);
			let activity = !!label && label !== row.progress;
			if (label || ["currentToolIntent", "stage", "currentTool", "completionPercent", "lastIntent"].some(field => Object.hasOwn(progress, field))) row.progress = label;
			for (const field of ["recentOutput", "recentTools"] as const) {
				const recent = progress[field];
				if (!Array.isArray(recent) || sameReceived(row[field], recent)) continue;
				row[field] = recent;
				activity ||= recent.length > 0;
			}
			if (!snapshot && activity) row.lastActivityAt = now;
		}
		if (snapshot && payload) {
			const thinking = snapshotThinking(payload);
			if (thinking) row.thinking = thinking;
		}
		const duration = progress?.durationMs;
		if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0 && (!row.inferred || duration > 0) && duration > (row.reportedDuration ?? -1)) {
			row.reportedDuration = duration;
			row.startedAt = now - duration;
		} else if (!row.inferred) row.startedAt ??= now;
		renderRow(row, id);
		renderElapsed(row, now);
	}

	function taskRunning(id: string, progress: Record<string, unknown>): void {
		if (!available || settledAgents.has(id) || inactiveAgents.has(id)) return;
		const existing = agentRows.get(id);
		if (existing && !existing.inferred) return;
		const row = existing ?? rowFor(agentRows, id);
		row.inferred = true;
		updateAgentRow(id, row, progress);
		if (!existing) render();
	}

	function taskSettled(id: string): void {
		settledAgents.add(id);
		if (!agentRows.has(id)) return;
		removeAgent(id);
		render();
	}

	function subagentEvent(frame: OmpFrame): void {
		applySubagent(frame);
		if (frame.type !== "subagent_event") render();
	}

	function restoreSubagents(frames: readonly OmpFrame[], sameConversation: boolean): void {
		if (!sameConversation) {
			for (const id of agentRows.keys()) removeAgent(id);
			settledAgents.clear();
			inactiveAgents.clear();
		}
		const running = new Set<string>();
		for (const frame of frames) {
			const id = applySubagent(frame, true);
			if (id) running.add(id);
		}
		for (const id of agentRows.keys()) if (!running.has(id)) removeAgent(id);
		render();
	}

	el.addEventListener("toggle", tick);
	return { el, queue, setRootActivity, resetRootActivity, rootEvent, subagentEvent, restoreRootActivity, restoreSubagents, taskRunning, taskSettled, tick,
		setAvailable(value: boolean) {
			if (available === value) return;
			available = value;
			if (!available) for (const [id, row] of agentRows) if (row.inferred) removeAgent(id);
			render();
		} };
}
