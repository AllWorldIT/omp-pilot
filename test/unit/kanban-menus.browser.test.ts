// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=kanban-menus.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import type { BoardCard, FromBoard, ToBoard } from "../../src/kanban/board";
import { driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";

async function verifyBoard(): Promise<void> {
	const result = document.querySelector<HTMLElement>("#test-result")!;
	const posted = Reflect.get(window, "testPosts") as FromBoard[];
	function check(condition: unknown, message: string): asserts condition {
		if (!condition) throw new Error(message);
	}
	function rgb(value: string): number[] {
		const match = value.match(/[\d.]+/g);
		check(match?.length === 3, `Expected a rendered RGB color, got ${value}`);
		return match.map(Number);
	}
	function contrast(foreground: string, background: string): number {
		const luminance = (color: number[]) => color.map(channel => channel / 255).map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
		const values = [luminance(rgb(foreground)), luminance(rgb(background))].sort((a, b) => b - a);
		return (values[0]! + 0.05) / (values[1]! + 0.05);
	}
	function applyTheme(values: Record<string, string>, className = ""): void {
		document.body.className = className;
		for (const [key, value] of Object.entries(values)) document.documentElement.style.setProperty(`--vscode-${key.replaceAll(".", "-")}`, value);
	}
	let currentCase = "setup";
	let lastStep = "initialization";
	function browserStep(step: string): Promise<void> {
		const root = document.documentElement;
		lastStep = step;
		root.dataset.testCase = currentCase;
		root.dataset.testLastStep = step;
		const active = document.activeElement instanceof HTMLElement ? accessibleName(document.activeElement) : document.activeElement?.nodeName;
		root.dataset.testFocus = active ?? "none";
		root.dataset.testScroll = JSON.stringify({ boardTop: document.querySelector<HTMLElement>(".board")?.scrollTop ?? 0, boardLeft: document.querySelector<HTMLElement>(".board")?.scrollLeft ?? 0, pageTop: document.documentElement.scrollTop, pageLeft: document.documentElement.scrollLeft });
		const { promise, resolve } = Promise.withResolvers<void>();
		document.addEventListener("test-browser-step", () => resolve(), { once: true });
		root.dataset.browserStep = step;
		return promise;
	}
	const paint = () => new Promise(requestAnimationFrame);
	function element<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
		const found = root.querySelector<T>(selector);
		check(found, `Missing ${selector}`);
		return found;
	}
	function button(label: string, root: ParentNode = document): HTMLButtonElement {
		return element(`button[aria-label=${JSON.stringify(label)}]`, root);
	}
	function accessibleName(node: HTMLElement): string {
		const labels = node.getAttribute("aria-labelledby")?.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(" ").trim();
		return labels || node.getAttribute("aria-label") || node.textContent?.trim() || "";
	}
	function disclosure(name: string, scope: string): HTMLButtonElement {
		const control = [...document.querySelectorAll<HTMLButtonElement>(`${scope}[aria-expanded]`)].find(node => accessibleName(node) === name);
		check(control, `Missing disclosure named ${name}`);
		return control;
	}
	function visibleSuffix(title: HTMLElement, suffix: string): boolean {
		const node = title.firstChild;
		if (!(node instanceof Text)) return false;
		const range = document.createRange();
		range.setStart(node, node.length - suffix.length);
		range.setEnd(node, node.length);
		const text = range.getBoundingClientRect();
		const bounds = title.getBoundingClientRect();
		const hit = document.elementFromPoint(text.left + text.width / 2, text.top + text.height / 2);
		return text.width > 0 && text.left >= bounds.left && text.right <= bounds.right && hit !== null && title.contains(hit);
	}
	function card(id: string): HTMLElement { return element(`.card[data-id="${id}"]`); }
	function menu(): HTMLElement | null { return document.querySelector('[role="menu"]'); }
	function item(label: string): HTMLButtonElement { return button(label, element('[role="menu"]')); }
	function selection(ids: string[]): void {
		const selected = new Set(ids);
		for (const node of document.querySelectorAll<HTMLElement>('.card[role="listitem"]')) {
			const expected = selected.delete(node.dataset.id!);
			check(!node.hasAttribute("aria-selected"), "List items do not support aria-selected");
			check(node.classList.contains("selected") === expected && /\bselected$/i.test(accessibleName(node)) === expected, `Selection for ${node.dataset.id} disagrees with its styling or accessible name`);
		}
		check(selected.size === 0, `Missing selected cards: ${[...selected].join(", ")}`);
	}
	function filterText(text: string): HTMLInputElement {
		data({ type: "focusFilter" });
		const filter = element<HTMLInputElement>('[aria-label="Filter sessions"]');
		check(document.activeElement === filter, "The board did not focus the filter");
		filter.value = text;
		filter.dispatchEvent(new Event("input", { bubbles: true }));
		return filter;
	}
	function nextGrid(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const observer = new MutationObserver(() => { observer.disconnect(); resolve(); });
		observer.observe(element(".board"), { childList: true });
		return promise;
	}
	function key(target: Element, value: string, mods: KeyboardEventInit = {}): void {
		target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: value, ...mods }));
	}
	function sent(...expected: FromBoard[]): void {
		const actual = JSON.stringify(posted.splice(0));
		check(actual === JSON.stringify(expected), `Expected ${JSON.stringify(expected)}, sent ${actual}`);
	}
	function data(message: ToBoard): void {
		window.dispatchEvent(new MessageEvent("message", { data: structuredClone(message) }));
	}
	function context(id: string): void {
		const target = card(id);
		target.focus();
		key(target, "F10", { shiftKey: true });
	}
	function column(id: string): string | undefined {
		return card(id).closest<HTMLElement>(".zone")?.dataset.column;
	}
	function sample(id: string, title: string, overrides: Partial<BoardCard> = {}): BoardCard {
		return { id, title, cwd: "/alpha", project: "Alpha", projectRoot: "/alpha", status: "idle", rank: 0, createdAt: 0, updatedAt: 0, unread: false, priority: "normal", pinned: false, archived: false, tags: [], ...overrides };
	}
	function laneHeader(name: string): HTMLElement {
		const title = [...document.querySelectorAll<HTMLElement>(".col-title")].find(node => node.textContent === name);
		check(title?.parentElement, `Missing lane ${name}`);
		return title.parentElement;
	}
	function editLane(name: string, action: "Enter" | "Escape" | "blur"): void {
		const input = element<HTMLInputElement>(".lane-input");
		check(document.activeElement === input, "The lane editor did not take focus");
		input.value = name;
		input.dispatchEvent(new Event("input", { bubbles: true }));
		if (action === "blur") input.dispatchEvent(new FocusEvent("blur"));
		else key(input, action);
		check(!document.querySelector(".lane-input"), `Lane editor stayed open after ${action}`);
	}
	const cases: { name: string; error?: string }[] = [];
	async function run(name: string, body: () => void | Promise<void>): Promise<void> {
		currentCase = name;
		document.documentElement.dataset.testCase = name;
		try { await body(); cases.push({ name }); }
		catch (error) {
			posted.length = 0;
			const progress = JSON.stringify({ testCase: currentCase, lastStep, activeElement: document.activeElement instanceof HTMLElement ? accessibleName(document.activeElement) : document.activeElement?.nodeName, boardScroll: { top: document.querySelector<HTMLElement>(".board")?.scrollTop ?? 0, left: document.querySelector<HTMLElement>(".board")?.scrollLeft ?? 0 }, pageScroll: { top: document.documentElement.scrollTop, left: document.documentElement.scrollLeft } });
			cases.push({ name, error: `${error instanceof Error ? error.stack : String(error)}\nBrowser progress: ${progress}` });
		}
	}

	const model: Extract<ToBoard, { type: "data" }> = {
		type: "data",
		data: {
			cards: [
				sample("alpha", "Fix forecast", { tags: ["weather"], lane: "plan", group: "child", color: "blue" }),
				sample("beta", "Check release", { project: "Beta", projectRoot: "/beta", cwd: "/beta", rank: 100, lane: "build" }),
				sample("stopped", "Retired session", { status: "stopped", priority: "low", lane: "build" }),
			],
			lanes: [{ id: "plan", name: "Plan", order: 0 }, { id: "build", name: "Build", order: 1 }],
			groups: [{ id: "root", name: "Forecast", order: 0, color: "blue" }, { id: "child", name: "Follow-ups", order: 0, parentId: "root" }],
		},
		scheduler: { running: 1, max: 1, waiting: 2, paused: false },
	};

	await run("loading and empty notices are visible in a 450px editor split", async () => {
		await browserStep("split-450");
		const board = element(".board");
		function notice(text: string): void {
			check(board.scrollLeft === 0, "The board scrolled before the empty state could be read");
			const node = element(".notice", board);
			const range = document.createRange();
			range.selectNodeContents(node);
			const bounds = range.getBoundingClientRect();
			const viewport = board.getBoundingClientRect();
			check(node.textContent?.includes(text) && bounds.width > 0 && bounds.left >= viewport.left && bounds.right <= viewport.left + board.clientWidth && bounds.bottom <= viewport.top + board.clientHeight, `${text} was not readable in the board viewport`);
		}
		try {
			notice("Loading sessions");
			sent({ type: "ready" });
			data({ type: "data", data: { cards: [], lanes: [], groups: [] }, scheduler: null });
			notice("No sessions yet");
			data(model);
			key(filterText("no such session"), "ArrowDown");
			notice("No sessions match the filter");
			key(element(".filter"), "Escape");
			check(board.scrollWidth > board.clientWidth, "Board columns no longer scroll in a narrow split");
			board.scrollLeft = board.scrollWidth;
			check(board.scrollLeft > 0 && document.documentElement.scrollLeft === 0, "Horizontal scrolling was not confined to the board");
		} finally {
			board.scrollLeft = 0;
			key(element(".filter"), "Escape");
			posted.length = 0;
			await browserStep("regular-viewport");
		}
	});

	await run("session context menu: keyboard focus, priority, color, archive, stop, and resume", () => {
		data(model);
		context("alpha");
		check(document.activeElement === item("Open chat"), "Opening the keyboard menu did not focus its first action");
		key(item("Open chat"), "ArrowUp");
		check(document.activeElement === item("Stop"), "Menu ArrowUp did not wrap to the last action");
		key(item("Stop"), "ArrowDown");
		check(document.activeElement === item("Open chat"), "Menu ArrowDown did not wrap to the first action");
		key(item("Open chat"), "Escape");
		context("alpha");
		sent();

		context("alpha");
		item("Open chat").click();
		sent({ type: "open", id: "alpha" });
		context("alpha");
		item("Priority…").click();
		check(item("Normal").querySelector(".menu-check"), "Priority menu did not mark the current selection");
		item("High").click();
		check(!menu() && card("alpha").getAttribute("aria-label")?.includes("High priority"), "New priority did not reach the card");
		check(card("beta").getAttribute("aria-label")?.includes("Normal priority"), "Priority change affected an unrelated card");
		sent({ type: "setPriority", ids: ["alpha"], priority: "high" });
		context("alpha");
		item("Color…").click();
		item("Purple").click();
		check(card("alpha").classList.contains("c-purple") && !card("beta").classList.contains("c-purple"), "Color applied to the wrong cards");
		sent({ type: "setColor", ids: ["alpha"], color: "purple" });
		button("Color…", card("alpha")).click();
		check(item("Purple").querySelector(".menu-check"), "Color menu did not mark the explicit override");
		item("Use group color").click();
		sent({ type: "setColor", ids: ["alpha"], color: null });
		check(card("alpha").classList.contains("c-blue"), "Reset did not immediately restore the inherited blue accent");
		button("Color…", card("alpha")).click();
		check(item("Use group color").querySelector(".menu-check") && !item("Blue").querySelector(".menu-check"), "Inherited color was marked as an explicit override");
		key(item("Blue"), "Escape");
		context("alpha");
		element(".bar").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		check(!menu(), "An outside press did not dismiss the menu");
		sent();
		context("alpha");
		item("Archive").click();
		check(!document.querySelector('.card[data-id="alpha"]'), "Archived card stayed visible with Archived off");
		sent({ type: "setArchived", ids: ["alpha"], archived: true });
		button("Show archived sessions").click();
		context("alpha");
		item("Unarchive").click();
		button("Show archived sessions").click();
		check(card("alpha").checkVisibility(), "Unarchiving did not restore the card to the default view");
		sent({ type: "setArchived", ids: ["alpha"], archived: false });
		context("alpha");
		item("Stop").click();
		context("stopped");
		item("Resume").click();
		sent({ type: "stop", ids: ["alpha"] }, { type: "resume", ids: ["stopped"] });
	});

	await run("bulk actions target selected sessions in board order and clear selection", () => {
		data(model);
		for (const id of ["beta", "alpha"]) card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		check(element(".bulk-count").textContent === "2 selected", "Multi-select did not update the bulk controls");
		const bulk = () => element(".bulk");
		button("Set priority", bulk()).click();
		item("Urgent").click();
		check(["alpha", "beta"].every(id => card(id).getAttribute("aria-label")?.includes("Urgent priority")), "Bulk priority did not update both cards");
		button("Set color", bulk()).click();
		item("Blue").click();
		check(["alpha", "beta"].every(id => card(id).classList.contains("c-blue")) && !card("stopped").classList.contains("c-blue"), "Bulk color escaped the selection");
		button("Stop", bulk()).click();
		check(!bulk().querySelector('[aria-label="Resume"]'), "Bulk Resume was available without a stopped selected session");
		button("Clear selection (Esc)", bulk()).click();
		for (const id of ["alpha", "stopped"]) card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		check(button("Resume", element(".bulk")), "Bulk Resume was hidden for a mixed selection containing a stopped session");
		button("Resume", element(".bulk")).click();
		button("Clear selection (Esc)", element(".bulk")).click();
		check(!document.querySelector(".bulk"), "Bulk Clear left the selection actions available");
		selection([]);
		sent({ type: "setPriority", ids: ["alpha", "beta"], priority: "urgent" }, { type: "setColor", ids: ["alpha", "beta"], color: "blue" }, { type: "stop", ids: ["alpha", "beta"] }, { type: "resume", ids: ["stopped"] });
	});

	await run("lane actions enforce boundaries and commit only nonempty edits", () => {
		data(model);
		button("Columns by lanes").click();
		button("Lane actions", laneHeader("Plan")).click();
		check(!menu()?.querySelector('[aria-label="Move left"]'), "First lane can incorrectly move left");
		item("Move right").click();
		button("Lane actions", laneHeader("Build")).click();
		check(!menu()?.querySelector('[aria-label="Move right"]'), "Last lane can incorrectly move right");
		item("Move left").click();
		button("Lane actions", laneHeader("Build")).click();
		item("Rename…").click();
		check(element<HTMLInputElement>(".lane-input").value === "Build", "Rename did not load the old name");
		editLane("Discard this", "Escape");
		laneHeader("Build");
		button("Lane actions", laneHeader("Build")).click();
		item("Rename…").click();
		editLane("  Ship  ", "blur");
		button("Add lane").click();
		editLane("  ", "Enter");
		button("Add lane").click();
		editLane(" Review ", "Enter");
		button("Lane actions", laneHeader("Plan")).click();
		item("Delete lane…").click();
		sent({ type: "moveLane", id: "plan", delta: 1 }, { type: "moveLane", id: "build", delta: -1 }, { type: "renameLane", id: "build", name: "Ship" }, { type: "addLane", name: "Review" }, { type: "deleteLane", id: "plan" });
	});

	await run("toolbar filters, groups, swimlanes and scheduler controls update the board", async () => {
		data(model);
		button("Columns by groups").click();
		check(column("alpha") === "group:root", "Groups did not place the card under its ancestor");
		disclosure("Follow-ups", ".section-toggle").click();
		check(!card("alpha").checkVisibility() && card("beta").checkVisibility(), "Collapsing a group hid the wrong cards");
		disclosure("Follow-ups", ".section-toggle").click();
		check(card("alpha").checkVisibility(), "Reopening a group did not restore its cards");
		button("One row per project").click();
		const alphaRow = [...document.querySelectorAll<HTMLElement>(".swim-head")].find(row => row.querySelector(".swim-title")?.textContent === "Alpha");
		check(alphaRow, "Swimlanes did not produce a row for Alpha");
		alphaRow.click();
		check(!document.querySelector('.card[data-id="alpha"]') && card("beta").checkVisibility(), "Collapsing a swimlane did not isolate its project");
		button("One row per project").click();
		button("Columns by priority").click();
		check(column("stopped") === "priority:low", "Priority mode lost a low-priority session");
		button("Columns by status").click();
		button("Show stopped sessions").click();
		check(!document.querySelector('[data-column="status:stopped"]'), "Hiding stopped sessions kept the Stopped column");
		button("Show stopped sessions").click();
		check(column("stopped") === "status:stopped", "Showing stopped sessions did not restore the Stopped column");

		data({ type: "focusFilter" });
		const filter = element<HTMLInputElement>('[aria-label="Filter sessions"]');
		check(document.activeElement === filter, "Board focus request did not reach the filter");
		const filtered = nextGrid();
		filter.value = "#weather project:alpha";
		filter.dispatchEvent(new Event("input", { bubbles: true }));
		check(document.querySelectorAll(".card").length === 3, "Ordinary typing was not debounced");
		await filtered;
		check(card("alpha").checkVisibility() && document.querySelectorAll(".card").length === 1, "Filter did not intersect tag and project");
		key(filter, "ArrowDown");
		check(document.activeElement === card("alpha"), "ArrowDown did not move from the filter to the matching card");
		data({ type: "focusFilter" });
		key(filter, "Escape");
		check(!filter.value && document.querySelectorAll(".card").length === 3, "Escape did not reset the filter");

		const fewer = () => button("Fewer concurrent tasks");
		const more = () => button("More concurrent tasks");
		check(fewer().disabled && !more().disabled && element(".slots-waiting").textContent === "2 waiting", "Scheduler did not show lower bound and waiting sessions");
		fewer().click();
		check(!element(".slots-value").getAttribute("aria-label")?.includes("Set the concurrent") && element(".slots-value").getAttribute("aria-description")?.includes("0 = unlimited"), "Scheduler instructions were not separated into a description");
		more().click();
		element<HTMLButtonElement>(".slots-value").click();
		data({ ...model, scheduler: { running: 3, max: 0, waiting: 0, paused: true } });
		check(element(".slots-value").textContent === "Running 3 / ∞" && element(".slots-value").getAttribute("aria-label") === "Running 3 / ∞ (unlimited), paused" && more().disabled && element(".slots-paused").textContent === "paused", "Unlimited paused scheduler did not render or announce correctly");
		more().click();
		fewer().click();
		data({ ...model, scheduler: { running: 1, max: 2, waiting: 0, paused: false } });
		more().click();
		more().click();
		data({ ...model, scheduler: { running: 1, max: 64, waiting: 0, paused: false } });
		check(more().disabled, "Scheduler offered an invalid value above the shared limit");
		more().click();
		data({ ...model, scheduler: { running: 65, max: 0, waiting: 0, paused: false } });
		fewer().click();
		button("New session").click();
		button("Toggle full width (maximize editor group)").click();
		check(!element(".slots-value").getAttribute("aria-label")?.includes("Set the concurrent") && element(".slots-value").getAttribute("aria-description")?.includes("0 = unlimited"), "Scheduler instructions were not separated into a description");
		data({ ...model, scheduler: { error: "invalid interval" } });
		const error = element('[role="status"].slots-error');
		check(error.textContent?.includes("Queue paused: scheduler error") && error.textContent.includes("invalid interval") && !error.querySelector(".slots-value, button"), "Scheduler failure did not explain the pause without offering a stepper");
		data(model);
		check(element(".slots-value").textContent === "Running 1 / 1", "Repair did not restore the scheduler counter");
		data({ ...model, scheduler: { running: 2, max: 4, waiting: 1, paused: false } });
		check(element(".slots-value").getAttribute("aria-label") === "Running 2 / 4, 1 waiting", "Updated finite scheduler state was missing from its accessible name");
		data(model);
		const queueCards = [
			sample("queue-paused", "Paused queue", { queue: { total: 3, pending: 2, running: 0, done: 1, autoRun: false } }),
			sample("queue-scheduled", "Scheduled queue", { queue: { total: 3, pending: 2, running: 0, done: 1, autoRun: false, startAt: 1765000000000 } }),
			sample("queue-armed", "Armed queue", { queue: { total: 3, pending: 2, running: 0, done: 1, autoRun: true } }),
		];
		data({ ...model, data: { ...model.data, cards: queueCards } });
		check(card("queue-paused").querySelector(".queue-state")?.textContent === "Paused", "Paused queue did not distinguish its pending work");
		const scheduled = element<HTMLElement>(".queue-state", card("queue-scheduled"));
		check(scheduled.textContent?.startsWith("Scheduled: ") && scheduled.title.includes("2025"), "Scheduled queue did not expose the scheduled time");
		check(card("queue-armed").querySelector(".queue-state")?.textContent === "Armed" && element(".slots-value").textContent === "Running 1 / 1", "Armed queue changed the global concurrency badge");
		check(["queue-paused", "queue-scheduled", "queue-armed"].every(id => card(id).getAttribute("aria-label")?.includes("idle")), "Queue labels changed idle session status");
		sent({ type: "concurrency", delta: 1 }, { type: "concurrency" }, { type: "concurrency", delta: -1 }, { type: "concurrency", delta: 1 }, { type: "concurrency", delta: 1 }, { type: "concurrency", delta: -1 }, { type: "newSession" }, { type: "maximize" });
	});
	await run("dragging moves cards in lane mode but cannot change their runtime status", async () => {
		data(model);
		button("Columns by lanes").click();
		async function drag(to: string): Promise<boolean> {
			const source = card("alpha");
			const dest = element(`.zone[data-column="${to}"]`);
			const dataTransfer = new DataTransfer();
			const event = (type: string) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientY: 10_000 });
			source.dispatchEvent(event("dragstart"));
			await new Promise(requestAnimationFrame);
			const over = event("dragover");
			dest.dispatchEvent(over);
			if (to.startsWith("status:")) {
				document.documentElement.style.setProperty("--vscode-errorForeground", "#ad0707");
				const rejected = dest.closest<HTMLElement>(".col");
				const outline = rejected && getComputedStyle(rejected);
				check(rejected?.classList.contains("reject") && outline?.outlineStyle === "dashed" && outline.outlineWidth === "2px" && outline.outlineColor === "rgb(173, 7, 7)" && !document.querySelector(".drop-line"), "Invalid destination did not show the themed rejection outline without a marker");
			}
			dest.dispatchEvent(event("drop"));
			return over.defaultPrevented;
		}

		check(await drag("lane:build"), "Lane did not admit a session drop");
		check(column("alpha") === "lane:build", "Accepted drop did not move its card in the board");
		const [move] = posted.splice(0);
		check(move?.type === "apply" && move.updates.length === 1 && move.updates[0].id === "alpha" && move.updates[0].patch.lane === "build", "Drop did not send a single lane move for its session");
		button("Columns by status").click();
		check(!(await drag("status:stopped")) && column("alpha") === "status:idle", "Status column admitted a drop changing session runtime status");
		sent();
	});
	await run("Shift ranges follow visible sections and omit cards in collapsed subgroups", () => {
		const groups = [
			{ id: "root", name: "Root", order: 0 },
			{ id: "hidden", name: "Hidden", order: 0, parentId: "root" },
			{ id: "shown", name: "Shown", order: 1, parentId: "root" },
		];
		const cards = [
			sample("first", "First", { rank: 0, group: "root" }),
			sample("hidden-card", "Hidden", { rank: 1, group: "hidden" }),
			sample("last", "Last", { rank: 2, group: "shown" }),
		];
		data({ ...model, data: { ...model.data, cards, groups } });
		button("Columns by groups").click();
		const hiddenHeader = [...document.querySelectorAll<HTMLElement>(".section-head")].find(e => e.querySelector(".section-title")?.textContent === "Hidden");
		check(hiddenHeader, "Hidden subgroup header was missing");
		disclosure("Hidden", ".section-toggle").click();
		card("first").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		card("last").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
		selection(["first", "last"]);
		button("Archive", element(".bulk")).click();
		check(!document.querySelector('.card[data-id="first"]') && !document.querySelector('.card[data-id="last"]') && document.querySelectorAll(".card").length === 1, "Archive changed a hidden card in the collapsed range");
		check(card("hidden-card").checkVisibility() === false, "Collapsed subgroup unexpectedly became visible");
		sent({ type: "setArchived", ids: ["first", "last"], archived: true });
	});

	await run("project swimlanes separate duplicate labels by stable root identity", () => {
		const cards = [
			sample("repo-a-root", "A root", { cwd: "/a/repo", project: "repo (/a/repo)", projectRoot: "/a/repo" }),
			sample("repo-a-src", "A source", { cwd: "/a/repo/src", project: "repo (/a/repo)", projectRoot: "/a/repo" }),
			sample("repo-b", "B", { cwd: "/b/repo", project: "repo (/b/repo)", projectRoot: "/b/repo" }),
		];
		data({ ...model, data: { ...model.data, cards } });
		button("One row per project").click();
		const heads = [...document.querySelectorAll<HTMLElement>(".swim-head")];
		check(heads.length === 2, "Duplicate project labels merged distinct roots or split one root's subdirectory");
		check(heads.some(h => h.textContent?.includes("repo (/a/repo)")) && heads.some(h => h.textContent?.includes("repo (/b/repo)")), "Project rows did not retain host-disambiguated labels");
		const a = card("repo-a-root").closest<HTMLElement>(".zone")?.dataset.row;
		check(card("repo-a-src").closest<HTMLElement>(".zone")?.dataset.row === a, "Subdirectory session did not share its project root row");
		check(card("repo-b").closest<HTMLElement>(".zone")?.dataset.row !== a, "Independent root shared a project row");
		const root = heads.find(h => h.textContent?.includes("/a/repo"))!;
		root.click();
		check(!document.querySelector('.card[data-id="repo-a-root"]') && card("repo-b").checkVisibility(), "Collapsing one root hid a sibling project");
		data({ ...model, data: { ...model.data, cards: cards.map(c => ({ ...c, project: c.project.replace("repo", "renamed") })) } });
		check(!document.querySelector('.card[data-id="repo-a-root"]') && card("repo-b").checkVisibility(), "Project collapse did not survive a host label update");
		button("One row per project").click();
		sent();
	});

	await run("board rejects 257-card Archive without optimistic mutation and accepts 256", () => {
		for (const count of [257, 256]) {
			const cards = Array.from({ length: count }, (_, rank) => sample(`limit-${rank}`, `Session ${rank}`, { rank }));
			data({ ...model, data: { ...model.data, cards } });
			card("limit-0").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
			card(`limit-${count - 1}`).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
			const expected = cards.map(c => c.id);
			check(element(".bulk-count").textContent === `${count} selected`, `Could not select ${count} cards`);
			selection(expected);
			button("Archive", element(".bulk")).click();
			if (count === 257) {
				selection(expected);
				check(document.querySelectorAll(".card").length === 257, "Rejected bulk Archive changed cards");
				check(element('[role="status"]').textContent?.includes("256 or fewer"), "Oversized Archive did not explain how to proceed");
				sent();
			} else {
				check(document.querySelectorAll(".card").length === 0, "Valid 256-card Archive did not optimistically hide cards");
				const [message] = posted.splice(0);
				check(message?.type === "setArchived" && message.ids.length === 256, "Valid 256-card Archive did not send all IDs");
			}
		}
	});

	await run("last lane keeps rename but does not offer delete", () => {
		data({ ...model, data: { ...model.data, lanes: [{ id: "only", name: "Only", order: 0 }] } });
		button("Columns by lanes").click();
		button("Lane actions", laneHeader("Only")).click();
		check(!!menu()?.querySelector('[aria-label="Rename…"]') && !menu()?.querySelector('[aria-label="Delete lane…"]'), "Final lane menu exposed a destructive delete");
		key(item("Rename…"), "Escape");
		sent();
	});
	await run("drag rejects a selection spanning project rows instead of undercounting it", async () => {
		const cards = [
			sample("row-a", "A", { projectRoot: "/a", project: "A" }),
			sample("row-b", "B", { projectRoot: "/b", project: "B" }),
		];
		data({ ...model, data: { ...model.data, cards } });
		button("One row per project").click();
		card("row-a").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		card("row-b").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		const transfer = new DataTransfer();
		const dragStart = new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: transfer });
		card("row-a").dispatchEvent(dragStart);
		check(dragStart.defaultPrevented && !document.querySelector(".drag-ghost"), "Cross-row drag advertised or accepted only part of its selection");
		check(element('[role="status"]').textContent?.includes("one project row at a time"), "Rejected mixed-row drag did not explain the restriction");
		sent();
		button("One row per project").click();
	});

	await run("root group collapse hides its subtree without changing assignments", async () => {
		const cards = [sample("direct", "Direct", { rank: 0, group: "root" }), sample("nested", "Nested", { rank: 1, group: "child" }), sample("sibling", "Sibling", { rank: 2, group: "sibling" })];
		const groups = [{ id: "root", name: "Root", order: 0 }, { id: "child", name: "Child", order: 0, parentId: "root" }, { id: "sibling", name: "Sibling", order: 1 }];
		data({ ...model, data: { ...model.data, cards, groups } });
		button("Columns by groups").click();
		const toggle = button("Collapse Root", laneHeader("Root"));
		check(toggle.getAttribute("aria-expanded") === "true", "Root collapse control was not expanded");
		toggle.focus();
		await browserStep("enter");
		check(!card("direct").checkVisibility() && !card("nested").checkVisibility() && card("sibling").checkVisibility(), "Collapsing root did not hide only its subtree");
		const collapsed = button("Expand Root", laneHeader("Root"));
		check(document.activeElement === collapsed, "Focus did not remain on the root collapse control");
		await browserStep("space");
		check(card("direct").checkVisibility() && card("nested").checkVisibility() && card("sibling").checkVisibility(), "Expanding root did not restore its subtree");
		sent();
	});

	await run("keyboard and pointer group moves insert before the first nonmoving destination card", async () => {
		const cards = [
			sample("moving-a", "A", { rank: 0, lane: "plan" }),
			sample("moving-b", "B", { rank: 1, lane: "build" }),
			sample("target", "Target", { rank: 2, lane: "build" }),
		];
		data({ ...model, data: { ...model.data, cards } });
		button("Columns by lanes").click();
		for (const id of ["moving-a", "moving-b"]) card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		card("moving-a").focus();
		key(card("moving-a"), "ArrowRight", { altKey: true });
		check([...element(".zone[data-column='lane:build']").querySelectorAll<HTMLElement>(".card")].map(c => c.dataset.id).join(",") === "moving-a,moving-b,target", "Keyboard move used a moving card as its insertion anchor");
		const messages = posted.splice(0);
		check(messages.some(m => m.type === "apply"), "Keyboard move did not reach the host");
		posted.length = 0;
		key(card("moving-a"), "Escape");
		data({ ...model, data: { ...model.data, cards } });
		button("Columns by lanes").click();
		for (const id of ["moving-a", "moving-b"]) card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		const beta = card("moving-b");
		const target = card("target");
		beta.getBoundingClientRect = () => ({ top: 40, bottom: 60, height: 20, left: 0, right: 100, width: 100, x: 0, y: 40, toJSON() {} });
		target.getBoundingClientRect = () => ({ top: 90, bottom: 110, height: 20, left: 0, right: 100, width: 100, x: 0, y: 90, toJSON() {} });
		const source = card("moving-a");
		const transfer = new DataTransfer();
		const event = (type: string, clientY = 50) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer, clientY });
		source.dispatchEvent(event("dragstart"));
		await new Promise(requestAnimationFrame);
		const zone = element(".zone[data-column='lane:build']");
		const over = event("dragover", 45);
		zone.dispatchEvent(over);
		check(over.defaultPrevented && zone.querySelector(".drop-line")?.nextElementSibling === target, "Drag indicator did not target the first nonmoving card");
		zone.dispatchEvent(event("drop"));
		check([...element(".zone[data-column='lane:build']").querySelectorAll<HTMLElement>(".card")].map(c => c.dataset.id).join(",") === "moving-a,moving-b,target", "Pointer move disagreed with its indicated insertion position");
		check(posted.some(m => m.type === "apply"), "Pointer move did not reach the host");
		posted.length = 0;
		key(card("moving-a"), "Escape");
	});

	await run("successive real ArrowDown presses visit the first and then second filtered result", async () => {
		const cards = [sample("first-match", "Handoff first"), sample("second-match", "Handoff second", { rank: 1 }), sample("other", "Unrelated")];
		data({ ...model, data: { ...model.data, cards } });
		button("Columns by status").click();
		const drawn = nextGrid();
		const filter = filterText("Handoff");
		try {
			await drawn;
			await browserStep("arrow-down");
			check(document.activeElement === card("first-match"), "One ArrowDown skipped the first result");
			await browserStep("arrow-down");
			check(document.activeElement === card("second-match"), "The next ArrowDown did not advance to the second result");
			sent();
		} finally {
			filter.focus();
			key(filter, "Escape");
		}
	});

	await run("filter navigation flushes pending input in the same JavaScript turn", async () => {
		const cards = [sample("stale", "Previous match"), sample("live", "Current match")];
		data({ ...model, data: { ...model.data, cards } });
		const drawn = nextGrid();
		const filter = filterText("Previous");
		try {
			await drawn;
			check(document.querySelectorAll(".card").length === 1 && card("stale").checkVisibility(), "The stale filter baseline did not have one result");
			key(filterText("Current"), "ArrowDown");
			check(document.activeElement === card("live") && !document.querySelector('.card[data-id="stale"]'), "ArrowDown navigated stale filter results");
			key(filterText("Previous"), "Enter");
			check(document.activeElement === card("stale"), "Enter did not navigate the current filter result");
			sent({ type: "open", id: "stale" });
			for (const navigation of ["ArrowDown", "Enter"]) {
				key(filterText("Current"), "ArrowDown");
				key(filterText("No matching session"), navigation);
				check(document.activeElement === filter && !document.querySelector(".card"), `${navigation} in a pending no-match filter lost focus or used stale rows`);
				sent();
			}
		} finally {
			filter.focus();
			key(filter, "Escape");
		}
	});

	for (const kind of ["project swimlane", "subgroup"]) await run(`filter navigation skips a collapsed ${kind} and respects disclosure names`, async () => {
		const swimlane = kind === "project swimlane";
		const groups = [{ id: "search-root", name: "Search", order: 0 }, { id: "search-hidden", name: "Earlier group", parentId: "search-root", order: 0 }, { id: "search-shown", name: "Later group", parentId: "search-root", order: 1 }];
		const cards = [
			sample("search-hidden", "Match hiddenonly", { project: "Earlier project", projectRoot: "/earlier", group: "search-hidden" }),
			sample("search-shown", "Match visible", { project: "Later project", projectRoot: "/later", group: "search-shown", rank: 1 }),
		];
		data({ ...model, data: { ...model.data, cards, groups } });
		button(swimlane ? "Columns by status" : "Columns by groups").click();
		if (swimlane) button("One row per project").click();
		const scope = swimlane ? ".swim-head" : ".section-toggle";
		const earlierName = swimlane ? "Earlier project" : "Earlier group";
		const laterName = swimlane ? "Later project" : "Later group";
		const filter = element<HTMLInputElement>(".filter");
		try {
			const earlier = disclosure(earlierName, scope);
			check(earlier.getAttribute("aria-expanded") === "true" && disclosure(laterName, scope).getAttribute("aria-expanded") === "true", `${kind} disclosures did not begin expanded`);
			earlier.focus();
			await browserStep("enter");
			check(disclosure(earlierName, scope).getAttribute("aria-expanded") === "false" && disclosure(laterName, scope).getAttribute("aria-expanded") === "true", `Activating ${earlierName} changed the wrong disclosure`);
			check(!document.querySelector<HTMLElement>('.card[data-id="search-hidden"]')?.checkVisibility() && card("search-shown").checkVisibility(), `Collapsing ${earlierName} hid the wrong cards`);
			const drawn = nextGrid();
			filterText("Match");
			await drawn;
			await browserStep("arrow-down");
			check(document.activeElement === card("search-shown") && card("search-shown").tabIndex === 0, `ArrowDown did not reach the first visible match in a ${kind}`);
			data({ type: "focusFilter" });
			await browserStep("enter");
			check(document.activeElement === card("search-shown"), "Opening the first visible result did not focus it");
			sent({ type: "open", id: "search-shown" });
			for (const navigation of ["ArrowDown", "Enter"]) {
				key(filterText("hiddenonly"), navigation);
				check(document.activeElement === filter && !document.querySelector('.card[tabindex="0"]'), `${navigation} handed off to a hidden ${kind} result`);
				sent();
			}
		} finally {
			filter.focus();
			key(filter, "Escape");
			if (swimlane) button("One row per project").click();
		}
	});

	await run("redraws preserve toolbar control identity, roving tabs, and native Tab order", async () => {
		const archived = () => button("Show archived sessions");
		const status = () => button("Columns by status");
		const lanes = () => button("Columns by lanes");
		const refresh = { ...model, scheduler: { running: 2, max: 4, waiting: 1, paused: false } };
		data(refresh);
		status().click();
		status().focus();
		await browserStep("arrow-right");
		check(document.activeElement === lanes() && lanes().tabIndex === 0 && status().tabIndex === -1, "Right from Status did not move the roving tab stop to Lanes");
		data(model);
		check(document.activeElement === lanes(), "A refresh lost the focused Lanes tab");
		await browserStep("enter");
		check(lanes().getAttribute("aria-selected") === "true", "Enter did not activate the focused Lanes tab");
		archived().focus();
		await browserStep("enter");
		try {
			check(archived().getAttribute("aria-pressed") === "true" && document.activeElement === archived(), "Keyboard activation lost Archived focus or pressed state");
			data(refresh);
			check(document.activeElement === archived(), "A scheduler refresh moved focus away from Archived");
			await browserStep("tab");
			check(document.activeElement === button("One row per project"), "Real Tab from Archived did not advance to Swimlanes");
		} finally {
			if (archived().getAttribute("aria-pressed") === "true") archived().click();
		}
		const controls = [
			[() => button("New session"), { type: "newSession" }],
			[() => element(".slots-value"), { type: "concurrency" }],
			[() => button("Fewer concurrent tasks"), { type: "concurrency", delta: -1 }],
			[() => button("More concurrent tasks"), { type: "concurrency", delta: 1 }],
		] as const satisfies readonly (readonly [() => HTMLElement, FromBoard])[];
		for (const [control, message] of controls) {
			data(refresh);
			control().focus();
			data({ ...refresh, data: { ...refresh.data, cards: refresh.data.cards.map(c => ({ ...c, unread: !c.unread })) } });
			check(document.activeElement === control(), `${accessibleName(control())} lost focus after a session push`);
			data({ ...refresh, scheduler: { running: 3, max: 5, waiting: 0, paused: false } });
			check(document.activeElement === control(), `${accessibleName(control())} lost focus after a scheduler push`);
			await browserStep("enter");
			sent(message);
		}
		status().click();
		card("alpha").focus();
		await browserStep("arrow-down");
		check(document.activeElement === card("beta"), "Card arrows stopped working after the toolbar gained roving focus");
	});

	await run("session and scheduler redraws preserve focused card actions and a mid-string lane selection", async () => {
		data(model);
		button("Columns by lanes").click();
		const sessionPush = { ...model, data: { ...model.data, cards: model.data.cards.map(c => ({ ...c, unread: true })) } };
		const schedulerPush = { ...sessionPush, scheduler: { running: 2, max: 3, waiting: 0, paused: false } };
		for (const [label, expected] of [["Open chat (Enter)", { type: "open", id: "alpha" }], ["Stop", { type: "stop", ids: ["alpha"] }]] as const) {
			data(model);
			const action = () => button(label, card("alpha"));
			card("alpha").focus();
			action().focus();
			for (const push of [sessionPush, schedulerPush]) {
				data(push);
				check(document.activeElement === action() && action().checkVisibility(), `The card action ${label} lost focus during a refresh`);
			}
			await browserStep("enter");
			if (expected.type === "open") sent(expected);
			else sent({ type: "stop", ids: ["alpha"] });
		}
		button("Lane actions", laneHeader("Build")).click();
		item("Rename…").click();
		const editor = () => element<HTMLInputElement>(".lane-input");
		editor().value = "Build next";
		editor().dispatchEvent(new Event("input", { bubbles: true }));
		editor().setSelectionRange(2, 6, "backward");
		for (const push of [model, schedulerPush]) {
			data(push);
			const input = editor();
			check(document.activeElement === input && input.value === "Build next" && input.selectionStart === 2 && input.selectionEnd === 6 && input.selectionDirection === "backward", "A refresh lost the lane draft, focus or selected text");
		}
		await browserStep("enter");
		sent({ type: "renameLane", id: "build", name: "Build next" });
	});

	await run("Escape first dismisses a menu without clearing selection or losing keyboard focus", async () => {
		data(model);
		button("Columns by status").click();
		card("alpha").focus();
		await browserStep("space");
		check(document.activeElement === card("alpha"), "Selection lost focus on the active card");
		selection(["alpha"]);
		for (const label of ["Set priority", "Set color"]) {
			const bulkAction = () => button(label, element(".bulk"));
			bulkAction().focus();
			await browserStep("enter");
			check(menu()?.contains(document.activeElement), `${label} did not focus its menu`);
			data({ ...model, data: { ...model.data, cards: model.data.cards.map(c => ({ ...c, unread: !c.unread })) }, scheduler: { running: 2, max: 3, waiting: 0, paused: false } });
			check(menu()?.contains(document.activeElement) && document.activeElement === item(label === "Set priority" ? "Urgent" : "Red"), `${label} menu lost focus during a redraw`);
			await browserStep("escape");
			check(!menu() && document.activeElement === bulkAction() && bulkAction().checkVisibility(), `${label} menu dismissal did not restore its live opener`);
			selection(["alpha"]);
		}
		await browserStep("escape");
		selection([]);
		const owner = card("alpha");
		owner.focus();
		const color = button("Color…", owner);
		color.focus();
		check(!owner.matches(":hover") && document.activeElement === color, "The Color trigger was not reached without hovering");
		await browserStep("enter");
		await browserStep("escape");
		check(!menu() && (document.activeElement === owner || document.activeElement === color) && (document.activeElement as HTMLElement).checkVisibility(), "Color Escape did not return focus to a visible trigger or card");
		sent();
	});

	await run("card menus dismiss on real Shift+Tab or board wheel without stealing focus", async () => {
		const cards = Array.from({ length: 32 }, (_, rank) => sample(`scroll-${rank}`, `Scrollable session ${rank}`, { rank }));
		data({ ...model, data: { ...model.data, cards } });
		const board = element(".board");
		board.scrollTop = 0;
		const opener = card("scroll-0");
		opener.focus();
		await browserStep("shift-f10");
		await browserStep("arrow-down");
		check(document.activeElement === item("Priority…"), "ArrowDown did not keep focus inside the menu");
		await browserStep("arrow-up");
		await browserStep("shift-tab");
		check(!menu() && document.activeElement !== opener && board.contains(document.activeElement), "Shift+Tab did not close the menu and reach the preceding board control");
		await browserStep("find");
		check(document.activeElement === element(".filter"), "The dismissed menu blocked the board Find shortcut");
		opener.focus();
		await browserStep("shift-f10");
		data({ ...model, data: { ...model.data, cards: cards.map(c => ({ ...c, unread: true })) } });
		check(menu()?.contains(document.activeElement) && item("Open chat").checkVisibility(), "Session menu or focus was lost during a redraw");
		await browserStep("escape");
		check(!menu() && document.activeElement === card("scroll-0") && card("scroll-0").checkVisibility(), "Escape did not restore focus to the live card after a redraw");
		opener.focus();
		await browserStep("shift-f10");
		const { promise: scrolled, resolve: onScroll } = Promise.withResolvers<void>();
		board.addEventListener("scroll", () => onScroll(), { once: true });
		await browserStep("wheel-board");
		await scrolled;
		await paint();
		check(board.scrollTop > 0 && !menu() && document.activeElement !== opener, "Scrolling left the menu open or pulled focus to the old card");
		sent();
	});

	await run("same-lane drag shows distinct boundaries without moving hit targets", async () => {
		const cards = ["a", "moving", "b", "c"].map((id, rank) => sample(id, id, { rank, lane: "plan" }));
		data({ ...model, data: { ...model.data, cards } });
		button("Columns by lanes").click();
		const zone = element('.zone[data-column="lane:plan"]');
		const source = card("moving");
		const start = cards.map(({ id }) => card(id).getBoundingClientRect());
		const transfer = new DataTransfer();
		const event = (type: string, clientY = 0) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer, clientY });
		function over(y: number): number {
			const dragover = event("dragover", y);
			zone.dispatchEvent(dragover);
			const marker = element(".drop-line", zone);
			check(dragover.defaultPrevented && marker.checkVisibility() && marker.getBoundingClientRect().width > 0 && getComputedStyle(marker).pointerEvents === "none", "Allowed drag did not show a visible, non-interactive marker");
			for (const [i, { id }] of cards.entries()) {
				const r = card(id).getBoundingClientRect();
				const original = start[i];
				check(r.x === original.x && r.y === original.y && r.width === original.width && r.height === original.height, `The drag marker shifted ${id}'s hit target`);
			}
			return marker.getBoundingClientRect().top;
		}
		try {
			source.dispatchEvent(event("dragstart"));
			await paint();
			const first = over(start[0].top + 2);
			const between = over(start[3].top + 2);
			const append = over(start[3].bottom + 2);
			check(first < start[0].top + 2 && between > start[2].bottom - 2 && between < start[3].top + 2 && append >= start[3].bottom - 2, "Drag markers did not distinguish before, between and after the cards");
			source.dispatchEvent(event("dragend"));
			check(!zone.querySelector(".drop-line"), "Cancelling a drag left its marker behind");
			sent();
			source.dispatchEvent(event("dragstart"));
			over(start[3].top + 2);
			zone.dispatchEvent(event("drop", start[3].top + 2));
			const order = [...element('.zone[data-column="lane:plan"]').querySelectorAll<HTMLElement>(".card")].map(c => c.dataset.id);
			check(order.join(",") === "a,b,moving,c" && !document.querySelector(".drop-line"), "The committed order disagreed with the visible between-card marker");
			const [move] = posted.splice(0);
			check(move?.type === "apply" && move.updates.some(update => update.id === "moving" && update.patch.rank !== undefined), "The indicated reorder did not reach the host");
		} finally {
			source.dispatchEvent(event("dragend"));
		}
	});

	await run("Idle and archived card text maintains WCAG contrast in all stock theme variants", async () => {
		const themes = [
			{ name: "Light 2026", className: "", colors: { foreground: "#202020", descriptionForeground: "#606060", focusBorder: "#0069CC", "editor.background": "#FFFFFF", "sideBar.background": "#FAFAFD", "panel.border": "#F0F1F2", "badge.background": "#0069CC", "badge.foreground": "#FFFFFF", "charts.green": "#388A34" } },
			{ name: "Dark 2026", className: "vscode-dark", colors: { foreground: "#bfbfbf", descriptionForeground: "#8C8C8C", focusBorder: "#3994BC", "editor.background": "#121314", "sideBar.background": "#191A1B", "panel.border": "#2A2B2C", "badge.background": "#307E9F", "badge.foreground": "#FFFFFF", "charts.green": "#86CF86" } },
			{ name: "High Contrast Light", className: "vscode-high-contrast-light", colors: { foreground: "#292929", descriptionForeground: "#515151", focusBorder: "#0F4A85", "editor.background": "#FFFFFF", "sideBar.background": "#FFFFFF", "panel.border": "#0F4A85", "badge.background": "#0F4A85", "badge.foreground": "#FFFFFF", "charts.green": "#374E06" } },
			{ name: "High Contrast Dark", className: "vscode-high-contrast", colors: { foreground: "#FFFFFF", descriptionForeground: "#FFFFFF", focusBorder: "#6FC3DF", "editor.background": "#000000", "sideBar.background": "#000000", "panel.border": "#6FC3DF", "badge.background": "#000000", "badge.foreground": "#FFFFFF", "charts.green": "#89D185" } },
		];
		data({ ...model, data: { ...model.data, cards: [sample("idle-theme", "Idle theme card"), sample("archived-theme", "Archived theme card", { archived: true })] } });
		button("Show archived sessions").click();
		for (const theme of themes) {
			applyTheme(theme.colors, theme.className);
			data({ ...model, data: { ...model.data, cards: [sample("idle-theme", "Idle theme card"), sample("archived-theme", "Archived theme card", { archived: true })] } });
			const idle = element(".pill.idle", card("idle-theme"));
			check(contrast(getComputedStyle(idle).color, getComputedStyle(card("idle-theme")).backgroundColor) >= 4.5, `${theme.name}: Idle label text is below 4.5:1`);
			const archived = card("archived-theme");
			const title = element(".title", archived);
			const metadata = element(".project-name", archived);
			archived.focus();
			check(archived.matches(":focus-visible") && Number.parseFloat(getComputedStyle(archived).outlineWidth) >= 1 && button("Unarchive", archived).checkVisibility(), `${theme.name}: archived keyboard focus or Unarchive action is hidden`);
			const badge = element<HTMLElement>(".archived-badge", archived);
			check(badge.textContent === "Archived" && Number(getComputedStyle(archived).opacity) === 1 && contrast(getComputedStyle(title).color, getComputedStyle(archived).backgroundColor) >= 4.5 && contrast(getComputedStyle(metadata).color, getComputedStyle(archived).backgroundColor) >= 4.5 && contrast(getComputedStyle(badge).color, getComputedStyle(badge).backgroundColor) >= 4.5, `${theme.name}: archived title, metadata or badge text is below 4.5:1`);
			await browserStep("shift-f10");
			for (let index = 0; index < 3; index++) await browserStep("arrow-down");
			check(menu()?.contains(item("Unarchive")) && document.activeElement === item("Unarchive"), `${theme.name}: keyboard menu did not focus Unarchive`);
			await browserStep("enter");
			check(!card("archived-theme").classList.contains("archived"), `${theme.name}: Unarchive did not update the card`);
			sent({ type: "setArchived", ids: ["archived-theme"], archived: false });
		}
		applyTheme(themes[0].colors);
	});
	await run("badge counts distinguish same-state project and subgroup disclosures; Space announces selection", async () => {
		const cards = [
			sample("badge-a", "Alpha", { project: "Alpha", projectRoot: "/a", group: "badge-a" }),
			sample("badge-b", "Beta", { project: "Beta", projectRoot: "/b", group: "badge-b" }),
		];
		const groups = [{ id: "root", name: "Projects", order: 0 }, { id: "badge-a", name: "Alpha group", parentId: "root", order: 0 }, { id: "badge-b", name: "Beta group", parentId: "root", order: 1 }];
		data({ ...model, data: { ...model.data, cards, groups } });
		button("Columns by groups").click();
		for (const name of ["Alpha group", "Beta group"]) {
			const toggle = disclosure(name, ".section-toggle");
			check(toggle.getAttribute("aria-expanded") === "true" && toggle.querySelector(".badge")?.textContent === "1", `${name} disclosure identity or count badge was missing`);
		}
		button("One row per project").click();
		for (const name of ["Alpha", "Beta"]) {
			const toggle = disclosure(name, ".swim-head");
			check(toggle.getAttribute("aria-expanded") === "true" && toggle.querySelector(".badge")?.textContent === "1", `${name} project badge or accessible name was missing`);
		}
		card("badge-a").focus();
		await browserStep("space");
		selection(["badge-a"]);
		check(accessibleName(card("badge-b")).endsWith("idle") && !card("badge-b").classList.contains("selected"), "Selected card was not distinguishable from its unselected neighbor");
		await browserStep("space");
		selection([]);
	});

	await run("minimum-width cards and toolbar contain long labels, queues, and selection while suffixes stay visible", async () => {
		await browserStep("split-300");
		button("Columns by status").click();
		const swimlanes = button("One row per project");
		if (swimlanes.getAttribute("aria-pressed") === "true") swimlanes.click();
		const tags = ["x".repeat(100), "y".repeat(80), "z".repeat(60), "q".repeat(50)];
		const cards = [
			sample("bounded-a", "Shared item alpha", { project: "Localized project name ".repeat(12), tags, cost: 12.34, queue: { total: 10, pending: 4, running: 2, done: 4, autoRun: false }, updatedAt: Date.now() - 3_600_000 }),
			sample("bounded-b", "Shared item beta", { project: "Localized project name ".repeat(12), tags, cost: 56.78, queue: { total: 12, pending: 6, running: 2, done: 4, autoRun: false }, updatedAt: Date.now() - 7_200_000, rank: 1 }),
		];
		data({ ...model, data: { ...model.data, cards } });
		const toolbar = element<HTMLElement>(".bar");
		check(toolbar.scrollWidth <= document.documentElement.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth, "Toolbar controls caused horizontal page scrolling in a 300px split");
		for (const [id, suffix] of [["bounded-a", "alpha"], ["bounded-b", "beta"]] as const) {
			const node = card(id);
			const title = element<HTMLElement>(".title", node);
			title.scrollIntoView({ block: "center", inline: "center" });
			check(visibleSuffix(title, suffix), `${id} distinguishing suffix was clipped at rest`);
			const bounds = node.getBoundingClientRect();
			for (const selector of [".title", ".project-name", ".queue", ".queue-state", ".cost", ".when", ".card-tags"]) {
				const child = element<HTMLElement>(selector, node).getBoundingClientRect();
				check(child.left >= bounds.left && child.right <= bounds.right, `${selector} overflowed ${id} at a narrow width`);
			}
			const labels = node.querySelectorAll(".tag");
			check(labels.length === tags.length, "All four tags must remain visible");
			for (const label of labels) {
				const text = new Range();
				text.selectNodeContents(label);
				check([...text.getClientRects()].every(r => r.left >= bounds.left && r.right <= bounds.right), `${id} tag text overflowed its card`);
			}
		}
		element(".title", card("bounded-a")).scrollIntoView({ block: "center", inline: "center" });
		await browserStep("hover-bounded");
		check(visibleSuffix(element(".title", card("bounded-a")), "alpha"), "Hover hid the title suffix");
		check(card("bounded-a").matches(":hover") && getComputedStyle(element(".actions", card("bounded-a"))).visibility === "visible", "Hover did not expose a distinct action row");
		await browserStep("pointer-away");
		card("bounded-a").focus();
		check(getComputedStyle(element(".actions", card("bounded-a"))).visibility === "visible" && button("Stop", card("bounded-a")).checkVisibility() && visibleSuffix(element(".title", card("bounded-a")), "alpha"), "Keyboard focus hid the title suffix or card actions");
		check(!card("bounded-a").matches(":hover"), "Pointer hover masked the keyboard focus state");
		await browserStep("space");
		card("bounded-b").focus();
		await browserStep("space");
		selection(["bounded-a", "bounded-b"]);
		check(element(".bulk-count").textContent === "2 selected" && toolbar.scrollWidth <= document.documentElement.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth, "Selected-card actions overflowed the narrow toolbar");
		await browserStep("regular-viewport");
	});
	await run("color menu stays bounded and scrolls inside a short viewport", async () => {
		await browserStep("short-split");
		data(model);
		card("alpha").focus();
		const trigger = button("Color…", card("alpha"));
		trigger.focus();
		await browserStep("enter");
		const popup = element<HTMLElement>(".menu");
		const bounds = popup.getBoundingClientRect();
		check(bounds.top >= 0 && bounds.left >= 0 && bounds.bottom <= innerHeight && bounds.right <= innerWidth && getComputedStyle(popup).overflowY === "auto", "Color menu exceeds the viewport or lacks local scrolling");
		const pageScroll = document.documentElement.scrollTop;
		for (let index = 0; index < 8; index++) await browserStep("arrow-down");
		check(document.activeElement === item("Use group color") && popup.scrollTop > 0 && document.documentElement.scrollTop === pageScroll, "Arrow navigation did not scroll the menu locally to Use group color");
		await browserStep("escape");
		await browserStep("regular-viewport");
	});

	const errors = Reflect.get(window, "testErrors") as string[];
	if (errors.length) cases.push({ name: "Unhandled browser errors", error: errors.join("\n") });
	result.textContent = JSON.stringify(cases);
}

await test("Sessions Board interactions", async t => {
	const chromium = process.env.CHROMIUM_BIN ?? (process.env.PATH ?? "").split(path.delimiter)
		.flatMap(dir => ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome.exe"].map(name => path.join(dir, name)))
		.find(file => fs.existsSync(file));
	assert.ok(chromium, "Chromium is required; set CHROMIUM_BIN to its executable");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-kanban-menus-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	await build({ entryPoints: [path.resolve("src/kanban/main.ts")], outfile: path.join(dir, "kanban.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent" });
	fs.copyFileSync("src/kanban/style.css", path.join(dir, "kanban.css"));
	fs.writeFileSync(path.join(dir, "assertions.js"), `void (${verifyBoard.toString()})().catch(error => {
		const root = document.documentElement;
		const progress = JSON.stringify({ testCase: root.dataset.testCase, lastStep: root.dataset.testLastStep, focus: root.dataset.testFocus, scroll: root.dataset.testScroll });
		document.querySelector("#test-result").textContent = JSON.stringify([{ name: "browser assertion initialization", error: String(error?.stack ?? error) + "\\nBrowser progress: " + progress }]);
	});\n`);
	const page = path.join(dir, "index.html");
	fs.writeFileSync(page, [
		"<!doctype html>", '<meta charset="utf-8">', '<link rel="stylesheet" href="kanban.css">', '<pre id="test-result" hidden>PENDING</pre>',
		"<script>",
		"window.testPosts=[]; window.testErrors=[]; let state;",
		"window.addEventListener('error', e => window.testErrors.push(e.error?.stack || e.message));",
		"window.addEventListener('unhandledrejection', e => window.testErrors.push(e.reason?.stack || String(e.reason)));",
		"window.acquireVsCodeApi=()=>({postMessage(message){window.testPosts.push(message)}, getState(){return state}, setState(value){state=structuredClone(value)}});",
		"</script>", '<script src="kanban.js"></script>', '<script src="assertions.js"></script>', "",
	].join("\n"));
	const url = pathToFileURL(page).href;
	const profile = path.join(dir, "profile");
	const steps: BrowserStep[] = ([
		["arrow-down", "ArrowDown", "ArrowDown", 40, 0], ["arrow-up", "ArrowUp", "ArrowUp", 38, 0],
		["arrow-right", "ArrowRight", "ArrowRight", 39, 0], ["enter", "Enter", "Enter", 13, 0],
		["space", " ", "Space", 32, 0], ["tab", "Tab", "Tab", 9, 0], ["shift-tab", "Tab", "Tab", 9, 8],
		["shift-f10", "F10", "F10", 121, 8], ["escape", "Escape", "Escape", 27, 0],
		["find", "f", "KeyF", 70, process.platform === "darwin" ? 4 : 2],
	] as const).map(([name, key, code, windowsVirtualKeyCode, modifiers]) => [name, "Input.dispatchKeyEvent", {
		type: key === "Enter" || key === " " ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode, modifiers,
		...(key === "Enter" || key === " " ? { text: key === "Enter" ? "\r" : " ", unmodifiedText: key === "Enter" ? "\r" : " " } : {}),
	}]);
	for (const [name, width, height] of [["split-450", 450, 640], ["regular-viewport", 1100, 720], ["split-300", 300, 640], ["short-split", 450, 185]] as const) {
		steps.push([name, "Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }]);
	}
	steps.push(["pointer-away", "Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 }]);
	steps.push(["hover-bounded", async request => {
		const point = await request("Runtime.evaluate", { expression: `(() => {
			const r = document.querySelector('.card[data-id="bounded-a"] .title').getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`, returnByValue: true }) as { x: number; y: number };
		await request("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
	}]);
	steps.push(["wheel-board", async request => {
		const target = await request("Runtime.evaluate", { expression: `(() => {
			const board = document.querySelector(".board");
			const rect = board.getBoundingClientRect();
			const x = rect.right - 30;
			const y = rect.bottom - 30;
			const menu = document.querySelector('[role="menu"]')?.getBoundingClientRect();
			const uncovered = !menu || x < menu.left || x > menu.right || y < menu.top || y > menu.bottom;
			return { x, y, scrollable: board.scrollHeight > board.clientHeight, uncovered };
		})()`, returnByValue: true }) as { x: number; y: number; scrollable: boolean; uncovered: boolean };
		assert.ok(target.scrollable && target.uncovered, "Board must be scrollable at an uncovered wheel target");
		await request("Input.dispatchMouseEvent", { type: "mouseWheel", x: target.x, y: target.y, deltaX: 0, deltaY: 620 });
	}]);
	const controller = new AbortController();
	const result = readBrowserResult(chromium, url, profile, "#test-result", { args: ["--lang=de-DE"] });
	const driving = driveBrowser(url, profile, steps, controller.signal).catch(error => {
		if (!controller.signal.aborted) throw error;
	});
	const [encoded] = await Promise.all([result.finally(() => controller.abort()), driving]);
	const results = JSON.parse(encoded) as Array<{ name: string; error?: string }>;
	assert.ok(results.length > 0, "Browser returned no board scenarios");
	for (const result of results) await t.test(result.name, () => assert.equal(result.error, undefined, result.error));
});
