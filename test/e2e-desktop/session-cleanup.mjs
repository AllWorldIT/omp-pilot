// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

export function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}

function pidAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		if (process.platform === "linux") {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat[stat.lastIndexOf(")") + 2] !== "Z";
		}
		if (process.platform === "win32") return true;
		const row = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 });
		if (row.error) throw row.error;
		return row.status === 0 && !row.stdout.trimStart().startsWith("Z");
	} catch (error) {
		if (error.code === "ESRCH" || error.code === "ENOENT") return false;
		throw error;
	}
}

async function waitUntil(check, timeoutMs) {
	const end = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= end) return false;
		await sleep(100);
	}
	return true;
}

function windowsProcessCommand(pid) {
	return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], { encoding: "utf8", timeout: 5000 });
}

// Unix process environments carry both private roots; Windows host arguments carry its unique --cwd workspace.
function belongsToBatch(pid, tmp) {
	if (process.platform === "linux") {
		try {
			const env = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
			return env.includes(`OMP_PILOT_HOME=${path.join(tmp, "omp-home")}`) &&
				env.includes(`OMP_E2E_WORKSPACE=${path.join(tmp, "workspace")}`);
		} catch (error) {
			if (["ESRCH", "ENOENT", "EACCES", "EPERM"].includes(error.code)) return false;
			throw error;
		}
	}
	const row = process.platform === "win32"
		? windowsProcessCommand(pid)
		: spawnSync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 });
	if (row.error) throw row.error;
	if (row.status !== 0) return false;
	if (process.platform === "win32") {
		const workspace = path.join(tmp, "workspace");
		return row.stdout.includes(`--cwd ${workspace}`) || row.stdout.includes(`--cwd "${workspace}"`);
	}
	return row.stdout.includes(`OMP_PILOT_HOME=${path.join(tmp, "omp-home")}`) &&
		row.stdout.includes(`OMP_E2E_WORKSPACE=${path.join(tmp, "workspace")}`);
}

function batchProcesses(tmp) {
	if (process.platform === "linux") {
		return fs.readdirSync("/proc").flatMap(entry => {
			if (!/^\d+$/.test(entry)) return [];
			const pid = Number(entry);
			// Shared runners expose other users' PIDs. Even kill(pid, 0) can fail with EPERM.
			return belongsToBatch(pid, tmp) && pidAlive(pid) ? [pid] : [];
		});
	}
	if (process.platform === "win32") {
		const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*--cwd*' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"], { encoding: "utf8", timeout: 5000 });
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`Could not inspect desktop batch processes: ${result.stderr}`);
		if (!result.stdout.trim()) return [];
		const rows = JSON.parse(result.stdout);
		return (Array.isArray(rows) ? rows : [rows]).flatMap(row => {
			const pid = Number(row.ProcessId);
			return typeof row.CommandLine === "string" && belongsToBatch(pid, tmp) ? [pid] : [];
		});
	}
	const result = spawnSync("ps", ["eww", "-A", "-o", "pid=,command="], { encoding: "utf8", timeout: 5000 });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`Could not inspect desktop batch processes: ${result.stderr}`);
	const marker = `OMP_PILOT_HOME=${path.join(tmp, "omp-home")}`;
	const workspace = `OMP_E2E_WORKSPACE=${path.join(tmp, "workspace")}`;
	return result.stdout.split("\n").flatMap(line => {
		if (!line.includes(marker) || !line.includes(workspace)) return [];
		const pid = Number(line.trimStart().split(/\s+/, 1)[0]);
		return Number.isSafeInteger(pid) && pidAlive(pid) ? [pid] : [];
	});
}

export async function stopBatchDaemon(tmp, env) {
	if (!env.OMP_DAEMON_DIR || !fs.existsSync(env.OMP_DAEMON_DIR)) return;
	const windows = process.platform === "win32";
	// `omp ps` authenticates against the private daemon and never starts one. The
	// Windows command shell also supports npm's omp.cmd shim (the command is fixed).
	const result = spawnSync("omp", ["ps", "--json"], { env, cwd: tmp, encoding: "utf8", shell: windows, timeout: 5000, killSignal: "SIGKILL" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`Could not query the private OMP daemon (omp ps exited with ${result.status ?? result.signal})`);
	let pid;
	try { pid = JSON.parse(result.stdout).daemon?.pid; }
	catch { throw new Error("Invalid private OMP daemon status response"); }
	if (pid === undefined) return;
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid private OMP daemon PID");
	if (!pidAlive(pid)) return;
	if (!isOmpDaemonWorker(pid) || (!windows && !belongsToBatch(pid, tmp))) {
		if (!pidAlive(pid)) return;
		throw new Error(`Could not verify ownership of OMP daemon ${pid} for ${tmp}`);
	}
	try { process.kill(pid, "SIGTERM"); }
	catch (error) { if (error.code !== "ESRCH") throw error; }
	if (!await waitUntil(() => !pidAlive(pid), 5000)) throw new Error(`Private OMP daemon ${pid} did not stop`);
}

function isOmpDaemonWorker(pid) {
	const worker = "__omp_worker_daemon";
	if (process.platform === "linux") {
		try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(worker); }
		catch (error) {
			if (error.code === "ESRCH" || error.code === "ENOENT") return false;
			throw error;
		}
	}
	const row = process.platform === "win32"
		? windowsProcessCommand(pid)
		: spawnSync("ps", ["ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 });
	if (row.error) throw row.error;
	return row.status === 0 && new RegExp(`\\s"?${worker}"?$`).test(row.stdout.trimEnd());
}

function sessionProcesses(sessionsRoot, tmp) {
	const candidates = new Set();
	if (fs.existsSync(sessionsRoot)) {
		for (const id of fs.readdirSync(sessionsRoot)) {
			const meta = readJson(path.join(sessionsRoot, id, "meta.json"));
			candidates.add(meta?.pid);
			candidates.add(meta?.ompPid);
		}
	}
	const live = [...candidates].filter(pidAlive);
	const unverified = live.filter(pid => !belongsToBatch(pid, tmp));
	if (unverified.length) throw new Error(`Could not verify ownership of session processes for ${tmp}: ${unverified.join(", ")}`);
	return live;
}

export async function reapSessionProcesses(sessionsRoot, tmp, { abnormal = false } = {}) {
	const killed = new Set();
	const stop = () => {
		// A crashed editor can leave both published and unpublished hosts. Discover them by ownership, not stale metadata.
		const owned = abnormal ? batchProcesses(tmp) : sessionProcesses(sessionsRoot, tmp);
		for (const pid of owned) {
			try {
				process.kill(pid, "SIGKILL");
				killed.add(pid);
			} catch (error) {
				if (error.code !== "ESRCH") throw error;
			}
		}
		return owned;
	};
	if (!abnormal) {
		stop();
		if (!await waitUntil(() => [...killed].every(pid => !pidAlive(pid)), 5000)) {
			throw new Error(`Failed to stop processes owned by ${tmp}: ${[...killed].filter(pidAlive).join(", ")}`);
		}
		return [...killed];
	}
	let quietScans = 0;
	const deadline = Date.now() + 5000;
	while (quietScans < 5 && Date.now() < deadline) {
		const owned = stop();
		quietScans = owned.length ? 0 : quietScans + 1;
		if (quietScans < 5) await sleep(100);
	}
	if (quietScans < 5) throw new Error(`Failed to stop processes owned by ${tmp}: ${[...killed].filter(pidAlive).join(", ")}`);
	return [...killed];
}

/** This case deliberately leaves a host alive. It belongs to this batch until post-exit reattachment finishes. */
export async function checkSurvivor(state, sessionsRoot, signal) {
	const metaPath = path.join(sessionsRoot, state.id, "meta.json");
	const requireState = (ok, detail) => { if (!ok) throw new Error(`Post-exit reattachment: ${detail}`); };
	requireState(pidAlive(state.pid) && pidAlive(state.ompPid), "session host or OMP did not survive editor exit");
	const meta = readJson(metaPath);
	requireState(meta && meta.status !== "stopped" && meta.pid === state.pid, "session metadata is not running");

	const socket = net.createConnection({ path: state.socket, signal });
	const lines = readline.createInterface({ input: socket, crlfDelay: Infinity });
	const messages = lines[Symbol.asyncIterator]();
	const send = message => socket.write(`${JSON.stringify(message)}\n`);
	const deadline = (stage, ms) => setTimeout(() => socket.destroy(new Error(`Timed out ${stage}`)), ms);
	let timer = deadline("connecting to the surviving host", 5000);
	async function next(predicate, stage, ms) {
		clearTimeout(timer);
		timer = deadline(stage, ms);
		for (;;) {
			const { value, done } = await messages.next();
			if (done) throw new Error(`Surviving host disconnected ${stage}`);
			if (!value.trim()) continue;
			const message = JSON.parse(value);
			if (predicate(message)) return message;
		}
	}
	try {
		await once(socket, "connect");
		send({ t: "hello", client: "e2e-runner", protocolVersion: state.protocolVersion });
		const snapshot = await next(m => m.t === "snapshot", "waiting for the snapshot", 5000);
		requireState(snapshot.meta?.id === state.id && Array.isArray(snapshot.messages), "wrong or missing snapshot");
		requireState(JSON.stringify(snapshot.messages).includes("write hello.txt hi"), "transcript lost after editor exit");
		send({ t: "stop" });
		await next(m => m.t === "meta" && m.meta.status === "stopped", "stopping the surviving host", 15000);
	} finally {
		clearTimeout(timer);
		lines.close();
		socket.destroy();
	}
	requireState(await waitUntil(() => !pidAlive(state.pid) && !pidAlive(state.ompPid) && !fs.existsSync(state.socket), 15000), "host, OMP or socket still alive after stop");
	const finalMeta = readJson(metaPath);
	requireState(finalMeta?.status === "stopped" && finalMeta.exitReason === "stopped", "session metadata did not record stop");
	console.log(`Post-exit reattachment passed: session ${state.id} retained its transcript and stopped`);
}
