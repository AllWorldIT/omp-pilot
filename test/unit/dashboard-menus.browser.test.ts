// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=dashboard-menus.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { summarize } from "../../src/ext/transcripts";
import { dashboardHtml } from "../../src/ext/views/dashboard-page";
import { readBrowserResult } from "../browser-result";

async function verifyDashboard(): Promise<void> {
	const result = document.querySelector<HTMLElement>("#test-result")!;
	const messages = Reflect.get(window, "testMessages") as Array<Record<string, unknown>>;
	const persisted = Reflect.get(window, "testPersisted") as unknown[];
	function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
	function click(selector: string, root: ParentNode = document): void {
		const control = root.querySelector<HTMLElement>(selector);
		check(control, `Missing ${selector}`);
		control.click();
	}
	const cases: Array<{ name: string; error?: string }> = [];
	async function run(name: string, action: () => void | Promise<void>): Promise<void> {
		try { await action(); cases.push({ name }); }
		catch (error) { cases.push({ name, error: error instanceof Error ? error.stack : String(error) }); }
	}

	await run("dashboard controls post refresh, history search and terminal-session preference", () => {
		click("#refresh");
		click("#search");
		const includeAll = document.querySelector<HTMLInputElement>("#all")!;
		includeAll.click();
		check(includeAll.checked, "Include terminal sessions checkbox did not toggle");
		check(JSON.stringify(messages.splice(0)) === JSON.stringify([
			{ type: "refresh" }, { type: "search" }, { type: "includeAll", value: true },
		]), "Dashboard posted the wrong action or preference value");
		includeAll.click();
		check(JSON.stringify(messages.splice(0)) === JSON.stringify([{ type: "includeAll", value: false }]), "Unchecking terminal sessions did not post false");
	});

	await run("sortable dashboard tables support click and keyboard sorting and persist the order", () => {
		const projectRows = () => [...document.querySelectorAll<HTMLTableRowElement>(".grid section:first-child tbody tr")];
		const names = () => projectRows().map(row => row.cells[0].textContent);
		check(JSON.stringify(names()) === JSON.stringify(["Beta", "Alpha"]), "Fixture did not start in usage order");
		const project = document.querySelector<HTMLElement>(".grid section:first-child th[data-type='str']")!;
		project.click();
		check(JSON.stringify(names()) === JSON.stringify(["Alpha", "Beta"]) && project.getAttribute("data-dir") === "asc", "Project click did not sort ascending");
		project.click();
		check(JSON.stringify(names()) === JSON.stringify(["Beta", "Alpha"]) && project.getAttribute("data-dir") === "desc", "Second click did not reverse project order");
		const cost = document.querySelector<HTMLElement>(".grid section:first-child th:last-child")!;
		cost.focus();
		cost.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
		check(JSON.stringify(names()) === JSON.stringify(["Beta", "Alpha"]) && cost.getAttribute("data-dir") === "desc", "Keyboard sort did not order project cost descending");
		cost.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: " " }));
		check(JSON.stringify(names()) === JSON.stringify(["Alpha", "Beta"]) && cost.getAttribute("data-dir") === "asc", "Space did not reverse the cost order");
		const saved = persisted.at(-1) as { sort: Record<string, { col: number; dir: string }> };
		check(saved.sort["0"].col === 4 && saved.sort["0"].dir === "asc", "Persisted sort state did not match the project table");
	});

	await run("session actions use their rendered key, and terminal transcripts cannot be opened as sessions", () => {
		const rows = [...document.querySelectorAll<HTMLTableRowElement>("#sessions tbody tr")];
		check(rows.length === 3, "Expected managed, stopped, and terminal session rows");
		const managed = rows.find(row => row.textContent?.includes("Runbook <draft>"))!;
		const stopped = rows.find(row => row.textContent?.includes("Release notes"))!;
		check(!managed.querySelector('[data-act="resume"]'), "Running session offered Resume");
		managed.querySelector<HTMLButtonElement>('[data-act="open"]')!.click();
		check(JSON.stringify(messages.pop()) === JSON.stringify({ type: "open", key: "alpha" }), "Managed session open lost its session key");
		stopped.querySelector<HTMLButtonElement>('[data-act="resume"]')!.click();
		check(JSON.stringify(messages.pop()) === JSON.stringify({ type: "resume", key: "beta" }), "Stopped session resume lost its session key");
		const terminal = rows.find(row => row.textContent?.includes("Terminal <session>"))!;
		check(!terminal.querySelector('[data-act="open"]'), "Terminal transcript unexpectedly offered managed-session Open");
		terminal.querySelector<HTMLButtonElement>('[data-act="resume"]')!.click();
		check(JSON.stringify(messages.pop()) === JSON.stringify({ type: "resume", key: "terminal-1" }), "Terminal resume lost its transcript key");
	});

	await run("zero-usage dashboard keeps controls and scope-specific empty guidance", () => {
		const pilot = document.querySelector<HTMLTemplateElement>("#empty-page")!.content;
		check(pilot.querySelector("#all") && pilot.querySelector("#refresh") && pilot.querySelector("#search"), "Empty dashboard removed its controls");
		check(pilot.textContent?.includes("Tick “Include terminal sessions”"), "Pilot-only empty state did not explain how to broaden usage");
		const all = document.querySelector<HTMLTemplateElement>("#all-empty-page")!.content;
		check(all.textContent?.includes("No omp transcripts with usage were found."), "All-sessions empty state did not report missing transcripts");
	});
	result.textContent = JSON.stringify(cases);
}

await test("Usage Dashboard interactions", async t => {
	const chromium = process.env.CHROMIUM_BIN ?? (process.env.PATH ?? "").split(path.delimiter)
		.flatMap(dir => ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome.exe"].map(name => path.join(dir, name)))
		.find(file => fs.existsSync(file));
	assert.ok(chromium, "Chromium is required; set CHROMIUM_BIN to its executable");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dashboard-menus-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const now = Date.now();
	const sources = [
		{ key: "alpha", title: "Runbook <draft>", cwd: "/work/Alpha", project: "Alpha", file: "/tmp/alpha", meta: { status: "idle" }, records: [{ ts: now, model: "test/model", cost: 1, tokens: 100 }] },
		{ key: "beta", title: "Release notes", cwd: "/work/Beta", project: "Beta", file: "/tmp/beta", meta: { status: "stopped" }, records: [{ ts: now, model: "test/model", cost: 3, tokens: 200 }] },
		{ key: "terminal-1", title: "Terminal <session>", cwd: "/work/Beta", project: "Beta", file: "/tmp/terminal", records: [{ ts: now, model: "test/model", cost: 2, tokens: 150 }] },
	] as const;
	const webview = { cspSource: "" };
	const page = dashboardHtml(webview as never, { at: now, includeAll: false, summary: summarize(sources, now, 3) });
	const pilotEmpty = dashboardHtml(webview as never, { at: now, includeAll: false, summary: summarize([], now, 3) });
	const allEmpty = dashboardHtml(webview as never, { at: now, includeAll: true, summary: summarize([], now, 3) });
	const nonce = /<script nonce="([^"]+)">/.exec(page)?.[1];
	assert.ok(nonce, "Dashboard script did not have its CSP nonce");
	const setup = [
		"<body>",
		`<script nonce="${nonce}">`,
		"window.testMessages=[]; window.testPersisted=[];",
		"window.acquireVsCodeApi=()=>({postMessage(message){window.testMessages.push(message)},getState(){},setState(state){window.testPersisted.push(structuredClone(state))}});",
		"</script>",
		`<template id="empty-page">${pilotEmpty}</template>`,
		`<template id="all-empty-page">${allEmpty}</template>`,
		'<pre id="test-result">PENDING</pre>',
	].join("\n");
	const html = page.replace("</script></body>", [
		`(${verifyDashboard.toString()})().catch(error => {`,
		'document.getElementById("test-result").textContent = JSON.stringify([{name:"dashboard test harness", error:String(error.stack ?? error)}]);',
		"});",
		"</script></body>",
	].join("\n")).replace("<body>", () => setup);
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, html);
	const encoded = await readBrowserResult(chromium, pathToFileURL(file).href, path.join(dir, "profile"), "#test-result", { args: ["--allow-file-access-from-files"] });
	const results = JSON.parse(encoded) as Array<{ name: string; error?: string }>;
	assert.ok(results.length > 0, "Browser returned no Dashboard scenarios");
	for (const result of results) await t.test(result.name, () => assert.equal(result.error, undefined, result.error));
});

