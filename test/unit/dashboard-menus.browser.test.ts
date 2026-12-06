// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=dashboard-menus.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { dayKey, summarize } from "../../src/ext/transcripts";
import { dashboardHtml, dashboardUpdate, type DashboardSnapshot, type DashboardUpdate } from "../../src/ext/views/dashboard-page";
import { type BrowserStep, driveBrowser, readBrowserResult } from "../browser-result";

async function verifyDashboard(): Promise<void> {
	const result = document.querySelector<HTMLElement>("#test-result")!;
	const messages = Reflect.get(window, "testMessages") as Array<Record<string, unknown>>;
	const persisted = Reflect.get(window, "testPersisted") as unknown[];
	const updates = Reflect.get(window, "testUpdates") as Record<string, DashboardUpdate>;
	const expectedDay = Reflect.get(window, "testDay") as string;
	messages.length = 0;
	function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
	function element<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
		const control = root.querySelector<T>(selector);
		check(control, `Missing ${selector}`);
		return control;
	}
	function click(selector: string, root: ParentNode = document): void { element(selector, root).click(); }
	function step(name: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		document.addEventListener("test-browser-step", () => resolve(), { once: true });
		document.documentElement.dataset.browserStep = name;
		return promise;
	}
	function update(name: string): void {
		window.dispatchEvent(new MessageEvent("message", { data: updates[name], source: window.parent }));
	}
	function assertOrder(table: string, col: number, paths: readonly string[], dir: "ascending" | "descending"): void {
		const rows = [...document.querySelectorAll<HTMLTableRowElement>(`${table} tbody tr`)];
		check(JSON.stringify(rows.map(row => row.cells[col].title)) === JSON.stringify(paths), `Unexpected ${dir} order in ${table}`);
		const headers = [...document.querySelectorAll<HTMLTableCellElement>(`${table} th[aria-sort]`)];
		check(headers.length === 1 && headers[0].cellIndex === col && headers[0].getAttribute("aria-sort") === dir, `Incorrect announcement for ${table} column ${col}`);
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

	const ascending = ["/b/Alpha", "/z/Alpha", "/a/Zebra"];
	const descending = [...ascending].reverse();
	await run("Project columns sort by the displayed name and break ties with the full path", async () => {
		const project = element<HTMLButtonElement>("#projects th:first-child button");
		project.focus();
		await step("Enter");
		assertOrder("#projects", 0, ascending, "ascending");
		await step("Space");
		assertOrder("#projects", 0, descending, "descending");
		const cost = element<HTMLButtonElement>("#projects th:last-child button");
		cost.focus();
		await step("Enter");
		check(cost.closest("th")?.getAttribute("aria-sort") === "descending" && !project.closest("th")?.hasAttribute("aria-sort"), "Changing columns kept the previous sort announcement");
		await step("Space");
		const costs = [...document.querySelectorAll("#projects tbody td:last-child")].map(cell => cell.textContent);
		check(JSON.stringify(costs) === JSON.stringify(["$1.75", "$2.00", "$3.00"]) && cost.closest("th")?.getAttribute("aria-sort") === "ascending", "Space did not reverse the numeric sort");
		project.click();
		assertOrder("#projects", 0, ascending, "ascending");
		const sessionProject = element<HTMLButtonElement>("#sessions th:nth-child(3) button");
		sessionProject.click();
		assertOrder("#sessions", 2, ascending, "ascending");
		sessionProject.click();
		assertOrder("#sessions", 2, descending, "descending");
		const saved = persisted.at(-1) as { sort: Record<string, { col: number; dir: string }> };
		check(saved.sort["0"].col === 0 && saved.sort["0"].dir === "asc" && saved.sort["2"].col === 2 && saved.sort["2"].dir === "desc", "Persisted sorts did not match the two tables");
	});

	await run("action names distinguish sessions and dispatch the original session keys", () => {
		const rows = [...document.querySelectorAll<HTMLTableRowElement>("#sessions tbody tr")];
		check(rows.length === 3, "Expected managed, stopped, and terminal session rows");
		const managed = rows.find(row => row.textContent?.includes("Runbook <draft>"))!;
		const stopped = rows.find(row => row.textContent?.includes('Release "notes"'))!;
		const terminal = rows.find(row => row.textContent?.includes("Terminal <session>"))!;
		check(!managed.querySelector('[data-act="resume"]'), "Running session offered Resume");
		check(!terminal.querySelector('[data-act="open"]'), "Terminal transcript unexpectedly offered managed-session Open");
		for (const [row, action, label, key] of [
			[managed, "Open", "Open Runbook <draft>", "alpha"],
			[stopped, "Open", 'Open Release "notes"', "beta"],
			[stopped, "Resume", 'Resume Release "notes"', "beta"],
			[terminal, "Resume", "Resume Terminal <session>", "terminal-1"],
		] as const) {
			const type = action.toLowerCase();
			const button = element<HTMLButtonElement>(`.actions button[data-act="${type}"]`, row);
			check(button.textContent === action && button.getAttribute("aria-label") === label, `${key} ${action} has the wrong label`);
			button.click();
			check(JSON.stringify(messages.pop()) === JSON.stringify({ type, key }), `${label} lost its original key`);
		}
	});

	await run("one disclosure exposes the chart's prior-day costs, tokens, and calls", async () => {
		const daily = element<HTMLDetailsElement>("#daily-usage");
		const summary = element("summary", daily);
		check(!daily.hasAttribute("open") && summary.textContent === "Daily usage values", "Expected one collapsed daily usage disclosure");
		check(document.querySelectorAll("details").length === 1 && !document.querySelector(".chart [tabindex]"), "Daily values require focusing individual bars");
		summary.focus();
		await step("Enter");
		check(daily.open, "Enter did not open the daily disclosure");
		const headers = [...daily.querySelectorAll("thead th[scope=col]")].map(header => header.textContent);
		check(JSON.stringify(headers) === JSON.stringify(["Date", "Cost", "Tokens", "Calls"]), "Daily table does not identify all metrics");
		const rows = [...daily.querySelectorAll<HTMLTableRowElement>("tbody tr")];
		const prior = rows.find(row => row.querySelector("th[scope=row]")?.textContent === expectedDay);
		check(rows.length === 30 && prior && JSON.stringify([...prior.cells].map(cell => cell.textContent)) === JSON.stringify([expectedDay, "$0.75", (12_345).toLocaleString(), "1"]), "The daily table omitted the prior day's values or a zero-usage day");
	});

	await run("a changed snapshot preserves the focused Resume action and restored sort directions", async () => {
		const selector = '#sessions button[data-act="resume"][data-key="beta"]';
		const resume = element(selector);
		resume.focus();
		update("same");
		check(document.activeElement === resume && resume.isConnected, "An unchanged snapshot replaced the focused control");
		update("changed");
		check(element("#sessions .badge.starting").textContent === "starting", "The other session's status did not change");
		check(document.activeElement === element(selector), "A changing session lost the focus on another row's Resume");
		check(element<HTMLDetailsElement>("#daily-usage").open, "Refresh collapsed the daily usage disclosure");
		assertOrder("#projects", 0, ascending, "ascending");
		assertOrder("#sessions", 2, descending, "descending");
		await step("Enter");
		check(JSON.stringify(messages.splice(0)) === JSON.stringify([{ type: "resume", key: "beta" }]), "Enter did not resume the originally focused session exactly once");
		const refresh = element("#refresh");
		refresh.focus();
		update("same");
		check(document.activeElement === refresh, "A session update stole focus from the toolbar");
	});

	await run("removing the focused row leaves no other session action armed", async () => {
		const selector = '#sessions button[data-act="resume"][data-key="beta"]';
		element(selector).focus();
		update("removed");
		try {
			check(!document.querySelector(selector) && document.activeElement === element('[role="region"][aria-label="Sessions"]'), "Removing the focused row did not leave focus on its table");
			await step("Enter");
			check(!messages.length, "Enter activated another session after the focused row disappeared");
		} finally {
			update("same");
		}
	});

	await run("320px layout keeps keyboard scrolling inside labeled tables", async () => {
		await step("Narrow");
		check(window.innerWidth === 320, "Expected the narrow viewport");
		for (const label of ["Projects", "Models", "Sessions", "Daily usage"]) {
			const region = element(`[role="region"][aria-label="${label}"]`);
			check(region.tabIndex === 0 && region.querySelector("table"), `${label} has no labeled keyboard-focusable scroller`);
		}
		const toolbar = element(".toolbar");
		const left = toolbar.getBoundingClientRect().left;
		const scroller = element('[role="region"][aria-label="Sessions"]');
		element("#sessions th:nth-child(3) button").focus();
		await step("Enter");
		assertOrder("#sessions", 2, ascending, "ascending");
		const row = element('#sessions button.title[data-key="beta"]').closest("tr")!;
		element("button.title", row).focus();
		await step("Tab");
		check(document.activeElement === element('.actions button[data-act="open"]', row), "Tab did not reach Open in the last column");
		await step("Tab");
		check(document.activeElement === element('.actions button[data-act="resume"]', row) && scroller.scrollLeft > 0, "Tab did not reach Resume within the table scroller");
		const width = scroller.scrollWidth;
		update("widened");
		const updatedScroller = element('[role="region"][aria-label="Sessions"]');
		const focusedResume = element('#sessions button[data-act="resume"][data-key="beta"]');
		const bounds = focusedResume.getBoundingClientRect();
		const visible = updatedScroller.getBoundingClientRect();
		check(updatedScroller.scrollWidth > width && document.activeElement === focusedResume && bounds.left >= visible.left - 1 && bounds.right <= visible.right + 1, "A changed table width hid or displaced the focused Resume action");
		await step("Enter");
		check(JSON.stringify(messages.splice(0)) === JSON.stringify([{ type: "resume", key: "beta" }]), "The narrow layout did not activate the correct Resume action");
		check(document.documentElement.scrollWidth === document.documentElement.clientWidth && window.scrollX === 0 && toolbar.getBoundingClientRect().left === left, "Narrow table navigation panned the document or toolbar");
	});

	await run("incomplete reads distinguish partial totals, unavailable usage, and readable emptiness", () => {
		const content = element("main");
		update("partial");
		check(content.textContent?.includes("Partial usage totals") && content.textContent.includes("$6.75"), "Partial reads did not retain and qualify totals");
		update("unavailable");
		check(content.textContent?.includes("Usage is unavailable") && !content.querySelector(".cards") && !content.textContent.includes("No usage recorded"), "Unreadable-only usage was presented as empty or had totals");
		update("error");
		check(content.textContent?.includes("Could not read omp transcripts: <failed read>") && !content.querySelector("failed"), "A refresh failure lost or interpreted its diagnostic");
		update("pilotEmpty");
		check(content.textContent?.includes("Tick “Include terminal sessions”") && !content.textContent.includes("unavailable"), "Readable Pilot-only empty data did not explain how to broaden usage");
		update("allEmpty");
		check(content.textContent?.includes("No omp transcripts with usage were found.") && element<HTMLInputElement>("#all").checked, "Readable all-sessions empty data did not report no usage");
		check(document.querySelector("#all") && document.querySelector("#refresh") && document.querySelector("#search"), "Empty dashboard removed its controls");
	});

	await run("Working and Starting badge text meets 4.5:1 contrast in stock VS Code themes", () => {
		// Dark Modern's overrides and the workbench's high-contrast badge and chart defaults.
		const themes = [
			["Dark Modern", "#F8F8F8", "#616161", "#59A4F9"],
			["Dark High Contrast", "#FFFFFF", "#000000", "#59A4F9"],
			["Light High Contrast", "#FFFFFF", "#0F4A85", "#0063D3"],
		];
		function luminance(color: string): number {
			const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
			check(rgb, `Expected an opaque computed sRGB color, got ${color}`);
			function linear(channel: string): number {
				const srgb = Number(channel) / 255;
				return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
			}
			return 0.2126 * linear(rgb[1]) + 0.7152 * linear(rgb[2]) + 0.0722 * linear(rgb[3]);
		}
		update("badgeStatuses");
		for (const [theme, foreground, background, blue] of themes) {
			document.body.style.setProperty("--vscode-badge-foreground", foreground);
			document.body.style.setProperty("--vscode-badge-background", background);
			document.body.style.setProperty("--vscode-charts-blue", blue);
			for (const status of ["working", "starting"]) {
				const badge = element(`#sessions span.badge.${status}`);
				const style = getComputedStyle(badge);
				const fg = luminance(style.color);
				const bg = luminance(style.backgroundColor);
				const contrast = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
				check(contrast >= 4.5, `${theme}: ${status} badge text has ${contrast.toFixed(2)}:1 contrast`);
			}
		}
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
	const now = new Date(2026, 1, 18, 12).getTime();
	const yesterday = new Date(2026, 1, 17, 12).getTime();
	const sources = [
		{ key: "alpha", title: "Runbook <draft>", cwd: "/z/Alpha", project: "/z/Alpha", file: "/tmp/alpha", meta: { status: "working" }, records: [{ ts: now, model: "test/model", cost: 1, tokens: 100 }, { ts: yesterday, model: "test/model", cost: 0.75, tokens: 12_345 }] },
		{ key: "beta", title: 'Release "notes"', cwd: "/a/Zebra", project: "/a/Zebra", file: "/tmp/beta", meta: { status: "stopped" }, records: [{ ts: now, model: "test/model", cost: 3, tokens: 200 }] },
		{ key: "terminal-1", title: "Terminal <session>", cwd: "/b/Alpha", project: "/b/Alpha", file: "/tmp/terminal", records: [{ ts: now, model: "test/model", cost: 2, tokens: 150 }] },
	] as const;
	const webview = { cspSource: "" };
	const snapshot: DashboardSnapshot = { at: now, includeAll: false, completeness: "complete", summary: summarize(sources, now) };
	const page = dashboardHtml(webview as never, snapshot);
	const unavailable: DashboardSnapshot = { ...snapshot, completeness: "unavailable", summary: summarize([], now) };
	const updates = {
		same: dashboardUpdate({ ...snapshot, at: now + 60_000 }),
		changed: dashboardUpdate({ ...snapshot, summary: summarize([{ ...sources[0], meta: { status: "starting" as const } }, sources[1], sources[2]], now) }),
		badgeStatuses: dashboardUpdate({ ...snapshot, summary: summarize([sources[0], { ...sources[0], key: "startup", title: "Starting session", meta: { status: "starting" as const }, records: [] }], now) }),
		removed: dashboardUpdate({ ...snapshot, summary: summarize([sources[0], sources[2]], now) }),
		widened: dashboardUpdate({ ...snapshot, summary: summarize([{ ...sources[0], title: "LongTitle".repeat(30) }, sources[1], sources[2]], now) }),
		partial: dashboardUpdate({ ...snapshot, completeness: "partial" }),
		unavailable: dashboardUpdate(unavailable),
		error: dashboardUpdate({ ...unavailable, error: "<failed read>" }),
		pilotEmpty: dashboardUpdate({ ...snapshot, summary: summarize([{ ...sources[0], records: [] }], now) }),
		allEmpty: dashboardUpdate({ ...snapshot, includeAll: true, summary: summarize([], now) }),
	};
	const nonce = /<script nonce="([^"]+)">/.exec(page)?.[1];
	assert.ok(nonce, "Dashboard script did not have its CSP nonce");
	const setup = [
		"<body>",
		`<script nonce="${nonce}">`,
		"window.testMessages=[]; window.testPersisted=[];",
		`window.testUpdates=${JSON.stringify(updates).replace(/</g, "\\u003c")}; window.testDay=${JSON.stringify(dayKey(yesterday))};`,
		"window.acquireVsCodeApi=()=>({postMessage(message){window.testMessages.push(message)},getState(){},setState(state){window.testPersisted.push(structuredClone(state))}});",
		"</script>",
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
	const steps: BrowserStep[] = [
		["Enter", "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" }],
		["Space", "Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " ", unmodifiedText: " " }],
		["Tab", "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }],
		["Narrow", "Emulation.setDeviceMetricsOverride", { width: 320, height: 720, deviceScaleFactor: 1, mobile: false }],
	];
	const url = pathToFileURL(file).href;
	const profile = path.join(dir, "profile");
	const controller = new AbortController();
	const browserResult = readBrowserResult(chromium, url, profile, "#test-result", { args: ["--allow-file-access-from-files"] });
	const driving = driveBrowser(url, profile, steps, controller.signal).catch(error => { if (!controller.signal.aborted) throw error; });
	const [encoded] = await Promise.all([browserResult.finally(() => controller.abort()), driving]);
	const results = JSON.parse(encoded) as Array<{ name: string; error?: string }>;
	assert.ok(results.length > 0, "Browser returned no Dashboard scenarios");
	for (const result of results) await t.test(result.name, () => assert.equal(result.error, undefined, result.error));
});

