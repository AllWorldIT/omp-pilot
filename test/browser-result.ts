// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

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
