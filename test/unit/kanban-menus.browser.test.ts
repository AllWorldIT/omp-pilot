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
import { readBrowserResult } from "../browser-result";

async function verifyBoard(): Promise<void> {
	const result = document.querySelector<HTMLElement>("#test-result")!;
	const posted = Reflect.get(window, "testPosts") as FromBoard[];
	function check(condition: unknown, message: string): asserts condition {
		if (!condition) throw new Error(message);
	}
	function element<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
		const found = root.querySelector<T>(selector);
		check(found, `Missing ${selector}`);
		return found;
	}
	function button(label: string, root: ParentNode = document): HTMLButtonElement {
		return element(`button[aria-label=${JSON.stringify(label)}]`, root);
	}
	function card(id: string): HTMLElement { return element(`.card[data-id="${id}"]`); }
	function menu(): HTMLElement | null { return document.querySelector('[role="menu"]'); }
	function item(label: string): HTMLButtonElement { return button(label, element('[role="menu"]')); }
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
		// Like the key events, deliver blur without relying on OS window focus.
		if (action === "blur") input.dispatchEvent(new FocusEvent("blur"));
		else key(input, action);
		check(!document.querySelector(".lane-input"), `Lane editor stayed open after ${action}`);
	}
	const cases: { name: string; error?: string }[] = [];
	async function run(name: string, body: () => void | Promise<void>): Promise<void> {
		try { await body(); cases.push({ name }); }
		catch (error) {
			posted.length = 0;
			cases.push({ name, error: error instanceof Error ? error.stack : String(error) });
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

	await run("session context menu: keyboard focus, priority, color, archive, stop, and resume", () => {
		check(element(".notice").textContent?.includes("Loading sessions"), "Loading board looked empty");
		sent({ type: "ready" });
		data({ type: "data", data: { cards: [], lanes: [], groups: [] }, scheduler: null });
		check(element(".notice").textContent?.includes("No sessions yet"), "A loaded empty board still looked pending");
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
		check(!document.querySelector(".bulk") && !document.querySelector('.card[aria-selected="true"]'), "Bulk Clear left a selection behind");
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
		button("Collapse", element(".section-head")).click();
		check(!card("alpha").checkVisibility() && card("beta").checkVisibility(), "Collapsing a group hid the wrong cards");
		button("Expand", element(".section-head")).click();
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
		const filtered = new Promise<void>(resolve => {
			const watcher = new MutationObserver(() => { watcher.disconnect(); resolve(); });
			watcher.observe(element(".board"), { childList: true });
		});
		filter.value = "#weather project:alpha";
		filter.dispatchEvent(new Event("input", { bubbles: true }));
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
		more().click();
		element<HTMLButtonElement>(".slots-value").click();
		data({ ...model, scheduler: { running: 3, max: 0, waiting: 0, paused: true } });
		check(element(".slots-value").textContent === "Running 3 / ∞" && more().disabled && element(".slots-paused").textContent === "paused", "Unlimited paused scheduler did not render correctly");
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
			dest.dispatchEvent(event("drop"));
			return over.defaultPrevented;
		}

		check(await drag("lane:build"), "Lane did not admit a session drop");
		check(column("alpha") === "lane:build", "Accepted drop did not move its card in the board");
		const [move] = posted.splice(0);
		check(move?.type === "apply" && move.updates.length === 1 && move.updates[0].id === "alpha" && move.updates[0].patch.lane === "build", "Drop did not send a single lane move for the dragged session");
		button("Columns by status").click();
		check(!(await drag("status:stopped")) && column("alpha") === "status:idle", "Status column admitted a drop changing the session runtime status");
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
		button("Collapse", hiddenHeader).click();
		card("first").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		card("last").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
		check(document.querySelectorAll('.card[aria-selected="true"]').length === 2, "Shift range included the collapsed session");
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
			check(document.querySelectorAll('.card[aria-selected="true"]').length === count, `Could not select ${count} cards`);
			button("Archive", element(".bulk")).click();
			if (count === 257) {
				check(document.querySelectorAll(".card").length === 257 && document.querySelectorAll('.card[aria-selected="true"]').length === 257, "Rejected bulk Archive changed cards or selection");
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

	await run("root group collapse hides its subtree without changing assignments", () => {
		const cards = [sample("direct", "Direct", { rank: 0, group: "root" }), sample("nested", "Nested", { rank: 1, group: "child" }), sample("sibling", "Sibling", { rank: 2, group: "sibling" })];
		const groups = [{ id: "root", name: "Root", order: 0 }, { id: "child", name: "Child", order: 0, parentId: "root" }, { id: "sibling", name: "Sibling", order: 1 }];
		data({ ...model, data: { ...model.data, cards, groups } });
		button("Columns by groups").click();
		const toggle = button("Collapse Root", laneHeader("Root"));
		check(toggle.getAttribute("aria-expanded") === "true", "Root collapse control was not expanded");
		toggle.focus();
		key(toggle, "Enter");
		toggle.click();
		check(!card("direct").checkVisibility() && !card("nested").checkVisibility() && card("sibling").checkVisibility(), "Collapsing root did not hide only its subtree");
		const collapsed = button("Expand Root", laneHeader("Root"));
		check(document.activeElement === collapsed, "Focus did not remain on the root collapse control");
		key(collapsed, " ");
		collapsed.click();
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
	fs.writeFileSync(path.join(dir, "assertions.js"), `void (${verifyBoard.toString()})();\n`);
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
	const results = JSON.parse(await readBrowserResult(chromium, pathToFileURL(page).href, path.join(dir, "profile"), "#test-result")) as Array<{ name: string; error?: string }>;
	assert.ok(results.length > 0, "Browser returned no board scenarios");
	for (const result of results) await t.test(result.name, () => assert.equal(result.error, undefined, result.error));
});
