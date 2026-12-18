// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { hostAlive, sendToHost } from "../../../src/shared/launch";
import { HOST_PROTOCOL_VERSION, type ClientToHost, type FileChange, type HostToClient, type SessionMeta, type TaskQueue, sessionDir, sessionsRoot } from "../../../src/shared/protocol";

export function env(name: string): string {
	const v = process.env[name];
	if (!v) throw new Error(`${name} is not set; run via test/e2e-desktop/run.mjs`);
	return v;
}

/** Polls `fn` until it returns a truthy value; fails with `what` and the last value on timeout. */
export async function waitFor<T>(what: string, fn: () => T | Promise<T>, timeoutMs = 20_000): Promise<NonNullable<T>> {
	const deadline = Date.now() + timeoutMs;
	let last: T | undefined;
	let lastErr: unknown;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (last) return last as NonNullable<T>;
		} catch (err) {
			lastErr = err;
		}
		await sleep(100);
	}
	throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; last=${JSON.stringify(last)}${lastErr ? ` err=${String(lastErr)}` : ""}`);
}

/** Keep a new Beside fixture from opening beyond the visible editor area. Existing tabs are preserved. */
export async function joinEditorGroups(): Promise<void> {
	if (vscode.window.tabGroups.all.length > 1) await vscode.commands.executeCommand("workbench.action.joinAllGroups");
	await waitFor("one editor group before opening the fixture", () => vscode.window.tabGroups.all.length === 1);
}

/** Chat titles have a status prefix while the fixture is working or waiting for input. */
export function fixtureChatTabs(previous: ReadonlySet<vscode.Tab>, titles: ReadonlySet<string | undefined>): vscode.Tab[] {
	return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previous.has(tab) && tab.input instanceof vscode.TabInputWebview
		&& tab.input.viewType.endsWith("ompPilot.chat") && titles.has(tab.label.replace(/^[●◆] /, "")));
}

/** Attempt every independent cleanup without hiding errors from earlier ones. */
export async function runCleanups(actions: readonly (() => void | PromiseLike<unknown>)[]): Promise<void> {
	const errors: unknown[] = [];
	for (const action of actions) {
		try {
			await action();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length) throw new AggregateError(errors, `Fixture cleanup failed: ${errors.map(String).join("; ")}`);
}

export function readMeta(id: string): SessionMeta | undefined {
	try {
		return JSON.parse(fs.readFileSync(path.join(sessionDir(id), "meta.json"), "utf8")) as SessionMeta;
	} catch {
		return undefined;
	}
}

export function readChanges(id: string): FileChange[] {
	let raw = "";
	try {
		raw = fs.readFileSync(path.join(sessionDir(id), "changes.jsonl"), "utf8");
	} catch {
		return [];
	}
	return raw
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as FileChange);
}

/** The raw queue.json (undefined when absent/unparsable). */
export function readQueue(id: string): TaskQueue | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(sessionDir(id), "queue.json"), "utf8")) as TaskQueue | { version: number; queue: TaskQueue };
		return "version" in raw ? raw.queue : raw;
	} catch {
		return undefined;
	}
}

/** Live (non-zombie) session host processes for `id`: `<host.js> --id <id> …` command lines. */
export function hostPids(id: string): number[] {
	const out: number[] = [];
	for (const line of ps(["-A", "-o", "pid=,stat=,command="]).split("\n")) {
		const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
		if (!m || m[2].startsWith("Z")) continue;
		const argv = m[3].split(" ");
		const i = argv.indexOf("--id");
		if (i > 0 && argv[i + 1] === id && argv.some(a => a.endsWith(`${path.sep}host.js`))) out.push(Number(m[1]));
	}
	return out;
}

export function sessionIds(): string[] {
	try {
		return fs.readdirSync(sessionsRoot());
	} catch {
		return [];
	}
}

export interface ProcStat {
	state: string;
	ppid: number;
	pgrp: number;
	/** Leads its own session (setsid). */
	sessionLeader: boolean;
}

/** `ps` (procps on Linux, BSD ps on macOS, which has no /proc); "" when it fails. */
function ps(args: string[]): string {
	const r = spawnSync("ps", ["-ww", ...args], { encoding: "utf8" });
	return r.status === 0 ? r.stdout : "";
}

/** State, parent, process group and session leadership of `pid`; undefined when it is gone. */
export function procStat(pid: number): ProcStat | undefined {
	const f = ps(["-o", "stat=,ppid=,pgid=", "-p", String(pid)]).trim().split(/\s+/);
	if (f.length < 3) return undefined;
	// STAT's "s" flag marks a session leader in both procps and BSD ps (macOS prints 0 for `sess`).
	return { state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), sessionLeader: f[0].includes("s") };
}

/** Alive and not a zombie. */
export function pidAlive(pid: number | undefined): boolean {
	if (typeof pid !== "number") return false;
	const st = procStat(pid);
	return !!st && !st.state.startsWith("Z");
}

/** pid's ancestors up to init, nearest first. */
export function ancestors(pid: number): number[] {
	const out: number[] = [];
	let cur = procStat(pid)?.ppid;
	while (cur && cur > 0 && out.length < 64) {
		out.push(cur);
		cur = procStat(cur)?.ppid;
	}
	return out;
}

/** Minimal JSONL client for a session host's Unix socket. */
export class HostClient {
	private readonly backlog: HostToClient[] = [];
	private readonly waiters: { pred: (m: HostToClient) => boolean; resolve: (m: HostToClient) => void }[] = [];
	readonly received: HostToClient[] = [];

	private constructor(private readonly sock: net.Socket) {
		const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
		// readline re-emits socket errors; without a listener they become uncaught in the extension host.
		rl.on("error", () => {});
		sock.on("error", () => {});
		rl.on("line", line => {
			if (!line.trim()) return;
			const msg = JSON.parse(line) as HostToClient;
			this.received.push(msg);
			const i = this.waiters.findIndex(w => w.pred(msg));
			if (i >= 0) {
				// Frames that arrived while waiting are older than this one: see next().
				this.backlog.length = 0;
				this.waiters.splice(i, 1)[0].resolve(msg);
			} else this.backlog.push(msg);
		});
	}

	static async connect(socket: string, name: string): Promise<{ client: HostClient; snapshot: Extract<HostToClient, { t: "snapshot" }> }> {
		const sock = net.createConnection(socket);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		sock.once("connect", () => resolve());
		sock.once("error", reject);
		await promise;
		const client = new HostClient(sock);
		client.send({ t: "hello", client: name, protocolVersion: HOST_PROTOCOL_VERSION });
		const snapshot = await client.next("snapshot", m => m.t === "snapshot", 10_000);
		return { client, snapshot: snapshot as Extract<HostToClient, { t: "snapshot" }> };
	}

	send(msg: ClientToHost): void {
		this.sock.write(`${JSON.stringify(msg)}\n`);
	}

	/**
	 * Next message matching `pred`, in arrival order: frames received before it (including ones already
	 * received but not consumed) are dropped, so a later wait never matches a frame older than this one
	 * (e.g. the idle meta a hello's viewer count broadcasts, waited for after a "working" meta).
	 */
	next(what: string, pred: (m: HostToClient) => boolean, timeoutMs = 20_000): Promise<HostToClient> {
		const i = this.backlog.findIndex(pred);
		if (i >= 0) return Promise.resolve(this.backlog.splice(0, i + 1)[i]);
		const { promise, resolve, reject } = Promise.withResolvers<HostToClient>();
		const waiter = { pred, resolve };
		this.waiters.push(waiter);
		setTimeout(() => {
			const j = this.waiters.indexOf(waiter);
			if (j < 0) return;
			this.waiters.splice(j, 1);
			reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`));
		}, timeoutMs);
		return promise;
	}

	close(): void {
		this.sock.end();
	}
}

/** Stop an owned fixture without invoking the workbench's Stop Session command. The caller owns `client`. */
export async function stopFixtureSession(id: string, client?: HostClient): Promise<void> {
	const connected = client?.received.find(message => message.t === "snapshot")?.meta;
	const sameHost = (meta: SessionMeta, peer: SessionMeta | undefined): boolean =>
		peer?.id === id && peer.pid === meta.pid && peer.hostProcess?.start === meta.hostProcess?.start;
	const stop = { t: "stop" } as const;
	const requested = await waitFor(`stop request to fixture session ${id}`, async () => {
		const meta = readMeta(id);
		// A PID can still pass the host lock's liveness check while it is a zombie.
		if (meta?.id !== id || !hostAlive(meta) || !pidAlive(meta.pid)) return hostPids(id).length === 0;
		// A successor can be starting while the previous host's stopped record is still on disk.
		if (meta.status === "stopped") return hostPids(id).every(pid => pid === meta.pid);
		if (!meta.socket) return false;
		if (client && sameHost(meta, connected)) {
			client.send(stop);
			return meta;
		}
		// Retry startup/connect failures, but don't replay once the snapshot permits a write:
		// shutdown can close the socket before the transport reports a completed write.
		let attempted = false;
		await sendToHost(meta, stop, peer => {
			attempted = peer.status !== "stopped" && sameHost(meta, peer);
			return attempted;
		});
		return attempted && meta;
	});
	if (typeof requested === "boolean") return;
	await waitFor(`fixture session ${id} to stop`, () => {
		const meta = readMeta(id);
		return meta?.status === "stopped" && sameHost(requested, meta);
	});
}
