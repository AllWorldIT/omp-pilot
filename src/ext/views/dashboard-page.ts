// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as crypto from "node:crypto";
import * as path from "node:path";
import type * as vscode from "vscode";
import type { SessionMeta } from "../../shared/protocol";
import { formatCost, formatTokens, type Summary, type Totals } from "../transcripts";

interface DashboardSnapshot {
	at: number;
	includeAll: boolean;
	summary: Summary<{ key: string; title: string; cwd: string; project: string; file: string; meta?: Pick<SessionMeta, "status"> }>;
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

function th(label: string, type: "num" | "str" = "num"): string {
	return `<th data-type="${type}" class="${type}" tabindex="0">${label}</th>`;
}

function shortProject(p: string): string {
	return path.basename(p) || p;
}

export function dashboardHtml(webview: vscode.Webview, snap: DashboardSnapshot): string {
	const nonce = crypto.randomBytes(16).toString("base64");
	const { summary: s, includeAll } = snap;
	const toolbar = `<div class="toolbar"><h1>omp usage</h1>
<label title="Also count omp sessions run without OMP Pilot (plain omp in a terminal), from ~/.omp/agent/sessions"><input type="checkbox" id="all"${includeAll ? " checked" : ""}> Include terminal sessions</label>
<button id="search" class="secondary">Search history…</button><button id="refresh">Refresh</button>
<span class="muted">Updated ${esc(new Date(snap.at).toLocaleTimeString())}</span></div>`;
	if (s.periods.all.turns === 0) {
		const none = includeAll ? "No omp transcripts with usage were found." : "No usage recorded by OMP Pilot yet. Tick “Include terminal sessions” to count omp sessions run elsewhere.";
		return page(webview, `${toolbar}<p class="muted">${none}</p>`, nonce, SCRIPT);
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
	const chart = `<h2>Per day <span class="muted">(${byCost ? "cost" : "tokens"}, last ${s.days.length} days)</span></h2><div class="chart">${bars}</div>`;

	const projects = `<h2>Projects</h2><table class="sortable"><thead><tr>${th("Project", "str")}${th("Sessions")}${th("Calls")}${th("Tokens")}${th("Cost")}</tr></thead><tbody>${s.projects
		.map(p => `<tr><td data-v="${esc(p.project)}" title="${esc(p.project)}">${esc(shortProject(p.project))}</td>${num(p.sessions, String(p.sessions))}${num(p.turns, String(p.turns))}${num(p.tokens, formatTokens(p.tokens))}${num(p.cost, formatCost(p.cost))}</tr>`)
		.join("")}</tbody></table>`;

	const allCost = s.periods.all.cost || 1;
	const models = `<h2>Models</h2><table class="sortable"><thead><tr>${th("Model", "str")}${th("Calls")}${th("Tokens")}${th("Cost")}${th("Share")}</tr></thead><tbody>${s.models
		.map(m => {
			const share = s.periods.all.cost > 0 ? m.cost / allCost : 0;
			return `<tr><td data-v="${esc(m.model)}">${esc(m.model)}</td>${num(m.turns, String(m.turns))}${num(m.tokens, formatTokens(m.tokens))}${num(m.cost, formatCost(m.cost))}<td class="num" data-v="${share}"><span class="share"><span style="width:${Math.round(share * 100)}%"></span></span> ${Math.round(share * 100)}%</td></tr>`;
		})
		.join("")}</tbody></table>`;

	const sessionRows = s.sessions
		.map(x => {
			const r = x.source;
			const status = r.meta?.status ?? "terminal";
			const actions = r.meta
				? `<button class="link" data-act="open" data-key="${esc(r.key)}">Open</button>${status === "stopped" && r.file ? ` <button class="link" data-act="resume" data-key="${esc(r.key)}">Resume</button>` : ""}`
				: r.cwd
					? `<button class="link" data-act="resume" data-key="${esc(r.key)}" title="Resume this transcript in a background session">Resume</button>`
					: "";
			const titleCell = r.meta ? `<button class="link title" data-act="open" data-key="${esc(r.key)}">${esc(r.title)}</button>` : `<span class="title">${esc(r.title)}</span>`;
			return `<tr><td data-v="${esc(r.title.toLowerCase())}" title="${esc(r.file || r.cwd)}">${titleCell}</td><td data-v="${status}"><span class="badge ${status}">${status}</span></td><td data-v="${esc(r.project)}" title="${esc(r.cwd)}">${esc(shortProject(r.project))}</td><td data-v="${esc(x.models.join(", "))}" class="models">${esc(x.models.map(m => m.split("/").pop() ?? m).join(", "))}</td>${num(x.total.turns, String(x.total.turns))}${num(x.total.tokens, formatTokens(x.total.tokens))}${num(x.total.cost, formatCost(x.total.cost))}${num(x.today.cost, x.today.turns ? formatCost(x.today.cost) : "")}${num(x.last, x.last ? esc(new Date(x.last).toLocaleString()) : "")}<td class="actions">${actions}</td></tr>`;
		})
		.join("");
	const sessionsTable = `<h2>Sessions <span class="muted">(${s.sessions.length})</span></h2><table class="sortable" id="sessions"><thead><tr>${th("Session", "str")}${th("Status", "str")}${th("Project", "str")}${th("Models", "str")}${th("Calls")}${th("Tokens")}${th("Cost")}${th("Today")}${th("Last active")}<th></th></tr></thead><tbody>${sessionRows}</tbody></table>`;

	const note = `<p class="muted small">From omp transcripts (incl. subagents and side calls). Costs are omp's own estimates.</p>`;
	return page(webview, `${toolbar}${cards}${chart}<div class="grid"><section>${projects}</section><section>${models}</section></div>${sessionsTable}${note}`, nonce, SCRIPT);
}

const STYLE = `
body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);padding:0 20px 24px;line-height:1.4}
h1{font-size:1.4em;margin:0 12px 0 0;font-weight:600}h2{font-size:1.1em;margin:24px 0 8px;font-weight:600}
.muted{color:var(--vscode-descriptionForeground)}.small{font-size:.9em;margin-top:20px}
.toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:16px 0 8px;position:sticky;top:0;background:var(--vscode-editor-background);z-index:1}
.toolbar .muted{margin-left:auto}
button{font:inherit;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:none;padding:4px 12px;border-radius:2px;cursor:pointer}
button:hover{background:var(--vscode-button-hoverBackground)}
button.secondary{color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
button.secondary:hover{background:var(--vscode-button-secondaryHoverBackground)}
button.link{background:none;color:var(--vscode-textLink-foreground);padding:0}button.link:hover{text-decoration:underline;background:none}
button.title{color:var(--vscode-foreground);text-align:left}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-top:8px}
.card{border:1px solid var(--vscode-panel-border,var(--vscode-widget-border,transparent));background:var(--vscode-sideBar-background,transparent);border-radius:4px;padding:12px}
.card .label{color:var(--vscode-descriptionForeground);font-size:.9em}.card .cost{font-size:1.8em;font-weight:600;margin:2px 0}
.chart{display:flex;align-items:flex-end;gap:3px;height:140px;padding-bottom:18px;border-bottom:1px solid var(--vscode-panel-border,transparent)}
.col{flex:1;height:100%;display:flex;flex-direction:column;justify-content:flex-end;position:relative;min-width:6px}
.bar{background:var(--vscode-charts-blue,var(--vscode-progressBar-background));border-radius:2px 2px 0 0;min-height:0}
.col:hover .bar{opacity:.75}
.tick{position:absolute;bottom:-18px;left:50%;transform:translateX(-50%);font-size:.8em;color:var(--vscode-descriptionForeground);white-space:nowrap}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:0 24px}
table{border-collapse:collapse;width:100%}
th,td{padding:4px 8px;border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.2));text-align:left;vertical-align:top}
th{font-weight:600;cursor:pointer;user-select:none;white-space:nowrap}th:empty{cursor:default}
th.num,td.num{text-align:right;white-space:nowrap}
th[data-dir="asc"]::after{content:" ▲"}th[data-dir="desc"]::after{content:" ▼"}
tbody tr:hover{background:var(--vscode-list-hoverBackground)}
td.models{color:var(--vscode-descriptionForeground)}td.actions{white-space:nowrap}
.badge{font-size:.85em;padding:0 6px;border-radius:8px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.badge.stopped,.badge.terminal{background:none;color:var(--vscode-descriptionForeground);border:1px solid var(--vscode-panel-border,rgba(128,128,128,.4))}
.badge.working,.badge.starting{background:var(--vscode-charts-blue)}.badge.waiting{background:var(--vscode-charts-orange)}
.share{display:inline-block;width:60px;height:6px;background:var(--vscode-editorWidget-background,rgba(128,128,128,.2));vertical-align:middle;border-radius:3px;overflow:hidden}
.share span{display:block;height:100%;background:var(--vscode-charts-purple,var(--vscode-progressBar-background))}
`;

// Sorting (state survives re-renders via setState) and actions posted back to the extension.
const SCRIPT = `
const vscode = acquireVsCodeApi();
const state = vscode.getState() || {};
const post = m => vscode.postMessage(m);
document.getElementById("refresh").onclick = () => post({ type: "refresh" });
document.getElementById("search").onclick = () => post({ type: "search" });
document.getElementById("all").onchange = e => post({ type: "includeAll", value: e.target.checked });
document.body.addEventListener("click", e => {
	const b = e.target.closest("button[data-act]");
	if (b) post({ type: b.dataset.act, key: b.dataset.key });
});
const tables = [...document.querySelectorAll("table.sortable")];
function sortTable(ti, col, dir) {
	const table = tables[ti];
	const th = table && table.tHead.rows[0].cells[col];
	if (!th) return;
	const num = th.dataset.type === "num";
	const body = table.tBodies[0];
	const val = r => r.cells[col].dataset.v || "";
	const rows = [...body.rows].sort((a, b) => {
		const d = num ? Number(val(a)) - Number(val(b)) : val(a).localeCompare(val(b));
		return dir === "asc" ? d : -d;
	});
	for (const r of rows) body.appendChild(r);
	for (const c of table.tHead.rows[0].cells) delete c.dataset.dir;
	th.dataset.dir = dir;
}
tables.forEach((table, ti) => {
	[...table.tHead.rows[0].cells].forEach((th, col) => {
		if (!th.dataset.type) return;
		const activate = () => {
			const dir = th.dataset.dir === "desc" ? "asc" : th.dataset.dir === "asc" ? "desc" : th.dataset.type === "num" ? "desc" : "asc";
			sortTable(ti, col, dir);
			state.sort = { ...(state.sort || {}), [ti]: { col, dir } };
			vscode.setState(state);
		};
		th.addEventListener("click", activate);
		th.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(); } });
	});
});
for (const [ti, s] of Object.entries(state.sort || {})) sortTable(Number(ti), s.col, s.dir);
`;
