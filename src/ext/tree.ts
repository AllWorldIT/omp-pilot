// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as path from "node:path";
import * as vscode from "vscode";
import { HOST_CRASHED, isOutdated } from "../shared/health";
import { type OrganizeStore, effectiveColor, groupPath } from "../shared/organize";
import { type ViewNode, buildView, isGroupMode, isSortMode, siblingIds } from "../shared/organize-view";
import type { SessionMeta } from "../shared/protocol";
import { sessionSettingsChip } from "../shared/session-config";
import { agentState } from "../shared/session-report";
import { orgThemeColor } from "./organize";
import { retainedReview } from "./retained-review";
import { type SessionManager, projectRoot } from "./sessions";
import { headOf } from "./worktree-git";

/** Layout nodes (projects, custom groups, sections, sessions; see shared/organize-view) plus changed files. */
export type Node = ViewNode | { kind: "file"; sessionId: string; cwd: string; file: string; op: string; count: number; entryId?: string };

/** Container nodes (everything with children computed by the layout). */
export type ContainerNode = Exclude<Node, { kind: "session" } | { kind: "file" }>;

const DND_MIME = "application/vnd.code.tree.omp-pilot.sessions.organize";
const NO_QUEUE: NonNullable<SessionMeta["queue"]> = { pending: 0, running: 0, done: 0, total: 0, autoRun: false };

export function isNode(v: unknown): v is Node {
	return !!v && typeof v === "object" && "kind" in v && typeof v.kind === "string";
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Compare displayed ages without formatting every row on each update. */
function ageBucket(ts: number, now: number): number {
	const elapsed = Math.max(0, now - ts);
	const unit = elapsed < HOUR_MS ? MINUTE_MS : elapsed < DAY_MS ? HOUR_MS : DAY_MS;
	return Math.floor(elapsed / unit) * unit;
}

function relTime(age: number): string {
	if (age === 0) return "just now";
	if (age < HOUR_MS) return `${age / MINUTE_MS}m ago`;
	if (age < DAY_MS) return `${age / HOUR_MS}h ago`;
	return `${age / DAY_MS}d ago`;
}

const STATUS_ICON: Record<SessionMeta["status"], vscode.ThemeIcon> = {
	starting: new vscode.ThemeIcon("loading~spin"),
	working: new vscode.ThemeIcon("loading~spin", new vscode.ThemeColor("charts.blue")),
	waiting: new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("charts.yellow")),
	idle: new vscode.ThemeIcon("pass-filled", new vscode.ThemeColor("charts.green")),
	stopped: new vscode.ThemeIcon("circle-outline"),
};

const STATUS_LABEL: Record<SessionMeta["status"], string> = {
	starting: "starting",
	working: "working",
	waiting: "needs input",
	idle: "idle",
	stopped: "stopped",
};

function sessionActivity(sessions: readonly SessionMeta[]): { active: boolean; working: number; waiting: number } {
	let active = false;
	let working = 0;
	let waiting = 0;
	for (const { status } of sessions) {
		if (status !== "stopped") active = true;
		if (status === "working" || status === "starting") working++;
		if (status === "waiting") waiting++;
	}
	return { active, working, waiting };
}

/** "3 · 1 working · 1 needs input" for a container. */
function groupSummary(sessions: readonly SessionMeta[]): string {
	const { working, waiting } = sessionActivity(sessions);
	return [`${sessions.length}`, working ? `${working} working` : "", waiting ? `${waiting} needs input` : ""].filter(Boolean).join(" · ");
}

function layoutKey(node: ViewNode): string {
	return node.kind === "session" ? `session:${node.meta.id}` : node.key;
}

/** Session state shapes for colored session icons (the color is the user's label, the shape the status). */
const STATUS_SHAPE: Record<SessionMeta["status"], string> = {
	starting: "loading~spin",
	working: "loading~spin",
	waiting: "bell-dot",
	idle: "circle-filled",
	stopped: "circle-outline",
};

const SECTION_ICON: Record<string, vscode.ThemeIcon> = {
	pinned: new vscode.ThemeIcon("pinned"),
	archived: new vscode.ThemeIcon("archive"),
	ungrouped: new vscode.ThemeIcon("inbox"),
	other: new vscode.ThemeIcon("folder-library"),
	"status:waiting": new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("charts.yellow")),
	"status:working": new vscode.ThemeIcon("loading~spin", new vscode.ThemeColor("charts.blue")),
	"status:idle": new vscode.ThemeIcon("pass-filled", new vscode.ThemeColor("charts.green")),
	"status:stopped": new vscode.ThemeIcon("circle-outline"),
};

export class SessionTree implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
	private readonly emitter = new vscode.EventEmitter<Node | Node[] | undefined>();
	readonly onDidChangeTreeData = this.emitter.event;
	readonly dragMimeTypes = [DND_MIME];
	readonly dropMimeTypes = [DND_MIME];
	/** Text filter of the view (organize.ts). */
	filter = "";
	/** Whether archived sessions are listed (organize.ts). */
	showArchived = false;
	/** Whether stopped sessions are hidden; unread ones stay until looked at (organize.ts). */
	hideFinished = false;
	/** Stopped sessions the last render hid because of `hideFinished`. */
	hiddenFinished = 0;
	/** Root nodes the last render produced. */
	rootCount = 0;
	/** Called after building or updating the layout, e.g. to refresh the view description (organize.ts). */
	onRender: (() => void) | undefined;
	/** Handles drops of sessions/groups (organize.ts). */
	onDrop: ((target: Node | undefined, dragged: Node[]) => Promise<void> | void) | undefined;
	/** Cached layout; node objects are also VS Code's keys for rendered rows. */
	private layout: ViewNode[] | undefined;
	private readonly renderedAges = new WeakMap<ViewNode, number>();
	private visible = true;
	private refreshOnReveal = false;

	constructor(
		private readonly sessions: SessionManager,
		/** Sessions with news the user has not looked at (finished or asking while unattended). */
		private readonly isUnread: (id: string) => boolean,
		readonly organize: OrganizeStore,
	) {
		sessions.onDidChange(change => {
			if ("recordedReviewId" in change) this.refreshRow(change.recordedReviewId);
			else this.updateLayout(change.ids, change.force);
		});
		organize.onDidChange(() => this.refresh());
	}

	/** Coalesce hidden changes and reconcile against the layout VS Code last saw. */
	setVisible(visible: boolean): void {
		this.visible = visible;
		if (visible && this.refreshOnReveal) {
			this.refreshOnReveal = false;
			this.refresh();
		}
	}

	private deferWhileHidden(): boolean {
		if (!this.visible) this.refreshOnReveal = true;
		return !this.visible;
	}

	/** Refresh all view settings, or one session whose unread flag changed. */
	refresh(sessionId?: string): void {
		if (sessionId !== undefined && !this.hideFinished) this.refreshRow(sessionId);
		else this.updateLayout(sessionId);
	}

	private refreshRow(id: string): void {
		if (!this.layout || this.deferWhileHidden()) return;
		const node = this.findSession(id);
		if (node) this.emitter.fire(node);
	}

	private updateLayout(ids?: ReadonlySet<string> | string, all = false): void {
		if (!this.layout || this.deferWhileHidden()) return;
		const affectsRow = ids === undefined ? undefined : (id: string) => all || (typeof ids === "string" ? ids === id : ids.has(id));
		const next = this.buildLayout();
		const targets: ViewNode[] = [];
		const reordered = this.reconcile(this.layout, next, targets, Date.now(), affectsRow);
		this.layout = next;
		this.onRender?.();
		if (!affectsRow || reordered) this.emitter.fire(undefined);
		else if (targets.length) this.emitter.fire(targets.length === 1 ? targets[0] : targets);
	}

	/** Keep existing objects for siblings that survived. A changed ancestor covers all its descendants. */
	private reconcile(previous: ViewNode[], next: ViewNode[], targets: ViewNode[], now: number, affectsRow?: (id: string) => boolean): boolean {
		const reordered = previous.length !== next.length || next.some((node, i) => {
			const existing = previous[i];
			return node.kind === "session"
				? existing.kind !== "session" || node.meta.id !== existing.meta.id
				: existing.kind === "session" || node.key !== existing.key;
		});
		const previousByKey = reordered ? new Map(previous.map(node => [layoutKey(node), node])) : undefined;
		const collect = reordered ? undefined : affectsRow;
		for (const [i, node] of next.entries()) {
			const existing = previousByKey ? previousByKey.get(layoutKey(node)) : previous[i];
			if (!existing) continue;
			if (existing.kind === "session" && node.kind === "session") {
				const renderedAge = this.renderedAges.get(existing);
				if (collect && (collect(node.meta.id) || (renderedAge !== undefined && renderedAge !== ageBucket(node.meta.updatedAt, now)))) {
					targets.push(existing);
				}
			} else if (existing.kind !== "session" && node.kind !== "session") {
				const presentationChanged = !!collect && this.containerPresentationChanged(existing, node);
				const childrenReordered = this.reconcile(existing.children, node.children, targets, now, presentationChanged ? undefined : collect);
				if (collect && (presentationChanged || childrenReordered)) targets.push(existing);
			}
			next[i] = Object.assign(existing, node);
		}
		return reordered;
	}

	private containerPresentationChanged(previous: ContainerNode, next: ContainerNode): boolean {
		if (previous.sessions.length !== next.sessions.length) return true;
		if (next.kind === "section" && next.section === "status") return false;
		const before = sessionActivity(previous.sessions);
		const after = sessionActivity(next.sessions);
		if (before.working !== after.working || before.waiting !== after.waiting) return true;
		return previous.kind === "project" && next.kind === "project" && (
			previous.isRepo !== next.isRepo || previous.inWorkspace !== next.inWorkspace ||
			this.collapsible(previous, previous.inWorkspace || before.active) !== this.collapsible(next, next.inWorkspace || after.active)
		);
	}

	/** Ids of the sessions directly inside the container `key`, in display order (organize.ts drop/move). */
	sessionIdsIn(key: string): string[] {
		return siblingIds(this.layout ?? [], key);
	}

	getTreeItem(node: Node): vscode.TreeItem {
		if (node.kind === "project") {
			const { active, waiting, working } = sessionActivity(node.sessions);
			const item = new vscode.TreeItem(path.basename(node.root) || node.root, this.collapsible(node, node.inWorkspace || active));
			item.id = this.containerId(node);
			item.iconPath = new vscode.ThemeIcon(node.isRepo ? "repo" : "folder", waiting ? new vscode.ThemeColor("charts.yellow") : working ? new vscode.ThemeColor("charts.blue") : undefined);
			const parts = [working ? `${working} working` : "", waiting ? `${waiting} needs input` : "", `${node.sessions.length} session${node.sessions.length === 1 ? "" : "s"}`].filter(Boolean);
			item.description = parts.join(" · ");
			item.tooltip = `${node.root}${node.inWorkspace ? "\n(in this workspace)" : ""}`;
			item.contextValue = "project";
			item.resourceUri = vscode.Uri.file(node.root);
			return item;
		}
		if (node.kind === "orgGroup") {
			const g = node.group;
			const item = new vscode.TreeItem(g.name, this.collapsible(node, true));
			item.id = this.containerId(node);
			item.iconPath = new vscode.ThemeIcon(g.icon ?? "folder", orgThemeColor(g.color));
			item.description = groupSummary(node.sessions);
			item.tooltip = `${groupPath(this.organize.data, g.id)}\n${node.sessions.length} session(s)${g.color ? ` · ${g.color}` : ""}\nDrop sessions or groups here to move them into this group.`;
			item.contextValue = "orgGroup";
			return item;
		}
		if (node.kind === "section") {
			const defaultOpen = node.section === "pinned" || node.section === "ungrouped" || (node.section === "status" && node.status !== "stopped");
			const item = new vscode.TreeItem(node.label, this.collapsible(node, defaultOpen));
			item.id = this.containerId(node);
			item.iconPath = SECTION_ICON[node.key] ?? SECTION_ICON[node.section];
			item.description = node.section === "status" ? `${node.sessions.length}` : groupSummary(node.sessions);
			item.contextValue = `section.${node.section}`;
			return item;
		}
		if (node.kind === "file") {
			const item = new vscode.TreeItem(vscode.Uri.file(node.file), vscode.TreeItemCollapsibleState.None);
			const dir = path.relative(node.cwd, path.dirname(node.file));
			item.description = `${dir.startsWith("..") ? path.dirname(node.file) : dir || "."} · ${node.op}${node.count > 1 ? ` ×${node.count}` : ""}`;
			item.id = JSON.stringify([node.entryId ? "recorded-file" : "file", node.sessionId, node.file]);
			if (node.entryId) {
				item.tooltip = `${node.file}\nOpen the live file, or inspect its recorded change if no live file is available.`;
				item.command = { command: "ompPilot.recordedReviewAction", title: "Open Recorded File", arguments: [node.sessionId, node.entryId, "open"] };
				item.contextValue = "file.recorded";
			} else {
				item.description = `${item.description} · session history`;
				item.tooltip = `${node.file}\nSession Start vs. Current (historical comparison).`;
				item.command = { command: "ompPilot.openSessionFileDiff", title: "Session Start vs. Current", arguments: [node.sessionId, node.file] };
				item.contextValue = "file";
			}
			return item;
		}
		const m = node.meta;
		const inWs = this.sessions.inWorkspace(m);
		const unread = this.isUnread(m.id);
		const label: vscode.TreeItemLabel = { label: m.title, highlights: unread ? [[0, m.title.length]] : undefined };
		const recordedCount = new Set(retainedReview(m)?.snapshot.entries.map(row => row.path)).size;
		const item = new vscode.TreeItem(label, recordedCount > 0 || m.changedFiles > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
		item.id = `session:${m.id}`;
		item.iconPath = m.status === "stopped" && m.exitCode && m.exitCode !== 0 ? new vscode.ThemeIcon("error", new vscode.ThemeColor("charts.red")) : STATUS_ICON[m.status];
		const worktree = projectRoot(m.cwd).worktree;
		const branch = worktree && headOf(worktree.gitDir);
		const where = worktree ? `⎇ ${branch ?? path.basename(worktree.root)}` : node.project ? path.relative(node.project, m.cwd) : inWs ? "" : path.basename(m.cwd);
		const outdated = isOutdated(m, this.sessions.version);
		const age = ageBucket(m.updatedAt, Date.now());
		this.renderedAges.set(node, age);
		item.description = [unread ? "● new" : "", STATUS_LABEL[m.status], outdated ? "⟳ update available" : "", where, relTime(age)].filter(Boolean).join(" · ");
		const tip = new vscode.MarkdownString(undefined, true);
		tip.appendMarkdown(`**${m.title.replace(/[*_`[\]]/g, "\\$&")}**\n\n`);
		tip.appendMarkdown(`$(folder) \`${m.cwd}\`  \n$(pulse) ${STATUS_LABEL[m.status]}${m.exitReason && m.status === "stopped" ? ` (${m.exitReason})` : ""}  \n`);
		if (worktree) tip.appendMarkdown(`$(git-branch) worktree on \`${branch ?? "?"}\`  \n`);
		if (m.model) tip.appendMarkdown(`$(hubot) ${m.model}  \n`);
		if (recordedCount) tip.appendMarkdown(`$(diff) ${recordedCount} recorded file(s)  \n`);
		if (m.changedFiles) tip.appendMarkdown(`$(history) ${m.changedFiles} file(s) in session history  \n`);
		if (m.cost) tip.appendMarkdown(`$(credit-card) $${m.cost.toFixed(2)}  \n`);
		if (outdated) tip.appendMarkdown(`$(sync) host ${m.hostVersion ?? "(old)"} ≠ extension ${this.sessions.version}: run **OMP Pilot: Upgrade Session Host** when idle  \n`);
		if (m.authProblem && m.status !== "stopped") tip.appendMarkdown(`$(warning) omp can't use a model: ${m.authProblem.replace(/[*_`[\]]/g, "\\$&")} — run **OMP Pilot: Log In to a Model Provider**  \n`);
		if (m.status === "stopped" && m.exitReason === HOST_CRASHED && m.ompSessionFile) tip.appendMarkdown("$(debug-restart) Interrupted by a host crash: Resume asks omp to continue  \n");
		const settingsChip = sessionSettingsChip(m.id);
		if (settingsChip) tip.appendMarkdown(`$(settings-gear) ${settingsChip.replace(/[*_`[\]]/g, "\\$&")}  \n`);
		if (m.lastText) tip.appendCodeblock(m.lastText, "markdown");
		item.tooltip = tip;
		item.contextValue = `${m.status === "stopped" ? "session.stopped" : "session.running"}${worktree ? ".worktree" : ""}`;
		item.command = { command: "ompPilot.openSession", title: "Open", arguments: [m.id] };
		this.organizeItem(item, node);
		return item;
	}

	/** Collapse state: remembered per container (organize.json); everything opens while filtering. */
	private collapsible(node: ContainerNode, openByDefault: boolean): vscode.TreeItemCollapsibleState {
		if (this.filter) return vscode.TreeItemCollapsibleState.Expanded;
		const collapsed = this.organize.data.collapsed[node.key] ?? !openByDefault;
		return collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
	}

	/** Item id of a container; a different id while filtering so VS Code applies the expanded state. */
	private containerId(node: ContainerNode): string {
		const id = node.kind === "project" ? node.key : `org:${node.key}`;
		return this.filter ? `filtered:${id}` : id;
	}

	/** Colors, priority decoration, tags and context flags of a session item. */
	private organizeItem(item: vscode.TreeItem, node: Extract<Node, { kind: "session" }>): void {
		const m = node.meta;
		const data = this.organize.data;
		const e = data.sessions[m.id];
		const color = effectiveColor(data, m.id);
		const failed = m.status === "stopped" && !!m.exitCode;
		if (color && !failed) item.iconPath = new vscode.ThemeIcon(STATUS_SHAPE[m.status], orgThemeColor(color));
		const tags = e?.tags ?? [];
		if (tags.length) item.description = [item.description, tags.map(t => `#${t}`).join(" ")].filter(Boolean).join(" · ");
		// Priority badge and label color come from the organize FileDecorationProvider.
		item.resourceUri = vscode.Uri.from({ scheme: "omp-pilot-org", path: `/session/${m.id}` });
		if (item.tooltip instanceof vscode.MarkdownString) {
			const lines = [
				e?.priority ? `$(flame) priority: ${e.priority}` : "",
				e?.groupId ? `$(folder) group: ${groupPath(data, e.groupId)}` : "",
				e?.lane ? `$(project) lane: ${this.organize.lanes().find(l => l.id === e.lane)?.name ?? e.lane}` : "",
				tags.length ? `$(tag) ${tags.map(t => `#${t}`).join(" ")}` : "",
				color ? `$(symbol-color) ${color}${e?.color ? "" : " (from group)"}` : "",
				e?.pinned ? "$(pinned) pinned" : "",
				e?.archived ? "$(archive) archived" : "",
			].filter(Boolean);
			if (lines.length) item.tooltip.appendMarkdown(`\n\n${lines.join("  \n")}`);
		}
		item.contextValue = `${item.contextValue ?? "session"}${e?.pinned ? ".pinned" : ""}${e?.archived ? ".archived" : ""}${e?.groupId ? ".grouped" : ""}`;
	}

	/** Session ids shown next to `node` in its container (display order). */
	siblingsOf(node: Extract<Node, { kind: "session" }>): string[] {
		return siblingIds(this.layout ?? [], node.parent);
	}

	/** The rendered node of a session (first match), e.g. for keyboard commands. */
	findSession(id: string): Extract<Node, { kind: "session" }> | undefined {
		const walk = (nodes: readonly ViewNode[]): Extract<Node, { kind: "session" }> | undefined => {
			for (const n of nodes) {
				if (n.kind === "session") {
					if (n.meta.id === id) return n;
				} else {
					const hit = walk(n.children);
					if (hit) return hit;
				}
			}
			return undefined;
		};
		return this.layout && walk(this.layout);
	}

	handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
		const movable = source.filter(n => n.kind === "session" || n.kind === "orgGroup");
		if (movable.length) data.set(DND_MIME, new vscode.DataTransferItem(movable));
	}

	async handleDrop(target: Node | undefined, data: vscode.DataTransfer): Promise<void> {
		const raw = data.get(DND_MIME)?.value;
		const dragged = Array.isArray(raw) ? raw.filter(isNode) : [];
		if (dragged.length) await this.onDrop?.(target, dragged);
	}

	getParent(node: Node): Node | undefined {
		if (node.kind === "file") return this.findSession(node.sessionId);
		const key = node.kind === "session" ? node.parent : node.key;
		const walk = (nodes: readonly ViewNode[], parent: Node | undefined): Node | undefined | null => {
			for (const n of nodes) {
				if (n.kind === "session") {
					if (node.kind === "session" && n.meta.id === node.meta.id) return parent;
					continue;
				}
				if (node.kind !== "session" && n.key === key) return parent;
				const hit = walk(n.children, n);
				if (hit !== null) return hit;
			}
			return null;
		};
		return this.layout ? walk(this.layout, undefined) ?? undefined : undefined;
	}

	private buildLayout(): ViewNode[] {
		const cfg = vscode.workspace.getConfiguration("ompPilot");
		const noWorkspace = (vscode.workspace.workspaceFolders ?? []).length === 0;
		const groupBy = cfg.get<string>("groupBy");
		const sortBy = cfg.get<string>("sortBy");
		let hidden = 0;
		const layout = buildView({
			sessions: this.sessions.all(),
			data: this.organize.data,
			groupBy: isGroupMode(groupBy) ? groupBy : "project",
			sortBy: isSortMode(sortBy) ? sortBy : "auto",
			filter: this.filter,
			showArchived: this.showArchived,
			visible: m => {
				if (!this.sessions.inScope(m)) return false;
				// Finished = nothing ahead: scheduled, queued and interrupted sessions stay (their meta.queue is kept current).
				if (this.hideFinished && agentState({ meta: m, queue: m.queue ?? NO_QUEUE }) === "stopped" && !this.isUnread(m.id)) {
					hidden++;
					return false;
				}
				return true;
			},
			inWorkspace: m => this.sessions.inWorkspace(m),
			project: m => projectRoot(m.cwd),
			noWorkspace,
		});
		this.hiddenFinished = hidden;
		this.rootCount = layout.length;
		return layout;
	}

	getChildren(node?: Node): Node[] {
		if (!node) {
			if (!this.layout) {
				this.layout = this.buildLayout();
				this.onRender?.();
			}
			return this.layout;
		}
		if (node.kind !== "session" && node.kind !== "file") return node.children;
		if (node.kind === "session") {
			const recorded = new Map<string, Pick<Extract<Node, { kind: "file" }>, "op" | "count" | "entryId">>();
			for (const row of retainedReview(node.meta)?.snapshot.entries ?? []) {
				const prev = recorded.get(row.path);
				recorded.set(row.path, { op: "recorded", count: (prev?.count ?? 0) + 1, entryId: row.latest ? row.id : prev?.entryId ?? row.id });
			}
			const history = new Map<string, { op: string; count: number }>();
			for (const c of this.sessions.changes(node.meta.id)) {
				for (const f of c.files) {
					const prev = history.get(f.path);
					if (!prev) history.set(f.path, { op: f.op, count: 1 });
					else {
						prev.count++;
						if (f.op === "delete") prev.op = prev.op === "create" ? "created+deleted" : "delete";
					}
				}
			}
			return [...recorded, ...history].map(([file, value]) => ({ kind: "file", sessionId: node.meta.id, cwd: node.meta.cwd, file, ...value }));
		}
		return [];
	}
}
