// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionMeta } from "../shared/protocol";
import { supportedLinkKind } from "../shared/link-kind";
import { fileLinkPosition, resolveArtifactPath } from "../shared/link-policy";
import { openFile } from "./diff";
import { plain } from "./plain";
import { resolveOmpPath } from "./sessions";


/** `<session>.jsonl` → `<session>/`: where omp keeps artifacts and the `local://` root. */
function artifactsDir(meta: SessionMeta | undefined): string | undefined {
	return meta?.ompSessionFile?.replace(/\.jsonl$/, "");
}


async function showText(text: string, language = "markdown"): Promise<void> {
	const doc = await vscode.workspace.openTextDocument({ content: text, language });
	await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Active });
}

function ompRead(url: string, cwd: string): Promise<string> {
	const omp = resolveOmpPath();
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	if (!omp) {
		reject(new Error("omp executable not found"));
		return promise;
	}
	execFile(omp, ["read", url], { cwd, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
		if (err && !stdout) reject(new Error(stderr.trim() || err.message));
		else resolve(stdout);
	});
	return promise;
}

/** Open explicit file/web/native read links; transcript text never authorizes commands/devices. */
export async function openLink(url: string, meta: SessionMeta | undefined, chatColumn?: vscode.ViewColumn): Promise<void> {
	try {
		const kind = supportedLinkKind(url);
		if (!kind) throw new Error("Unsupported link. Only files, http(s) and supported native read links may be opened. Use the Command Palette's OMP Pilot commands for login, setup or doctor actions.");
		const cwd = meta?.cwd ?? os.homedir();
		if (kind === "path") {
			const position = fileLinkPosition(url);
			const abs = path.resolve(cwd, position.file.replace(/^~\//, `${os.homedir()}/`));
			await openFile(abs, position.line, position.column, chatColumn);
			return;
		}
		if (kind === "web") {
			await openUrlFromOmp(url);
			return;
		}
		if (kind === "file") {
			const uri = vscode.Uri.parse(url, true);
			const position = fileLinkPosition(uri.fragment ? `${uri.fsPath}#${uri.fragment}` : uri.fsPath);
			await openFile(position.file, position.line, position.column, chatColumn);
			return;
		}
		const scheme = url.slice(0, url.indexOf(":")).toLowerCase();
		const dir = artifactsDir(meta);
		if (scheme === "local" || scheme === "artifact") {
			if (!dir) throw new Error("This session has no artifact directory yet.");
			const rest = url.slice(url.indexOf(":") + 3).split("?")[0];
			const position = fileLinkPosition(rest);
			let relative: string;
			if (scheme === "local") {
				const localRoot = path.join(dir, "local");
				await resolveArtifactPath(dir, "local");
				const file = await resolveArtifactPath(localRoot, position.file);
				if (!fs.existsSync(file)) throw new Error("This artifact file is not available.");
				await openFile(file, position.line, position.column, chatColumn);
				return;
			}
			else {
				const id = position.file.split("/")[0];
				if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid artifact identifier");
				const hit = fs.existsSync(dir) ? fs.readdirSync(dir).find(f => f.startsWith(`${id}.`)) : undefined;
				if (!hit) throw new Error("This artifact is not available in this session.");
				relative = encodeURIComponent(hit);
			}
			const file = await resolveArtifactPath(dir, relative);
			if (!fs.existsSync(file)) throw new Error("This artifact file is not available.");
			await openFile(file, position.line, position.column, chatColumn);
			return;
		}
		await showText(await ompRead(url, cwd));
	} catch (error) {
		void vscode.window.showWarningMessage(plain(`Could not open link: ${error instanceof Error ? error.message : String(error)}`));
	}
}

/**
 * omp's `open_url` request (a login page, a docs link): opened only for http(s), and only after the
 * user agrees, since whatever drives the agent can make it ask.
 */
export async function openUrlFromOmp(url: string): Promise<void> {
	if (supportedLinkKind(url) !== "web") {
		void vscode.window.showWarningMessage("OMP Pilot opens external links only for valid http(s) URLs.");
		return;
	}
	const uri = vscode.Uri.parse(url, true);
	const pick = await vscode.window.showInformationMessage(plain(`omp wants to open ${url}`), "Open", "Copy Link");
	if (pick === "Open") await vscode.env.openExternal(uri);
	else if (pick === "Copy Link") await vscode.env.clipboard.writeText(url);
}
