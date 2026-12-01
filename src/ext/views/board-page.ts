// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { randomBytes } from "node:crypto";
import { Uri, type Webview } from "vscode";

export function boardPage(webview: Webview, extensionUri: Uri): string {
	const nonce = randomBytes(16).toString("base64");
	const js = webview.asWebviewUri(Uri.joinPath(extensionUri, "out", "kanban.js"));
	const css = webview.asWebviewUri(Uri.joinPath(extensionUri, "out", "kanban.css"));
	return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>OMP Pilot</title>
</head>
<body>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}
