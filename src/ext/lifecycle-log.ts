// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { LogLevel, type LogOutputChannel } from "vscode";
import type { OmpFrame, SessionMeta } from "../shared/protocol";
import { diagnosticBatch, diagnosticEvent, diagnosticTask, diagnosticTaskId } from "../shared/event-diagnostics";

const flag = (value: unknown) => value === true ? "true" : value === false ? "false" : "?";

/** Keep the shareable log strictly separate from raw protocol tracing. */
export class LifecycleLog {
	private lastState: string | undefined;
	private lastMeta: string | undefined;
	private readonly nextSample = new Map<string, number>();

	constructor(private readonly log: LogOutputChannel, private readonly session: string, private readonly stage: "host" | "chat") {}

	write(summary: string): void {
		this.log.info(`[lifecycle] [${this.session}] ${this.stage} ${summary}`);
	}

	get debugEnabled(): boolean {
		return this.log.logLevel === LogLevel.Debug || this.log.logLevel === LogLevel.Trace;
	}

	drop(reason: string): void {
		if (this.debugEnabled) this.log.debug(`[event-drop] [${this.session}] ${this.stage} ${reason}`);
	}

	dropEvent(reason: string, event: OmpFrame): void {
		if (this.debugEnabled) this.drop(`${reason} ${diagnosticEvent(this.session, event)}`);
	}

	batch(receipt: number, events: readonly OmpFrame[]): string {
		const debug = this.debugEnabled;
		const { summary, members } = diagnosticBatch(this.session, events, debug);
		const batch = `batch=${receipt} ${summary}`;
		if (debug) this.log.debug(`[lifecycle] [${this.session}] ${this.stage} ${batch}${members ? ` ${members}` : ""}`);
		return batch;
	}

	resetSampling(): void {
		this.nextSample.clear();
	}

	meta(meta: SessionMeta): string | undefined {
		const summary = `status=${meta.status} waiting=${meta.awaitingAsyncWork === true} hostPid=${meta.pid}`;
		if (summary === this.lastMeta) return;
		this.lastMeta = summary;
		return summary;
	}

	state(value: unknown): string | undefined {
		const state = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
		const summary = `state streaming=${flag(state?.isStreaming)} compacting=${flag(state?.isCompacting)} settled=${flag(state?.isSettled)} pendingAsync=${flag(state?.hasPendingAsyncWork)}`;
		if (summary === this.lastState) return;
		this.lastState = summary;
		return summary;
	}

	event(frame: OmpFrame): string | undefined {
		switch (frame.type) {
			case "agent_start":
				return frame.type;
			case "agent_end":
				return `agent_end terminal=${flag(frame.isTerminal)} yielded=${flag(frame.yielded)} waiting=${flag(frame.awaitingAsyncWork)}`;
			case "prompt_result":
				return `prompt_result invoked=${flag(frame.agentInvoked)} settled=${flag(frame.sessionSettled)}`;
			case "session_settled":
				return frame.type;
			case "subagent_lifecycle":
				return `${frame.type} ${diagnosticTask(this.session, frame)}`;
			case "subagent_progress":
			case "subagent_event": {
				const key = `${frame.type}:${diagnosticTaskId(frame) ?? ""}`;
				const now = performance.now();
				if (now < (this.nextSample.get(key) ?? 0)) return;
				this.nextSample.set(key, now + 5000);
				return frame.type === "subagent_progress" ? `${frame.type} (sample) ${diagnosticTask(this.session, frame)}` : `${frame.type} (sample) ${diagnosticEvent(this.session, frame)}`;
			}
		}
	}
}
