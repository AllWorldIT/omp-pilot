// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Sessions board (kanban) host: one shared editor panel that relays session data
// (sessions + organize + scheduler) to the webview and user actions back to the
// extension commands and the organize store. Pure board logic lives in ../kanban/board.ts.
import * as path from "node:path";
import * as vscode from "vscode";
import { parseFromBoard } from "../shared/board-message";
import { effectiveColor, effectiveRank, schedulingOrder } from "../shared/organize";
import { listLeases, listWaiting, readScheduler, writeScheduler } from "../shared/scheduler";
import { MAX_CONCURRENT } from "../shared/scheduler-limit";
import { type BoardData, type BoardCard, type FromBoard, type ToBoard, planQueuedDrop } from "../kanban/board";
import type { OmpApi } from "./api";
import { schedulerSnapshot, watchScheduler } from "./scheduler";
import { projectRoot } from "./sessions";
import { boardPage } from "./views/board-page";

let panel: vscode.WebviewPanel | undefined;

function post(msg: ToBoard): void {
	void panel?.webview.postMessage(msg);
}

function refresh(api: OmpApi): void {
	if (!panel) return;
	const s = schedulerSnapshot();
	post({ type: "data", data: buildData(api), scheduler: s.error === undefined ? { running: s.running, max: s.maxConcurrent, waiting: s.waiting, paused: s.paused } : { error: s.error } });
}

function buildData(api: OmpApi): BoardData {
	const store = api.organize;
	const rootsByName = new Map<string, string | null>();
	const cards: BoardCard[] = api.sessions.all().filter(m => api.sessions.inScope(m)).map(m => {
		const e = store.session(m.id);
		const root = projectRoot(m.cwd).root;
		const name = path.basename(root) || root;
		const previous = rootsByName.get(name);
		if (previous === undefined) rootsByName.set(name, root);
		else if (previous !== root) rootsByName.set(name, null);
		return {
			id: m.id,
			title: m.title,
			cwd: m.cwd,
			project: name,
			projectRoot: root,
			status: m.status,
			lastText: m.lastText,
			cost: m.cost,
			queue: m.queue,
			waiting: m.queue?.waiting,
			createdAt: m.createdAt,
			updatedAt: m.updatedAt,
			unread: api.isUnread(m.id),
			priority: e.priority ?? "normal",
			rank: effectiveRank(e, m.createdAt),
			color: effectiveColor(store.data, m.id),
			ownColor: e.color,
			pinned: e.pinned === true,
			archived: e.archived === true,
			tags: e.tags ?? [],
			lane: e.lane,
			group: e.groupId,
		};
	});
	for (const card of cards) if (rootsByName.get(card.project) === null) card.project = card.projectRoot;
	return { cards, lanes: store.lanes(), groups: store.data.groups };
}

/** Board "apply": one store write for all lane/group/priority/rank patches of a move. */
function apply(api: OmpApi, move: Extract<FromBoard, { type: "apply" | "reorderQueued" }>): void {
	api.organize.update(d => {
		const updates = move.type === "apply" ? move.updates : planQueuedDrop(schedulingOrder(d, listWaiting().map(w => w.sessionId)).map(id => {
			const entry = d.sessions[id];
			return { id, organized: !!entry, priority: entry?.priority ?? "normal", rank: entry?.rank };
		}), move);
		if (!updates) throw new Error("The waiting queue changed. Choose the new position again.");
		for (const u of updates) {
			const e = d.sessions[u.id] ?? {};
			const p = u.patch;
			if (p.lane !== undefined) {
				if (p.lane) e.lane = p.lane;
				else delete e.lane;
			}
			if (p.group !== undefined) {
				if (p.group) e.groupId = p.group;
				else delete e.groupId;
			}
			if (p.priority !== undefined) {
				if (p.priority !== "normal") e.priority = p.priority;
				else delete e.priority;
			}
			if (p.rank !== undefined) e.rank = p.rank;
			d.sessions[u.id] = e;
		}
	});
}

async function setConcurrency(msg: Extract<FromBoard, { type: "concurrency" }>): Promise<void> {
	const cfg = readScheduler();
	if (msg.delta !== undefined) {
		const next = cfg.maxConcurrent === 0
			? (msg.delta > 0 ? 0 : Math.min(MAX_CONCURRENT, Math.max(1, listLeases().length)))
			: Math.min(MAX_CONCURRENT, Math.max(1, cfg.maxConcurrent + msg.delta));
		if (next !== cfg.maxConcurrent) writeScheduler({ ...cfg, maxConcurrent: next });
		return;
	}
	const value = msg.max ?? await vscode.window.showInputBox({
		prompt: "Max concurrent queued tasks (0 = unlimited)",
		value: String(cfg.maxConcurrent),
		validateInput: v => (!/^\d+$/.test(v.trim()) || Number(v.trim()) > MAX_CONCURRENT ? `Enter a whole number from 0 to ${MAX_CONCURRENT}` : undefined),
	});
	if (value === undefined) return;
	const parsed = typeof value === "number" ? value : Number(value.trim());
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_CONCURRENT) throw new Error(`Concurrency must be a whole number from 0 to ${MAX_CONCURRENT}.`);
	writeScheduler({ ...readScheduler(), maxConcurrent: parsed });
}

async function handle(api: OmpApi, msg: FromBoard): Promise<void> {
	const store = api.organize;
	const sessions = new Set(api.sessions.all().filter(m => api.sessions.inScope(m)).map(m => m.id));
	const lanes = new Set(store.lanes().map(l => l.id));
	const groups = new Set(store.data.groups.map(g => g.id));
	if (("ids" in msg && msg.ids.some(id => !sessions.has(id))) || (msg.type === "open" && !sessions.has(msg.id))) throw new Error("A selected session is no longer available in this workspace. Refresh the board and try again.");
	if (msg.type === "reorderQueued" && ((msg.beforeId && !sessions.has(msg.beforeId)) || (msg.afterId && !sessions.has(msg.afterId)))) throw new Error("The target session is no longer available in this workspace.");
	if ((msg.type === "renameLane" || msg.type === "deleteLane" || msg.type === "moveLane") && !lanes.has(msg.id)) throw new Error("This lane no longer exists. Refresh the board and try again.");
	if (msg.type === "apply" && msg.updates.some(u => !sessions.has(u.id) || (u.patch.lane && !lanes.has(u.patch.lane)) || (u.patch.group && !groups.has(u.patch.group)))) throw new Error("A moved session, lane or group no longer exists. Refresh the board and try again.");
	switch (msg.type) {
		case "ready":
			refresh(api);
			break;
		case "open":
			await api.openPanel(msg.id);
			break;
		case "stop":
			for (const id of msg.ids) await vscode.commands.executeCommand("ompPilot.stopSession", id);
			break;
		case "resume":
			for (const id of msg.ids) if (api.sessions.get(id)?.status === "stopped") await vscode.commands.executeCommand("ompPilot.resumeSession", id);
			break;
		case "reorderQueued":
		case "apply":
			apply(api, msg);
			break;
		case "setPriority":
			store.setPriority(msg.ids, msg.priority);
			break;
		case "setColor":
			store.setColor(msg.ids, msg.color ?? undefined);
			break;
		case "setArchived":
			store.setArchived(msg.ids, msg.archived);
			break;
		case "addLane":
			store.createLane(msg.name);
			break;
		case "renameLane":
			store.updateLane(msg.id, { name: msg.name });
			break;
		case "moveLane": {
			const ids = store.lanes().map(l => l.id);
			const i = ids.indexOf(msg.id);
			const j = i + msg.delta;
			if (i < 0 || j < 0 || j >= ids.length) break;
			ids.splice(i, 1);
			ids.splice(j, 0, msg.id);
			store.reorderLanes(ids);
			break;
		}
		case "deleteLane": {
			store.reload();
			const current = store.lanes();
			const lane = current.find(l => l.id === msg.id);
			if (!lane) break;
			if (current.length === 1) throw new Error("Keep at least one lane on the board.");
			const assigned = Object.values(store.data.sessions).filter(s => s.lane === msg.id).length;
			if (assigned && await vscode.window.showWarningMessage(`Delete lane “${lane.name}”?`, { modal: true, detail: `${assigned} session${assigned === 1 ? "" : "s"} will lose this lane assignment. The sessions themselves will be kept.` }, "Delete Lane") !== "Delete Lane") break;
			store.deleteLane(msg.id, assigned);
			break;
		}
		case "concurrency":
			await setConcurrency(msg);
			break;
		case "newSession": {
			const cwd = await api.pickFolder();
			if (cwd) await api.launchAndOpen({ cwd });
			break;
		}
		case "maximize":
			if (!panel) break;
			if (!panel.active) panel.reveal();
			await vscode.commands.executeCommand("workbench.action.toggleMaximizeEditorGroup");
			break;
	}
}

function openBoard(api: OmpApi): void {
	if (panel) {
		panel.reveal();
		refresh(api);
		return;
	}
	panel = vscode.window.createWebviewPanel(
		"ompPilot.board",
		"OMP Pilot",
		vscode.ViewColumn.Beside,
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [vscode.Uri.joinPath(api.context.extensionUri, "out")],
		},
	);
	panel.webview.html = boardPage(panel.webview, api.context.extensionUri);
	panel.webview.onDidReceiveMessage((raw: unknown) => {
		const message = parseFromBoard(raw);
		if (!message) {
			void vscode.window.showWarningMessage("OMP Pilot rejected an invalid board action. Reload the board and try again.");
			refresh(api);
			return;
		}
		void handle(api, message).catch((error: unknown) => {
			void vscode.window.showErrorMessage(`OMP Pilot board: ${error instanceof Error ? error.message : "Action failed. Reload the board and try again."}`);
			refresh(api);
		});
	});
	panel.onDidDispose(() => {
		panel = undefined;
	});
	refresh(api);
}

export function registerBoard(api: OmpApi): void {
	const { context } = api;
	context.subscriptions.push(
		vscode.commands.registerCommand("ompPilot.board", () => openBoard(api)),
		api.sessions.onDidChange(() => refresh(api)),
		api.organize.onDidChange(() => refresh(api)),
		watchScheduler(() => refresh(api)),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration("ompPilot.sessionScope")) refresh(api);
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => refresh(api)),
	);
}
