// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { randomBytes } from "node:crypto";
import { Uri, type Webview } from "vscode";

export function chatPage(webview: Webview, extensionUri: Uri, version: string): string {
	const nonce = randomBytes(16).toString("base64");
	const js = webview.asWebviewUri(Uri.joinPath(extensionUri, "out", "webview.js"));
	const css = webview.asWebviewUri(Uri.joinPath(extensionUri, "out", "webview.css"));
	const emptyBanner = webview.asWebviewUri(Uri.joinPath(extensionUri, "docs", "images", "pilot-banner.svg"));
	const versionAttr = process.env.OMP_PILOT_SCREENSHOT === "1" ? ""
		: ` data-pilot-version="${version.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob: https:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>OMP Pilot</title>
</head>
<body data-empty-banner="${emptyBanner}"${versionAttr}>
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}
