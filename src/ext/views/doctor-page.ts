// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { ICON, redact, summary, type Fix, type Report } from "../doctor-report";

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function commandLink(fix: Fix): string {
	return `command:${fix.command}${fix.args?.length ? `?${encodeURIComponent(JSON.stringify(fix.args))}` : ""}`;
}

/** Commands the report may link to (the webview only enables these). */
export function reportCommands(report: Report): string[] {
	const ids = new Set(["ompPilot.doctor", "ompPilot.copyDiagnostics", "ompPilot.reportIssue"]);
	for (const s of report.sections) for (const c of s.checks) for (const f of c.fixes ?? []) ids.add(f.command);
	return [...ids];
}

/** Self-contained page for the Doctor webview: no scripts; fixes are command links. */
export function reportToHtml(report: Report, home?: string): string {
	const { errors, warnings } = summary(report);
	const clean = (s: string) => escapeHtml(redact(s, home));
	const parts: string[] = [];
	for (const section of report.sections) {
		parts.push(`<h2>${escapeHtml(section.title)}</h2><ul>`);
		for (const c of section.checks) {
			parts.push(`<li class="${c.level}"><span class="icon">${ICON[c.level]}</span><div class="check"><div class="title">${clean(c.title)}</div>`);
			if (c.detail) parts.push(`<div class="detail">${clean(c.detail).replace(/\n/g, "<br>")}</div>`);
			if (c.code) parts.push(`<pre>${clean(c.code)}</pre>`);
			if (c.fixes?.length) parts.push(`<div class="fixes">${c.fixes.map(fx => `<a class="button" href="${escapeHtml(commandLink(fx))}">${escapeHtml(fx.label)}</a>`).join("")}</div>`);
			parts.push("</div></li>");
		}
		parts.push("</ul>");
	}
	const headline = errors || warnings ? `${errors} error(s), ${warnings} warning(s)` : "Everything looks good";
	return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';"><style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:0 20px 24px;line-height:1.5;max-width:960px}
h1{font-size:1.5em;margin-bottom:0}h2{font-size:1.1em;margin:1.4em 0 .4em;border-bottom:1px solid var(--vscode-widget-border,#8884);padding-bottom:4px}
ul{list-style:none;padding:0;margin:0}li{display:flex;gap:10px;padding:6px 0}.icon{width:1.4em;flex:none}.check{min-width:0}
.title,.detail{overflow-wrap:anywhere}.title{font-weight:600}.detail{color:var(--vscode-descriptionForeground);font-size:.95em}
pre{background:var(--vscode-textCodeBlock-background);padding:8px;overflow:auto;font-size:.85em;max-height:280px}
.fixes{margin-top:4px;display:flex;gap:8px;flex-wrap:wrap}.toolbar{display:flex;gap:8px;margin:12px 0}
a.button{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);padding:2px 10px;border-radius:3px;text-decoration:none}
a.button:hover{background:var(--vscode-button-secondaryHoverBackground)}a.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
</style></head><body><h1>OMP Pilot Doctor</h1><p class="detail">${escapeHtml(headline)} · ${escapeHtml(new Date(report.generatedAt).toLocaleString())}</p>
<div class="toolbar"><a class="button primary" href="command:ompPilot.doctor">Re-run</a><a class="button" href="command:ompPilot.copyDiagnostics">Copy diagnostics</a><a class="button" href="command:ompPilot.reportIssue">Open local diagnostics</a></div>
${parts.join("\n")}</body></html>`;
}
