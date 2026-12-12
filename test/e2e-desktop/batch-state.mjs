// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fixtureProcessEnv } from "../fixture-env.mjs";

// Observe desktop handoff without opening the developer's browser. Electron can use xdg-open or GIO.
function configureLinuxOpener(tmp, home, env) {
	const bin = path.join(tmp, "bin");
	const log = path.join(tmp, "open-external.json");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "xdg-open"), [
		"#!/usr/bin/env node",
		`require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));`,
		"",
	].join("\n"), { mode: 0o700 });
	env.PATH = `${bin}${path.delimiter}${env.PATH}`;
	const data = path.join(home, ".local", "share");
	const config = path.join(home, ".config");
	const applications = path.join(data, "applications");
	fs.mkdirSync(applications, { recursive: true });
	fs.mkdirSync(config, { recursive: true });
	fs.writeFileSync(path.join(applications, "omp-e2e-open.desktop"), [
		"[Desktop Entry]", "Type=Application", "Name=OMP Desktop Test Opener",
		`Exec=${JSON.stringify(path.join(bin, "xdg-open"))} %u`, "MimeType=x-scheme-handler/https;", "NoDisplay=true", "",
	].join("\n"));
	fs.writeFileSync(path.join(config, "mimeapps.list"), "[Default Applications]\nx-scheme-handler/https=omp-e2e-open.desktop;\n");
	Object.assign(env, { XDG_DATA_HOME: data, XDG_CONFIG_HOME: config, OMP_E2E_OPEN_EXTERNAL_LOG: log });
}

function configureLiveModel(model, home, env) {
	// Only explicit live runs receive provider credentials or network settings.
	for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	const agentDir = path.join(home, ".omp", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "models.yml"), [
		"providers:", "  plexus:", `    baseUrl: ${JSON.stringify(model.baseUrl)}`, "    apiKey: PLEXUS_API_KEY",
		"    api: openai-completions", "    models:", `      - id: ${JSON.stringify(model.id)}`, "",
	].join("\n"));
	Object.assign(env, { PI_CODING_AGENT_DIR: agentDir, PI_NO_TITLE: "1", PI_SLOW_MODEL: model.selector, PLEXUS_API_KEY: process.env.PLEXUS_API_KEY.trim() });
}

export function prepareBatch(tmp, { repo, product, batch, display, env, liveModel }) {
	const workspace = path.join(tmp, "workspace");
	const home = path.join(tmp, "home");
	const userData = path.join(tmp, "user-data");
	const extensions = path.join(tmp, "extensions");
	const ompHome = path.join(tmp, "omp-home");
	const fakeSessions = path.join(tmp, "fake-omp-pilot");
	for (const dir of [workspace, home, path.join(userData, "User"), extensions, ompHome, fakeSessions]) fs.mkdirSync(dir, { recursive: true });
	const baseEnv = fixtureProcessEnv(home);
	const editorEnv = {
		...baseEnv, ...display.env, ...env, OMP_E2E_EDITOR: product, OMP_E2E_BATCH: batch,
		FAKE_OMP_POLICY_ROOT: ompHome, OMP_PILOT_HOME: ompHome, FAKE_OMP_SESSIONS: fakeSessions,
		FAKE_OMP_LOG: path.join(tmp, "fake-omp.log"), FAKE_OMP_DELAY: "5",
		FAKE_OMP_STARTUP_NOTICES: JSON.stringify([{ source: "toolCommands", level: "info", message: "Tool commands: added mcp__vscode_definition" }]),
		OMP_E2E_WORKSPACE: workspace, OMP_E2E_STATE: path.join(tmp, "e2e-state.json"),
		OMP_E2E_RESULT: path.join(tmp, "e2e-result.json"), OMP_E2E_PROGRESS: path.join(tmp, "desktop-progress.log"),
		OMP_E2E_DEVTOOLS: path.join(userData, "DevToolsActivePort"), OMP_PILOT_NO_SERVER: "1",
	};
	let daemonEnv;
	if (liveModel) {
		const daemonDir = path.join(tmp, "omp-daemon");
		editorEnv.OMP_DAEMON_DIR = daemonDir;
		// Probe only this batch's daemon, without forwarding live credentials.
		daemonEnv = { ...baseEnv, PATH: editorEnv.PATH, OMP_DAEMON_DIR: daemonDir };
		configureLiveModel(liveModel, home, editorEnv);
	} else if (process.platform === "linux") configureLinuxOpener(tmp, home, editorEnv);
	if (process.platform === "win32") {
		editorEnv.APPDATA = path.join(home, "AppData", "Roaming");
		editorEnv.LOCALAPPDATA = path.join(home, "AppData", "Local");
		for (const dir of [editorEnv.APPDATA, editorEnv.LOCALAPPDATA]) fs.mkdirSync(dir, { recursive: true });
	}

	fs.writeFileSync(path.join(workspace, "existing.txt"), "original line\n");
	for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]]) {
		const r = spawnSync("git", args, { cwd: workspace, stdio: "inherit", timeout: 30_000, killSignal: "SIGKILL", env: { ...baseEnv, GIT_CONFIG_NOSYSTEM: "1" } });
		if (r.status !== 0) throw r.error ?? new Error(`git ${args.join(" ")} failed: ${r.status ?? r.signal}`);
	}
	fs.writeFileSync(path.join(userData, "User", "settings.json"), JSON.stringify({
		"ompPilot.path": liveModel ? "omp" : path.join(repo, "test", "fake-omp.mjs"),
		...(liveModel ? { "ompPilot.extraArgs": ["--model", `plexus/${liveModel.id}`, "--thinking", "off", "--tools", "read"] } : {}),
		"security.workspace.trust.enabled": false, "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off",
		"extensions.autoCheckUpdates": false, "extensions.autoUpdate": false, "files.autoSave": "off",
		"git.detectWorktrees": false, "window.dialogStyle": "custom", "window.menuStyle": "custom",
		"update.mode": "none", "files.simpleDialog.enable": true, "window.restoreWindows": "none", "chat.disableAIFeatures": true,
	}, null, 2));
	return { workspace, userData, extensions, editorEnv, daemonEnv, sessionsRoot: path.join(ompHome, "sessions") };
}
