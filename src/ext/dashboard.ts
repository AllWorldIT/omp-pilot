// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Usage dashboard (`ompPilot.dashboard`), today's spend (`ompPilot.todayCost` + status bar item) and the
// history search command. Usage comes from omp's own transcripts, parsed incrementally by the same
// aggregation the session host uses for `meta.cost` (src/shared/cost.ts), so it covers turns made
// while VS Code was closed, subagents, side calls and earlier transcripts of a session.

import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { TranscriptUsage, sessionTranscripts } from "../shared/cost";
import { locateTranscript } from "../shared/omp-paths";
import type { SessionMeta } from "../shared/protocol";
import { listTranscripts } from "../shared/transcript-files";
import type { OmpApi } from "./api";
import { searchHistory } from "./history-search";
import { configuredOmpPaths, projectRoot } from "./sessions";
import { type Summary, type Totals, type UsageSource, formatCost, formatTokens, summarize } from "./transcripts";
import { dashboardHtml, dashboardUpdate, messageHtml, type DashboardRow, type DashboardSnapshot, type DashboardUpdate } from "./views/dashboard-page";

type UsageRow = DashboardRow & { meta?: Pick<SessionMeta, "id" | "status"> };
interface UsageSnapshot extends DashboardSnapshot {
	summary: Summary<UsageRow>;
}

interface DashboardFrame {
	snapshot: UsageSnapshot;
	initial?: true;
	update?: DashboardUpdate;
}

interface DashboardTab {
	panel: vscode.WebviewPanel;
	generation: number;
	ready: boolean;
	latest?: DashboardFrame;
	sent?: DashboardFrame;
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

	invalidatePending(): void {
		this.running = undefined;
	}

	get(maxAgeMs: number): Promise<UsageSnapshot> {
		const includeAll = includeAllSetting();
		if (this.running?.includeAll === includeAll) return this.running.promise;
		this.invalidatePending();
		if (this.last && this.last.includeAll === includeAll && Date.now() - this.last.at < maxAgeMs) return Promise.resolve(this.last);
		const promise = this.collect(includeAll);
		const running = { includeAll, promise };
		this.running = running;
		void promise.then(snap => {
			if (this.running !== running) return;
			if (includeAll === includeAllSetting()) this.last = snap.completeness === "complete" ? snap : undefined;
			this.invalidatePending();
		}, () => {
			if (this.running !== running) return;
			if (includeAll === includeAllSetting()) this.last = undefined;
			this.invalidatePending();
		});
		return promise;
	}

	private async collect(includeAll: boolean): Promise<UsageSnapshot> {
		const sources: Array<UsageSource & { row: UsageRow }> = [];
		const claimed = new Set<string>();
		let hasReadable = false;
		let hasUnavailable = false;
		const read = async (files: readonly string[]) => {
			const { records, readableFiles, unavailableFiles } = await this.usage.read(files);
			hasReadable ||= readableFiles > 0;
			hasUnavailable ||= unavailableFiles > 0;
			return records;
		};
		for (const meta of this.api.sessions.all()) {
			const files = sessionTranscripts(meta);
			for (const f of files) {
				claimed.add(path.resolve(f));
				const found = locateTranscript(f);
				if (found) claimed.add(path.resolve(found));
			}
			const project = projectRoot(meta.cwd).root;
			const row = { key: `s:${meta.id}`, title: meta.title, cwd: meta.cwd, project, file: meta.ompSessionFile ?? "", meta: { id: meta.id, status: meta.status } };
			sources.push({ project, row, records: files.length ? await read(files) : [] });
		}
		if (includeAll) {
			for (const { file } of await listTranscripts(configuredOmpPaths())) {
				if (claimed.has(path.resolve(file))) continue;
				const records = await read([file]);
				if (records.length === 0) continue;
				const head = this.usage.peek(file)?.head;
				const cwd = head?.cwd ?? "";
				const project = cwd ? projectRoot(cwd).root : "(unknown folder)";
				const row = { key: `f:${file}`, title: head?.title || path.basename(file).replace(/\.jsonl(\.gz)?$/, ""), cwd, project, file };
				sources.push({ project, row, records });
			}
		}
		const at = Date.now();
		const { sessions, ...totals } = summarize(sources, at);
		const completeness = hasUnavailable ? (hasReadable ? "partial" : "unavailable") : "complete";
		return { at, includeAll, completeness, summary: { ...totals, sessions: sessions.map(({ source, ...stats }) => ({ ...stats, source: source.row })) } };
	}
}

function sameDashboard(a: UsageSnapshot, b: UsageSnapshot): boolean {
	return a === b || (a.includeAll === b.includeAll && a.completeness === b.completeness && a.error === b.error
		&& ((a.summary.periods.all.turns === 0 && b.summary.periods.all.turns === 0) || isDeepStrictEqual(a.summary, b.summary)));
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
	let tab: DashboardTab | undefined;
	let scopeWrite: Promise<void> | undefined;

	const sendUpdate = (target: DashboardTab) => {
		const { latest, panel } = target;
		if (tab !== target || !target.ready || !panel.visible || !latest || target.sent === latest) return;
		target.sent = latest;
		const undelivered = () => {
			if (target.sent === latest) target.sent = undefined;
		};
		void panel.webview.postMessage(latest.update ??= dashboardUpdate(latest.snapshot)).then(sent => {
			if (!sent) undelivered();
		}, undelivered);
	};
	const present = (target: DashboardTab, snap: UsageSnapshot, explicit: boolean) => {
		const previous = target.latest;
		if (!previous) {
			target.latest = { snapshot: snap, initial: true };
			target.panel.webview.html = dashboardHtml(target.panel.webview, snap);
			return;
		}
		if (!sameDashboard(previous.snapshot, snap)) target.latest = { snapshot: snap };
		else if (explicit) target.latest = { snapshot: snap, update: previous.update && { ...previous.update, at: snap.at } };
		sendUpdate(target);
	};
	const render = async (maxAgeMs: number, explicit = false) => {
		const target = tab;
		if (!target || scopeWrite) return;
		const generation = ++target.generation;
		const includeAll = includeAllSetting();
		const current = () => tab === target && target.generation === generation && includeAll === includeAllSetting();
		let snap: UsageSnapshot;
		try {
			snap = await usage.get(maxAgeMs);
		} catch (err) {
			if (!current()) return;
			const at = Date.now();
			const error = err instanceof Error ? err.message : String(err);
			snap = { at, includeAll, completeness: "unavailable", error, summary: summarize<never>([], at) };
		}
		if (current()) present(target, snap, explicit);
	};
	const autoRefresh = throttle(THROTTLE_MS, () => {
		if (tab?.panel.visible) void render(THROTTLE_MS);
	});

	reg("ompPilot.dashboard", () => {
		if (tab) {
			tab.panel.reveal();
			void render(0);
			return;
		}
		const created = vscode.window.createWebviewPanel("ompPilot.dashboard", "omp Usage", vscode.ViewColumn.Active, { enableScripts: true, enableFindWidget: true });
		const target: DashboardTab = { panel: created, generation: 0, ready: false };
		tab = target;
		created.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "pilot-color.svg");
		created.webview.html = messageHtml(created.webview, "Reading omp transcripts…");
		created.onDidDispose(() => {
			if (tab !== target) return;
			tab = undefined;
			usage.invalidatePending();
		});
		created.onDidChangeViewState(e => {
			if (e.webviewPanel.visible) {
				sendUpdate(target);
				autoRefresh();
			} else {
				target.ready = false;
				target.sent = undefined;
			}
		});
		created.webview.onDidReceiveMessage((msg: unknown) => onMessage(target, msg));
		void render(0);
	});

	const changeScope = async (value: boolean) => {
		if (tab) tab.generation++;
		usage.invalidatePending();
		const write = async () => {
			const config = vscode.workspace.getConfiguration("ompPilot");
			const target = config.inspect<boolean>(INCLUDE_ALL)?.workspaceValue === undefined ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;
			await config.update(INCLUDE_ALL, value, target);
		};
		const pending = (scopeWrite ?? Promise.resolve()).then(write, write);
		scopeWrite = pending;
		try {
			await pending;
		} catch (err) {
			if (scopeWrite === pending) void vscode.window.showErrorMessage(`Could not update terminal session inclusion: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (scopeWrite !== pending) return;
		scopeWrite = undefined;
		return render(0, true);
	};

	const onMessage = async (target: DashboardTab, msg: unknown) => {
		if (tab !== target || typeof msg !== "object" || msg === null || !("type" in msg)) return;
		if (msg.type === "dashboardReady" && target.latest) {
			target.ready = true;
			// A webview recreated after hiding starts with the original HTML.
			target.sent = target.latest.initial ? target.latest : undefined;
			sendUpdate(target);
			return;
		}
		if (!target.ready || !target.panel.visible) return;
		if (msg.type === "refresh") return render(0, true);
		if (msg.type === "search") return vscode.commands.executeCommand("ompPilot.searchHistory");
		if (msg.type === "includeAll" && "value" in msg && typeof msg.value === "boolean") {
			return changeScope(msg.value);
		}
		// Rows are looked up by key, so the webview can only act on what it was shown.
		if (target.sent !== target.latest) return;
		const summary = target.latest?.snapshot.summary;
		if (!summary?.periods.all.turns) return;
		const row = "key" in msg && typeof msg.key === "string" ? summary.sessions.find(r => r.source.key === msg.key)?.source : undefined;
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
			const scopeChanged = e.affectsConfiguration(`ompPilot.${INCLUDE_ALL}`);
			if (scopeChanged) void render(0);
			if (scopeChanged || e.affectsConfiguration("ompPilot.showTodayCost")) void updateItem();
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
