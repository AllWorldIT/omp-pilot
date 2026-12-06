// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as crypto from "node:crypto";
import * as path from "node:path";
import type * as vscode from "vscode";
import type { SessionMeta } from "../../shared/protocol";
import { formatCost, formatTokens, type Summary, type Totals } from "../transcripts";

export interface DashboardRow {
	key: string;
	title: string;
	cwd: string;
	project: string;
	file: string;
	meta?: Pick<SessionMeta, "status">;
}

export interface DashboardSnapshot {
	at: number;
	includeAll: boolean;
	completeness: "complete" | "partial" | "unavailable";
	error?: string;
	summary: Summary<DashboardRow>;
}

export interface DashboardUpdate {
	type: "dashboardUpdate";
	html: string;
	contentId: string;
	includeAll: boolean;
	at: number;
}

function esc(s: string): string {
	return s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

function page(webview: vscode.Webview, body: string, nonce?: string, script = ""): string {
	const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${nonce ? `'nonce-${nonce}'` : "'none'"};`;
	return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>${STYLE}</style></head><body>${body}${nonce ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
}

export function messageHtml(webview: vscode.Webview, text: string): string {
	return page(webview, `<p class="muted">${esc(text)}</p>`);
}

function card(label: string, t: Totals): string {
	return `<div class="card"><div class="label">${label}</div><div class="cost">${formatCost(t.cost)}</div><div class="muted">${formatTokens(t.tokens)} tokens · ${t.turns} call${t.turns === 1 ? "" : "s"}</div></div>`;
}

function num(v: number, shown: string): string {
	return `<td class="num" data-v="${v}">${shown}</td>`;
}

function tableScroll(id: string, label: string, table: string): string {
	return `<div class="table-scroll" id="${id}-scroll" role="region" aria-label="${label}" tabindex="0">${table}</div>`;
}

function sortableTable(id: string, label: string, columns: readonly (string | readonly [string, "str"])[], rows: string, actions = false): string {
	const headers = columns.map((col, i) => {
		const [text, type] = typeof col === "string" ? [col, "num"] : col;
		return `<th scope="col" data-type="${type}" class="${type}"><button type="button" class="sort" id="${id}-sort-${i}">${text}<span aria-hidden="true"></span></button></th>`;
	}).join("");
	return tableScroll(id, label, `<table class="sortable" id="${id}" aria-labelledby="${id}-heading"><thead><tr>${headers}${actions ? '<th scope="col" aria-label="Actions"></th>' : ""}</tr></thead><tbody>${rows}</tbody></table>`);
}

function shortProject(p: string): string {
	return path.basename(p) || p;
}

function projectCell(project: string, tooltip = project): string {
	const name = esc(shortProject(project));
	return `<td data-v="${name}" data-path="${esc(project)}" title="${esc(tooltip)}">${name}</td>`;
}

export function dashboardHtml(webview: vscode.Webview, snap: DashboardSnapshot): string {
	const nonce = crypto.randomBytes(16).toString("base64");
	const { html, contentId } = dashboardUpdate(snap);
	const toolbar = `<div class="toolbar"><h1>omp usage</h1>
<label title="Also count omp sessions run without OMP Pilot (plain omp in a terminal), from ~/.omp/agent/sessions"><input type="checkbox" id="all"${snap.includeAll ? " checked" : ""}> Include terminal sessions</label>
<button id="search" class="secondary">Search history…</button><button id="refresh">Refresh</button>
<span id="updated" class="muted" data-at="${snap.at}"></span></div>`;
	return page(webview, `${toolbar}<main id="dashboard-data" data-content-id="${contentId}" tabindex="-1">${html}</main>`, nonce, SCRIPT);
}

export function dashboardUpdate(snap: DashboardSnapshot): DashboardUpdate {
	const html = dashboardContent(snap);
	return { type: "dashboardUpdate", html, contentId: crypto.createHash("sha256").update(html).digest("base64"), includeAll: snap.includeAll, at: snap.at };
}

function dashboardContent({ summary: s, includeAll, completeness, error }: DashboardSnapshot): string {
	if (completeness === "unavailable") {
		const reason = error === undefined ? "The omp transcripts could not be read." : `Could not read omp transcripts: ${esc(error)}`;
		return `<p class="muted"><strong>Usage is unavailable.</strong> ${reason} Use Refresh to try again.</p>`;
	}
	const partial = completeness === "partial" ? '<p class="muted"><strong>Partial usage totals:</strong> Some omp transcripts could not be read.</p>' : "";
	if (s.periods.all.turns === 0) {
		const none = partial ? "No usage was found in the readable transcripts." : includeAll ? "No omp transcripts with usage were found." : "No usage recorded by OMP Pilot yet. Tick “Include terminal sessions” to count omp sessions run elsewhere.";
		return `${partial}<p class="muted">${none}</p>`;
	}
	const cards = `<div class="cards">${card("Today", s.periods.today)}${card("Last 7 days", s.periods.week)}${card("Last 30 days", s.periods.month)}${card("All time", s.periods.all)}</div>`;

	const byCost = s.days.some(d => d.cost > 0);
	const metric = (t: Totals) => (byCost ? t.cost : t.tokens);
	const max = Math.max(...s.days.map(metric), 0);
	const bars = s.days
		.map((d, i) => {
			const h = max > 0 ? Math.max(metric(d) > 0 ? 2 : 0, Math.round((metric(d) / max) * 100)) : 0;
			const label = i % 5 === s.days.length % 5 || i === s.days.length - 1 ? d.day.slice(5) : "";
			return `<div class="col" title="${d.day}: ${formatCost(d.cost)} · ${formatTokens(d.tokens)} tokens · ${d.turns} calls"><div class="bar" style="height:${h}%"></div><div class="tick">${label}</div></div>`;
		})
		.join("");
	const days = s.days.map(d => `<tr><th scope="row">${d.day}</th><td class="num">${esc(formatCost(d.cost))}</td><td class="num">${d.tokens.toLocaleString()}</td><td class="num">${d.turns}</td></tr>`).join("");
	const daily = tableScroll("daily", "Daily usage", `<table aria-labelledby="daily-summary"><thead><tr><th scope="col">Date</th><th scope="col" class="num">Cost</th><th scope="col" class="num">Tokens</th><th scope="col" class="num">Calls</th></tr></thead><tbody>${days}</tbody></table>`);
	const chart = `<h2>Per day <span class="muted">(${byCost ? "cost" : "tokens"}, last ${s.days.length} days)</span></h2><div class="chart" aria-hidden="true">${bars}</div><details id="daily-usage"><summary id="daily-summary">Daily usage values</summary>${daily}</details>`;

	const projectRows = s.projects
		.map(p => `<tr>${projectCell(p.project)}${num(p.sessions, String(p.sessions))}${num(p.turns, String(p.turns))}${num(p.tokens, formatTokens(p.tokens))}${num(p.cost, formatCost(p.cost))}</tr>`)
		.join("");
	const projects = `<h2 id="projects-heading">Projects</h2>${sortableTable("projects", "Projects", [["Project", "str"], "Sessions", "Calls", "Tokens", "Cost"], projectRows)}`;

	const allCost = s.periods.all.cost || 1;
	const modelRows = s.models
		.map(m => {
			const share = s.periods.all.cost > 0 ? m.cost / allCost : 0;
			return `<tr><td data-v="${esc(m.model)}">${esc(m.model)}</td>${num(m.turns, String(m.turns))}${num(m.tokens, formatTokens(m.tokens))}${num(m.cost, formatCost(m.cost))}<td class="num" data-v="${share}"><span class="share"><span style="width:${Math.round(share * 100)}%"></span></span> ${Math.round(share * 100)}%</td></tr>`;
		})
		.join("");
	const models = `<h2 id="models-heading">Models</h2>${sortableTable("models", "Models", [["Model", "str"], "Calls", "Tokens", "Cost", "Share"], modelRows)}`;

	const sessionRows = s.sessions
		.map(x => {
			const r = x.source;
			const status = r.meta?.status ?? "terminal";
			const key = esc(r.key);
			const title = esc(r.title);
			const canResume = r.meta ? status === "stopped" && r.file : r.cwd;
			const resume = canResume ? `<button type="button" class="link" data-act="resume" data-key="${key}" aria-label="Resume ${title}"${r.meta ? "" : ' title="Resume this transcript in a background session"'}>Resume</button>` : "";
			const actions = r.meta
				? `<button type="button" class="link" data-act="open" data-key="${key}" aria-label="Open ${title}">Open</button>${resume ? ` ${resume}` : ""}`
				: resume;
			const titleCell = r.meta ? `<button type="button" class="link title" data-act="open" data-key="${key}">${title}</button>` : `<span class="title">${title}</span>`;
			return `<tr><td data-v="${esc(r.title.toLowerCase())}" title="${esc(r.file || r.cwd)}">${titleCell}</td><td data-v="${status}"><span class="badge ${status}">${status}</span></td>${projectCell(r.project, r.cwd)}<td data-v="${esc(x.models.join(", "))}" class="models">${esc(x.models.map(m => m.split("/").pop() ?? m).join(", "))}</td>${num(x.total.turns, String(x.total.turns))}${num(x.total.tokens, formatTokens(x.total.tokens))}${num(x.total.cost, formatCost(x.total.cost))}${num(x.today.cost, x.today.turns ? formatCost(x.today.cost) : "")}${num(x.last, x.last ? esc(new Date(x.last).toLocaleString()) : "")}<td class="actions">${actions}</td></tr>`;
		})
		.join("");
	const sessionColumns = [["Session", "str"], ["Status", "str"], ["Project", "str"], ["Models", "str"], "Calls", "Tokens", "Cost", "Today", "Last active"] as const;
	const sessionsTable = `<h2 id="sessions-heading">Sessions <span class="muted">(${s.sessions.length})</span></h2>${sortableTable("sessions", "Sessions", sessionColumns, sessionRows, true)}`;

	const note = `<p class="muted small">From omp transcripts (incl. subagents and side calls). Costs are omp's own estimates.</p>`;
	return `${partial}${cards}${chart}<div class="grid"><section>${projects}</section><section>${models}</section></div>${sessionsTable}${note}`;
}

const STYLE = `
body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);padding:0 20px 24px;line-height:1.4}
h1{font-size:1.4em;margin:0 12px 0 0;font-weight:600}h2{font-size:1.1em;margin:24px 0 8px;font-weight:600}
.muted{color:var(--vscode-descriptionForeground)}.small{font-size:.9em;margin-top:20px}
.toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:16px 0 8px;position:sticky;top:0;background:var(--vscode-editor-background);z-index:1}
main>p{overflow-wrap:anywhere}
.toolbar .muted{margin-left:auto}
button{font:inherit;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:none;padding:4px 12px;border-radius:2px;cursor:pointer}
button:hover{background:var(--vscode-button-hoverBackground)}
button.secondary{color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
button.secondary:hover{background:var(--vscode-button-secondaryHoverBackground)}
button.link{background:none;color:var(--vscode-textLink-foreground);padding:0}button.link:hover{text-decoration:underline;background:none}
button.title{color:var(--vscode-foreground);text-align:left}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,160px),1fr));gap:12px;margin-top:8px}
.card{border:1px solid var(--vscode-panel-border,var(--vscode-widget-border,transparent));background:var(--vscode-sideBar-background,transparent);border-radius:4px;padding:12px}
.card .label{color:var(--vscode-descriptionForeground);font-size:.9em}.card .cost{font-size:1.8em;font-weight:600;margin:2px 0}
.chart{display:flex;align-items:flex-end;gap:3px;height:140px;padding-bottom:18px;border-bottom:1px solid var(--vscode-panel-border,transparent)}
.col{flex:1;height:100%;display:flex;flex-direction:column;justify-content:flex-end;position:relative;min-width:0}
.bar{background:var(--vscode-charts-blue,var(--vscode-progressBar-background));border-radius:2px 2px 0 0;min-height:0}
.col:hover .bar{opacity:.75}
.tick{position:absolute;bottom:-18px;left:50%;transform:translateX(-50%);font-size:.8em;color:var(--vscode-descriptionForeground);white-space:nowrap}
.col:first-child .tick{left:0;transform:none}.col:last-child .tick{left:auto;right:0;transform:none}
details{margin-top:8px}summary{cursor:pointer}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:0 24px}
.table-scroll{overflow:auto}
.table-scroll:focus-visible,summary:focus-visible,button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:-1px}
table{border-collapse:collapse;width:100%}
th,td{padding:4px 8px;border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.2));text-align:left;vertical-align:top}
th{font-weight:600;white-space:nowrap}
th.num,td.num{text-align:right;white-space:nowrap}
.sortable th[data-type]{padding:0}
button.sort{display:block;width:100%;padding:4px 8px;background:none;color:inherit;font-weight:inherit;text-align:inherit}
button.sort:hover{text-decoration:underline}
th[aria-sort="ascending"] .sort span::after{content:" ▲"}th[aria-sort="descending"] .sort span::after{content:" ▼"}
tbody tr:hover{background:var(--vscode-list-hoverBackground)}
td.models{color:var(--vscode-descriptionForeground)}td.actions{white-space:nowrap}
.badge{font-size:.85em;padding:0 6px;border-radius:8px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.badge.stopped,.badge.terminal{background:none;color:var(--vscode-descriptionForeground);border:1px solid var(--vscode-panel-border,rgba(128,128,128,.4))}
.badge.working,.badge.starting{box-shadow:inset 2px 0 var(--vscode-charts-blue)}.badge.waiting{background:var(--vscode-charts-orange)}
.share{display:inline-block;width:60px;height:6px;background:var(--vscode-editorWidget-background,rgba(128,128,128,.2));vertical-align:middle;border-radius:3px;overflow:hidden}
.share span{display:block;height:100%;background:var(--vscode-charts-purple,var(--vscode-progressBar-background))}
`;

// Keep the webview and toolbar mounted while snapshots change underneath the controls.
const SCRIPT = `
const vscode = acquireVsCodeApi();
const state = vscode.getState() || {};
const post = m => vscode.postMessage(m);
const content = document.getElementById("dashboard-data");
const all = document.getElementById("all");
const updated = document.getElementById("updated");
const updateTime = at => { updated.textContent = "Updated " + new Date(at).toLocaleTimeString(); };
document.getElementById("refresh").onclick = () => post({ type: "refresh" });
document.getElementById("search").onclick = () => post({ type: "search" });
all.onchange = () => post({ type: "includeAll", value: all.checked });
let tables;
function sortTable(ti, col, dir) {
	const table = tables[ti];
	const th = table && table.tHead.rows[0].cells[col];
	if (!th?.dataset.type) return;
	const num = th.dataset.type === "num";
	const body = table.tBodies[0];
	const rows = [...body.rows].sort((a, b) => {
		const left = a.cells[col].dataset, right = b.cells[col].dataset;
		const d = num ? Number(left.v) - Number(right.v)
			: left.v.localeCompare(right.v) || (left.path || "").localeCompare(right.path || "");
		return dir === "asc" ? d : -d;
	});
	let next = body.firstElementChild;
	for (const row of rows) {
		if (row === next) next = next.nextElementSibling;
		else body.insertBefore(row, next);
	}
	table.tHead.querySelector("[aria-sort]")?.removeAttribute("aria-sort");
	th.setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
}
function restoreSort() {
	tables = [...content.querySelectorAll("table.sortable")];
	for (const [ti, s] of Object.entries(state.sort || {})) sortTable(Number(ti), s.col, s.dir);
}
content.addEventListener("click", e => {
	const action = e.target.closest("button[data-act]");
	if (action) {
		post({ type: action.dataset.act, key: action.dataset.key });
		return;
	}
	const th = e.target.closest("button.sort")?.closest("th");
	if (!th) return;
	const ti = tables.indexOf(th.closest("table"));
	const col = th.cellIndex;
	const current = th.getAttribute("aria-sort");
	const dir = current === "descending" ? "asc" : current === "ascending" || th.dataset.type === "num" ? "desc" : "asc";
	sortTable(ti, col, dir);
	state.sort = { ...(state.sort || {}), [ti]: { col, dir } };
	vscode.setState(state);
});
window.addEventListener("message", ({ data: update }) => {
	if (update?.type !== "dashboardUpdate") return;
	all.checked = update.includeAll;
	updateTime(update.at);
	if (content.dataset.contentId === update.contentId) return;
	const active = document.activeElement;
	const focused = document.hasFocus() && content.contains(active) ? active : null;
	const focusScroll = focused?.closest(".table-scroll")?.id;
	const open = document.getElementById("daily-usage")?.open;
	const scroll = new Map();
	for (const region of content.querySelectorAll(".table-scroll")) {
		if (region.scrollLeft || region.scrollTop) scroll.set(region.id, { left: region.scrollLeft, top: region.scrollTop });
	}
	content.innerHTML = update.html;
	content.dataset.contentId = update.contentId;
	restoreSort();
	const daily = document.getElementById("daily-usage");
	if (daily && open) daily.open = true;
	for (const [id, position] of scroll) document.getElementById(id)?.scrollTo(position);
	if (focused && document.hasFocus()) {
		const action = focused.dataset.act;
		const next = action
			? content.querySelector('button[data-act="' + action + '"][data-key="' + CSS.escape(focused.dataset.key) + '"]' + (focused.classList.contains("title") ? ".title" : ":not(.title)"))
			: document.getElementById(focused.id);
		const region = next?.closest(".table-scroll");
		if (region && next !== region) {
			// A changed column width can leave the restored action outside its scroller.
			const { left, right } = next.getBoundingClientRect();
			const start = region.getBoundingClientRect().left + region.clientLeft;
			const end = start + region.clientWidth;
			if (left < start) region.scrollLeft += left - start;
			else if (right > end) region.scrollLeft += Math.min(left - start, right - end);
		}
		// A removed row must not leave the keyboard on a different row's action.
		(next || (focusScroll && document.getElementById(focusScroll)) || content).focus({ preventScroll: true });
	}
});
updateTime(Number(updated.dataset.at));
restoreSort();
post({ type: "dashboardReady" });
`;
