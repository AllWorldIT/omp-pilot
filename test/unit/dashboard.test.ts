// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Transcript usage parsing/aggregation (dashboard, today's spend) and the history-search matcher.
import assert from "node:assert/strict";
import type * as Esbuild from "esbuild";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import type { OmpApi } from "../../src/ext/api";
import type * as Dashboard from "../../src/ext/dashboard";
import type { DashboardUpdate } from "../../src/ext/views/dashboard-page";
import { type UsageRecord, parseUsageLine } from "../../src/shared/cost";
import type { SessionMeta } from "../../src/shared/protocol";
import { type TranscriptFile, TranscriptCache, listSubagentTranscripts, parseHead, scanLines } from "../../src/shared/transcript-files";
import { type MessageText, buildSnippet, dayKey, formatCost, formatTokens, matchTerms, parseQuery, parseTextLine, searchMessages, startOfDay, summarize } from "../../src/ext/transcripts";
import { EventEmitter, MarkdownString, ThemeIcon } from "./vscode-fixture";

// Day bucketing must follow local time; pin a zone with DST and a non-zero UTC offset.
process.env.TZ = "America/New_York";

const assistant = (ts: number, model: string, cost: number, tokens: number, provider = "anthropic") =>
	JSON.stringify({
		type: "message",
		id: "a1",
		timestamp: new Date(ts).toISOString(),
		message: { role: "assistant", content: [{ type: "text", text: "hi" }], provider, model, usage: { input: 1, output: 2, totalTokens: tokens, cost: { input: 0, output: 0, total: cost } }, timestamp: ts },
	});

test("parseUsageLine: assistant message with usage", () => {
	const r = parseUsageLine(assistant(1_793_988_454_199, "claude-opus-5-5", 0.0070172, 12837));
	assert.deepEqual(r, { ts: 1_793_988_454_199, model: "anthropic/claude-opus-5-5", cost: 0.0070172, tokens: 12837 });
});

test("parseUsageLine: model_usage side call uses the ISO entry timestamp", () => {
	const line = JSON.stringify({
		type: "model_usage",
		timestamp: "2026-11-06T20:08:24.800Z",
		purpose: "job-widget",
		provider: "anthropic",
		model: "claude-haiku-5-5",
		usage: { input: 3278, output: 103, cacheRead: 0, cacheWrite: 3551, totalTokens: 6932, cost: { total: 0.0010895 } },
	});
	assert.deepEqual(parseUsageLine(line), { ts: Date.parse("2026-11-06T20:08:24.800Z"), model: "anthropic/claude-haiku-5-5", cost: 0.0010895, tokens: 6932 });
});

test("parseUsageLine: ignores malformed lines, other roles, missing or empty usage", () => {
	assert.equal(parseUsageLine(""), undefined);
	assert.equal(parseUsageLine('{"type":"message","usage":'), undefined);
	assert.equal(parseUsageLine("[1,2,3]"), undefined);
	assert.equal(parseUsageLine('"usage"'), undefined);
	assert.equal(parseUsageLine(JSON.stringify({ type: "message", message: { role: "assistant", model: "m", timestamp: 1 } })), undefined);
	assert.equal(parseUsageLine(JSON.stringify({ type: "message", message: { role: "toolResult", usage: { totalTokens: 5, cost: { total: 1 } }, timestamp: 1 } })), undefined);
	assert.equal(parseUsageLine(JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: 0, cost: { total: 0 } }, timestamp: 1 } })), undefined);
	assert.equal(parseUsageLine(JSON.stringify({ type: "message", message: { role: "assistant", usage: "lots", timestamp: 1 } })), undefined);
	// No timestamp anywhere: cannot be bucketed.
	assert.equal(parseUsageLine(JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: 5 } } })), undefined);
});

test("parseUsageLine: tolerates missing cost, missing totalTokens, odd model fields", () => {
	const noCost = parseUsageLine(JSON.stringify({ type: "message", message: { role: "assistant", provider: "vllm", model: "qwen", usage: { totalTokens: 7990 }, timestamp: 5 } }));
	assert.deepEqual(noCost, { ts: 5, model: "vllm/qwen", cost: 0, tokens: 7990 });
	const summed = parseUsageLine(JSON.stringify({ type: "message", message: { role: "assistant", model: "openai/gpt", provider: "openai", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: "x" } }, timestamp: 5 } }));
	assert.deepEqual(summed, { ts: 5, model: "openai/gpt", cost: 0, tokens: 10 });
	const noModel = parseUsageLine(JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: 1, cost: { total: 0.5 } }, timestamp: 5 } }));
	assert.equal(noModel?.model, "unknown");
});

test("dayKey/startOfDay: local calendar days, across DST", () => {
	// 03:30 UTC on Mar 1 is still Feb 28 in New York.
	assert.equal(dayKey(Date.parse("2026-03-01T03:30:00Z")), "2026-02-28");
	assert.equal(dayKey(Date.parse("2026-03-01T05:30:00Z")), "2026-03-01");
	// DST starts 2026-03-08 in the US: the day before has 24h, the day of has 23h.
	const afterDst = Date.parse("2026-03-09T15:00:00Z");
	assert.equal(dayKey(startOfDay(afterDst, 1)), "2026-03-08");
	assert.equal(dayKey(startOfDay(afterDst, 2)), "2026-03-07");
	assert.equal(new Date(startOfDay(afterDst, 2)).getHours(), 0);
});

test("summarize: periods, per-day chart, per model/project/session", () => {
	const now = Date.parse("2026-11-06T18:00:00Z"); // 13:00 in New York
	const h = 3600_000;
	const rec = (ts: number, model: string, cost: number, tokens: number): UsageRecord => ({ ts, model, cost, tokens });
	const a = {
		name: "a",
		project: "/p1",
		records: [
			rec(now - h, "anthropic/opus", 1, 100),
			rec(Date.parse("2026-11-06T04:30:00Z"), "anthropic/haiku", 0.5, 50), // Nov 5, 23:30 local: yesterday
			rec(now - 10 * 24 * h, "anthropic/opus", 2, 200),
		],
	};
	const b = { name: "b", project: "/p2", records: [rec(now - 2 * h, "openai/gpt", 0.25, 1000), rec(now - 40 * 24 * h, "openai/gpt", 4, 4000)] };
	const c = { name: "c", project: "/p1", records: [] };
	const s = summarize([a, b, c], now, 7);
	assert.deepEqual(s.periods.today, { cost: 1.25, tokens: 1100, turns: 2 });
	assert.deepEqual(s.periods.week, { cost: 1.75, tokens: 1150, turns: 3 });
	assert.deepEqual(s.periods.month, { cost: 3.75, tokens: 1350, turns: 4 });
	assert.deepEqual(s.periods.all, { cost: 7.75, tokens: 5350, turns: 5 });
	assert.equal(s.days.length, 7);
	assert.equal(s.days[6].day, "2026-11-06");
	assert.equal(s.days[0].day, "2026-10-31");
	assert.deepEqual({ ...s.days[6] }, { day: "2026-11-06", cost: 1.25, tokens: 1100, turns: 2 });
	assert.equal(s.days[5].cost, 0.5);
	assert.equal(s.days.reduce((n, d) => n + d.turns, 0), 3);
	assert.deepEqual(
		s.models.map(m => [m.model, m.cost, m.turns]),
		[
			["openai/gpt", 4.25, 2],
			["anthropic/opus", 3, 2],
			["anthropic/haiku", 0.5, 1],
		],
	);
	assert.deepEqual(
		s.projects.map(p => [p.project, p.cost, p.sessions]),
		[
			["/p2", 4.25, 1],
			["/p1", 3.5, 2],
		],
	);
	assert.deepEqual(
		s.sessions.map(x => [x.source.name, x.total.cost, x.today.cost, x.models]),
		[
			["a", 3.5, 1, ["anthropic/haiku", "anthropic/opus"]],
			["b", 4.25, 0.25, ["openai/gpt"]],
			["c", 0, 0, []],
		],
	);
	assert.equal(s.sessions[2].last, 0);
});

test("summarize: no data", () => {
	const s = summarize([], Date.now());
	assert.deepEqual(s.periods.all, { cost: 0, tokens: 0, turns: 0 });
	assert.equal(s.days.length, 30);
	assert.deepEqual(s.models, []);
	assert.deepEqual(s.sessions, []);
});

test("format helpers", () => {
	assert.equal(formatCost(0), "$0.00");
	assert.equal(formatCost(0.004), "<$0.01");
	assert.equal(formatCost(12.345), "$12.35");
	assert.equal(formatTokens(950), "950");
	assert.equal(formatTokens(1234), "1.2k");
	assert.equal(formatTokens(123_456), "123k");
	assert.equal(formatTokens(4_500_000), "4.5M");
	assert.equal(formatTokens(2_100_000_000), "2.1B");
});

test("parseHead: title record and session header", () => {
	const text = [
		JSON.stringify({ type: "title", v: 1, title: "Fix the bug", pad: "    " }),
		JSON.stringify({ type: "session", version: 3, id: "abc", cwd: "/w", parentSession: "/x.jsonl" }),
		'{"type":"message", "torn',
	].join("\n");
	assert.deepEqual(parseHead(text), { title: "Fix the bug", cwd: "/w", id: "abc", parentSession: "/x.jsonl" });
	assert.deepEqual(parseHead(JSON.stringify({ type: "session", id: "i", cwd: "/c", title: "From header" })), { title: "From header", cwd: "/c", id: "i", parentSession: "" });
	assert.deepEqual(parseHead("garbage"), { title: "", cwd: "", id: "", parentSession: "" });
});

test("parseTextLine: user/assistant text only", () => {
	const user = JSON.stringify({ type: "message", timestamp: "2026-11-06T18:07:34.189Z", message: { role: "user", content: [{ type: "text", text: "summarize\n\n  the   status" }], timestamp: 1793988454132 } });
	assert.deepEqual(parseTextLine(user), { role: "user", ts: 1793988454132, text: "summarize the status" });
	const str = JSON.stringify({ type: "message", timestamp: "2026-11-06T18:07:34.189Z", message: { role: "user", content: "plain string" } });
	assert.deepEqual(parseTextLine(str), { role: "user", ts: Date.parse("2026-11-06T18:07:34.189Z"), text: "plain string" });
	const asst = JSON.stringify({
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "secret plan" },
				{ type: "toolCall", name: "bash" },
				{ type: "text", text: "Done." },
			],
			timestamp: 9,
		},
	});
	assert.deepEqual(parseTextLine(asst), { role: "assistant", ts: 9, text: "Done." });
	assert.equal(parseTextLine(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall" }], timestamp: 9 } })), undefined);
	assert.equal(parseTextLine(JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: '"role":"user"' }] } })), undefined);
	assert.equal(parseTextLine('{"type":"message","message":{"role":"user","content":[{"type":"te'), undefined);
});

test("parseQuery: lowercased terms, quoted phrases, dedupe", () => {
	assert.deepEqual(parseQuery('  Foo bar "Exact  Phrase" foo ""'), ["foo", "bar", "exact phrase"]);
	assert.deepEqual(parseQuery("   "), []);
});

test("matchTerms: all terms required, case-insensitive, earliest position", () => {
	assert.deepEqual(matchTerms("The Quick brown fox", ["fox", "quick"]), { index: 4, length: 5 });
	assert.equal(matchTerms("The quick brown fox", ["fox", "cat"]), undefined);
	assert.equal(matchTerms("anything", []), undefined);
});

test("buildSnippet: short text whole, long text windowed with ellipses at word boundaries", () => {
	assert.equal(buildSnippet("  short\ntext ", 0, 5), "short text");
	const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
	const at = words.indexOf("word30");
	const snip = buildSnippet(words, at, 6, 60);
	assert.ok(snip.startsWith("…") && snip.endsWith("…"), snip);
	assert.ok(snip.includes("word30"), snip);
	assert.ok(snip.length <= 62, snip);
	assert.match(snip, /^…word\d+ .* word\d+…$/);
	const startSnip = buildSnippet(words, 0, 5, 40);
	assert.ok(startSnip.startsWith("word0 ") && startSnip.endsWith("…"), startSnip);
	const endSnip = buildSnippet(words, words.length - 6, 6, 40);
	assert.ok(endSnip.startsWith("…") && endSnip.endsWith("word59"), endSnip);
	// Out-of-range index is clamped instead of throwing.
	assert.ok(buildSnippet(words, 10_000, 3, 40).endsWith("word59"));
});

test("searchMessages: newest match gives the snippet, counts all matches", () => {
	const msgs: MessageText[] = [
		{ role: "user", ts: 1, text: "please fix the login bug" },
		{ role: "assistant", ts: 2, text: "Fixed the LOGIN bug in auth.ts" },
		{ role: "user", ts: 3, text: "thanks" },
	];
	const hit = searchMessages(msgs, parseQuery("login bug"));
	assert.equal(hit?.count, 2);
	assert.equal(hit?.message.ts, 2);
	assert.equal(hit?.snippet, "Fixed the LOGIN bug in auth.ts");
	assert.equal(searchMessages(msgs, parseQuery("logout")), undefined);
});

test("scanLines + TranscriptCache: incremental tail parsing, torn lines, rewrites, subagents", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dash-"));
	try {
		const file = path.join(dir, "s.jsonl");
		const header = `${JSON.stringify({ type: "title", v: 1, title: "T", pad: "      " })}\n${JSON.stringify({ type: "session", id: "x", cwd: "/w" })}\n`;
		fs.writeFileSync(file, `${header}${assistant(1000, "m", 1, 10)}\nnot json\n${assistant(2000, "m", 2, 20).slice(0, 30)}`);
		const lines: string[] = [];
		const end = await scanLines(file, 0, l => lines.push(l));
		assert.equal(lines.length, 4, "torn last line is not delivered");
		assert.equal(end, fs.readFileSync(file).lastIndexOf(10) + 1);

		let parsedLines = 0;
		const cache = new TranscriptCache<UsageRecord[]>(
			() => [],
			(acc, line) => {
				parsedLines++;
				const r = parseUsageLine(line);
				if (r) acc.push(r);
			},
		);
		let e = await cache.get(file);
		assert.equal(e?.head.title, "T");
		assert.equal(e?.data.length, 1);
		const firstPass = parsedLines;
		// Same file again: no parsing.
		await cache.get(file);
		assert.equal(parsedLines, firstPass);
		// Finish the torn line and append another: only the tail is parsed.
		fs.writeFileSync(file, `${header}${assistant(1000, "m", 1, 10)}\nnot json\n${assistant(2000, "m", 2, 20)}\n${assistant(3000, "m", 3, 30)}\n`);
		e = await cache.get(file);
		assert.deepEqual(
			e?.data.map(r => r.cost),
			[1, 2, 3],
		);
		assert.equal(parsedLines, firstPass + 2);
		// Title rewritten in place (same size): no reparse, new title.
		const retitled = fs.readFileSync(file, "utf8").replace('"title":"T","pad":"      "', '"title":"Tx","pad":"     "');
		fs.writeFileSync(file, retitled);
		fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
		e = await cache.get(file);
		assert.equal(e?.head.title, "Tx");
		assert.equal(e?.data.length, 3);
		// Shrunk (rewritten) file: parsed from scratch.
		fs.writeFileSync(file, `${header}${assistant(4000, "m", 4, 40)}\n`);
		e = await cache.get(file);
		assert.deepEqual(
			e?.data.map(r => r.cost),
			[4],
		);
		// Concurrent gets share one parse.
		fs.appendFileSync(file, `${assistant(5000, "m", 5, 50)}\n`);
		const [x, y] = await Promise.all([cache.get(file), cache.get(file)]);
		assert.equal(x, y);
		assert.equal(x?.data.length, 2);
		// Missing file.
		assert.equal(await cache.get(path.join(dir, "nope.jsonl")), undefined);

		// Subagent transcripts live next to the parent, nested.
		fs.mkdirSync(path.join(dir, "s", "Worker", "Deep"), { recursive: true });
		fs.writeFileSync(path.join(dir, "s", "Scout.jsonl"), "");
		fs.writeFileSync(path.join(dir, "s", "Worker", "Deep", "Sub.jsonl"), "");
		fs.writeFileSync(path.join(dir, "s", "notes.txt"), "");
		const subs = (await listSubagentTranscripts(file)).map(f => path.relative(dir, f)).sort();
		assert.deepEqual(subs, [path.join("s", "Scout.jsonl"), path.join("s", "Worker", "Deep", "Sub.jsonl")]);
		assert.deepEqual(await listSubagentTranscripts(path.join(dir, "none.jsonl")), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

for (const role of ["user", "assistant"]) {
	for (const format of ["string", "blocks"]) {
		test(`history search finds complete ${role} ${format} content beyond previous caps`, () => {
			const text = `${"prefix ".repeat(4000)}unique-tail`;
			const content = format === "string" ? text : [{ type: "text", text }];
			const message = parseTextLine(JSON.stringify({ type: "message", message: { role, timestamp: 1, content } }));
			assert.ok(message);
			assert.equal(message.text, text);
			const hit = searchMessages([message], parseQuery("unique-tail"));
			assert.equal(hit?.count, 1);
			assert.ok(hit?.snippet.includes("unique-tail"));
		});
	}
}

test("scanLines: lines spanning chunk boundaries and oversized lines", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dash-"));
	try {
		const file = path.join(dir, "big.jsonl");
		const long = "x".repeat(1024 * 1024 + 17); // crosses the 1 MiB chunk
		const huge = "y".repeat(9 * 1024 * 1024);
		const expected = ["a", long, huge, "b", "ü€"];
		fs.writeFileSync(file, [...expected, ""].join("\n"));
		const lines: string[] = [];
		await scanLines(file, 0, l => lines.push(l));
		assert.deepEqual(lines, expected);
		const archive = `${file}.gz`;
		fs.writeFileSync(archive, gzipSync([...expected, ""].join("\n")));
		const archived: string[] = [];
		const offset = await scanLines(archive, 0, line => archived.push(line));
		assert.deepEqual(archived, expected);
		assert.equal(offset, Buffer.byteLength([...expected, ""].join("\n")));
		const incremental = path.join(dir, "incremental.jsonl");
		const prefix = ["first", ""].join("\n");
		fs.writeFileSync(incremental, prefix + huge);
		const initial: string[] = [];
		const next = await scanLines(incremental, 0, line => initial.push(line));
		assert.deepEqual(initial, ["first"]);
		assert.equal(next, Buffer.byteLength(prefix));
		fs.appendFileSync(incremental, ["", "last", ""].join("\n"));
		const completed: string[] = [];
		const finished = await scanLines(incremental, next, line => completed.push(line));
		assert.deepEqual(completed, [huge, "last"]);
		assert.equal(finished, fs.statSync(incremental).size);
		await scanLines(incremental, finished, line => completed.push(line));
		assert.deepEqual(completed, [huge, "last"]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

let dashboardBundle: string | undefined;
let dashboardModule = 0;

async function dashboardHarness(t: TestContext, listTranscripts: () => Promise<TranscriptFile[]> = async () => []) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dashboard-host-"));
	const settings = { workspace: false as boolean | undefined, global: true };
	const sessions: SessionMeta[] = [];
	const updates: DashboardUpdate[] = [];
	const info: string[] = [];
	const resumes: string[] = [];
	const pages: string[] = [];
	const commands = new Map<string, () => unknown>();
	const subscriptions: { dispose(): void }[] = [];
	let initial = Promise.withResolvers<string>();
	let openingAt = 0;
	let receive: (message: unknown) => Promise<unknown> = async () => { throw new Error("Dashboard not opened"); };
	let changed = () => {};
	let configurationsChanged: (event: { affectsConfiguration(key: string): boolean }) => void = () => {};
	let viewStateChanged: (event: { webviewPanel: { visible: boolean } }) => void = () => {};
	let panelClosed = () => {};
	const dispose = () => ({ dispose() {} });
	let panel = { visible: false };
	const createWebviewPanel = () => {
		const created = {
			visible: true,
			webview: {
				cspSource: "test:",
				set html(html: string) {
					pages.push(html);
					if (pages.length === openingAt + 2) initial.resolve(html);
				},
				onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return dispose(); },
				postMessage: async (message: DashboardUpdate) => { updates.push(message); return true; },
			},
			onDidDispose: (listener: typeof panelClosed) => { panelClosed = listener; return dispose(); },
			onDidChangeViewState: (listener: typeof viewStateChanged) => { viewStateChanged = listener; return dispose(); },
		};
		panel = created;
		return created;
	};
	const vscode = {
		EventEmitter, MarkdownString, ThemeIcon,
		ConfigurationTarget: { Workspace: "workspace", Global: "global" }, ViewColumn: { Active: 1 }, StatusBarAlignment: { Left: 1 }, ProgressLocation: { Window: 1 },
		Uri: { joinPath: path.join },
		commands: { registerCommand: (id: string, fn: () => unknown) => { commands.set(id, fn); return dispose(); } },
		workspace: {
			getConfiguration: () => ({
				get: (key: string) => key === "showTodayCost" ? false : key === "dashboard.includeTerminalSessions" ? settings.workspace ?? settings.global : undefined,
				inspect: () => ({ workspaceValue: settings.workspace }),
				update: async (key: string, value: boolean, target: "workspace" | "global") => {
					settings[target] = value;
					configurationsChanged({ affectsConfiguration: id => id === `ompPilot.${key}` });
				},
			}),
			onDidChangeConfiguration: (listener: typeof configurationsChanged) => { configurationsChanged = listener; return dispose(); },
		},
		window: {
			createWebviewPanel,
			createStatusBarItem: () => ({ ...dispose(), hide() {} }),
			showErrorMessage: (message: string) => assert.fail(message),
			showInformationMessage: async (message: string) => { info.push(message); },
			withProgress: (_options: unknown, task: () => Promise<unknown>) => task(),
		},
	};
	Reflect.set(globalThis, "ompDashboardHostTest", { vscode, listTranscripts });
	t.after(() => {
		Reflect.deleteProperty(globalThis, "ompDashboardHostTest");
		for (const subscription of subscriptions) subscription.dispose();
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	if (!dashboardBundle) {
		const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
		const entry = path.resolve("src/ext/dashboard.ts");
		const output = await build({
			entryPoints: [entry], bundle: true, write: false, platform: "node", format: "esm",
			plugins: [{ name: "dashboard-host-boundary", setup(builder) {
				builder.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "dashboard" }));
				builder.onResolve({ filter: /^\.\.\/shared\/transcript-files$/ }, args => args.importer === entry ? { path: "listing", namespace: "dashboard" } : undefined);
				builder.onLoad({ filter: /.*/, namespace: "dashboard" }, args => ({ loader: "js", contents: [
					'const boundary = Reflect.get(globalThis, "ompDashboardHostTest");',
					args.path === "listing" ? "export const { listTranscripts } = boundary;" : `export const { ${Object.keys(vscode).join(", ")} } = boundary.vscode;`,
				].join("\n") }));
			} }],
		});
		dashboardBundle = Buffer.from(output.outputFiles[0]!.text).toString("base64");
	}
	// The generated module is loaded only after substituting its VS Code and listing boundaries.
	const dashboard = await import(`data:text/javascript;base64,${dashboardBundle}#${++dashboardModule}`) as typeof Dashboard;
	dashboard.registerDashboard({
		context: { extensionUri: cwd, subscriptions },
		sessions: { all: () => sessions, onDidChange: (listener: typeof changed) => { changed = listener; return dispose(); } },
		launchAndOpen: async ({ resumeFile }: { resumeFile: string }) => { resumes.push(resumeFile); },
	} as unknown as OmpApi);
	return {
		cwd, settings, sessions, updates, info, pages, resumes,
		async open() {
			openingAt = pages.length;
			initial = Promise.withResolvers<string>();
			commands.get("ompPilot.dashboard")!();
			const html = await initial.promise;
			await receive({ type: "dashboardReady" });
			return html;
		},
		close() {
			panel.visible = false;
			panelClosed();
			return receive;
		},
		includeAll: (value: boolean) => receive({ type: "includeAll", value }),
		refresh: () => receive({ type: "refresh" }),
		resume: (key: string) => receive({ type: "resume", key }),
		ready: () => receive({ type: "dashboardReady" }),
		setVisible(visible: boolean) {
			panel.visible = visible;
			viewStateChanged({ webviewPanel: panel });
		},
		sessionsChanged: () => changed(),
		todayCost: () => commands.get("ompPilot.todayCost")!(),
	};
}

function dashboardTranscript(cwd: string, title: string, cost: number): TranscriptFile {
	const file = path.join(cwd, `${title}.jsonl`);
	const mtimeMs = Date.now();
	fs.writeFileSync(file, [JSON.stringify({ type: "title", title }), JSON.stringify({ type: "session", id: title, cwd }), assistant(mtimeMs, "fixture", cost, 10), ""].join("\n"));
	return { file, mtimeMs, archived: false };
}

function dashboardSession(cwd: string, file?: string): SessionMeta {
	return { id: "known", title: "Pilot fixture", cwd, status: "stopped", pid: 0, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0, ompSessionFile: file };
}

test("remembered workspace scope wins; a late inclusive scan cannot replace fresh inclusive results or cache", async t => {
	const started = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<TranscriptFile[]>();
	let reads = 0;
	let recent: TranscriptFile;
	t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-08T16:00:00Z") });
	const h = await dashboardHarness(t, async () => {
		if (++reads === 1) {
			started.resolve();
			return delayed.promise;
		}
		return [recent];
	});
	h.sessions.push(dashboardSession(h.cwd, dashboardTranscript(h.cwd, "pilot", 1).file));
	const stale = dashboardTranscript(h.cwd, "Stale terminal fixture", 9);
	recent = dashboardTranscript(h.cwd, "Recent terminal fixture", 2);
	await h.open();
	const pending = h.includeAll(true);
	await started.promise;
	await h.includeAll(false);
	assert.equal(h.updates.at(-1)?.includeAll, false);
	assert.doesNotMatch(h.updates.at(-1)!.html, /terminal fixture/);
	await h.includeAll(true);
	const current = h.updates.at(-1)!;
	assert.match(current.html, /Recent terminal fixture/);
	assert.equal(current.includeAll, true);
	delayed.resolve([stale]);
	await pending;
	assert.equal(h.updates.at(-1), current);
	await h.todayCost();
	assert.match(h.info.at(-1)!, /omp today: \$3\.00/);
	await h.includeAll(false);
	assert.doesNotMatch(h.updates.at(-1)!.html, /Recent terminal fixture/);
	assert.deepEqual(h.settings, { workspace: false, global: true });
});

test("a delayed inclusive error cannot replace the current Pilot-only dashboard", async t => {
	const started = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<TranscriptFile[]>();
	const h = await dashboardHarness(t, () => {
		started.resolve();
		return delayed.promise;
	});
	h.settings.workspace = undefined;
	h.settings.global = false;
	h.sessions.push(dashboardSession(h.cwd, dashboardTranscript(h.cwd, "pilot", 1).file));
	await h.open();
	const pending = h.includeAll(true);
	await started.promise;
	assert.equal(h.settings.global, true);
	await h.includeAll(false);
	const current = h.updates.at(-1)!;
	assert.match(current.html, /Pilot fixture/);
	assert.equal(current.includeAll, false);
	delayed.reject(new Error("Archive listing failed"));
	await pending;
	assert.equal(h.updates.at(-1), current);
	assert.equal(h.settings.global, false);
});

test("the dashboard distinguishes known unavailable usage from partial totals and genuinely empty sessions", async t => {
	const h = await dashboardHarness(t);
	const broken = path.join(h.cwd, "broken.jsonl.gz");
	const unreadable = ["not a gzip archive", ""].join("\n");
	fs.writeFileSync(broken, unreadable);
	h.sessions.push(dashboardSession(h.cwd, broken));
	assert.match(await h.open(), /Usage is unavailable/i);
	fs.writeFileSync(broken, gzipSync(["", ""].join("\n")));
	await h.refresh();
	assert.match(h.updates.at(-1)!.html, /No usage recorded by OMP Pilot yet/);
	h.sessions[0] = dashboardSession(h.cwd);
	await h.refresh();
	assert.match(h.updates.at(-1)!.html, /No usage recorded by OMP Pilot yet/);
	const billed = dashboardTranscript(h.cwd, "billed", 4);
	fs.writeFileSync(broken, unreadable);
	h.sessions[0] = { ...dashboardSession(h.cwd, billed.file), ompSessionFiles: [broken] };
	await h.refresh();
	const partial = h.updates.at(-1)!.html;
	assert.match(partial, /Partial usage totals/i);
	assert.match(partial, /\$4\.00/);
});

test("an unchanged background refresh leaves the rendered dashboard intact", async t => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const h = await dashboardHarness(t);
	h.sessions.push(dashboardSession(h.cwd, dashboardTranscript(h.cwd, "pilot", 1).file));
	const initial = await h.open();
	assert.match(initial, /Pilot fixture/);
	h.sessionsChanged();
	t.mock.timers.tick(1);
	await setImmediate();
	assert.equal(h.pages.at(-1), initial);
	assert.deepEqual(h.updates, []);
});

test("a restored dashboard receives the latest rows and cannot resume a row from the old view", async t => {
	const started = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<TranscriptFile[]>();
	let old: TranscriptFile;
	let reads = 0;
	const h = await dashboardHarness(t, async () => {
		if (++reads === 1) return [old];
		started.resolve();
		return delayed.promise;
	});
	h.settings.workspace = true;
	old = dashboardTranscript(h.cwd, "Old terminal fixture", 1);
	const current = dashboardTranscript(h.cwd, "Current terminal fixture", 2);
	assert.match(await h.open(), /Old terminal fixture/);
	const refreshing = h.refresh();
	await started.promise;
	h.setVisible(false);
	delayed.resolve([current]);
	await refreshing;
	assert.equal(h.updates.length, 0);
	await h.resume(`f:${old.file}`);
	h.setVisible(true);
	await h.ready();
	const latest = h.updates.at(-1)!.html;
	assert.match(latest, /Current terminal fixture/);
	assert.doesNotMatch(latest, /Old terminal fixture/);
	await h.resume(`f:${old.file}`);
	await h.resume(`f:${current.file}`);
	assert.deepEqual(h.resumes, [current.file]);
});

test("a new dashboard tab does not inherit a pending read from the closed tab", async t => {
	const delayed = Promise.withResolvers<TranscriptFile[]>();
	let original: TranscriptFile;
	let replacement: TranscriptFile;
	let reads = 0;
	const h = await dashboardHarness(t, async () => {
		switch (++reads) {
			case 1: return [original];
			case 2: return delayed.promise;
			default: return [replacement, original];
		}
	});
	h.settings.workspace = true;
	original = dashboardTranscript(h.cwd, "Closed tab fixture", 1);
	replacement = dashboardTranscript(h.cwd, "Replacement tab fixture", 2);
	assert.match(await h.open(), /Closed tab fixture/);
	const refreshing = h.refresh();
	const closedPanelMessage = h.close();
	const reopened = h.open();
	delayed.resolve([original]);
	assert.match(await reopened, /Replacement tab fixture/);
	await refreshing;
	assert.deepEqual(h.updates, []);
	await closedPanelMessage({ type: "resume", key: `f:${original.file}` });
	assert.deepEqual(h.resumes, []);
	await h.resume(`f:${original.file}`);
	assert.deepEqual(h.resumes, [original.file]);
});

test("the latest archive error stays retryable without replacing the dashboard shell", async t => {
	let fail = true;
	let terminal: TranscriptFile;
	const h = await dashboardHarness(t, async () => {
		if (fail) throw new Error("Archive listing failed");
		return [terminal];
	});
	terminal = dashboardTranscript(h.cwd, "Recovered terminal fixture", 2);
	const initial = await h.open();
	await h.includeAll(true);
	assert.match(h.updates.at(-1)!.html, /Usage is unavailable.*Archive listing failed/i);
	assert.equal(h.pages.at(-1), initial);
	fail = false;
	await h.refresh();
	assert.match(h.updates.at(-1)!.html, /Recovered terminal fixture/);
	assert.equal(h.pages.at(-1), initial);
});
