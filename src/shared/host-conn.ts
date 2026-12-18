// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Private scheduler-to-host connection. The extension uses its reconnecting HostClient.
// Node-only; no VS Code import.
import * as net from "node:net";
import * as readline from "node:readline";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type HostToClient, type OmpFrame, type QueueMove, type QueueMoveResult, type QueueOp, type SessionMeta, needsExtendedEdit, needsExtendedQueue } from "./protocol";

export type Snapshot = Extract<HostToClient, { t: "snapshot" }>;

export interface OpenHostConnection {
	conn: HostConnection;
	snapshot: Snapshot;
}

export class HostConnection {
	private seq = 0;
	private readonly pending = new Map<string, (res: OmpFrame) => void>();
	private readonly listeners = new Set<(msg: HostToClient) => void>();
	private readonly closeListeners = new Set<() => void>();
	/** Frames read right after the snapshot, kept until whoever awaited open() could subscribe. */
	private held: HostToClient[] | undefined;
	closed = false;

	private constructor(private readonly sock: net.Socket) {
		const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
		rl.on("error", () => {});
		rl.on("line", line => {
			if (!line) return;
			let msg: HostToClient;
			try {
				msg = JSON.parse(line) as HostToClient;
			} catch {
				return;
			}
			if (this.held) this.held.push(msg);
			else this.dispatch(msg);
		});
		const onClose = () => {
			if (this.closed) return;
			this.closed = true;
			for (const [id, done] of this.pending) done({ type: "response", id, success: false, error: "The session host closed the connection" });
			this.pending.clear();
			const notify = () => {
				for (const l of [...this.closeListeners]) l();
			};
			// After the held frames (released first: setImmediate runs in order).
			if (this.held) setImmediate(notify);
			else notify();
		};
		sock.on("close", onClose);
		sock.on("error", onClose);
	}

	private dispatch(msg: HostToClient): void {
		if (msg.t === "response" && typeof msg.res.id === "string") {
			const done = this.pending.get(msg.res.id);
			if (done) {
				this.pending.delete(msg.res.id);
				done(msg.res);
			}
		}
		for (const l of [...this.listeners]) l(msg);
	}

	/**
	 * Connects, says hello as `client` and resolves with the host's snapshot. Clients named
	 * `omp-pilot-server…` don't count as people viewing the session (`meta.viewers`).
	 * Listeners added right after the await see every frame that follows the snapshot.
	 */
	static open(socket: string, client: string, timeoutMs = 5000): Promise<OpenHostConnection> {
		const { promise, resolve, reject } = Promise.withResolvers<{ conn: HostConnection; snapshot: Snapshot }>();
		const sock = net.createConnection(socket);
		const conn = new HostConnection(sock);
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new Error("timed out connecting to the session host"));
		}, timeoutMs);
		const off = conn.onMessage(msg => {
			if (msg.t === "protocol_error" || (msg.t === "snapshot" && msg.protocolVersion !== HOST_PROTOCOL_VERSION)) {
				off();
				clearTimeout(timer);
				sock.destroy();
				reject(new Error(msg.t === "protocol_error" ? msg.message : "Incompatible Pilot session host. Upgrade or restart the session host."));
				return;
			}
			if (msg.t !== "snapshot") return;
			off();
			clearTimeout(timer);
			// Frames read along with the snapshot (one socket chunk) would be dispatched before the
			// opener's await resumes, to no listener yet: hold them until the next macrotask.
			conn.held = [];
			setImmediate(() => {
				const held = conn.held ?? [];
				conn.held = undefined;
				for (const m of held) conn.dispatch(m);
			});
			resolve({ conn, snapshot: msg });
		});
		sock.on("connect", () => conn.write({ t: "hello", client, protocolVersion: HOST_PROTOCOL_VERSION }));
		conn.onClose(() => {
			clearTimeout(timer);
			reject(new Error("could not connect to the session host"));
		});
		return promise;
	}

	onMessage(listener: (msg: HostToClient) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onClose(listener: () => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	write(msg: ClientToHost): boolean {
		if (this.closed || this.sock.destroyed) return false;
		this.sock.write(`${JSON.stringify(msg)}\n`);
		return true;
	}

	/** Sends an omp RPC command; resolves with its response frame (failure frame on timeout/close). */
	rpc(cmd: { type: string; [k: string]: unknown }, timeoutMs = 30000): Promise<OmpFrame> {
		return this.request(id => ({ t: "rpc", cmd: { ...cmd, id } }), cmd.type, timeoutMs);
	}

	editQueue(ops: QueueOp[]): Promise<OmpFrame> {
		const timeout = ops.some(needsExtendedEdit) ? 60_000 : 5000;
		return this.request(id => ({ t: "queue", requestId: id, ops }), "queue", timeout);
	}

	/** Uses the queue receipt, never an inferred success from transport delivery alone. */
	moveQueue(move: QueueMove): Promise<QueueMoveResult> {
		const timeout = move.op === "admitHeld" && move.tasks.some(needsExtendedQueue) ? 60_000 : 5000;
		return this.request(id => ({ t: "queue", requestId: id, move }), "queue", timeout).then(res => {
			const receipt = res.move as Partial<QueueMoveResult> | undefined;
			if (res.command === "queue" && receipt && typeof receipt === "object") {
				if (res.success === false && (receipt.kind === "rejected" || receipt.kind === "unknown") && typeof receipt.message === "string") {
					return { kind: receipt.kind, message: receipt.message };
				}
				if (res.success === true) {
					switch (move.op) {
						case "inspect":
							if (receipt.kind === "inspected" && Array.isArray(receipt.tasks) && receipt.tasks.length === move.ids.length) {
								const ids = new Set(receipt.tasks.map(task => task?.id));
								if (ids.size === move.ids.length && move.ids.every(id => ids.has(id))) return { kind: "inspected", tasks: receipt.tasks };
							}
							break;
						case "admitHeld":
							if (receipt.kind === "admitted" && Array.isArray(receipt.ids) && receipt.ids.length === move.tasks.length && receipt.ids.every(id => typeof id === "string" && id.length > 0) && new Set(receipt.ids).size === receipt.ids.length) {
								return { kind: "admitted", ids: receipt.ids };
							}
							break;
						case "remove":
							if (receipt.kind === "removed" && typeof receipt.count === "number" && Number.isInteger(receipt.count) && receipt.count >= 0 && receipt.count <= move.tasks.length) return { kind: "removed", count: receipt.count };
							break;
						case "release":
							if (receipt.kind === "released") return { kind: "released" };
							break;
					}
				}
			}
			return { kind: "unknown", message: String(res.error ?? "The session host did not acknowledge the queue operation.") };
		});
	}
	private request(message: (id: string) => ClientToHost, command: string, timeoutMs: number): Promise<OmpFrame> {
		const id = `s${++this.seq}`;
		const { promise, resolve } = Promise.withResolvers<OmpFrame>();
		const timer = setTimeout(() => {
			if (!this.pending.delete(id)) return;
			resolve({ type: "response", id, command, success: false, error: command === "queue" ? "Timed out waiting for the task queue acknowledgement." : "Timed out waiting for OMP" });
		}, timeoutMs);
		timer.unref();
		this.pending.set(id, response => {
			clearTimeout(timer);
			resolve(response);
		});
		if (!this.write(message(id))) {
			this.pending.delete(id);
			clearTimeout(timer);
			resolve({ type: "response", id, command, success: false, error: "Not connected to the session host" });
		}
		return promise;
	}

	close(): void {
		this.sock.end();
		setTimeout(() => this.sock.destroy(), 500).unref();
	}
}

/** Whether omp is mid-turn according to a snapshot/meta (prompts then need a streaming behavior). */
export function isBusy(meta: SessionMeta, state: unknown): boolean {
	if (meta.status === "working" || meta.status === "waiting") return true;
	return !!state && typeof state === "object" && "isStreaming" in state && state.isStreaming === true;
}
