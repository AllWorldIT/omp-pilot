// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { env, readMeta, waitFor } from "./util";

/** Poll for evidence; the desktop runner's watchdog owns the overall deadline. */
export async function until<T>(observe: () => T | undefined | Promise<T | undefined>): Promise<T> {
	for (;;) {
		const result = await observe();
		if (result !== undefined) return result;
		await sleep(50);
	}
}

interface Frame {
	id: string;
	url: string;
}

interface HeapUsage {
	usedSize: number;
	totalSize: number;
	embedderHeapUsedSize?: number;
	backingStorageSize?: number;
}

interface CdpReply {
	id?: number;
	result?: unknown;
	error?: { message: string };
}

export class DevTools {
	private nextId = 0;
	private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

	private constructor(private readonly socket: WebSocket) {
		socket.addEventListener("message", event => {
			const reply = JSON.parse(String(event.data)) as CdpReply;
			if (reply.id === undefined) return;
			const pending = this.pending.get(reply.id);
			this.pending.delete(reply.id);
			if (reply.error) pending?.reject(new Error(reply.error.message));
			else pending?.resolve(reply.result);
		});
		const fail = () => {
			for (const { reject } of this.pending.values()) reject(new Error("Desktop DevTools connection closed"));
			this.pending.clear();
		};
		socket.addEventListener("error", fail);
		socket.addEventListener("close", fail);
	}

	static async connect(): Promise<DevTools> {
		const url = await waitFor("desktop DevTools endpoint", async () => {
			let port: number;
			try { port = Number((await readFile(env("OMP_E2E_DEVTOOLS"), "utf8")).split("\n", 1)[0]); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw error;
			}
			if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
			const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
			const pages = (await response.json()) as { url: string; webSocketDebuggerUrl: string }[];
			return pages.find(page => page.url.startsWith("vscode-file://") && page.url.includes("/workbench/"))?.webSocketDebuggerUrl;
		});
		const socket = new WebSocket(url);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("Could not connect to desktop DevTools")), { once: true });
		await promise;
		return new DevTools(socket);
	}

	async request<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
		const id = ++this.nextId;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.pending.set(id, { resolve, reject });
		try {
			this.socket.send(JSON.stringify({ id, method, params, sessionId }));
			return await promise as T;
		} finally {
			this.pending.delete(id);
		}
	}

	async findChat(title: string): Promise<ChatProbe | undefined> {
		const { targetInfos } = await this.request<{ targetInfos: { targetId: string; type: string; url: string }[] }>("Target.getTargets");
		for (const target of targetInfos) {
			if (target.type !== "iframe" || !target.url.startsWith("vscode-webview://")) continue;
			const { sessionId } = await this.request<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true });
			const chat = new ChatProbe(this, title, sessionId);
			let matched = false;
			try {
				matched = await chat.isVisible();
				if (matched) return chat;
			} finally {
				if (!matched) await chat.detach();
			}
		}
		// Some Electron builds run the outer webview frame in the workbench renderer.
		const { frameTree } = await this.request<{ frameTree: { childFrames?: { frame: Frame }[] } }>("Page.getFrameTree");
		for (const { frame } of frameTree.childFrames ?? []) {
			if (!frame.url.startsWith("vscode-webview://") || targetInfos.some(target => target.targetId === frame.id)) continue;
			const { executionContextId } = await this.request<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frame.id, worldName: "pilot-history-benchmark" });
			const chat = new ChatProbe(this, title, undefined, executionContextId);
			if (await chat.isVisible()) return chat;
		}
	}

	close(): void {
		this.socket.close();
	}
}

export class ChatProbe {
	constructor(private readonly devtools: DevTools, private readonly title: string, private readonly sessionId?: string, private readonly contextId?: number) {}

	async isVisible(): Promise<boolean> {
		return await this.evaluate<boolean>("return !doc.hidden && !!doc.querySelector('.transcript')?.checkVisibility();") === true;
	}

	async evaluate<T>(body: string): Promise<T | undefined> {
		const expression = `(async () => {
			const frame = document.querySelector('#active-frame');
			const doc = frame?.contentDocument;
			if (!frame?.checkVisibility() || !doc?.defaultView) return;
			if (doc.querySelector('.header > .title')?.textContent !== ${JSON.stringify(this.title)}) return;
			${body}
		})()`;
		const reply = await this.devtools.request<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
			"Runtime.evaluate", { expression, contextId: this.contextId, awaitPromise: true, returnByValue: true }, this.sessionId,
		);
		if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
		return reply.result.value;
	}

	async heap(): Promise<{ scope: string; bytes?: HeapUsage; unavailable?: string }> {
		const scope = this.sessionId ? "webview target V8 isolate (may be shared)" : "workbench V8 isolate (shared with webview)";
		try { return { scope, bytes: await this.devtools.request<HeapUsage>("Runtime.getHeapUsage", {}, this.sessionId) }; }
		catch (error) { return { scope, unavailable: String(error) }; }
	}

	async sendPrompt(text: string): Promise<void> {
		const composer = `
			const input = doc.querySelector('vscode-textarea.input');
			const textarea = input?.shadowRoot?.querySelector('textarea');
			if (!textarea || doc.hidden) return;
		`;
		const focusedValue = `
			if (doc.hasFocus() && doc.activeElement === input && input.shadowRoot.activeElement === textarea) return textarea.value;
		`;
		const before = await this.evaluate<string>(`${composer} textarea.focus(); ${focusedValue}`);
		if (before !== "") throw new Error(`Expected an empty, focused composer in “${this.title}”`);
		await this.devtools.request("Input.insertText", { text });
		const value = await this.evaluate<string>(`${composer} ${focusedValue}`);
		if (value !== text) throw new Error(`Benchmark prompt did not reach the focused composer in “${this.title}”`);
		for (const type of ["rawKeyDown", "keyUp"]) {
			await this.devtools.request("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
		}
	}

	async detach(): Promise<void> {
		if (this.sessionId) await this.devtools.request("Target.detachFromTarget", { sessionId: this.sessionId });
	}
}

const exec = promisify(execFile);

interface ExternalRss {
	pid: number;
	rss: number | null;
}

interface ProcessRssSample {
	extensionHost: number;
	pilotHost: ExternalRss | null;
	ompChild: ExternalRss | null;
}

interface ProcessMemoryMeasurement<T> {
	result: T;
	endpoint: Omit<ProcessRssSample, "extensionHost"> & { extensionHost: NodeJS.MemoryUsage & { pid: number } };
	samples: number;
	peakRssBytes: { extensionHost: number | null; pilotHost: number | null; ompChild: number | null };
}

async function processRss(id: string): Promise<ProcessRssSample> {
	const meta = readMeta(id);
	const extensionHost = process.memoryUsage.rss();
	const pids = [meta?.pid, meta?.ompPid].filter((pid): pid is number => typeof pid === "number" && pid > 0);
	const rss = new Map<number, number>();
	if (pids.length && process.platform !== "win32") {
		try {
			const { stdout } = await exec("ps", ["-o", "pid=,rss=", "-p", pids.join(",")]);
			for (const line of stdout.trim().split("\n")) {
				const [, pid, kib] = /^\s*(\d+)\s+(\d+)\s*$/.exec(line) ?? [];
				if (pid) rss.set(Number(pid), Number(kib) * 1024);
			}
		} catch { /* ps unavailable or a sampled process already exited */ }
	}
	const memory = (pid: number | undefined) => pid ? { pid, rss: rss.get(pid) ?? null } : null;
	return { extensionHost, pilotHost: memory(meta?.pid), ompChild: memory(meta?.ompPid) };
}

/** Sample process RSS while the app works; these observed maxima are not OS high-water marks. */
export async function sampleMemory<T>(id: string, run: () => Promise<T>): Promise<ProcessMemoryMeasurement<T>> {
	const stop = new AbortController();
	let samples = 0;
	let extensionHost: number | null = null;
	let pilotHost: number | null = null;
	let ompChild: number | null = null;
	const max = (before: number | null, current?: number | null) => current == null ? before : Math.max(before ?? 0, current);
	const add = (sample: ProcessRssSample) => {
		samples++;
		extensionHost = max(extensionHost, sample.extensionHost);
		pilotHost = max(pilotHost, sample.pilotHost?.rss);
		ompChild = max(ompChild, sample.ompChild?.rss);
	};
	const monitor = (async () => {
		while (!stop.signal.aborted) {
			add(await processRss(id));
			await sleep(100, undefined, { signal: stop.signal }).catch(error => {
				if (!stop.signal.aborted) throw error;
			});
		}
	})();
	let result: T;
	try { result = await run(); }
	finally {
		stop.abort();
		await monitor;
	}
	const finalRss = await processRss(id);
	add(finalRss);
	const endpoint = { ...finalRss, extensionHost: { pid: process.pid, ...process.memoryUsage() } };
	return { result, endpoint, samples, peakRssBytes: { extensionHost, pilotHost, ompChild } };
}
