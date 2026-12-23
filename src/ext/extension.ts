// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { type LaunchOptions, hostLockPath, readHostVersion, readMeta, sendToHost, waitForPolicyReady, writeMetaFile } from "../shared/launch";
import { formatPathMention } from "../shared/mentions";
import { OrganizeStore, organizeFile } from "../shared/organize";
import { withoutApprovalArgs } from "../shared/permissions";
import { lockOwner } from "../shared/process-lock";
import { type SessionMeta, sessionDir, stateRoot } from "../shared/protocol";
import { readLaunchArgs, readSessionToggles } from "../shared/session-config";
import { cornerRollFirstFrame } from "../webview/spinner";
import type { OmpApi } from "./api";
import { registerBoard } from "./board";
import { registerBridge } from "./bridge";
import { registerChatContext } from "./chat-context";
import { registerDashboard } from "./dashboard";
import { SNAPSHOT_SCHEME, SnapshotProvider, openSessionDiff } from "./diff";
import { registerDevReload } from "./dev-reload";
import { registerDoctor } from "./doctor";
import { registerEditorPlus } from "./editor-plus";
import { registerEditorIntegration } from "./integration";
import { askLaunchOptions, chooseDefaultMode, chooseDefaultModel } from "./launch-options";
import { ChatPanel, VIEW_TYPE, panelSurface, viewSurface } from "./panel";
import { plain } from "./plain";
import { ProtocolCapture } from "./protocol-capture";
import { RecordedReview } from "./recorded-review";
import { retainedReview } from "./retained-review";
import { OmpMissingError, SessionManager, listOmpHistory } from "./sessions";
import { registerPermissions } from "./permissions";
import { registerOrganize } from "./organize";
import { registerScheduler } from "./scheduler";
import { installRuntime } from "./runtime-bundle";
import { registerServer } from "./server";
import { registerSessionConfig } from "./session-config";
import { SessionDraft } from "./session-draft";
import { registerTasks } from "./tasks";
import { type Node, SessionTree } from "./tree";
import { registerToolbox } from "./toolbox";
import { registerVscodeOpen } from "./vscode-open";
import { registerWorktrees } from "./worktree";
import { git, samePath } from "./worktree-git";
import { HostClient } from "./client";
import { DialogRouter, NativeDialogQueue, type SessionConnection } from "./dialogs";
import { HostSnapshot } from "./host-snapshot";
import { presentNativeDialog } from "./native-dialog";
import type { HostToClient } from "../shared/protocol";
import { openUrlFromOmp } from "./links";
import { ScaleLog } from "./scale-log";

/** A window owns transports independently of its editor/sidebar surfaces. */
class SessionHosts implements vscode.Disposable {
	private readonly entries = new Map<string, SessionConnection & { dispose(): void }>();
	private readonly subscription: vscode.Disposable;
	private readonly nativeDialogs = new NativeDialogQueue(presentNativeDialog);
	constructor(private readonly sessions: SessionManager, private readonly pilotLog: vscode.LogOutputChannel, private readonly capture: ProtocolCapture) {
		this.subscription = sessions.onDidChange(() => this.refresh());
		this.refresh();
	}
	get(id: string): SessionConnection {
		let entry = this.entries.get(id);
		if (entry) return entry;
		const mirror = new HostSnapshot();
		const draft = new SessionDraft(id);
		const messages = new vscode.EventEmitter<HostToClient>();
		const connections = new vscode.EventEmitter<boolean>();
		let client: HostClient | undefined;
		let subscriptions: vscode.Disposable[] = [];
		const scale = new ScaleLog(id, this.pilotLog, () => client, () => ({ ...mirror.scaleStats(), ...dialogs.scaleStats(), ...client?.scaleStats() }));
		const dialogError = (error: unknown) => { void vscode.window.showErrorMessage(`OMP dialog failed: ${error instanceof Error ? error.message : String(error)}`); };
		const dialogs = new DialogRouter(this.nativeDialogs.show, response => client?.write({ t: "ui_response", res: response }) ?? false, dialogError, requestId => {
			void vscode.window.showInformationMessage(`OMP is waiting for an answer in ${this.sessions.get(id)?.title ?? "a session"}.`, "Open Chat").then(choice => {
				if (choice === "Open Chat" && mirror.pendingUi.some(request => request.id === requestId)) return vscode.commands.executeCommand("ompPilot.openSession", id);
			}).then(undefined, dialogError);
		});
		entry = {
			get client() { return client; }, mirror, dialogs, draft, scale, onMessage: messages.event, onConnection: connections.event,
			dispose() { draft.dispose(); scale.dispose(); dialogs.dispose(); for (const sub of subscriptions) sub.dispose(); client?.dispose(); messages.dispose(); connections.dispose(); },
		};
		this.entries.set(id, entry);
		const attach = () => {
			const meta = this.sessions.get(id);
			if (!meta || meta.status === "stopped") {
				if (client) { for (const sub of subscriptions) sub.dispose(); subscriptions = []; client.dispose(); client = undefined; scale.hostChanged(); dialogs.update([], false); connections.fire(false); }
				this.sessions.hostDisconnected(id);
				return;
			}
			if (client?.socketPath === meta.socket) return;
			for (const sub of subscriptions) sub.dispose();
			client?.dispose();
			this.sessions.hostDisconnected(id);
			dialogs.update([], false);
			mirror.clear();
			client = new HostClient(meta.socket, () => this.sessions.get(id)?.status !== "stopped", this.pilotLog, this.capture, true, scale);
			scale.hostChanged();
			subscriptions = [client.onMessage(message => {
				if (message.t === "scale_sample") { scale.hostSample(message); return; }
				const reduceStartedAt = scale.startTiming();
				mirror.accept(message);
				scale.finishTiming("mirrorReduce", reduceStartedAt);
				if (message.t === "event" && message.ev.type === "extension_ui_request" && message.ev.method === "open_url") {
					const target = typeof message.ev.launchUrl === "string" ? message.ev.launchUrl : typeof message.ev.url === "string" ? message.ev.url : undefined;
					if (target) void openUrlFromOmp(target).catch(error => { void vscode.window.showErrorMessage(`Could not open OMP login URL: ${error instanceof Error ? error.message : String(error)}`); });
				}
				const routeStartedAt = scale.startTiming();
				if (message.t === "ui_rejected") dialogs.rejected(message.id);
				dialogs.update(mirror.pendingUi, !!client?.connected, message.t === "snapshot");
				scale.finishTiming("dialogRoute", routeStartedAt);
				const dispatchStartedAt = scale.startTiming();
				messages.fire(message);
				scale.finishTiming("panelDispatch", dispatchStartedAt);
				if (message.t === "snapshot" || message.t === "meta") this.sessions.acceptHostMeta(message.meta, message.t === "snapshot");
				if (message.t === "recorded_review") this.sessions.refreshSession(id);
			}), client.onConnection(connected => {
				scale.hostChanged();
				if (!connected) {
					this.sessions.hostDisconnected(id);
					dialogs.update(mirror.pendingUi, false);
				}
				connections.fire(connected);
			})];
		};
		// Registration precedes the next asynchronous socket frame, including startup questions.
		const changes = this.sessions.onDidChange(attach);
		const dispose = entry.dispose;
		entry.dispose = () => { changes.dispose(); dispose(); };
		attach();
		return entry;
	}
	private refresh(): void {
		for (const meta of this.sessions.all()) if (meta.status !== "stopped") this.get(meta.id);
		for (const [id, entry] of this.entries) if (!this.sessions.get(id)) { entry.dispose(); this.entries.delete(id); }
	}
	dispose(): void { this.subscription.dispose(); for (const entry of this.entries.values()) entry.dispose(); this.entries.clear(); }
}

const panels = new Map<string, ChatPanel>();
let lastActive: ChatPanel | undefined;

function idFrom(arg: unknown): string | undefined {
	if (typeof arg === "string") return arg;
	if (arg && typeof arg === "object" && "kind" in arg) {
		const node = arg as Node;
		if (node.kind === "session") return node.meta.id;
		if (node.kind === "file") return node.sessionId;
	}
	return undefined;
}

export function activate(context: vscode.ExtensionContext): void {
	if (!vscode.workspace.isTrusted) {
		void vscode.window.showWarningMessage("Trust this workspace before using OMP Pilot: OMP executes commands and loads workspace configuration.");
		return;
	}
	try {
		stateRoot();
	} catch (error) {
		void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
		return;
	}
	registerDevReload(context);
	const outDir = vscode.Uri.joinPath(context.extensionUri, "out").fsPath;
	const hostScript = path.join(installRuntime(outDir, readHostVersion(path.join(outDir, "host.js"))), "host.js");
	const pilotLog = vscode.window.createOutputChannel("OMP Pilot", { log: true });
	const capture = new ProtocolCapture(pilotLog, `vscode:${randomUUID()}`);
	const sessions = new SessionManager(hostScript, () => capture.owner);
	const snapshots = new SnapshotProvider();
	const recordedReview = new RecordedReview(snapshots);
	const hosts = new SessionHosts(sessions, pilotLog, capture);
	context.subscriptions.push(hosts, capture, pilotLog);
	// Sessions that finished or asked something while their chat was not in view.
	const unread = new Set<string>(context.globalState.get<string[]>("ompPilot.unread") ?? []);
	const setUnread = (id: string, value: boolean, refreshNow = true) => {
		if (unread.has(id) === value) return;
		if (value) unread.add(id);
		else unread.delete(id);
		void context.globalState.update("ompPilot.unread", [...unread]);
		if (refreshNow) {
			tree.refresh(id);
			updateStatus();
		}
	};
	// User organization (groups, colors, pins, priorities); shared with other windows through the file.
	const organize = new OrganizeStore(organizeFile(), id => sessions.get(id)?.createdAt);
	const organizeWatch = organize.watch();
	context.subscriptions.push({ dispose: () => organizeWatch.dispose() });
	const tree = new SessionTree(sessions, id => unread.has(id), organize);
	const treeView = vscode.window.createTreeView("ompPilot.sessions", { treeDataProvider: tree, dragAndDropController: tree, canSelectMany: true, showCollapseAll: true });
	context.subscriptions.push(sessions, treeView, vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, snapshots));
	tree.setVisible(treeView.visible);
	context.subscriptions.push(treeView.onDidChangeVisibility(({ visible }) => tree.setVisible(visible)));

	// ---------- panels ----------
	const chatIcon = vscode.Uri.joinPath(context.extensionUri, "media", "pilot.svg");
	function adopt(id: string, webviewPanel: vscode.WebviewPanel): ChatPanel {
		const panel = new ChatPanel(id, panelSurface(webviewPanel, chatIcon), sessions, snapshots, context.extensionUri, context.globalState, hosts.get(id), pilotLog, openFork);
		panels.set(id, panel);
		panel.onDidFocus(() => {
			if (panels.get(id) === panel) lastActive = panel;
		});
		webviewPanel.onDidChangeViewState(e => {
			if (panels.get(id) === panel && e.webviewPanel.visible) setUnread(id, false);
		});
		if (panel.isVisible) setUnread(id, false);
		panel.onDidDispose(() => {
			if (panels.get(id) === panel) panels.delete(id);
			if (lastActive === panel) lastActive = undefined;
		});
		return panel;
	}

	// ---------- side bar chat (a view, so it can live in the side bar, panel or secondary side bar) ----------
	let sideView: vscode.WebviewView | undefined;
	let sideChat: ChatPanel | undefined;
	let pendingSide: (PromiseWithResolvers<ChatPanel | undefined> & { id: string }) | undefined;
	function isBoundPanel(panel: ChatPanel | undefined): panel is ChatPanel {
		return !!panel && (sideChat === panel || panels.get(panel.sessionId) === panel);
	}
	const sidePlaceholder = (view: vscode.WebviewView) => {
		view.webview.options = { enableCommandUris: ["ompPilot.openInSidebar", "ompPilot.newSession"] };
		view.description = undefined;
		view.webview.html = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';"></head><body style="font-family:var(--vscode-font-family);color:var(--vscode-descriptionForeground);padding:16px;line-height:1.6">
<p>Open an OMP Pilot session here: pick one in the Sessions view and choose <b>Open in Side Bar</b>, or set <code>ompPilot.chatLocation</code> to <code>sidebar</code>.</p>
<p><a href="command:ompPilot.openInSidebar">Choose a session…</a> · <a href="command:ompPilot.newSession">New session</a></p></body></html>`;
	};
	function clearSidebarSelection(id: string): void {
		if (pendingSide?.id === id) {
			pendingSide.resolve(undefined);
			pendingSide = undefined;
		}
		if (context.workspaceState.get<string>("ompPilot.sidebarSession") === id) void context.workspaceState.update("ompPilot.sidebarSession", undefined);
	}
	function bindSidebar(view: vscode.WebviewView, id: string): ChatPanel {
		if (sideChat?.sessionId === id) return sideChat;
		sideChat?.dispose(false);
		const chat = new ChatPanel(id, viewSurface(view, () => {
			// Disposal of a controller replaced in the same view must not reset that view.
			if (sideView !== view || sideChat) return;
			clearSidebarSelection(id);
			sidePlaceholder(view);
		}), sessions, snapshots, context.extensionUri, context.globalState, hosts.get(id), pilotLog, openFork);
		chat.onDidDispose(() => {
			if (sideChat === chat) sideChat = undefined;
			if (lastActive === chat) lastActive = undefined;
		});
		chat.onDidFocus(() => {
			if (sideChat === chat) lastActive = chat;
		});
		sideChat = chat;
		if (view.visible) setUnread(id, false);
		return chat;
	}
	async function showInSidebar(id: string): Promise<ChatPanel | undefined> {
		if (sideView) {
			void context.workspaceState.update("ompPilot.sidebarSession", id);
			const chat = bindSidebar(sideView, id);
			chat.reveal();
			chat.followOutput();
			return chat;
		}
		let request = pendingSide;
		if (request?.id !== id) {
			request?.resolve(undefined);
			const next = { id, ...Promise.withResolvers<ChatPanel | undefined>() };
			pendingSide = request = next;
			void context.workspaceState.update("ompPilot.sidebarSession", id);
			void vscode.commands.executeCommand("ompPilot.chatView.focus").then(undefined, error => {
				if (pendingSide !== next) return;
				pendingSide = undefined;
				next.resolve(undefined);
				pilotLog.error(`Could not reveal the OMP Pilot sidebar: ${String(error)}`);
			});
		}
		const chat = await request.promise;
		return sideChat === chat ? chat : undefined;
	}
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(
			"ompPilot.chatView",
			{
				resolveWebviewView(view) {
					sideView = view;
					view.onDidDispose(() => {
						if (sideView !== view) return;
						sideView = undefined;
						sideChat?.dispose(false);
						sideChat = undefined;
					});
					view.onDidChangeVisibility(() => {
						if (sideView === view && view.visible && sideChat) setUnread(sideChat.sessionId, false);
					});
					const request = pendingSide;
					pendingSide = undefined;
					const id = request?.id ?? context.workspaceState.get<string>("ompPilot.sidebarSession");
					let chat: ChatPanel | undefined;
					try {
						if (id && sessions.get(id)) {
							chat = bindSidebar(view, id);
							// The explicit focus command already revealed the cold view.
							if (request) chat.followOutput();
						} else sidePlaceholder(view);
					} finally {
						request?.resolve(chat);
					}
				},
			},
			{ webviewOptions: { retainContextWhenHidden: true } },
		),
	);
	context.subscriptions.push(sessions.onDidRemove(id => {
		panels.get(id)?.dispose();
		if (sideChat?.sessionId === id) sideChat.dispose();
		clearSidebarSelection(id);
	}));

	async function openPanel(id: string, where?: "editor" | "sidebar"): Promise<ChatPanel | undefined> {
		const meta = sessions.get(id);
		if (!meta) {
			void vscode.window.showWarningMessage("That omp session no longer exists.");
			return undefined;
		}
		if ((where ?? vscode.workspace.getConfiguration("ompPilot").get<string>("chatLocation")) === "sidebar") return showInSidebar(id);
		const existing = panels.get(id);
		if (existing) {
			existing.reveal();
			existing.followOutput();
			return existing;
		}
		const column = vscode.workspace.getConfiguration("ompPilot").get<string>("panelLocation") === "active" ? vscode.ViewColumn.Active : vscode.ViewColumn.Beside;
		const webviewPanel = vscode.window.createWebviewPanel(
			VIEW_TYPE,
			meta.title,
			{ viewColumn: column, preserveFocus: false },
			// The chat's own find bar (Ctrl/Cmd+F) also searches earlier, not yet rendered messages.
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		return adopt(id, webviewPanel);
	}

	context.subscriptions.push(
		vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
			async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel, state: unknown) {
				const id = state && typeof state === "object" && "sessionId" in state && typeof state.sessionId === "string" ? state.sessionId : undefined;
				if (!id || !sessions.get(id) || panels.has(id)) {
					webviewPanel.dispose();
					return;
				}
				adopt(id, webviewPanel);
			},
		}),
	);

	// ---------- helpers ----------
	async function pickFolder(arg?: unknown): Promise<string | undefined> {
		if (typeof arg === "string" && arg) return arg;
		if (arg && typeof arg === "object" && "kind" in arg && (arg as Node).kind === "project") return (arg as Extract<Node, { kind: "project" }>).root;
		if (arg instanceof vscode.Uri) {
			const stat = await vscode.workspace.fs.stat(arg);
			return stat.type & vscode.FileType.Directory ? arg.fsPath : path.dirname(arg.fsPath);
		}
		const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file");
		if (folders.length === 1) return folders[0].uri.fsPath;
		if (folders.length > 1) {
			const activeFile = vscode.window.activeTextEditor?.document.uri;
			const preferred = activeFile ? vscode.workspace.getWorkspaceFolder(activeFile) : undefined;
			const pick = await vscode.window.showQuickPick(
				folders.map(f => ({ label: f.name, description: f.uri.fsPath, folder: f, picked: f === preferred })),
				{ placeHolder: "Folder for the omp session" },
			);
			return pick?.folder.uri.fsPath;
		}
		const chosen = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: "Start omp here" });
		return chosen?.[0]?.fsPath;
	}

	async function launchSession(opts: LaunchOptions): Promise<string | undefined> {
		let id: string;
		try {
			id = sessions.launch(opts);
		} catch (err) {
			// A missing omp gets the doctor's install/set-path notification instead.
			if (opts.forkFrom) throw err;
			if (!(err instanceof OmpMissingError)) void vscode.window.showErrorMessage(plain(String((err as Error).message ?? err)));
			return undefined;
		}
		const ok = await sessions.waitForSocket(id);
		sessions.refresh();
		if (!ok) {
			const reason = sessions.get(id)?.exitReason;
			pilotLog.error(`Session ${id} did not start${reason ? `: ${reason}` : ""}.`);
			if (opts.forkFrom) throw new Error(`Could not start the fork${reason ? `: ${reason}` : ". Check Sessions before trying again."}`);
			void vscode.window.showErrorMessage(plain(`omp session did not start${reason ? `: ${reason}` : ""}.`), "Show Output").then(a => {
				if (a) pilotLog.show();
			});
		}
		return id;
	}

	async function launchAndOpen(opts: LaunchOptions) {
		const id = await launchSession(opts);
		if (!id) return undefined;
		const panel = openPanel(id, opts.forkFrom ? "editor" : undefined).catch(error => {
			const message = `Could not open the chat for session ${id}: ${String(error)}`;
			pilotLog.error(message);
			void vscode.window.showErrorMessage(plain(message));
			return undefined;
		});
		return { id, panel };
	}

	async function openFork(parent: SessionMeta): Promise<void> {
		const file = parent.ompSessionFile;
		if (!file) throw new Error("This conversation has no saved transcript to fork yet.");
		const args = readLaunchArgs(parent.id);
		if (!args || !parent.permissionMode) throw new Error("Cannot read the session settings required to fork this conversation.");
		// Copy launch settings, not the queue, checkpoint history or worktree restore authority.
		const launched = await launchAndOpen({
			cwd: parent.cwd, title: `Fork of ${parent.title}`,
			forkFrom: { sessionId: parent.id, file },
			ompArgs: [...withoutApprovalArgs(args), "--approval-mode", parent.permissionMode],
			toggles: readSessionToggles(parent.id),
		});
		if (!launched) throw new Error("Could not start the fork.");
		const { id, panel } = launched;
		const { groupId, pinned } = organize.session(parent.id);
		if (groupId || pinned) {
			try {
				organize.update(data => { data.sessions[id] = { groupId, pinned }; });
			} catch (error) {
				void vscode.window.showWarningMessage(plain(`Could not copy the fork's group and pin: ${String(error)}`));
			}
		}
		const chat = await panel;
		chat?.focusComposer();
		const row = treeView.visible && tree.findSession(id);
		if (row) void treeView.reveal(row, { select: true, focus: false }).then(undefined, error => pilotLog.warn(`Could not reveal fork ${id}: ${String(error)}`));
		// The host opens its socket before OMP loads history and may need a startup dialog in the new tab.
		const child = await waitForPolicyReady(id);
		if (!child?.ompSessionFile || child.ompSessionFile === file) throw new Error("Could not confirm the fork started. Check its chat in Sessions before trying again.");
	}

	async function chooseSession(placeHolder: string, choices: SessionMeta[]): Promise<string | undefined> {
		const items = choices.map(m => ({
			label: `${m.status === "working" ? cornerRollFirstFrame : m.status === "waiting" ? "$(bell-dot)" : m.status === "stopped" ? "$(circle-outline)" : "$(pass-filled)"} ${m.title}`,
			description: `${m.status} · ${path.basename(m.cwd)}`,
			detail: m.cwd,
			id: m.id,
		}));
		if (items.length === 0) return undefined;
		return (await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true, matchOnDetail: true }))?.id;
	}

	function pickSession(placeHolder: string, filter?: (m: SessionMeta) => boolean): Promise<string | undefined> {
		const choices = sessions.all();
		return chooseSession(placeHolder, filter ? choices.filter(filter) : choices);
	}

	/** Chat panel that editor integrations send to: the active chat when it belongs to `cwdHint`, else a related open chat, else ask. */
	async function targetPanel(cwdHint?: string): Promise<ChatPanel | undefined> {
		const within = (child: string, parent: string) => {
			const rel = path.relative(parent, child);
			return !rel.startsWith("..") && !path.isAbsolute(rel);
		};
		const related = (m: SessionMeta | undefined): m is SessionMeta => !!m && (!cwdHint || within(cwdHint, m.cwd) || within(m.cwd, cwdHint));
		const recent = lastActive;
		const recentMeta = recent?.meta;
		if (related(recentMeta) && recentMeta.status !== "stopped") return recent;
		const open = [...panels.values()].find(p => related(p.meta) && p.meta.status !== "stopped");
		if (open) return open;
		const candidates = sessions.all().filter(m => m.status !== "stopped" && sessions.inWorkspace(m) && related(m));
		if (candidates.length === 0 && recentMeta && recentMeta.status !== "stopped") return recent;
		const id = candidates.length === 1 ? candidates[0].id : await pickSession("Send to which omp session?", m => m.status !== "stopped" && sessions.inWorkspace(m) && (candidates.length === 0 || related(m)));
		const selected = id ? sessions.get(id) : undefined;
		if (!selected || selected.status === "stopped") return undefined;
		const panel = await openPanel(selected.id);
		const current = panel?.meta;
		return isBoundPanel(panel) && current && current.status !== "stopped" ? panel : undefined;
	}

	// ---------- commands ----------
	const reg = (name: string, fn: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(name, fn));
	reg("ompPilot.recordedReviewAction", async (sessionId, entryId, action, hunkId) => {
		if (typeof sessionId !== "string" || typeof entryId !== "string" || (action !== "compare" && action !== "open" && action !== "review")) return;
		const meta = sessions.get(sessionId);
		if (!meta) return;
		const retained = retainedReview(meta);
		const row = retained?.snapshot.entries.find(entry => entry.id === entryId);
		if (!row) return;
		const client = hosts.get(sessionId).client;
		await recordedReview.action(client?.connected ? client : undefined, row, action, panels.get(sessionId)?.surface.viewColumn, client?.connected ? undefined : retained?.read(entryId), typeof hunkId === "string" ? hunkId : undefined);
	});
	reg("ompPilot.reviewRecordedChanges", async arg => {
		const file = vscode.window.activeTextEditor?.document.uri;
		const id = idFrom(arg) ?? await pickSession("Review recorded changes from which session?");
		const meta = id ? sessions.get(id) : undefined;
		if (!meta) return;
		const rows = [...retainedReview(meta)?.snapshot.entries ?? []].reverse().sort((a, b) => Number(b.path === file?.fsPath) - Number(a.path === file?.fsPath));
		if (!rows.length) {
			void vscode.window.showInformationMessage("No OMP journal changes have been imported for this session.");
			return;
		}
		const picked = await vscode.window.showQuickPick(rows.map(row => ({ label: path.relative(meta.cwd, row.path), description: row.reviewed ? "Reviewed" : row.reason ?? row.tool, detail: new Date(row.timestamp).toLocaleString(), row })), { placeHolder: "Select a recorded change" });
		if (picked) await vscode.commands.executeCommand("ompPilot.recordedReviewAction", meta.id, picked.row.id, "review");
	});
	reg("ompPilot.confirmRecordedRestore", () => recordedReview.confirmRestore());
	reg("ompPilot.cancelRecordedRestore", () => recordedReview.cancelRestore());

	reg("ompPilot.disableRecordedRestore", async arg => {
		const id = idFrom(arg) ?? await pickSession("Disable recorded restore in which session?", m => m.reviewRestore === true);
		const meta = id ? sessions.get(id) : undefined;
		if (!meta?.reviewRestore) return;
		const client = hosts.get(meta.id).client;
		if (!client?.connected) {
			void vscode.window.showWarningMessage("Resume the session to disable its recorded restore capability.");
			return;
		}
		const confirmed = await vscode.window.showWarningMessage("Permanently disable recorded restore for this session?", {
			modal: true, detail: "No files or conversation will change. Recorded comparisons and Reviewed state remain available. Legacy checkpoint file restore stays disabled for this session.",
		}, "Disable Recorded Restore");
		if (confirmed !== "Disable Recorded Restore") return;
		const result = await client.rpc({ type: "pilot_review", op: "disable" });
		if (result.success) {
			recordedReview.cancelRestore();
			void vscode.window.showInformationMessage("Recorded restore disabled for this session. Recorded evidence is unchanged.");
		} else void vscode.window.showWarningMessage(plain(typeof result.error === "string" ? result.error : "Recorded restore could not be disabled."));
	});
	reg("ompPilot.newSession", async (arg?: unknown) => {
		const cwd = await pickFolder(arg);
		if (cwd) await launchAndOpen({ cwd });
	});

	reg("ompPilot.newSessionWithOptions", async (arg?: unknown) => {
		const cwd = await pickFolder(arg);
		if (!cwd) return;
		const opts = await askLaunchOptions(cwd);
		if (opts) await launchAndOpen({ cwd, ...opts });
	});
	reg("ompPilot.setDefaultModel", () => chooseDefaultModel(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir()));
	reg("ompPilot.setDefaultMode", () => chooseDefaultMode());

	reg("ompPilot.openSession", async (arg?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Open omp session"));
		if (id) (await openPanel(id))?.focusComposer();
	});

	reg("ompPilot.openInSidebar", async (arg?: unknown) => {
		let id = idFrom(arg);
		if (!id) {
			const choices = sessions.all();
			if (!choices.length) {
				void vscode.window.showInformationMessage("No Pilot sessions yet. Choose New session to start one.");
				return;
			}
			id = await chooseSession("Open which session in the side bar?", choices);
		}
		if (id) (await openPanel(id, "sidebar"))?.focusComposer();
	});

	reg("ompPilot.openInEditor", async (arg?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Open which session in an editor tab?"));
		if (id) (await openPanel(id, "editor"))?.focusComposer();
	});

	reg("ompPilot.focus", async () => {
		if (lastActive) {
			lastActive.reveal();
			lastActive.focusComposer();
			return;
		}
		const running = sessions.all().find(m => m.status !== "stopped" && sessions.inWorkspace(m));
		if (running) (await openPanel(running.id))?.focusComposer();
		else await vscode.commands.executeCommand("ompPilot.newSession");
	});

	reg("ompPilot.stopSession", async (arg?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Stop which session?", m => m.status !== "stopped"));
		const meta = id ? readMeta(id) : undefined;
		if (!meta || meta.status === "stopped") return;
		const status = sessions.currentMeta(meta).status;
		if (status === "stopped") return;
		const busy = status === "working" || status === "waiting";
		let queueWarning: string | undefined;
		try {
			const { autoRun, startAt } = sessions.queue(meta.id);
			if (autoRun || startAt !== undefined) {
				const reason = autoRun ? "Queue auto-run is on." : "A queue start is scheduled.";
				queueWarning = `${reason} Stopping does not pause the queue, so it may relaunch this session. To prevent that, cancel, choose Pause Queue in the Tasks toolbar, and check that auto-run is off and no start time is shown before stopping.`;
			}
		} catch {
			queueWarning = "The task queue could not be read. Stopping does not pause it, so it may still relaunch this session.";
		}
		if (busy || queueWarning) {
			const message = busy ? `"${meta.title}" is ${status}. Stop it?` : `Stop "${meta.title}"?`;
			const transcript = "The omp process exits; the transcript is kept and can be resumed.";
			const ok = await vscode.window.showWarningMessage(message, {
				modal: true, detail: queueWarning ? `${transcript}\n\n${queueWarning}` : transcript,
			}, "Stop");
			if (ok !== "Stop") return;
		}
		if (!(await sendToHost(meta, { t: "stop" }))) {
			try {
				process.kill(meta.pid, "SIGTERM");
			} catch {
				/* already gone */
			}
		}
	});

	reg("ompPilot.resumeSession", async (arg?: unknown, inPlace?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Resume which session?", m => m.status === "stopped"));
		if (!id) return;
		const indexed = sessions.get(id);
		if (!indexed) return;
		// A chat can see the host's final stopped metadata before the Sessions watcher refreshes.
		const meta = inPlace === true ? readMeta(id) : indexed;
		if (!meta) return;
		if (meta.status !== "stopped") {
			if (inPlace !== true) await openPanel(meta.id);
			return;
		}
		if (inPlace === true) await launchSession({ cwd: meta.cwd, id: meta.id });
		else await launchAndOpen({ cwd: meta.cwd, id: meta.id });
	});

	reg("ompPilot.deleteSession", async (arg?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Delete which stopped session?", m => m.status === "stopped"));
		const meta = id ? sessions.get(id) : undefined;
		if (!meta) return;
		if (meta.status !== "stopped") {
			void vscode.window.showWarningMessage("Stop the session before deleting it.");
			return;
		}
		const ok = await vscode.window.showWarningMessage(
			`Remove "${meta.title}" from the list?`,
			{ modal: true, detail: "Deletes the OMP Pilot record and file snapshots, not native OMP history. Removal is blocked if it would affect native transcripts or their storage." },
			"Remove",
		);
		if (ok !== "Remove") return;
		sessions.refresh();
		const current = sessions.get(meta.id);
		if (!current) return;
		if (current.status !== "stopped") {
			void vscode.window.showWarningMessage("Stop the session before deleting it.");
			return;
		}
		try {
			await sessions.remove(meta.id);
		} catch (error) {
			void vscode.window.showErrorMessage(plain(`Could not remove session: ${error instanceof Error ? error.message : String(error)}`));
			return;
		}
	});


	reg("ompPilot.renameSession", async (arg?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Rename which session?"));
		const meta = id ? sessions.get(id) : undefined;
		if (!meta) return;
		const title = (await vscode.window.showInputBox({ prompt: "Session title", value: meta.title }))?.trim();
		if (!title || title === meta.title) return;
		const current = readMeta(meta.id);
		if (!current || title === current.title) return;
		if (current.status !== "stopped") await sendToHost(current, { t: "rename", title });
		else {
			writeMetaFile(meta.id, { ...current, title, updatedAt: Date.now() });
			sessions.refresh();
		}
	});

	reg("ompPilot.showChanges", async (arg?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Show changes of which session?"));
		const meta = id ? sessions.get(id) : undefined;
		if (!meta) return;
		const changes = sessions.changes(meta.id);
		const files = [...new Set(changes.flatMap(c => c.files.map(f => f.path)))];
		if (files.length === 0) {
			void vscode.window.showInformationMessage("This session has not changed any files yet.");
			return;
		}
		const pick = await vscode.window.showQuickPick(
			files.map(f => ({ label: path.basename(f), description: path.relative(meta.cwd, path.dirname(f)) || ".", file: f, iconPath: vscode.ThemeIcon.File, resourceUri: vscode.Uri.file(f) })),
			{ title: "Session Start vs. Current", placeHolder: `${files.length} file(s) changed by "${meta.title}"` },
		);
		if (pick) await openSessionDiff(snapshots, meta.id, changes, pick.file, panels.get(meta.id)?.surface.viewColumn);
	});

	reg("ompPilot.openSessionFileDiff", async (sessionId: unknown, file: unknown) => {
		if (typeof sessionId !== "string" || typeof file !== "string") return;
		await openSessionDiff(snapshots, sessionId, sessions.changes(sessionId), file, panels.get(sessionId)?.surface.viewColumn);
	});

	reg("ompPilot.reviewChanges", async (arg?: unknown) => {
		const id = idFrom(arg) ?? (await pickSession("Review changes of which session?"));
		const meta = id ? sessions.get(id) : undefined;
		if (!meta) return;
		const firstBefore = new Map<string, string | null>();
		for (const c of sessions.changes(meta.id)) for (const f of c.files) if (!firstBefore.has(f.path)) firstBefore.set(f.path, f.before);
		if (firstBefore.size === 0) {
			void vscode.window.showInformationMessage("This session has not changed any files yet.");
			return;
		}
		const resources = [...firstBefore].map(([file, before]) => {
			const left = snapshots.blobUri(file, meta.id, before, "session start");
			const right = fs.existsSync(file) ? vscode.Uri.file(file) : snapshots.blobUri(file, meta.id, null, "deleted");
			return [vscode.Uri.file(file), left, right];
		});
		try {
			await vscode.commands.executeCommand("vscode.changes", `Session Start vs. Current · ${meta.title}`, resources);
		} catch {
			await vscode.commands.executeCommand("ompPilot.showChanges", meta.id);
		}
	});

	reg("ompPilot.resumeFromHistory", async (arg?: unknown) => {
		const cwd = await pickFolder(arg);
		if (!cwd) return;
		const history = await listOmpHistory(cwd);
		if (history.length === 0) {
			void vscode.window.showInformationMessage(plain(`No omp transcripts recorded for ${cwd}.`));
			return;
		}
		const pick = await vscode.window.showQuickPick(
			history.slice(0, 200).map(h => ({ label: h.title, description: `${new Date(h.mtime).toLocaleString()}${h.archived ? " · archived by omp gc (restored on resume)" : ""}`, detail: path.basename(h.file), entry: h })),
			{ placeHolder: "Resume an omp transcript in the background", matchOnDetail: true },
		);
		if (pick) await launchAndOpen({ cwd, resumeFile: pick.entry.file, title: pick.entry.title.slice(0, 80) });
	});

	reg("ompPilot.sendSelection", async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) return;
		const doc = editor.document;
		const sel = editor.selection;
		const target = await targetPanel(doc.uri.scheme === "file" ? vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath : undefined);
		if (!target) {
			void vscode.window.showInformationMessage("Open or start an omp session first.");
			return;
		}
		const cwd = target.meta?.cwd ?? "";
		const rel = doc.uri.scheme === "file" ? path.relative(cwd, doc.uri.fsPath) : doc.uri.toString();
		const shown = rel.startsWith("..") ? doc.uri.fsPath : rel;
		let text: string;
		if (sel.isEmpty) {
			const mention = doc.uri.scheme === "file" ? formatPathMention(shown) : `@${shown}`;
			if (mention === undefined) {
				void vscode.window.showWarningMessage("This path cannot be inserted as an @ reference. Use Add context to attach the file by path.");
				return;
			}
			text = `${mention} `;
		} else {
			const a = sel.start.line + 1;
			const b = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
			text = `${shown}:${a}${b !== a ? `-${b}` : ""}\n\`\`\`${doc.languageId}\n${doc.getText(sel)}\n\`\`\`\n`;
		}
		target.reveal();
		target.insertText(text);
	});

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration("ompPilot.groupBy") || e.affectsConfiguration("ompPilot.sortBy")) tree.refresh();
		}),
	);

	// ---------- Source Control: hand git chores to the session working in that repository ----------
	type GitState = "uninitialized" | "initialized";
	interface GitApi {
		readonly state: GitState;
		readonly onDidChangeState: vscode.Event<GitState>;
		readonly repositories: readonly { rootUri: vscode.Uri }[];
	}
	const scmPrompt = (prompt: string) => async (arg?: unknown) => {
		let root: vscode.Uri | undefined;
		if (arg && typeof arg === "object" && "rootUri" in arg && arg.rootUri instanceof vscode.Uri) {
			root = arg.rootUri;
		} else if (arg === undefined) {
			const extension = vscode.extensions.getExtension<{ enabled: boolean; getAPI(version: 1): GitApi }>("vscode.git");
			const gitExtension = await extension?.activate();
			const api = gitExtension?.enabled ? gitExtension.getAPI(1) : undefined;
			if (api?.state === "uninitialized") {
				const initialized = Promise.withResolvers<void>();
				const sub = api.onDidChangeState(state => { if (state === "initialized") initialized.resolve(); });
				try { await initialized.promise; } finally { sub.dispose(); }
			}
			const detected = api?.repositories ?? [];
			// Git can also discover sibling worktrees outside the workspace. Its repository menu passes those explicitly.
			const workspaceRepos = detected.filter(({ rootUri }) => vscode.workspace.getWorkspaceFolder(rootUri));
			const repos = workspaceRepos.length ? workspaceRepos : detected;
			if (repos.length === 1) root = repos[0].rootUri;
			else if (repos.length > 1) {
				const pick = await vscode.window.showQuickPick(repos.map(({ rootUri }) => ({ label: path.basename(rootUri.fsPath), description: rootUri.fsPath, rootUri })), { placeHolder: "Choose the checkout for this Source Control action" });
				if (!pick) return;
				root = pick.rootUri;
			}
		}
		const cwd = root?.scheme === "file" || root?.scheme === "vscode-remote" ? root.fsPath : undefined;
		const matches: SessionMeta[] = [];
		if (cwd) {
			const checked = new Map<string, boolean>();
			for (const meta of sessions.all()) {
				if (meta.status === "stopped") continue;
				// The child stays in its launch directory even if the spelling in meta.cwd is retargeted later.
				const owner = lockOwner(hostLockPath(meta.id));
				if (!owner || owner.pid !== meta.pid || owner.id !== meta.id || typeof owner.cwd !== "string" || !samePath(owner.cwd, meta.cwd)) continue;
				let match = checked.get(owner.cwd);
				if (match === undefined) {
					const result = await git(owner.cwd, ["rev-parse", "--show-toplevel"]);
					match = result.code === 0 && samePath(cwd, result.stdout.replace(/\r?\n$/, ""));
					checked.set(owner.cwd, match);
				}
				if (match) matches.push(meta);
			}
		}
		if (!matches.length) {
			void vscode.window.showInformationMessage("Start an omp session for this repository first.");
			return;
		}
		const open = matches.find(m => m.id === lastActive?.sessionId) ?? matches.find(m => panels.has(m.id) || m.id === sideChat?.sessionId);
		const id = open?.id ?? (matches.length === 1 ? matches[0].id : await chooseSession("Send to which omp session in this checkout?", matches));
		if (!id) return;
		const panel = panels.get(id) ?? (sideChat?.sessionId === id ? sideChat : undefined) ?? await openPanel(id);
		const selected = matches.find(m => m.id === id);
		const current = readMeta(id);
		if (!isBoundPanel(panel) || !current || current.status === "stopped" || current.pid !== selected?.pid) {
			void vscode.window.showWarningMessage("The selected session is no longer available. Nothing was sent.");
			return;
		}
		await panel.sendPrompt(prompt);
	};
	reg(
		"ompPilot.scm.commit",
		scmPrompt(
			"Look at the git changes in this repository (`git status`, `git diff`, `git diff --staged`). Group them into sensible commits if they are unrelated; for each, stage the files and commit with a concise, conventional commit message explaining why. Don't push. Report the commits you made.",
		),
	);
	reg("ompPilot.scm.review", scmPrompt("Review the uncommitted changes in this repository (`git diff` and `git diff --staged`) like a senior reviewer: correctness bugs, edge cases, security, missing tests. Report findings with file:line references, most severe first. Don't change files."));
	reg("ompPilot.scm.pr", scmPrompt("Write a pull request title and description for the work on the current branch compared to its upstream/main (`git log` and `git diff` against the merge base): summary, motivation, notable changes, testing done, risks. Don't push or open anything."));

	reg("ompPilot.refresh", () => {
		sessions.refresh();
		tree.refresh();
	});

	reg("ompPilot.showOutput", () => pilotLog.show());

	const api: OmpApi = {
		context,
		sessions,
		snapshots,
		openPanel,
		launchAndOpen,
		pickSession,
		pickFolder,
		targetPanel,
		idFrom,
		refreshTree: () => tree.refresh(),
		isUnread: id => unread.has(id),
		organize,
		sessionTree: tree,
		sessionsView: treeView,
	};
	registerEditorIntegration(context, {
		sessions, targetPanel,
		reviewAnchors: (sessionId, doc, entry, pair) => recordedReview.projectedAnchors(doc, hosts.get(sessionId).client, entry, pair),
	});
	registerTasks(api);
	// Feature modules: one `register*(api)` line each.
	const server = registerServer(api, pilotLog);
	registerScheduler(api);
	registerOrganize(api);
	registerWorktrees(api);
	registerDoctor(api, server);
	registerEditorPlus(api);
	registerToolbox(api);
	registerDashboard(api);
	registerChatContext(api);
	registerBoard(api);
	registerBridge(api, pilotLog);
	registerSessionConfig(api);
	registerPermissions(api);
	registerVscodeOpen(api);

	// ---------- status bar ----------
	const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	status.command = "ompPilot.openSession";
	context.subscriptions.push(status);
	const COMMAND_CENTER_HINT = `\n\nAll OMP Pilot commands: OMP Pilot: Command Center (${process.platform === "darwin" ? "⌘⌥P" : "Ctrl+Alt+P"})`;
	const updateStatus = () => {
		const local = sessions.all().filter(m => m.status !== "stopped" && sessions.inScope(m));
		const working = local.filter(m => m.status === "working" || m.status === "starting").length;
		const waiting = local.filter(m => m.status === "waiting").length;
		const idle = local.length - working - waiting;
		if (local.length === 0) {
			status.text = "$(hubot) OMP Pilot";
			status.tooltip = `No omp sessions running${sessions.scope() === "all" ? "" : " for this workspace"}. Click to open one.${COMMAND_CENTER_HINT}`;
			status.command = "ompPilot.focus";
		} else {
			const parts = [working ? `${cornerRollFirstFrame} ${working}` : "", waiting ? `$(bell-dot) ${waiting}` : "", idle ? `$(pass) ${idle}` : ""].filter(Boolean);
			status.text = `$(hubot) OMP Pilot ${parts.join(" ")}`;
			status.tooltip = local.map(m => `${m.status.padEnd(8)} ${m.title}`).join("\n") + COMMAND_CENTER_HINT;
			status.command = "ompPilot.openSession";
		}
		status.accessibilityInformation = {
			label: ["OMP Pilot", working ? `${working} working` : "", waiting ? `${waiting} waiting` : "", idle ? `${idle} idle` : ""].filter(Boolean).join(", "),
		};
		status.backgroundColor = waiting ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
		status.show();
		const unseen = sessions.all().filter(m => unread.has(m.id) && sessions.inScope(m)).length;
		const attention = waiting + unseen;
		treeView.badge = attention ? { value: attention, tooltip: [waiting ? `${waiting} need input` : "", unseen ? `${unseen} with new results` : ""].filter(Boolean).join(", ") } : undefined;
	};
	sessions.onDidChange(updateStatus);
	updateStatus();
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration("ompPilot.sessionScope")) updateStatus();
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			updateStatus();
			tree.refresh();
		}),
	);

	// ---------- notifications ----------
	context.subscriptions.push(
		sessions.onDidTransition(({ meta, from, snapshot }) => {
			const attended = vscode.window.state.focused && (
				!!panels.get(meta.id)?.isVisible || (sideChat?.sessionId === meta.id && sideChat.isVisible)
			);
			pilotLog.info(`[lifecycle] [${meta.id}] window status=${from}->${meta.status} attended=${attended}`);
			const finished = !snapshot && meta.status === "idle" && from === "working";
			// The change event after this transition will refresh the row and its unread state together.
			if (!attended && (meta.status === "waiting" || finished)) setUnread(meta.id, true, false);
			if (!vscode.workspace.getConfiguration("ompPilot").get<boolean>("notifications", true)) return;
			if (!sessions.notifies(meta)) return;
			if (attended) return;
			let message: string | undefined;
			if (finished) message = `omp finished: ${meta.title}`;
			else if (meta.status === "stopped" && from !== "stopped" && meta.exitCode && meta.exitCode !== 0) message = `omp session exited (${meta.exitReason}): ${meta.title}`;
			if (!message) return;
			if (finished) pilotLog.info(`[lifecycle] [${meta.id}] window notification=finished`);
			void vscode.window.showInformationMessage(plain(message), "Open").then(a => {
				if (a) return openPanel(meta.id);
			});
		}),
	);
}


export function deactivate(): void {
	for (const p of panels.values()) p.dispose();
	panels.clear();
}
