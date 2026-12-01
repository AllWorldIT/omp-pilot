// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=transcript-find.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import type { VscodeTextfield } from "../../src/webview/controls";
import type { FindBar } from "../../src/webview/components/transcript/find";
import type { prepareEvidenceSearch, updateEvidence } from "../../src/webview/components/transcript/content-blocks";
import { readBrowserResult } from "../browser-result";

async function verifyFind(Find: typeof FindBar, prepare: typeof prepareEvidenceSearch, update: typeof updateEvidence): Promise<void> {
	const result = document.getElementById("result")!;
	try {
		const root = document.getElementById("transcript")!;
		const page = Promise.withResolvers<void>();
		const reveal = Promise.withResolvers<void>();
		const revealStarted = Promise.withResolvers<string>();
		const pendingSource = Promise.withResolvers<void>();
		const pendingFinished = Promise.withResolvers<void>();
		let earlierKind: "older-page" | "next-page" | undefined = "older-page";
		let pendingSignal: AbortSignal | undefined;
		let staleProjected = false;
		let projected = false;
		let loadedPages = 0;
		const current = document.createElement("details");
		current.dataset.rowKey = "current";
		const evidence = document.createElement("pre");
		const raw = document.createElement("details");
		raw.className = "tool-structured";
		const rawBody = document.createElement("pre");
		raw.append(document.createElement("summary"), rawBody);
		current.append(document.createElement("summary"), evidence, raw);
		update(current, "needle");
		update(raw, "needle raw evidence");
		root.append(current);
		const addRow = (key: string, text: string): HTMLElement => {
			const row = document.createElement("div");
			row.dataset.rowKey = key;
			row.textContent = text;
			root.prepend(row);
			return row;
		};
		const find = new Find(root, {
			async *source(signal, query) {
				if (query === "stale") {
					pendingSignal = signal;
					try {
						await pendingSource.promise;
						yield { key: "stale", text: () => { staleProjected = true; return "stale"; } };
					} finally { pendingFinished.resolve(); }
					return;
				}
				yield { key: "current", text: () => { throw new Error("Mounted rows must use their rendered text"); } };
				yield { key: "retained", text: () => { projected = true; return "NEEDLE needle"; } };
				await page.promise;
				yield { key: "remote", text: "needle", earlier: earlierKind };
			},
			async reveal(key) {
				revealStarted.resolve(key);
				await reveal.promise;
				if (key === "remote") earlierKind = undefined;
				return addRow(key, key === "remote" ? "needle" : "NEEDLE needle");
			},
			showEarlier: () => { loadedPages++; earlierKind = "next-page"; },
			prepareSearch: (query, row, filter) => prepare(row, query, filter),
			onClose: () => {},
			onNavigate: () => {},
		});
		document.body.append(find.el);
		const field = find.el.querySelector<VscodeTextfield>(".find-input")!;
		const status = find.el.querySelector<HTMLElement>(".find-status")!;
		const earlier = find.el.querySelector<HTMLElement>("[title='Render earlier messages so their matches can be shown']")!;
		const currentHit = () => root.querySelector("mark.current");
		const assertThat = (condition: unknown, message: string): void => { if (!condition) throw new Error(message); };
		const untilText = async (element: HTMLElement, text: string): Promise<void> => {
			if (element.textContent === text) return;
			const { promise, resolve } = Promise.withResolvers<void>();
			const observer = new MutationObserver(() => {
				if (element.textContent === text) { observer.disconnect(); resolve(); }
			});
			observer.observe(element, { subtree: true, childList: true, characterData: true });
			await promise;
		};
		field.value = "needle";
		find.open();
		assertThat(currentHit()?.parentElement === evidence && current.open, "Mounted opted-in evidence was not immediately highlighted and expanded");
		assertThat(!rawBody.textContent, "Find materialized raw evidence to look for a match");
		rawBody.textContent = "needle raw evidence";
		assertThat(!root.querySelector("[data-row-key=retained]"), "Searching mounted an offscreen row before selection");
		page.resolve();
		await untilText(status, "3/3");
		assertThat(projected && earlier.textContent === "Show earlier page", "Did not scan lazy text and the remote page");
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "F3", shiftKey: true, bubbles: true }));
		assertThat(await revealStarted.promise === "retained" && !root.querySelector("[data-row-key=retained]"), "Expected async reveal before highlighting the retained key");
		reveal.resolve();
		await untilText(status, "2/3");
		assertThat(!rawBody.querySelector("mark.find-hit"), "Find highlighted raw evidence after it was rendered");
		assertThat(currentHit()?.textContent === "needle" && currentHit()?.closest("[data-row-key=retained]"), "Previous match did not select the second hit in transcript order");
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
		await untilText(status, "1/3");
		assertThat(currentHit()?.textContent === "NEEDLE", "Shift+Enter did not navigate smart-case matches");
		earlier.click();
		await untilText(earlier, "Show earlier matches");
		assertThat(loadedPages === 1 && !root.querySelector("[data-row-key=remote]"), "Earlier-page action must load one page without revealing a farther match");
		earlier.click();
		await untilText(status, "1/4");
		assertThat(currentHit()?.closest("[data-row-key=remote]"), "Explicit earlier-match action did not select the newly loaded row");
		field.value = "stale";
		find.refresh();
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		assertThat(!find.isOpen && pendingSignal?.aborted, "Escape did not close Find and cancel in-flight iteration");
		pendingSource.resolve();
		await pendingFinished.promise;
		assertThat(!staleProjected && !root.querySelector("mark.find-hit"), "Cancelled search projected a late hit or left highlights");
		result.textContent = "PASS";
	} catch (error) {
		result.textContent = error instanceof Error ? error.message : String(error);
	}
}

test("Find navigates keyed rows, gates older pages, and cancels stale iteration", async t => {
	const chromium = process.env.CHROMIUM_BIN ?? (process.env.PATH ?? "").split(path.delimiter)
		.flatMap(dir => ["chromium", "chromium-browser", "google-chrome", "chrome.exe"].map(name => path.join(dir, name)))
		.find(file => fs.existsSync(file));
	assert.ok(chromium, "Chromium is required; set CHROMIUM_BIN to its executable");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-transcript-find-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	await build({
		stdin: {
			contents: [
				'import "./src/webview/controls";',
				'import { FindBar } from "./src/webview/components/transcript/find";',
				'import { prepareEvidenceSearch, updateEvidence } from "./src/webview/components/transcript/content-blocks";',
				`void (${verifyFind.toString()})(FindBar, prepareEvidenceSearch, updateEvidence);`,
			].join("\n"),
			resolveDir: process.cwd(),
		},
		outfile: path.join(dir, "find.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent",
	});
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, [
		"<!doctype html>",
		'<div id="transcript"></div><pre id="result">PENDING</pre>',
		"<script>window.acquireVsCodeApi = () => ({})</script>",
		'<script src="find.js"></script>',
		"",
	].join("\n"));
	const result = await readBrowserResult(chromium, pathToFileURL(file).href, path.join(dir, "profile"), "#result", { timeout: 20_000 });
	assert.equal(result, "PASS", result);
});
