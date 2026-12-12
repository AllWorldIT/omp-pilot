// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { driveBrowser, readBrowserResult } from "../browser-result";
import { observeNativeMenu } from "../e2e-desktop/suite/native-menu";

// Move real keyboard focus between inspection and Enter. A replacement can have identical labels.
async function exerciseMenus(observe: typeof observeNativeMenu) {
	const opener = document.querySelector("button")!;
	const owner = opener.parentElement!;
	const other = document.querySelector("aside")!;
	const activations: string[] = [];
	function show(container: HTMLElement, id: string) {
		const host = document.createElement("div");
		container.append(host);
		const root = host.attachShadow({ mode: "open" });
		root.append(document.querySelector("template")!.content.cloneNode(true));
		const item = root.querySelector("button")!;
		item.addEventListener("click", () => activations.push(id));
		item.focus();
		return { host, item };
	}
	async function step(name: string) {
		const { promise, resolve } = Promise.withResolvers<void>();
		document.addEventListener("test-browser-step", () => resolve(), { once: true });
		document.documentElement.dataset.browserStep = name;
		await promise;
	}
	const enter = () => step("Enter");
	const cases = [];
	const context = observe(opener, "context");
	let wrongMenu = false;
	other.addEventListener("contextmenu", event => {
		event.preventDefault();
		wrongMenu = true;
	});
	await step("retarget");
	const contextTrace = context.stop();
	cases.push(["context menu on another row", !wrongMenu && !!contextTrace.error]);
	opener.focus();
	const opening = observe(opener, "view");
	show(other, "unrelated action");
	await enter();
	const openingTrace = opening.stop();
	cases.push(["opener lost focus", !activations.length && !!openingTrace.error]);
	other.replaceChildren();
	for (const name of ["foreign toolbar", "disabled", "dismissed", "replaced", "lost focus", "disabled before Enter", "rename"]) {
		activations.length = 0;
		opener.focus();
		const menu = observe(opener, "view");
		await enter();
		const { host, item } = show(name === "foreign toolbar" ? other : owner, name);
		const snapshot = menu.read();
		if (name === "foreign toolbar") {
			cases.push([name, !!snapshot?.error]);
		} else {
			if (!snapshot?.labels?.includes("Open")) throw new Error(`No original menu for ${name}`);
			if (name === "disabled") item.setAttribute("aria-disabled", "true");
			if (name === "dismissed") host.remove();
			if (name === "rename") opener.textContent = "Renamed session";
			if (name === "disabled" || name === "dismissed") {
				cases.push([name, !!menu.read("Open")?.error && (name !== "dismissed" || !!menu.read()?.error)]);
			} else {
				if (menu.read("Open")?.key !== "Enter") throw new Error(`Unable to select ${name}`);
				if (name === "replaced") {
					host.remove();
					show(owner, "other session");
				}
				if (name === "lost focus") show(other, "unrelated action");
				if (name === "disabled before Enter") item.parentElement!.classList.add("disabled");
				await enter();
				if (name === "rename") await enter();
				cases.push([name, name === "rename" ? activations.join() === name : !activations.length]);
			}
		}
		menu.stop();
		owner.replaceChildren(opener);
		other.replaceChildren();
	}
	return cases;
}

await test("native menu activation stays with the original focused action", async t => {
	const chromium = process.env.CHROMIUM_BIN ?? (process.env.PATH ?? "").split(path.delimiter)
		.flatMap(dir => ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome.exe"].map(name => path.join(dir, name)))
		.find(file => fs.existsSync(file));
	assert.ok(chromium, "Chromium is required; set CHROMIUM_BIN to its executable");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-menu-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, [
		"<!doctype html>",
		'<div class="monaco-dropdown"><button>Session</button></div><aside>Another session</aside>',
		'<template><div class="monaco-menu"><ul role="menu"><li class="action-item focused">',
		'<button role="menuitem"><span class="action-label">Open</span></button>',
		"</li></ul></div></template>",
		'<pre id="result">PENDING</pre>',
		"<script>",
		`(${exerciseMenus})(${observeNativeMenu}).then(cases => result.textContent = JSON.stringify(cases),`,
		"error => result.textContent = JSON.stringify([[String(error), false]]));",
		"</script>",
		"",
	].join("\n"));
	const url = pathToFileURL(file).href;
	const profile = path.join(dir, "profile");
	const controller = new AbortController();
	const result = readBrowserResult(chromium, url, profile, "#result");
	const driving = driveBrowser(url, profile, [
		["Enter", "Input.dispatchKeyEvent", {
			type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r",
		}],
		["retarget", async request => {
			for (const [selector, button] of [["button", "left"], ["aside", "right"]]) {
				const point = await request("Runtime.evaluate", {
					expression: `(() => { const { x, y } = document.querySelector('${selector}').getBoundingClientRect(); return { x: x + 2, y: y + 2 }; })()`,
					returnByValue: true,
				}) as { x: number; y: number };
				for (const type of ["mousePressed", "mouseReleased"]) await request("Input.dispatchMouseEvent", { type, ...point, button, clickCount: 1 });
			}
		}],
	], controller.signal).catch(error => { if (!controller.signal.aborted) throw error; });
	const [encoded] = await Promise.all([result.finally(() => controller.abort()), driving]);
	const cases = JSON.parse(encoded) as [string, boolean][];
	for (const [name, passed] of cases) await t.test(name, () => assert.equal(passed, true));
	assert.equal(cases.length, 9);
});
