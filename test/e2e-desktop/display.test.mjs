// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fixtureDisplayEnv, fixtureProcessEnv } from "../fixture-env.mjs";
import { withDesktopDisplay } from "./display.mjs";

// Linux: OMP_E2E_TEST_DISPLAY=1 node --test test/e2e-desktop/display.test.mjs
// Needs Xvfb, dbus-daemon/dbus-send, xdotool, xev, stdbuf and FFmpeg with ffplay/x11grab.
// Use OMP_E2E_TEST_DISPLAY=isolated to run the display/bus checks without the viewer tools.
const optIn = process.env.OMP_E2E_TEST_DISPLAY;
const enabled = process.platform === "linux" && (optIn === "1" || optIn === "isolated");
const exec = promisify(execFile);

async function command(env, name, ...args) {
	const { stdout } = await exec(name, args, { env: fixtureProcessEnv(env.XDG_RUNTIME_DIR, env), timeout: 3_000 });
	return stdout.trim();
}

const x = (env, ...args) => command(env, "xdotool", ...args);

async function busId(env) {
	const reply = await command(env, "dbus-send", "--session", "--print-reply", "--dest=org.freedesktop.DBus",
		"/org/freedesktop/DBus", "org.freedesktop.DBus.GetId");
	const id = /string "([a-f0-9]+)"/.exec(reply)?.[1];
	assert.ok(id, reply);
	return id;
}

test("private desktops have separate authenticated X11 and D-Bus endpoints", { skip: !enabled, timeout: 10_000 }, async ({ signal }) => {
	const env = await withDesktopDisplay("isolated", signal, async ({ env, headless, wayland }) => {
		assert.equal(headless, true);
		assert.equal(wayland, false);
		assert.equal(env.WAYLAND_DISPLAY, undefined);
		assert.equal(env.WAYLAND_SOCKET, undefined);
		await withDesktopDisplay("isolated", signal, async ({ env: peer }) => {
			assert.notEqual(peer.DISPLAY, env.DISPLAY);
			assert.notEqual(await busId(peer), await busId(env));
			await x(env, "getmouselocation");
			await x(peer, "getmouselocation");
			await assert.rejects(x({ ...env, XAUTHORITY: peer.XAUTHORITY }, "getmouselocation"), {
				code: 1, stderr: /Invalid MIT-MAGIC-COOKIE-1 key/i,
			});
		});
		return env;
	});
	await assert.rejects(access(env.XDG_RUNTIME_DIR), { code: "ENOENT" });
	await assert.rejects(x(env, "getmouselocation"), { code: 1 });
});

test("interrupt lets the callback unwind before removing the private display", { skip: !enabled, timeout: 10_000 }, async ({ signal }) => {
	const controller = new AbortController();
	const interrupted = new Error("desktop regression interrupt");
	let env;
	let connected = false;
	await assert.rejects(withDesktopDisplay("isolated", AbortSignal.any([signal, controller.signal]), async (desktop) => {
		env = desktop.env;
		controller.abort(interrupted);
		await x(env, "getmouselocation");
		connected = true;
	}), (error) => error === interrupted);
	assert.ok(connected, "the callback could still connect to the private X server while unwinding");
	await assert.rejects(access(env.XDG_RUNTIME_DIR), { code: "ENOENT" });
	await assert.rejects(x(env, "getmouselocation"), { code: 1 });
});

async function withOuterDisplay(env, run) {
	const inherited = fixtureDisplayEnv();
	const names = new Set([...Object.keys(inherited), ...Object.keys(env)]);
	try {
		for (const name of names) delete process.env[name];
		Object.assign(process.env, env);
		return await run();
	} finally {
		for (const name of names) delete process.env[name];
		Object.assign(process.env, inherited);
	}
}

test("mouse movement, focus and clicks on the watch window stay on the outer display", {
	skip: !enabled || optIn !== "1", timeout: 18_000,
}, async ({ signal }) => {
	await withDesktopDisplay("isolated", signal, async ({ env: outer }) => {
		await withOuterDisplay(outer, () => withDesktopDisplay("watch", signal, async ({ env }) => {
			const probe = spawn("stdbuf", ["-oL", "xev", "-geometry", "640x480+0+0", "-event", "button"], {
				env: fixtureProcessEnv(env.XDG_RUNTIME_DIR, env), stdio: ["ignore", "pipe", "inherit"],
			});
			const closed = new Promise((resolve, reject) => {
				probe.once("error", reject);
				probe.once("close", resolve);
			});
			void closed.catch(() => {});
			const lines = createInterface({ input: probe.stdout });
			try {
				const [openingLine] = await once(lines, "line", { signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]) });
				const id = /^Outer window is (0x[0-9a-f]+)/i.exec(openingLine)?.[1];
				assert.ok(id, openingLine);
				const privateWindow = String(Number(id));
				const buttons = [];
				const clicked = new Promise((resolve) => lines.on("line", (line) => {
					const match = /\bbutton (\d+),/.exec(line);
					if (match) buttons.push(match[1]);
					if (buttons.at(-2) === "3" && buttons.at(-1) === "3") resolve();
				}));
				await x(env, "windowfocus", privateWindow, "mousemove", "250", "250");
				assert.equal(await x(env, "getwindowfocus", "-f"), privateWindow);
				const privatePointer = await x(env, "getmouselocation", "--shell");
				// The viewer is the only visible application window on this throwaway display.
				const viewer = await x(outer, "search", "--onlyvisible", "--class", ".");
				await x(outer, "windowfocus", viewer, "mousemove", "--window", viewer, "65", "75", "click", "1");
				assert.equal(await x(outer, "getwindowfocus", "-f"), viewer);
				assert.equal(await x(env, "getwindowfocus", "-f"), privateWindow);
				assert.equal(await x(env, "getmouselocation", "--shell"), privatePointer);
				// Prove the private probe receives real clicks; a button-1 event would have come from the viewer.
				await x(env, "click", "3");
				await Promise.race([clicked, sleep(1_000, undefined, { ref: false, signal })]);
				assert.deepEqual(buttons, ["3", "3"]);
			} finally {
				lines.close();
				probe.kill("SIGKILL");
				await closed;
			}
		}));
	});
});
