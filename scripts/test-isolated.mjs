#!/usr/bin/env node
// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Interactive development window, not an extension-host test suite. Close it to clean up.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const originalHome = os.homedir();
// Match src/shared/launch.ts before HOME changes, including bun's executable directory.
const searchDirs = [
	...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
	path.join(originalHome, ".local", "bin"),
	path.join(originalHome, ".bun", "bin"),
	path.join(originalHome, ".npm-global", "bin"),
	"/opt/homebrew/bin",
	"/usr/local/bin",
	...(process.platform === "win32" && process.env.APPDATA ? [path.join(process.env.APPDATA, "npm")] : []),
].map(dir => path.resolve(dir));
const names = process.platform === "win32" ? ["omp.exe", "omp.cmd", "omp.bat", "omp"] : ["omp"];
const omp = searchDirs.flatMap(dir => names.map(name => path.join(dir, name))).find(candidate => {
	try {
		fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
		return fs.statSync(candidate).isFile();
	} catch {
		return false;
	}
});

let tmp;
let child;
let cleanupPromise;
let stopping = false;
const version = process.env.OMP_TEST_VSCODE_VERSION || "stable";
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
	process.on(signal, () => {
		if (stopping) return;
		stopping = true;
		console.log(`\n${signal}: stopping this isolated run…`);
		void cleanup().then(() => process.exit(code), error => {
			console.error(error);
			process.exit(code);
		});
	});
}

try {
	if (!omp) throw new Error("Could not find real OMP. Install omp and make it available on PATH before running npm run try.");
	if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
		throw new Error("This is an interactive VS Code window: run npm run try from a graphical desktop (DISPLAY or WAYLAND_DISPLAY required).");
	}
	console.log("Building OMP Pilot once…");
	const buildCode = await run(process.execPath, [path.join(repo, "build.mjs")], { cwd: repo, stdio: "inherit" });
	if (buildCode !== 0) {
		process.exitCode = buildCode;
	} else {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pilot-test-"));
		const dirs = Object.fromEntries(["user-data", "extensions", "workspace", "home", "config", "data", "cache", "state", "omp-home", "appdata", "localappdata"].map(name => [name, path.join(tmp, name)]));
		for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(path.join(dirs["user-data"], "User"));
		fs.writeFileSync(path.join(dirs["user-data"], "User", "settings.json"), JSON.stringify({
			"ompPilot.path": omp,
			"security.workspace.trust.enabled": false,
			"workbench.startupEditor": "none",
			"window.restoreWindows": "none",
			"telemetry.telemetryLevel": "off",
			"extensions.autoCheckUpdates": false,
			"extensions.autoUpdate": false,
			"update.mode": "none",
			"chat.disableAIFeatures": true,
		}, null, 2));
		const env = { ...process.env };
		// Do not inherit a parent OMP session, profile, state location or VS Code IPC connection.
		for (const key of Object.keys(env)) {
			if (/^(OMP_|PI_|VSCODE_)/i.test(key) || key === "ELECTRON_RUN_AS_NODE") delete env[key];
		}
		Object.assign(env, {
			HOME: dirs.home,
			USERPROFILE: dirs.home,
			APPDATA: dirs.appdata,
			LOCALAPPDATA: dirs.localappdata,
			XDG_CONFIG_HOME: dirs.config,
			XDG_DATA_HOME: dirs.data,
			XDG_CACHE_HOME: dirs.cache,
			XDG_STATE_HOME: dirs.state,
			OMP_PILOT_HOME: dirs["omp-home"],
			PI_CONFIG_DIR: ".omp",
			PI_CODING_AGENT_DIR: path.join(dirs.home, ".omp", "agent"),
		});
		const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
		env[pathKey] = [...new Set(searchDirs)].join(path.delimiter);
		if (process.platform === "win32") {
			const { root } = path.parse(dirs.home);
			env.HOMEDRIVE = root.replace(/[\\/]$/, "");
			env.HOMEPATH = dirs.home.slice(env.HOMEDRIVE.length);
		}
		console.log(`\nReal OMP: ${omp}\nIsolated run: ${tmp}\nWorkspace: ${dirs.workspace}\nVS Code data: ${dirs["user-data"]}\nOMP config: ${env.PI_CODING_AGENT_DIR}\nPilot state/logs: ${dirs["omp-home"]}`);
		console.log("Open the OMP Pilot sidebar or run a ‘Pilot:’ command from the Command Palette.\nNo existing settings or credential files are copied. Configure/login inside this window if needed.\nProvider credentials already in the shell environment remain available.\nClose the new window to finish; Ctrl+C also stops its background sessions and deletes this temporary state.\nThis isolates application state, not filesystem access or network activity.\n");
		if (process.platform === "linux") console.log("This development window runs without the Electron sandbox. Use only trusted content.");
		const vscode = await downloadAndUnzipVSCode({ version, cachePath: path.join(repo, ".vscode-test") });
		if (!stopping) {
			process.exitCode = await run(vscode, [
				dirs.workspace,
				`--extensionDevelopmentPath=${repo}`,
				`--user-data-dir=${dirs["user-data"]}`,
				`--extensions-dir=${dirs.extensions}`,
				"--disable-extensions",
				"--disable-gpu",
				"--new-window",
				"--wait",
				...(process.platform === "linux" ? [
					`--ozone-platform=${env.WAYLAND_DISPLAY ? "wayland" : "x11"}`,
					"--password-store=basic", "--no-sandbox",
				] : process.platform === "darwin" ? ["--use-mock-keychain"] : []),
			], { cwd: dirs.workspace, env, stdio: "inherit" });
		}
	}
} catch (error) {
	console.error(`[isolated] ${error?.stack ?? error}`);
	process.exitCode = 1;
} finally {
	try {
		await cleanup();
	} catch (error) {
		console.error(`[isolated] Cleanup failed: ${error?.message ?? error}`);
		process.exitCode = 1;
	}
}

function run(command, args, options) {
	return new Promise((resolve, reject) => {
		const current = spawn(command, args, options);
		child = current;
		current.once("error", reject);
		current.once("close", (code, signal) => {
			if (child === current) child = undefined;
			if (signal) reject(new Error(`${command} exited on ${signal}`));
			else resolve(code ?? 1);
		});
	});
}

/** A process snapshot avoids killing by executable name or trusting a stale meta.json pid. */
function processes() {
	if (process.platform === "win32") {
		const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,@{Name='Start';Expression={$_.CreationDate.ToUniversalTime().Ticks.ToString()}} | ConvertTo-Json -Compress"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
		if (result.status !== 0) throw new Error("Cannot inspect run-owned processes with PowerShell; temporary state retained.");
		const rows = JSON.parse(result.stdout || "[]");
		return (Array.isArray(rows) ? rows : [rows]).map(row => ({ pid: row.ProcessId, parent: row.ParentProcessId, command: row.CommandLine ?? "", start: row.Start }));
	}
	const result = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,stat=,lstart=,command="], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
	if (result.status !== 0) throw new Error("Cannot inspect run-owned processes with ps; temporary state retained.");
	return result.stdout.split("\n").flatMap(line => {
		const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/.exec(line);
		return match && !match[3].startsWith("Z") ? [{ pid: Number(match[1]), parent: Number(match[2]), start: match[4], command: match[5] }] : [];
	});
}

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function hasRunEnvironment(pid) {
	if (process.platform === "linux") {
		try {
			return fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`OMP_PILOT_HOME=${path.join(tmp, "omp-home")}`);
		} catch {
			return false;
		}
	}
	if (process.platform === "darwin") {
		const result = spawnSync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });
		return result.status === 0 && result.stdout.includes(`OMP_PILOT_HOME=${path.join(tmp, "omp-home")}`);
	}
	return false;
}

function cleanup() {
	return cleanupPromise ??= (async () => {
		if (!tmp && !child) return;
		const owned = new Map();
		function collect() {
			const rows = processes();
			const server = tmp && readJson(path.join(tmp, "omp-home", "server.pid"));
			// Do not claim all direct children: this snapshot includes its own transient ps process.
			for (const row of rows) {
				if (row.pid === process.pid || row.pid <= 1) continue;
				const serverMatches = row.pid === server?.pid && row.command.includes(path.join(repo, "out", "server.js")) && (hasRunEnvironment(row.pid) || (process.platform === "win32" && server.start === `win32:${row.start}`));
				if ((child && child.exitCode === null && child.signalCode === null && row.pid === child.pid) || (tmp && row.command.includes(tmp)) || serverMatches) owned.set(row.pid, row);
			}
			// Detached hosts and their subprocesses belong to this run too, not just Electron.
			let added;
			do {
				added = false;
				for (const row of rows) {
					const parent = rows.find(candidate => candidate.pid === row.parent);
					const originalParent = owned.get(row.parent);
					if (row.pid > 1 && row.pid !== process.pid && !owned.has(row.pid) && parent && originalParent?.start === parent.start && originalParent.command === parent.command) {
						owned.set(row.pid, row);
						added = true;
					}
				}
			} while (added);
			return rows.filter(row => {
				const original = owned.get(row.pid);
				return original && original.start === row.start && original.command === row.command;
			});
		}
		function signal(rows, name) {
			for (const row of rows.reverse()) {
				try {
					process.kill(row.pid, name);
				} catch (error) {
					if (error.code !== "ESRCH") throw error;
				}
			}
		}
		signal(collect(), "SIGTERM");
		await sleep(500);
		signal(collect(), "SIGKILL");
		for (let attempt = 0; attempt < 20; attempt++) {
			const remaining = collect();
			if (remaining.length === 0) {
				if (tmp) {
					fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
					console.log(`[isolated] Removed ${tmp}`);
				}
				return;
			}
			signal(remaining, "SIGKILL");
			await sleep(100);
		}
		throw new Error(`Run-owned processes did not exit; state retained at ${tmp ?? "(build only)"}.`);
	})();
}
