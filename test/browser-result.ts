// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Keep fixture pages self-contained, including retained proof directories. */
export function copyBrowserWebview(dir: string): void {
	const bundle = process.env.OMP_TEST_WEBVIEW_JS;
	assert.ok(bundle, "Run the browser fixture through test/run.mjs to build the production webview");
	const destination = path.join(dir, "webview.js");
	if (bundle !== destination) copyFileSync(bundle, destination);
}

type BrowserRequest = (method: string, params: Record<string, unknown>) => Promise<unknown>;
export type BrowserStep = readonly [name: string, method: string, params: Record<string, unknown>]
	| readonly [name: string, action: (request: BrowserRequest) => Promise<void>];

/** Deliver native input and viewport changes when the fixture requests a named step. */
export async function driveBrowser(page: string, profile: string, steps: readonly BrowserStep[], signal: AbortSignal): Promise<void> {
	let target: string | undefined;
	const portFile = path.join(profile, "DevToolsActivePort");
	while (!target) {
		if (existsSync(portFile)) {
			const port = readFileSync(portFile, "utf8").split("\n", 1)[0];
			if (port) {
				const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
				const pages = await response.json() as { url: string; webSocketDebuggerUrl?: string }[];
				target = pages.find(entry => entry.url === page)?.webSocketDebuggerUrl;
			}
		}
		if (!target) await delay(25, undefined, { signal });
	}
	const socket = new WebSocket(target);
	try {
		await once(socket, "open", { signal });
		let id = 0;
		// Buffer notifications and replies even when Chromium sends both in one socket read.
		// readBrowserResult owns process exit and closes Chromium before its caller aborts this driver.
		const responses = on(socket, "message", { signal });
		async function request(method: string, params: Record<string, unknown>): Promise<unknown> {
			const requestId = ++id;
			signal.throwIfAborted();
			socket.send(JSON.stringify({ id: requestId, method, params }));
			type Reply = { id?: number; error?: { message: string }; result?: { result?: { value?: unknown }; exceptionDetails?: { text: string } } };
			let reply: Reply;
			for (;;) {
				const next = await responses.next();
				if (next.done) throw new Error(`DevTools input stream ended before replying to ${method}`);
				const [message] = next.value as [MessageEvent<string>];
				reply = JSON.parse(message.data) as Reply;
				if (reply.id === requestId) break;
			}
			const error = reply.error?.message ?? reply.result?.exceptionDetails?.text;
			if (method === "Runtime.evaluate" && /^(Execution context was destroyed\.|Cannot find default execution context)$/.test(error ?? "")) return undefined;
			assert.equal(error, undefined, method);
			return reply.result?.result?.value;
		}
		while (!signal.aborted) {
			const name = await request("Runtime.evaluate", { expression: "document.documentElement?.dataset.browserStep", returnByValue: true });
			if (name === undefined) {
				await delay(25, undefined, { signal });
				continue;
			}
			const step = steps.find(([label]) => label === name);
			assert.ok(step, `Unknown browser step: ${String(name)}`);
			if (step.length === 2) await step[1](request);
			else {
				const [, method, params] = step;
				await request(method, params);
				if (method === "Input.dispatchKeyEvent") {
					const { key, code, windowsVirtualKeyCode, modifiers } = params;
					await request(method, { type: "keyUp", key, code, windowsVirtualKeyCode, modifiers });
				}
			}
			await request("Runtime.evaluate", { expression: 'delete document.documentElement.dataset.browserStep; document.dispatchEvent(new Event("test-browser-step"));' });
		}
	} finally {
		socket.close();
	}
}

/** Run an isolated page until its result element changes, without a virtual clock. */
export async function readBrowserResult(executable: string, page: string, profile: string, selector: string, {
	pending = "PENDING", args = [], timeout = 30_000, screenshot,
}: { pending?: string; args?: readonly string[]; timeout?: number; screenshot?: string } = {}): Promise<string> {
	const headless = process.env.USE_HEADLESS_TESTS !== "no";
	const child = spawn(executable, [
		...(headless ? ["--headless"] : []), "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
		...(!headless && process.platform === "linux" && process.env.WAYLAND_DISPLAY ? ["--ozone-platform=wayland"] : []),
		`--user-data-dir=${profile}`, "--remote-debugging-port=0", ...args, page,
	], { stdio: ["ignore", "ignore", "pipe"] });
	const { promise: closed, resolve: onClose } = Promise.withResolvers<void>();
	child.once("close", () => onClose());
	const { promise: failed, reject: onFailure } = Promise.withResolvers<never>();
	child.once("error", onFailure);
	child.once("exit", (code, signal) => onFailure(new Error(`Chromium exited before reporting a result (${signal ?? code})`)));
	const { promise: listening, resolve: onListening } = Promise.withResolvers<number>();
	let stderr = "";
	let port: number | undefined;
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
		if (port !== undefined) return;
		const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
		if (match) onListening(port = Number(match[1]));
	});
	const controller = new AbortController();
	const { signal } = controller;
	const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeout}ms waiting for ${selector}`)), timeout);
	const { promise: expired, reject: onExpiry } = Promise.withResolvers<never>();
	signal.addEventListener("abort", () => onExpiry(signal.reason), { once: true });
	let socket: WebSocket | undefined;

	async function collect(): Promise<string> {
		const port = await listening;
		const targetsUrl = `http://127.0.0.1:${port}/json/list`;
		let target: string | undefined;
		while (!target) {
			const response = await fetch(targetsUrl, { signal });
			if (!response.ok) throw new Error(`Could not enumerate Chromium pages: HTTP ${response.status}`);
			const pages = await response.json() as { type: string; url: string; webSocketDebuggerUrl?: string }[];
			target = pages.find(entry => entry.type === "page" && entry.url === page)?.webSocketDebuggerUrl;
			if (!target) await delay(25, undefined, { signal });
		}
		const connection = socket = new WebSocket(target);
		const expression = `location.href === ${JSON.stringify(page)} ? document.querySelector(${JSON.stringify(selector)})?.textContent ?? null : null`;
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		connection.addEventListener("error", () => reject(new Error("Could not connect to Chromium DevTools")), { once: true });
		connection.addEventListener("close", () => reject(new Error("Chromium DevTools closed before reporting a result")), { once: true });
		let id = 0;
		let screenshotResult: string | undefined;
		const evaluate = () => {
			if (!signal.aborted && connection.readyState === WebSocket.OPEN) {
				connection.send(JSON.stringify({ id: ++id, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
			}
		};
		connection.addEventListener("open", evaluate, { once: true });
		connection.addEventListener("message", event => {
			const reply = JSON.parse(String(event.data)) as { id?: number; error?: { message: string }; result?: { result?: { value?: unknown }; exceptionDetails?: { text: string }; data?: string } };
			if (reply.id !== id) return;
			const error = reply.error?.message ?? reply.result?.exceptionDetails?.text;
			if (screenshot && screenshotResult !== undefined) {
				const result = screenshotResult;
				if (error || !reply.result?.data) reject(new Error(error ?? "Chromium returned no screenshot data"));
				else void writeFile(screenshot, Buffer.from(reply.result.data, "base64")).then(() => resolve(result), reject);
				return;
			}
			const value = reply.result?.result?.value;
			if (error && !/^(Execution context was destroyed\.|Cannot find default execution context)$/.test(error)) {
				reject(new Error(error));
			} else if (typeof value === "string" && value !== "" && value !== pending) {
				if (screenshot) {
					screenshotResult = value;
					connection.send(JSON.stringify({ id: ++id, method: "Page.captureScreenshot", params: { format: "png" } }));
				} else {
					resolve(value);
				}
			} else {
				// The target URL is advertised before navigation commits. The initial
				// execution context can disappear even after DevTools accepts the call.
				void delay(25, undefined, { signal }).then(evaluate, reject);
			}
		});
		return promise;
	}

	try {
		return await Promise.race([collect(), failed, expired]);
	} catch (error) {
		throw new Error(`Browser scenarios did not complete: ${error instanceof Error ? error.message : String(error)}\n${stderr}`, { cause: error });
	} finally {
		clearTimeout(timer);
		controller.abort();
		socket?.close();
		child.kill();
		await closed;
	}
}
