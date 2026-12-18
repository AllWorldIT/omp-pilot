// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as net from "node:net";
import * as readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type DispatchGuard, type HostToClient, type OmpFrame, type QueueOp, type TranscriptPageDirection } from "../shared/protocol";
import { LifecycleLog } from "./lifecycle-log";
import type { ProtocolCapture } from "./protocol-capture";
import type { ScaleLog } from "./scale-log";

type TranscriptPageReply = Extract<HostToClient, { t: "transcript_page" }>;
type TranscriptPagePending = { generation: number; timer: NodeJS.Timeout; finish: (reply: TranscriptPageReply | null, error?: string) => void };

/** Socket connection to one session host; reconnects until disposed or the host is gone. */
export class HostClient implements vscode.Disposable {
	private readonly reconnectAbort = new AbortController();
	private sock: net.Socket | undefined;
	private disposed = false;
	private incompatible = false;
	private handshakeTimer: NodeJS.Timeout | undefined;
	private seq = 0;
	private readonly pending = new Map<string, { command: string; resolve: (res: OmpFrame) => void; timer: NodeJS.Timeout }>();
	private readonly pendingTranscript = new Map<string, TranscriptPagePending>();
	private readonly messageEmitter = new vscode.EventEmitter<HostToClient>();
	readonly onMessage = this.messageEmitter.event;
	private readonly connEmitter = new vscode.EventEmitter<boolean>();
	readonly onConnection = this.connEmitter.event;
	connected = false;
	supportsBashExcludeFromContext = false;

	constructor(
		readonly socketPath: string,
		private readonly canReconnect: () => boolean,
		private readonly pilotLog: vscode.LogOutputChannel,
		private readonly capture: ProtocolCapture,
		private readonly pagedTranscript?: true,
		private readonly scale?: ScaleLog,
	) {
		void this.connectLoop();
	}

	scaleStats() {
		return { pendingRpc: this.pending.size, pendingTranscript: this.pendingTranscript.size,
			socketReadBytes: this.sock?.readableLength ?? 0, socketPendingBytes: this.sock?.writableLength ?? 0 };
	}

	private async connectLoop(): Promise<void> {
		let delay = 250;
		while (!this.disposed && !this.incompatible) {
			const ok = await this.connectOnce();
			if (this.disposed || this.incompatible) return;
			if (ok) delay = 250;
			if (!this.canReconnect()) return;
			try {
				await sleep(delay, undefined, { signal: this.reconnectAbort.signal });
			} catch {
				return; // Disposal cancels the reconnect delay.
			}
			delay = Math.min(delay * 2, 3000);
		}
	}

	/** Resolves when the connection closes; true if it had connected. */
	private connectOnce(): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		let opened = false;
		const sock = net.createConnection(this.socketPath);
		this.sock = sock;
		let traceEnabled: boolean | undefined;
		let lifecycle: LifecycleLog | undefined;
		const traceSubscription = this.pilotLog.onDidChangeLogLevel(level => {
			// Hello and subsequent toggles are ordered on the same socket.
			if (traceEnabled === undefined || this.disposed || sock.destroyed) return;
			const enabled = level === vscode.LogLevel.Trace;
			traceEnabled = enabled;
			sock.write(`${JSON.stringify({ t: "trace", enabled, owner: this.capture.owner, debug: enabled || level === vscode.LogLevel.Debug } satisfies ClientToHost)}\n`);
		});
		sock.on("connect", () => {
			if (this.disposed) {
				sock.destroy();
				return;
			}
			const owner = this.capture.owner;
			traceEnabled = owner !== undefined;
			sock.write(`${JSON.stringify({ t: "hello", client: owner ?? this.capture.windowClientName, protocolVersion: HOST_PROTOCOL_VERSION, trace: traceEnabled || undefined, debug: traceEnabled || this.pilotLog.logLevel === vscode.LogLevel.Debug || undefined, pagedTranscript: this.pagedTranscript } satisfies ClientToHost)}\n`);
		});
		const handshakeTimer = setTimeout(() => {
			if (!this.connected) {
				this.failPending("Session host did not complete its IPC handshake");
				sock.destroy();
			}
		}, 5000);
		handshakeTimer.unref();
		this.handshakeTimer = handshakeTimer;
		const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
		// readline re-emits input errors; the socket's own error/close handlers drive reconnects.
		rl.on("error", () => {});
		rl.on("line", line => {
			if (!line) return;
			const parseStarted = this.pilotLog.logLevel === vscode.LogLevel.Trace ? performance.now() : undefined;
			const scaleStartedAt = parseStarted ?? this.scale?.startTiming();
			let msg: HostToClient;
			try {
				msg = JSON.parse(line) as HostToClient;
			} catch {
				return;
			}
			if (msg.t !== "scale_sample") this.scale?.finishTiming("hostFrameParse", scaleStartedAt);
			if (msg.t === "delivery_gap") {
				// A warning queued behind a snapshot can outlive the Trace period that lost frames.
				if (msg.traceOwner === undefined || msg.traceOwner === this.capture.owner) void vscode.window.showWarningMessage(msg.message);
				return;
			}
			if (msg.t === "protocol_error" || (msg.t === "snapshot" && msg.protocolVersion !== HOST_PROTOCOL_VERSION)) {
				this.incompatible = true;
				const error = "This session host uses an incompatible OMP Pilot IPC version. Stop and restart the session host with this extension before reconnecting; its transcript is kept.";
				this.failPending(error);
				void vscode.window.showErrorMessage(error);
				clearTimeout(handshakeTimer);
				sock.destroy();
				return;
			}
			if (msg.t === "snapshot" && parseStarted !== undefined) {
				this.pilotLog.trace(`[${msg.meta.id}] Snapshot parsed in ${(performance.now() - parseStarted).toFixed(1)} ms (${msg.transcriptPage?.messages.length ?? msg.messages.length} messages)`);
			}
			if (msg.t === "log") {
				if (msg.level === "debug") this.pilotLog.debug(`[${msg.sessionId}] ${msg.message}`);
				else if (this.connected) this.pilotLog.info(`[${msg.sessionId}] ${msg.message}`);
				return;
			}
			if (!this.connected) {
				if (msg.t !== "snapshot") return;
				clearTimeout(handshakeTimer);
				opened = true;
				this.connected = true;
				lifecycle = new LifecycleLog(this.pilotLog, msg.meta.id, "host");
				lifecycle.write(`connected subagents=${msg.transcriptPage?.subagents.length ?? msg.subagents.length}`);
				this.connEmitter.fire(true);
			}
			if (msg.t === "trace") {
				if (this.capture.owner) this.pilotLog.trace(`[${msg.sessionId}] ${msg.direction ?? "recv"} ${JSON.stringify(msg.frame)}`);
				return;
			}
			let summary: string | undefined;
			if (msg.t === "snapshot" || msg.t === "meta") summary = lifecycle?.meta(msg.meta);
			if (summary) lifecycle?.write(summary);
			if (msg.t === "reset") lifecycle?.resetSampling();
			if (msg.t === "snapshot" || msg.t === "state" || msg.t === "reset") summary = lifecycle?.state(msg.state);
			else if (msg.t === "event") summary = lifecycle?.event(msg.ev);
			else summary = undefined;
			if (summary) lifecycle?.write(summary);
			if (msg.t === "snapshot" || msg.t === "state" || msg.t === "reset") {
				const state = msg.state;
				this.supportsBashExcludeFromContext = !!state && typeof state === "object" && "supportsBashExcludeFromContext" in state && state.supportsBashExcludeFromContext === true;
			} else if (msg.t === "event" && msg.ev.type === "ready") {
				this.supportsBashExcludeFromContext = msg.ev.supportsBashExcludeFromContext === true;
			}
			if (msg.t === "transcript_page") {
				const pending = this.pendingTranscript.get(msg.requestId);
				if (pending && pending.generation === msg.generation) {
					this.pendingTranscript.delete(msg.requestId);
					clearTimeout(pending.timer);
					pending.finish(msg);
				}
				return;
			}
			if (msg.t === "response" && typeof msg.res.id === "string") {
				const operation = this.pending.get(msg.res.id);
				if (operation) {
					this.pending.delete(msg.res.id);
					clearTimeout(operation.timer);
					operation.resolve(msg.res);
				}
			}
			this.messageEmitter.fire(msg);
		});
		let didClose = false;
		const closed = () => {
			if (didClose) return;
			didClose = true;
			traceSubscription.dispose();
			clearTimeout(handshakeTimer);
			if (this.handshakeTimer === handshakeTimer) this.handshakeTimer = undefined;
			rl.close();
			sock.destroy();
			if (this.sock === sock) {
				this.sock = undefined;
				this.supportsBashExcludeFromContext = false;
				this.failPending("Connection to session host closed; the command may have been accepted. It has not been replayed.");
				if (this.connected) {
					lifecycle?.write("disconnected");
					this.connected = false;
					this.connEmitter.fire(false);
				}
			}
			resolve(opened);
		};
		sock.on("error", closed);
		sock.on("close", closed);
		return promise;
	}

	write(msg: ClientToHost): boolean {
		if (this.disposed || !this.connected || !this.sock || this.sock.destroyed) return false;
		try {
			this.sock.write(`${JSON.stringify(msg)}\n`);
			return true;
		} catch {
			return false;
		}
	}

	/** Send an omp RPC command; resolves with its response frame. */
	rpc(cmd: { type: string; [k: string]: unknown }, timeoutMs = 60000, guard?: DispatchGuard): Promise<OmpFrame> {
		const id = `v${++this.seq}`;
		const { promise, resolve } = Promise.withResolvers<OmpFrame>();
		const timer = setTimeout(() => {
			if (!this.pending.delete(id)) return;
			resolve({ type: "response", id, command: cmd.type, success: false, error: "Timed out waiting for omp; the command may have been accepted. It has not been replayed." });
		}, timeoutMs);
		timer.unref();
		// Register before writing: even an immediate response must retain its correlation.
		this.pending.set(id, { command: cmd.type, resolve, timer });
		if (!this.write({ t: "rpc", cmd: { ...cmd, id }, ...(guard ? { guard } : {}) })) {
			this.pending.delete(id);
			clearTimeout(timer);
			resolve({ type: "response", id, command: cmd.type, success: false, error: this.disposed ? "Session client disposed" : "Not connected to session host" });
		}
		return promise;
	}

	/** Admission acknowledges durable queue storage, not task execution. No replay on disconnect. */
	editQueue(ops: QueueOp[], guard?: DispatchGuard): Promise<OmpFrame> {
		const id = `v${++this.seq}`;
		const { promise, resolve } = Promise.withResolvers<OmpFrame>();
		const timer = setTimeout(() => {
			if (!this.pending.delete(id)) return;
			resolve({ type: "response", id, command: "queue", success: false, error: "Task queue acknowledgement timed out; admission is unknown. Nothing was replayed. Inspect the queue before retrying." });
		}, 60_000);
		timer.unref();
		this.pending.set(id, { command: "queue", resolve, timer });
		if (!this.write({ t: "queue", ops, requestId: id, ...(guard ? { guard } : {}) })) {
			this.pending.delete(id);
			clearTimeout(timer);
			resolve({ type: "response", id, command: "queue", success: false, error: "Not connected to session host" });
		}
		return promise;
	}

	/** Consume a page at its socket boundary, before any later live receipts are delivered. */
	readTranscriptPage(generation: number, before: string | null, complete: TranscriptPagePending["finish"], anchor?: string, direction?: TranscriptPageDirection): void {
		const requestId = `v${++this.seq}`;
		const timer = setTimeout(() => {
			if (this.pendingTranscript.delete(requestId)) complete(null, "Timed out waiting for transcript history from the session host.");
		}, 60_000);
		timer.unref();
		this.pendingTranscript.set(requestId, { generation, finish: complete, timer });
		if (!this.write({ t: "transcript_page", requestId, generation, before, anchor, direction })) {
			this.pendingTranscript.delete(requestId);
			clearTimeout(timer);
			complete(null, "Not connected to session host.");
		}
	}

	private failPending(error: string): void {
		for (const [id, operation] of this.pending) {
			clearTimeout(operation.timer);
			operation.resolve({ type: "response", id, command: operation.command, success: false, error });
		}
		this.pending.clear();
		for (const [id, operation] of this.pendingTranscript) {
			this.pendingTranscript.delete(id);
			clearTimeout(operation.timer);
			operation.finish(null, "Connection to session host closed before transcript history was received.");
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.reconnectAbort.abort();
		clearTimeout(this.handshakeTimer);
		this.handshakeTimer = undefined;
		this.supportsBashExcludeFromContext = false;
		this.failPending("Session client disposed");
		this.connected = false;
		this.sock?.destroy();
		this.messageEmitter.dispose();
		this.connEmitter.dispose();
	}
}
