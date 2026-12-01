// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Usage dashboard (`ompPilot.dashboard`), today's spend (`ompPilot.todayCost` + status bar item) and the
// history search command. Usage comes from omp's own transcripts, parsed incrementally by the same
// aggregation the session host uses for `meta.cost` (src/shared/cost.ts), so it covers turns made
// while VS Code was closed, subagents, side calls and earlier transcripts of a session.

import * as path from "node:path";
import * as vscode from "vscode";
import { TranscriptUsage, type UsageRecord, sessionTranscripts } from "../shared/cost";
import { locateTranscript } from "../shared/omp-paths";
import type { SessionMeta } from "../shared/protocol";
import { listTranscripts } from "../shared/transcript-files";
import type { OmpApi } from "./api";
import { searchHistory } from "./history-search";
import { configuredOmpPaths, projectRoot } from "./sessions";
import { type Summary, type Totals, type UsageSource, formatCost, formatTokens, summarize } from "./transcripts";
import { dashboardHtml, messageHtml } from "./views/dashboard-page";

/** One dashboard row: a VS Code session (`meta`) or, with terminal sessions included, a bare omp transcript. */
interface UsageRow extends UsageSource {
	key: string;
	title: string;
	cwd: string;
	/** Main transcript; empty for sessions omp has not started yet. */
	file: string;
	meta?: SessionMeta;
	records: UsageRecord[];
}

interface UsageSnapshot {
	at: number;
	includeAll: boolean;
	rows: UsageRow[];
	summary: Summary<UsageRow>;
}

const INCLUDE_ALL = "dashboard.includeTerminalSessions";
const THROTTLE_MS = 60_000;

const includeAllSetting = () => vscode.workspace.getConfiguration("ompPilot").get<boolean>(INCLUDE_ALL, false);

/** Collects usage from transcripts on demand; results are reused for `maxAgeMs`. */
class UsageService {
	private readonly usage = new TranscriptUsage();
	private last: UsageSnapshot | undefined;
	private running: { includeAll: boolean; promise: Promise<UsageSnapshot> } | undefined;

	constructor(private readonly api: OmpApi) {}

	get(maxAgeMs: number): Promise<UsageSnapshot> {
		const includeAll = includeAllSetting();
		if (this.last && this.last.includeAll === includeAll && Date.now() - this.last.at < maxAgeMs) return Promise.resolve(this.last);
		if (this.running?.includeAll === includeAll) return this.running.promise;
		const promise = this.collect(includeAll).then(rows => {
			const snap: UsageSnapshot = { at: Date.now(), includeAll, rows, summary: summarize(rows) };
			if (includeAll === includeAllSetting()) this.last = snap;
			return snap;
		});
		const running = { includeAll, promise };
		this.running = running;
		void promise.finally(() => {
			if (this.running === running) this.running = undefined;
		});
		return promise;
	}

	private async collect(includeAll: boolean): Promise<UsageRow[]> {
		const rows: UsageRow[] = [];
		const claimed = new Set<string>();
		for (const meta of this.api.sessions.all()) {
			const files = sessionTranscripts(meta);
			for (const f of files) {
				claimed.add(path.resolve(f));
				const found = locateTranscript(f);
				if (found) claimed.add(path.resolve(found));
			}
			const file = meta.ompSessionFile ?? "";
			rows.push({ key: `s:${meta.id}`, title: meta.title, cwd: meta.cwd, project: projectRoot(meta.cwd).root, file, meta, records: files.length ? await this.usage.records(files) : [] });
		}
		if (!includeAll) return rows;
		for (const { file } of await listTranscripts(configuredOmpPaths())) {
			if (claimed.has(path.resolve(file))) continue;
			const records = await this.usage.records([file]);
			if (records.length === 0) continue;
			const head = this.usage.peek(file)?.head;
			const cwd = head?.cwd ?? "";
			rows.push({ key: `f:${file}`, title: head?.title || path.basename(file).replace(/\.jsonl(\.gz)?$/, ""), cwd, project: cwd ? projectRoot(cwd).root : "(unknown folder)", file, records });
		}
		return rows;
	}
}

/** Runs `fn` at most once per `ms`; calls in between coalesce into one trailing run. */
function throttle(ms: number, fn: () => void): { (): void; dispose(): void } {
	let lastRun = 0;
	let timer: NodeJS.Timeout | undefined;
	const run = () => {
		if (timer) return;
		timer = setTimeout(
			() => {
				timer = undefined;
				lastRun = Date.now();
				fn();
			},
			Math.max(0, lastRun + ms - Date.now()),
		);
	};
	run.dispose = () => clearTimeout(timer);
	return run;
}

export function registerDashboard(api: OmpApi): void {
	const { context, sessions } = api;
	const usage = new UsageService(api);
	const reg = (name: string, fn: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(name, fn));

	// ---------- dashboard ----------
	let panel: vscode.WebviewPanel | undefined;
	let shown: UsageSnapshot | undefined;

	const render = async (maxAgeMs: number) => {
		const target = panel;
		if (!target) return;
		try {
			const snap = await usage.get(maxAgeMs);
			if (panel !== target) return;
			shown = snap;
			target.webview.html = dashboardHtml(target.webview, snap);
		} catch (err) {
			if (panel === target) target.webview.html = messageHtml(target.webview, `Could not read omp transcripts: ${err instanceof Error ? err.message : String(err)}`);
		}
	};
	const autoRefresh = throttle(THROTTLE_MS, () => {
		if (panel?.visible) void render(THROTTLE_MS);
	});

	reg("ompPilot.dashboard", () => {
		if (panel) {
			panel.reveal();
			void render(0);
			return;
		}
		const created = vscode.window.createWebviewPanel("ompPilot.dashboard", "omp Usage", vscode.ViewColumn.Active, { enableScripts: true, enableFindWidget: true });
		panel = created;
		created.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "omp-color.svg");
		created.webview.html = messageHtml(created.webview, "Reading omp transcripts…");
		created.onDidDispose(() => {
			if (panel === created) panel = undefined;
			shown = undefined;
		});
		created.onDidChangeViewState(e => {
			if (e.webviewPanel.visible) autoRefresh();
		});
		created.webview.onDidReceiveMessage((msg: unknown) => void onMessage(msg));
		void render(0);
	});

	const onMessage = async (msg: unknown) => {
		if (typeof msg !== "object" || msg === null || !("type" in msg)) return;
		if (msg.type === "refresh") return render(0);
		if (msg.type === "search") return vscode.commands.executeCommand("ompPilot.searchHistory");
		if (msg.type === "includeAll" && "value" in msg && typeof msg.value === "boolean") {
			await vscode.workspace.getConfiguration("ompPilot").update(INCLUDE_ALL, msg.value, vscode.ConfigurationTarget.Global);
			return render(0);
		}
		// Rows are looked up by key, so the webview can only act on what it was shown.
		const row = "key" in msg && typeof msg.key === "string" ? shown?.rows.find(r => r.key === msg.key) : undefined;
		if (!row) return;
		const meta = row.meta ? sessions.get(row.meta.id) : undefined;
		if (msg.type === "open" && meta) return vscode.commands.executeCommand("ompPilot.openSession", meta.id);
		if (msg.type === "resume") {
			if (meta) return vscode.commands.executeCommand(meta.status === "stopped" ? "ompPilot.resumeSession" : "ompPilot.openSession", meta.id);
			if (!row.meta && row.file && row.cwd) return api.launchAndOpen({ cwd: row.cwd, resumeFile: row.file, title: row.title.slice(0, 80) });
		}
	};

	// ---------- today's spend ----------
	const item = vscode.window.createStatusBarItem("ompPilot.todayCost", vscode.StatusBarAlignment.Left, 49);
	item.name = "omp: Today's Spend";
	item.command = "ompPilot.dashboard";
	const statusEnabled = () => vscode.workspace.getConfiguration("ompPilot").get<boolean>("showTodayCost", true);
	const updateItem = async () => {
		if (!statusEnabled()) {
			item.hide();
			return;
		}
		try {
			const { summary } = await usage.get(THROTTLE_MS);
			const { today, week, month } = summary.periods;
			if (today.turns === 0 || !statusEnabled()) {
				item.hide();
				return;
			}
			item.text = `$(pulse) ${today.cost > 0 ? formatCost(today.cost) : `${formatTokens(today.tokens)} tok`}`;
			const md = new vscode.MarkdownString(undefined, true);
			md.appendMarkdown(`**omp today:** ${spend(today)}\n\n`);
			md.appendMarkdown(`Last 7 days: ${formatCost(week.cost)} · last 30 days: ${formatCost(month.cost)}\n\n`);
			const top = summary.sessions.filter(s => s.today.turns > 0).sort((a, b) => b.today.cost - a.today.cost);
			for (const s of top.slice(0, 5)) md.appendMarkdown(`- ${escapeMd(s.source.title)}: ${formatCost(s.today.cost)}\n`);
			md.appendMarkdown("\nClick for the usage dashboard.");
			item.tooltip = md;
			item.show();
		} catch {
			item.hide();
		}
	};
	const statusRefresh = throttle(THROTTLE_MS, () => void updateItem());
	// Midnight rollover and turns made by sessions in other windows.
	const rollover = setInterval(statusRefresh, 5 * 60_000);
	const startup = setTimeout(statusRefresh, 3000);
	context.subscriptions.push(
		item,
		sessions.onDidChange(() => {
			if (statusEnabled()) statusRefresh();
			autoRefresh();
		}),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration("ompPilot.showTodayCost") || e.affectsConfiguration(`ompPilot.${INCLUDE_ALL}`)) void updateItem();
		}),
		{
			dispose: () => {
				clearInterval(rollover);
				clearTimeout(startup);
				statusRefresh.dispose();
				autoRefresh.dispose();
			},
		},
	);

	reg("ompPilot.todayCost", async () => {
		const { summary } = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "omp: reading transcripts" }, () => usage.get(THROTTLE_MS));
		const { today, week } = summary.periods;
		const scope = includeAllSetting() ? "all omp sessions" : "OMP Pilot only";
		const text = today.turns ? `omp today: ${spend(today)} (${scope}). Last 7 days: ${formatCost(week.cost)}.` : `No omp model calls today (${scope}). Last 7 days: ${formatCost(week.cost)}.`;
		if ((await vscode.window.showInformationMessage(text, "Open Dashboard")) === "Open Dashboard") await vscode.commands.executeCommand("ompPilot.dashboard");
	});

	// ---------- history search ----------
	reg("ompPilot.searchHistory", () => searchHistory(api));
}

function spend(t: Totals): string {
	return `${formatCost(t.cost)} · ${formatTokens(t.tokens)} tokens · ${t.turns} model call${t.turns === 1 ? "" : "s"}`;
}

function escapeMd(s: string): string {
	return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, "\\$&");
}
