// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fixtureDisplayEnv, fixtureProcessEnv } from "../fixture-env.mjs";

const screenSize = "1280x1024";
const viewerTitle = "Desktop E2E (read-only)";
const startupMs = 8_000;
const shutdownMs = 1_000;

function nativeDisplayEnv() {
	const env = fixtureDisplayEnv();
	// The editor gets a fixture HOME, so preserve Xlib's native auth-file fallback explicitly.
	if (env.DISPLAY) env.XAUTHORITY = env.XAUTHORITY ? resolve(env.XAUTHORITY) : join(homedir(), ".Xauthority");
	return env;
}

function hasWayland(env) {
	return Boolean(env.WAYLAND_DISPLAY && (isAbsolute(env.WAYLAND_DISPLAY) || isAbsolute(env.XDG_RUNTIME_DIR ?? "")));
}

function viewerEnv(native, home) {
	// Do not accept TCP/SSH-forwarded X displays for the local-only viewer.
	if (/^(?:unix\/|unix)?:\d+(?:\.\d+)?$/.test(native.DISPLAY ?? "")) {
		return fixtureProcessEnv(home, { DISPLAY: native.DISPLAY, XAUTHORITY: native.XAUTHORITY, SDL_VIDEODRIVER: "x11" });
	}
	if (hasWayland(native)) {
		return fixtureProcessEnv(home, {
			WAYLAND_DISPLAY: native.WAYLAND_DISPLAY, XDG_RUNTIME_DIR: native.XDG_RUNTIME_DIR, SDL_VIDEODRIVER: "wayland",
		});
	}
	throw new Error("--watch requires a local graphical session (local DISPLAY or WAYLAND_DISPLAY with XDG_RUNTIME_DIR). Use the default isolated mode to run without a viewer.");
}

function xauthorityRecord() {
	const protocol = Buffer.from("MIT-MAGIC-COOKIE-1");
	const cookie = randomBytes(16);
	// FamilyWild and an empty display number let the server choose its number with -displayfd.
	// The record and its random cookie are only readable inside this run's private directory.
	return Buffer.concat([
		Buffer.from([0xff, 0xff, 0, 0, 0, 0, 0, protocol.length]), protocol,
		Buffer.from([0, cookie.length]), cookie,
	]);
}

const busConfig = (socket) => [
	"<busconfig>",
	"  <type>session</type>",
	`  <listen>unix:path=${socket}</listen>`,
	"  <auth>EXTERNAL</auth>",
	'  <policy context="default">',
	'    <allow send_destination="*"/>',
	'    <allow receive_sender="*"/>',
	'    <allow own="*"/>',
	"  </policy>",
	"</busconfig>",
	"",
].join("\n");

function startProcess(processes, command, args, { env, stdio, install }) {
	// The runner handles terminal signals and owns the shutdown order.
	const child = spawn(command, args, { env, stdio, detached: true });
	const exited = new Promise((resolve) => {
		child.once("error", (error) => resolve(new Error(
			error.code === "ENOENT" ? `${command} is required; ${install}.` : `Could not launch ${command}: ${error.message}`,
			{ cause: error },
		)));
		child.once("exit", (code, signal) => resolve(new Error(`${command} exited (${signal ?? `status ${code}`})`)));
	});
	const service = { child, exited, command };
	processes.push(service);
	return service;
}

function waitWithSignal(promise, signal) {
	let onAbort;
	return new Promise((resolve, reject) => {
		onAbort = () => reject(signal.reason);
		promise.then(resolve, reject);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}).finally(() => signal.removeEventListener("abort", onAbort));
}

async function readyLine(service, stream, accept, signal, hint, related = []) {
	if (!stream) {
		// With an asynchronous spawn failure Node may not allocate the configured stdio pipes.
		throw await service.exited;
	}
	let detail = "";
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	const line = new Promise((resolve, reject) => {
		lines.once("error", reject);
		lines.on("line", (value) => {
			if (accept.test(value)) resolve(value);
			else if (value.trim()) detail = value.trim().slice(-1000);
		});
	});
	const deadline = AbortSignal.timeout(startupMs);
	try {
		return await waitWithSignal(Promise.race([
			line, ...[service, ...related].map(({ exited }) => exited.then((error) => { throw error; })),
		]), AbortSignal.any([signal, deadline]));
	} catch (error) {
		signal.throwIfAborted();
		const problem = deadline.aborted ? `${service.command} was not ready after ${startupMs / 1000}s` : error.message;
		throw new Error(`${problem}${detail ? `: ${detail}` : ""}. ${hint}`, { cause: error });
	} finally {
		lines.close();
		stream.resume();
	}
}

async function stopProcesses(processes) {
	const exited = Promise.all(processes.map(({ exited }) => exited));
	const wait = async () => {
		const timer = new AbortController();
		try {
			return await Promise.race([
				exited.then(() => true), sleep(shutdownMs, false, { signal: timer.signal }),
			]);
		} finally {
			timer.abort();
		}
	};
	for (const { child } of processes) child.kill();
	if (await wait()) return;
	for (const { child } of processes) child.kill("SIGKILL");
	if (!(await wait())) throw new Error("Could not stop the private desktop display processes");
}

async function startViewer(processes, display, captureEnv, playerEnv, signal, servers) {
	const install = "install FFmpeg with x11grab and ffplay support";
	const capture = startProcess(processes, "ffmpeg", [
		"-hide_banner", "-loglevel", "error", "-nostdin",
		"-f", "x11grab", "-framerate", "15", "-video_size", screenSize, "-i", display,
		"-an", "-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-threads", "1", "-f", "nut", "pipe:1",
	], { env: captureEnv, stdio: ["ignore", "pipe", "inherit"], install });
	const player = startProcess(processes, "ffplay", [
		"-hide_banner", "-loglevel", "warning", "-stats", "-autoexit", "-an", "-sync", "video",
		"-window_title", viewerTitle, "-protocol_whitelist", "pipe", "-f", "nut", "-i", "pipe:0",
	], { env: playerEnv, stdio: ["pipe", "ignore", "pipe"], install });
	if (!capture.child.stdout) throw await capture.exited;
	if (!player.child.stdin) throw await player.exited;
	// This pipe only carries pixels. The viewer has no credentials or address for the test display.
	pipeline(capture.child.stdout, player.child.stdin, () => { capture.child.kill(); });
	// ffplay's stats clock starts advancing only after playback starts; ignore initial "nan" status.
	await readyLine(player, player.child.stderr, /^\s*\d+\.\d+ M-V:/, signal,
		"Check that ffplay's SDL video backend supports the current graphical session.", [capture, ...servers]);
}

/** Own the display processes for one launcher invocation and supply only GUI endpoints to the editor. */
export async function withDesktopDisplay(mode, signal, run) {
	signal.throwIfAborted();
	if (mode === "interactive") {
		const env = nativeDisplayEnv();
		const linux = process.platform === "linux";
		const wayland = linux && hasWayland(env);
		if (linux && !wayland && !env.DISPLAY) {
			throw new Error("--interactive requires a graphical session (DISPLAY for X11 or WAYLAND_DISPLAY with XDG_RUNTIME_DIR for Wayland).");
		}
		return await run({ env, headless: false, wayland });
	}
	if (mode !== "isolated" && mode !== "watch") throw new Error(`Unknown desktop display mode: ${mode}`);
	if (process.platform !== "linux") {
		throw new Error("Private desktop displays are supported only on Linux. Use --interactive to explicitly run on the native desktop.");
	}
	const playerEnv = mode === "watch" ? viewerEnv(nativeDisplayEnv(), homedir()) : undefined;
	const processes = [];
	// Keep the UNIX socket path short even when the caller uses a long TMPDIR.
	const runtimeDir = await mkdtemp("/tmp/omp-desktop-");
	try {
		const auth = join(runtimeDir, "Xauthority");
		const config = join(runtimeDir, "bus.conf");
		await Promise.all([
			writeFile(auth, xauthorityRecord(), { mode: 0o600 }),
			writeFile(config, busConfig(join(runtimeDir, "bus")), { mode: 0o600 }),
		]);
		signal.throwIfAborted();
		const env = { XAUTHORITY: auth, XDG_RUNTIME_DIR: runtimeDir, XDG_SESSION_TYPE: "x11" };
		const serviceEnv = fixtureProcessEnv(runtimeDir, env);
		const xvfb = startProcess(processes, "Xvfb", [
			"-displayfd", "3", "-screen", "0", `${screenSize}x24`, "-nolisten", "tcp", "-noreset", "-auth", auth,
		], { env: serviceEnv, stdio: ["ignore", "ignore", "inherit", "pipe"], install: "install Xvfb" });
		const bus = startProcess(processes, "dbus-daemon", [
			`--config-file=${config}`, "--nofork", "--nopidfile", "--print-address=1",
		], { env: serviceEnv, stdio: ["ignore", "pipe", "inherit"], install: "install dbus-daemon" });
		const [display, address] = await Promise.all([
			readyLine(xvfb, xvfb.child.stdio[3], /^\d+$/, signal, "Check that Xvfb can create a private X11 display with -displayfd."),
			readyLine(bus, bus.child.stdout, /^unix:path=/, signal, "Check that dbus-daemon can start a private session bus."),
		]);
		env.DISPLAY = `:${display}`;
		env.DBUS_SESSION_BUS_ADDRESS = address;
		if (playerEnv) await startViewer(processes, env.DISPLAY, fixtureProcessEnv(runtimeDir, env), playerEnv, signal, [xvfb, bus]);
		signal.throwIfAborted();
		const health = new AbortController();
		let finished = false;
		void Promise.race(processes.map(({ exited }) => exited)).then((error) => {
			if (!finished) health.abort(error);
		});
		try {
			return await run({ env, headless: true, wayland: false, signal: health.signal });
		} finally {
			finished = true;
			signal.throwIfAborted();
			health.signal.throwIfAborted();
		}
	} finally {
		try {
			// Close capture before the viewer and X server, so the frame stream can finish cleanly.
			const capture = processes.find(({ command }) => command === "ffmpeg");
			try {
				if (capture) await stopProcesses([capture]);
			} finally {
				await stopProcesses(processes);
			}
		} finally {
			await rm(runtimeDir, { recursive: true, force: true });
		}
	}
}
