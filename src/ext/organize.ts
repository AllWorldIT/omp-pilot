// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Sessions view organization: custom (nested) groups, colors, priorities, pins, archive, tags, lanes,
// manual order (Move Up/Down, drag & drop), grouping/sorting modes, filter and bulk actions.
// State lives in organize.json (shared/organize.ts) so every window and the CLI/daemon see it.

import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { backgroundOmpDescendantsUnknown, sendToHost, terminalHandoffActive } from "../shared/launch";
import { ORG_COLORS, type OrgColor, type OrgData, type OrgGroup, PRIORITIES, type Priority, childGroups, effectiveColor, groupPath } from "../shared/organize";
import { GROUP_MODES, type GroupMode, ROOT_KEY, SORT_MODES, type SortMode, isGroupMode, isSortMode, resolveSort } from "../shared/organize-view";
import { type SessionMeta, type TaskQueue, sessionDir } from "../shared/protocol";
import { isFinishedTask } from "../shared/queue";
import { type SessionLaunchCheck, captureSessionLaunch } from "../shared/session-removal";
import type { OmpApi } from "./api";
import { setChatDecorator } from "./panel";
import { plain } from "./plain";
import { type ContainerNode, type Node, isNode } from "./tree";

type SessionNode = Extract<Node, { kind: "session" }>;

/** Hex of the colored π used as chat tab icon (theme colors can't be used in an SVG file). */
const COLOR_HEX: Record<OrgColor, string> = {
	red: "#e5484d",
	orange: "#f76b15",
	yellow: "#e2b203",
	green: "#30a46c",
	blue: "#0090ff",
	purple: "#8e4ec6",
	pink: "#e93d82",
	gray: "#8b8d98",
};

/** Theme color for a group/session label color (used by tree.ts for icons). */
export function orgThemeColor(color: OrgColor | undefined): vscode.ThemeColor | undefined {
	return color ? new vscode.ThemeColor(`charts.${color}`) : undefined;
}

/** Colored marks for plain-text places (quick picks, side bar chat header). */
export const COLOR_EMOJI: Record<OrgColor, string> = {
	red: "🔴",
	orange: "🟠",
	yellow: "🟡",
	green: "🟢",
	blue: "🔵",
	purple: "🟣",
	pink: "🌸",
	gray: "⚫",
};

const PRIORITY_INFO: Record<Priority, { label: string; icon: string; badge?: string; color?: string }> = {
	urgent: { label: "Urgent", icon: "flame", badge: "‼", color: "charts.red" },
	high: { label: "High", icon: "arrow-up", badge: "!", color: "charts.orange" },
	normal: { label: "Normal", icon: "dash" },
	low: { label: "Low", icon: "arrow-down", badge: "↓", color: "disabledForeground" },
};

const GROUP_ICONS = [
	"folder",
	"star-full",
	"rocket",
	"beaker",
	"bug",
	"tools",
	"book",
	"briefcase",
	"lightbulb",
	"flame",
	"zap",
	"target",
	"shield",
	"globe",
	"server",
	"database",
	"package",
	"milestone",
	"calendar",
	"checklist",
	"comment-discussion",
	"heart",
	"home",
	"sparkle",
];

const GROUP_MODE_INFO: Record<GroupMode, { label: string; detail: string }> = {
	project: { label: "$(repo) Project", detail: "One folder per git repository / folder" },
	group: { label: "$(folder-library) Custom Groups", detail: "Your groups and sub-groups; ungrouped sessions at the bottom" },
	status: { label: "$(pulse) Status", detail: "Needs input · Working · Idle · Stopped" },
	none: { label: "$(list-flat) None", detail: "No grouping except forks and other folders" },
};

const SORT_MODE_INFO: Record<SortMode, { label: string; detail: string }> = {
	auto: { label: "$(wand) Automatic", detail: "Manual order when grouped by custom groups, else last activity" },
	manual: { label: "$(grabber) Manual", detail: "Your order: Move Up/Down (Alt+↑/↓) or drag & drop" },
	activity: { label: "$(history) Last Activity", detail: "Most recently active first" },
	priority: { label: "$(flame) Priority", detail: "Urgent → Low, then last activity" },
	name: { label: "$(case-sensitive) Name", detail: "Alphabetical" },
	created: { label: "$(calendar) Created", detail: "Newest first" },
	cost: { label: "$(credit-card) Cost", detail: "Most expensive first" },
};

function pilotSvg(hex: string): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="m12 1 9 20-9-5-9 5Zm0 5L7 17l5-3 5 3Z" fill="${hex}"/></svg>`;
}

/** Groups as an indented, depth-first list (for pickers). */
function flattenGroups(data: OrgData, exclude?: string): Array<{ group: OrgGroup; depth: number }> {
	const out: Array<{ group: OrgGroup; depth: number }> = [];
	const walk = (parent: string | undefined, depth: number, seen: Set<string>) => {
		for (const g of childGroups(data, parent)) {
			if (g.id === exclude || seen.has(g.id)) continue;
			seen.add(g.id);
			out.push({ group: g, depth });
			walk(g.id, depth + 1, seen);
		}
	};
	walk(undefined, 0, new Set());
	return out;
}

/** Ids of a group and all groups below it. */
function subtree(data: OrgData, id: string): Set<string> {
	const ids = new Set([id]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const g of data.groups) {
			if (g.parentId && ids.has(g.parentId) && !ids.has(g.id)) {
				ids.add(g.id);
				grew = true;
			}
		}
	}
	return ids;
}

export function registerOrganize(api: OmpApi): void {
	const { context, organize: store, sessionTree: tree, sessionsView: view, sessions } = api;
	const reg = (name: string, fn: (...args: unknown[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(name, fn));
	const config = () => vscode.workspace.getConfiguration("ompPilot");
	const groupBy = (): GroupMode => {
		const v = config().get<string>("groupBy");
		return isGroupMode(v) ? v : "project";
	};
	const sortBy = (): SortMode => {
		const v = config().get<string>("sortBy");
		return isSortMode(v) ? v : "auto";
	};
	/** Writes a setting where the user keeps it (workspace override, else user settings). */
	const updateSetting = async (key: string, value: string) => {
		const inspected = config().inspect(key);
		const target = inspected?.workspaceFolderValue !== undefined || inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
		await config().update(key, value, target);
	};

	// ---------- view state: filter, archived, context keys ----------
	tree.showArchived = context.globalState.get<boolean>("ompPilot.organize.showArchived") ?? false;
	tree.hideFinished = context.globalState.get<boolean>("ompPilot.organize.hideFinished") ?? false;
	/** Description and empty message from the last render (no extra tree build). */
	const updateDescription = () => {
		const hidden = tree.hideFinished && tree.hiddenFinished ? `${tree.hiddenFinished} finished hidden` : "";
		const scope = sessions.scope() === "all" ? "all sessions" : "this workspace";
		view.description = [scope, tree.filter ? `Filtered: ${tree.filter}` : "", hidden].filter(Boolean).join(" · ");
		view.message =
			tree.rootCount > 0
				? undefined
				: tree.filter
					? `No sessions match “${tree.filter}”.`
					: hidden
						? `All sessions are finished (${tree.hiddenFinished} hidden). Show Finished Sessions lists them.`
						: sessions.scope() === "workspace" && sessions.all().length
							? "No sessions in this workspace's folders. Show All Sessions lists the others on this machine."
							: undefined;
	};
	tree.onRender = updateDescription;
	const updateChrome = () => {
		updateDescription();
		void vscode.commands.executeCommand("setContext", "ompPilot.sessions.filtered", !!tree.filter);
		void vscode.commands.executeCommand("setContext", "ompPilot.sessions.showArchived", tree.showArchived);
		void vscode.commands.executeCommand("setContext", "ompPilot.sessions.hideFinished", tree.hideFinished);
		void vscode.commands.executeCommand("setContext", "ompPilot.sessions.scopeAll", config().get<string>("sessionScope") === "all");
		void vscode.commands.executeCommand("setContext", "ompPilot.sessions.groupBy", groupBy());
	};
	const setFilter = (text: string) => {
		tree.filter = text.trim();
		tree.refresh();
		updateChrome();
	};
	updateChrome();
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration("ompPilot.groupBy") || e.affectsConfiguration("ompPilot.sessionScope")) updateChrome();
			if (e.affectsConfiguration("ompPilot.sessionScope")) api.refreshTree();
		}),
	);

	// ---------- decorations: priority badges, chat tab colors ----------
	const decoEmitter = new vscode.EventEmitter<vscode.Uri[]>();
	const sessionUri = (id: string) => vscode.Uri.from({ scheme: "omp-pilot-org", path: `/session/${id}` });
	context.subscriptions.push(
		decoEmitter,
		vscode.window.registerFileDecorationProvider({
			onDidChangeFileDecorations: decoEmitter.event,
			provideFileDecoration(uri) {
				if (uri.scheme !== "omp-pilot-org") return undefined;
				const id = /^\/session\/(.+)$/.exec(uri.path)?.[1];
				const e = id ? store.data.sessions[id] : undefined;
				if (!e) return undefined;
				const p = e.priority ? PRIORITY_INFO[e.priority] : undefined;
				if (p?.badge) return { badge: p.badge, tooltip: `Priority: ${p.label}`, color: p.color ? new vscode.ThemeColor(p.color) : undefined };
				if (e.archived) return { tooltip: "Archived", color: new vscode.ThemeColor("disabledForeground") };
				return undefined;
			},
		}),
	);

	const iconDir = vscode.Uri.joinPath(context.globalStorageUri, "organize-icons");
	let iconsReady = false;
	const chatDecoration = (id: string) => {
		const color = effectiveColor(store.data, id);
		if (!color) return undefined;
		return { icon: iconsReady ? vscode.Uri.joinPath(iconDir, `pilot-${color}.svg`) : undefined, mark: COLOR_EMOJI[color] };
	};
	setChatDecorator(chatDecoration);
	void (async () => {
		try {
			await vscode.workspace.fs.createDirectory(iconDir);
			for (const c of ORG_COLORS) await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(iconDir, `pilot-${c}.svg`), new TextEncoder().encode(pilotSvg(COLOR_HEX[c])));
			iconsReady = true;
			setChatDecorator(chatDecoration);
		} catch {
			/* no storage: chats keep the default icon, the side bar still gets the mark */
		}
	})();

	// ---------- store sync, cleanup of deleted sessions ----------
	let known = new Set(sessions.all().map(m => m.id));
	const cleanup = () => store.cleanup(id => !!sessions.get(id) || fs.existsSync(sessionDir(id)));
	try {
		cleanup();
	} catch {
		/* read-only home: keep the stale entries */
	}
	const storeSub = store.onDidChange(() => {
		decoEmitter.fire(sessions.all().map(m => sessionUri(m.id)));
		setChatDecorator(chatDecoration);
		if (tree.filter) updateChrome();
	});
	context.subscriptions.push(
		{ dispose: () => storeSub.dispose() },
		sessions.onDidChange(() => {
			const now = new Set(sessions.all().map(m => m.id));
			const removed = [...known].some(id => !now.has(id));
			known = now;
			if (removed) {
				try {
					cleanup();
				} catch {
					/* retried on the next removal */
				}
			}
			if (tree.filter) updateChrome();
		}),
	);

	// ---------- collapse state ----------
	const remember = (node: Node, collapsed: boolean) => {
		if (tree.filter || node.kind === "session" || node.kind === "file") return;
		store.setCollapsed(node.key, collapsed);
	};
	context.subscriptions.push(
		view.onDidCollapseElement(e => remember(e.element, true)),
		view.onDidExpandElement(e => remember(e.element, false)),
	);

	// ---------- argument resolution (single click, multi-select, keybinding, palette) ----------
	const pickedNodes = (arg: unknown, all: unknown): Node[] => {
		if (Array.isArray(all)) {
			const nodes = all.filter(isNode);
			if (nodes.length) return nodes;
		}
		if (isNode(arg)) return [arg];
		if (arg === undefined && view.visible) return [...view.selection];
		return [];
	};
	const sessionIdsOf = (nodes: readonly Node[]): string[] => [...new Set(nodes.flatMap(n => (n.kind === "session" ? [n.meta.id] : n.kind === "file" ? [n.sessionId] : [])))];
	const groupsOf = (nodes: readonly Node[]): OrgGroup[] => nodes.flatMap(n => (n.kind === "orgGroup" ? [n.group] : []));
	function selectedSessions(arg: unknown, all: unknown): SessionMeta[] | undefined {
		if (typeof arg === "string") {
			const meta = sessions.get(arg);
			return meta ? [meta] : [];
		}
		const nodes = pickedNodes(arg, all);
		const ids = sessionIdsOf(nodes);
		if (!ids.length && !groupsOf(nodes).length) return undefined;
		return ids.map(id => sessions.get(id)).filter((m): m is SessionMeta => !!m);
	}
	async function targetSessions(arg: unknown, all: unknown, placeHolder: string, filter?: (m: SessionMeta) => boolean): Promise<SessionMeta[]> {
		const picked = selectedSessions(arg, all);
		if (picked) return picked;
		const id = await api.pickSession(placeHolder, filter);
		const meta = id ? sessions.get(id) : undefined;
		return meta ? [meta] : [];
	}
	async function pickGroupFrom(arg: unknown, all: unknown, placeHolder: string): Promise<OrgGroup | undefined> {
		const g = groupsOf(pickedNodes(arg, all))[0] ?? (typeof arg === "string" ? store.group(arg) : undefined);
		if (g) return g;
		const items = flattenGroups(store.data).map(({ group, depth }) => ({ label: `${"\u2003".repeat(depth)}$(${group.icon ?? "folder"}) ${group.name}`, group }));
		if (items.length === 0) {
			void vscode.window.showInformationMessage("No custom groups yet. Create one with New Group….");
			return undefined;
		}
		return (await vscode.window.showQuickPick(items, { placeHolder }))?.group;
	}

	const offerGroupMode = () => {
		if (groupBy() === "group") return;
		void vscode.window.showInformationMessage("Custom groups show when the Sessions view is grouped by Custom Groups.", "Group by Custom Groups").then(a => {
			if (a) void updateSetting("groupBy", "group");
		});
	};

	/** Asks for a group name and creates it. */
	async function createGroup(parentId?: string): Promise<OrgGroup | undefined> {
		const parent = store.group(parentId);
		const name = (await vscode.window.showInputBox({ prompt: parent ? `New group inside “${groupPath(store.data, parent.id)}”` : "New group name", placeHolder: "e.g. Feature X, Bugs, Research" }))?.trim();
		if (!name) return undefined;
		return store.createGroup({ name, parentId: parent?.id });
	}

	/** Group to move into: an existing group, a new one, or `null` for "no group". */
	async function pickTargetGroup(placeHolder: string, opts: { exclude?: Set<string>; none: string; current?: string }): Promise<OrgGroup | null | undefined> {
		type Item = vscode.QuickPickItem & { action: "new" | "none" | "group"; group?: OrgGroup };
		const groups = flattenGroups(store.data).filter(x => !opts.exclude?.has(x.group.id));
		const items: Item[] = [
			{ label: "$(new-folder) New Group…", action: "new" },
			{ label: `$(close) ${opts.none}`, action: "none" },
			...(groups.length ? [{ label: "Groups", kind: vscode.QuickPickItemKind.Separator, action: "none" as const }] : []),
			...groups.map(({ group, depth }): Item => ({
				label: `${"\u2003".repeat(depth)}$(${group.icon ?? "folder"}) ${group.name}`,
				description: [group.color ? COLOR_EMOJI[group.color] : "", group.id === opts.current ? "current" : ""].filter(Boolean).join(" "),
				action: "group",
				group,
			})),
		];
		const pick = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true });
		if (!pick) return undefined;
		if (pick.action === "none") return null;
		if (pick.action === "new") return (await createGroup()) ?? undefined;
		return pick.group;
	}

	/** Switches to manual order, keeping the order currently shown in `siblings`. */
	async function ensureManual(siblings: readonly string[]): Promise<void> {
		if (resolveSort(sortBy(), groupBy()) === "manual") return;
		store.reorder(siblings);
		await updateSetting("sortBy", "manual");
		vscode.window.setStatusBarMessage("$(grabber) Sessions are now sorted manually", 4000);
	}

	// ---------- drag & drop ----------
	const displayBox = (node: Node | undefined): ContainerNode | undefined => {
		while (node?.kind === "session") node = tree.getParent(node);
		return node?.kind === "file" ? undefined : node;
	};
	tree.onDrop = async (target, dragged) => {
		const ids = sessionIdsOf(dragged.filter(n => n.kind === "session"));
		const groups = groupsOf(dragged);
		const anchor = target?.kind === "file" ? tree.findSession(target.sessionId) : target?.kind === "session" ? target : undefined;
		const box = displayBox(anchor ? tree.getParent(anchor) : target);
		for (const g of groups) {
			const parentId = box?.kind === "orgGroup" ? box.group.id : undefined;
			if (g.id === parentId) continue;
			if (!store.moveGroup(g.id, parentId)) void vscode.window.showWarningMessage(plain(`Can't move “${g.name}” into its own sub-group.`));
		}
		if (ids.length === 0) return;
		const boxKey = box?.key ?? ROOT_KEY;
		const sameBox = dragged.every(n => n.kind !== "session" || (displayBox(tree.getParent(n))?.key ?? ROOT_KEY) === boxKey);
		if (!sameBox) {
			store.update(d => {
				for (const id of ids) {
					const e = d.sessions[id] ?? {};
					if (box?.kind === "section" && box.section === "pinned") {
						e.pinned = true;
						delete e.archived;
					} else if (box?.kind === "section" && box.section === "archived") e.archived = true;
					else {
						delete e.pinned;
						delete e.archived;
						if (box?.kind === "orgGroup") e.groupId = box.group.id;
						else if ((box?.kind === "section" && box.section === "ungrouped") || (!box && groupBy() === "group")) delete e.groupId;
					}
					d.sessions[id] = e;
				}
			});
		}
		if (!anchor || ids.includes(anchor.meta.id)) return;
		const before = tree.findSession(anchor.meta.id);
		if (!before) return;
		const siblings = tree.siblingsOf(before);
		// Within a display bucket only reorder direct siblings; cross-bucket drops retain the existing move behavior.
		const moving = sameBox ? ids.filter(id => siblings.includes(id)) : ids;
		if (!moving.length) return;
		if (sameBox) await ensureManual(siblings);
		else if (resolveSort(sortBy(), groupBy()) !== "manual") return;
		const rest = siblings.filter(id => !moving.includes(id));
		store.place(moving, siblings, rest.indexOf(before.meta.id));
	};

	// ---------- view title ----------
	reg("ompPilot.toggleGrouping", async () => {
		const current = groupBy();
		const pick = await vscode.window.showQuickPick(
			GROUP_MODES.map(mode => ({ label: GROUP_MODE_INFO[mode].label, detail: GROUP_MODE_INFO[mode].detail, description: mode === current ? "current" : undefined, mode })),
			{ placeHolder: "Group the Sessions view by" },
		);
		if (pick && pick.mode !== current) await updateSetting("groupBy", pick.mode);
	});

	reg("ompPilot.organize.sortBy", async () => {
		const current = sortBy();
		const pick = await vscode.window.showQuickPick(
			SORT_MODES.map(mode => ({ label: SORT_MODE_INFO[mode].label, detail: SORT_MODE_INFO[mode].detail, description: mode === current ? "current" : undefined, mode })),
			{ placeHolder: "Sort sessions within each group by" },
		);
		if (pick && pick.mode !== current) await updateSetting("sortBy", pick.mode);
	});

	reg("ompPilot.organize.filter", () => {
		const before = tree.filter;
		const box = vscode.window.createInputBox();
		box.title = "Filter Sessions";
		box.placeholder = "Words to match in title, #tags, project, group, color, priority, last reply…";
		box.prompt = "Live filter: all words must match. Enter keeps it, Escape restores the previous filter.";
		box.value = before;
		let accepted = false;
		box.onDidChangeValue(v => setFilter(v));
		box.onDidAccept(() => {
			accepted = true;
			box.hide();
		});
		box.onDidHide(() => {
			if (!accepted) setFilter(before);
			box.dispose();
		});
		box.show();
	});
	reg("ompPilot.organize.clearFilter", () => setFilter(""));

	const setShowArchived = (value: boolean) => {
		tree.showArchived = value;
		void context.globalState.update("ompPilot.organize.showArchived", value);
		tree.refresh();
		updateChrome();
	};
	reg("ompPilot.organize.showArchived", () => setShowArchived(true));
	reg("ompPilot.organize.hideArchived", () => setShowArchived(false));
	const setHideFinished = (value: boolean) => {
		tree.hideFinished = value;
		void context.globalState.update("ompPilot.organize.hideFinished", value);
		tree.refresh();
		updateChrome();
	};
	reg("ompPilot.organize.hideFinished", () => setHideFinished(true));
	reg("ompPilot.organize.showFinished", () => setHideFinished(false));
	reg("ompPilot.sessions.showAll", () => updateSetting("sessionScope", "all"));
	reg("ompPilot.sessions.showWorkspace", () => updateSetting("sessionScope", "workspace"));

	reg("ompPilot.organize.newGroup", async (arg?: unknown, all?: unknown) => {
		const nodes = pickedNodes(arg, all);
		const parent = groupsOf(nodes)[0];
		const group = await createGroup(parent?.id);
		if (!group) return;
		const ids = sessionIdsOf(nodes);
		if (ids.length) store.setGroup(ids, group.id);
		offerGroupMode();
	});

	// ---------- sessions (multi-select aware) ----------
	reg("ompPilot.organize.moveToGroup", async (arg?: unknown, all?: unknown) => {
		const nodes = pickedNodes(arg, all);
		const groups = groupsOf(nodes);
		const metas = groups.length ? sessionIdsOf(nodes).flatMap(id => sessions.get(id) ?? []) : await targetSessions(arg, all, "Move which session to a group?");
		if (!metas.length && !groups.length) return;
		const exclude = new Set(groups.flatMap(g => [...subtree(store.data, g.id)]));
		const current = metas.length === 1 && !groups.length ? store.session(metas[0].id).groupId : undefined;
		const what = [metas.length ? `${metas.length} session${metas.length === 1 ? "" : "s"}` : "", groups.length ? `${groups.length} group${groups.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
		const target = await pickTargetGroup(`Move ${what} to…`, { exclude, none: groups.length ? "Top Level / No Group" : "No Group", current });
		if (target === undefined) return;
		const gid = target?.id;
		if (metas.length) store.setGroup(metas.map(m => m.id), gid);
		for (const g of groups) store.moveGroup(g.id, gid);
		if (gid) offerGroupMode();
	});

	reg("ompPilot.organize.removeFromGroup", async (arg?: unknown, all?: unknown) => {
		const metas = await targetSessions(arg, all, "Remove which session from its group?", m => !!store.session(m.id).groupId);
		store.setGroup(
			metas.map(m => m.id),
			undefined,
		);
	});

	reg("ompPilot.organize.setColor", async (arg?: unknown, all?: unknown) => {
		const nodes = pickedNodes(arg, all);
		const groups = groupsOf(nodes);
		const metas = groups.length ? sessionIdsOf(nodes).flatMap(id => sessions.get(id) ?? []) : await targetSessions(arg, all, "Color which session?");
		if (!metas.length && !groups.length) return;
		const current = metas.length === 1 && !groups.length ? store.session(metas[0].id).color : groups.length === 1 && !metas.length ? groups[0].color : undefined;
		const items = [
			{ label: "$(circle-slash) No Color", color: undefined, description: current === undefined ? "current" : undefined },
			...ORG_COLORS.map(c => ({ label: `${COLOR_EMOJI[c]} ${c[0].toUpperCase()}${c.slice(1)}`, color: c, description: c === current ? "current" : undefined })),
		];
		const pick = await vscode.window.showQuickPick(items, { placeHolder: groups.length ? "Color of the group (its sessions inherit it)" : "Color label of the session" });
		if (!pick) return;
		if (metas.length) store.setColor(
			metas.map(m => m.id),
			pick.color,
		);
		for (const g of groups) store.updateGroup(g.id, { color: pick.color ?? null });
	});

	reg("ompPilot.organize.setPriority", async (arg?: unknown, all?: unknown) => {
		const metas = await targetSessions(arg, all, "Set the priority of which session?");
		if (!metas.length) return;
		const current = metas.length === 1 ? (store.session(metas[0].id).priority ?? "normal") : undefined;
		const pick = await vscode.window.showQuickPick(
			PRIORITIES.map(p => ({ label: `$(${PRIORITY_INFO[p].icon}) ${PRIORITY_INFO[p].label}`, description: p === current ? "current" : undefined, priority: p })),
			{ placeHolder: `Priority of ${metas.length === 1 ? `“${metas[0].title}”` : `${metas.length} sessions`} (also decides which waiting session runs next)` },
		);
		if (pick) store.setPriority(
			metas.map(m => m.id),
			pick.priority,
		);
	});

	const flagCommand = (name: string, placeHolder: string, apply: (ids: string[]) => void, filter?: (m: SessionMeta) => boolean) =>
		reg(name, async (arg?: unknown, all?: unknown) => {
			const metas = await targetSessions(arg, all, placeHolder, filter);
			if (metas.length) apply(metas.map(m => m.id));
		});
	flagCommand("ompPilot.organize.pin", "Pin which session?", ids => store.setPinned(ids, true), m => !store.session(m.id).pinned);
	flagCommand("ompPilot.organize.unpin", "Unpin which session?", ids => store.setPinned(ids, false), m => !!store.session(m.id).pinned);
	flagCommand(
		"ompPilot.organize.archive",
		"Archive which session?",
		ids => {
			store.setArchived(ids, true);
			if (!tree.showArchived) vscode.window.setStatusBarMessage(`$(archive) Archived ${ids.length} session${ids.length === 1 ? "" : "s"} — Show Archived lists them again`, 5000);
		},
		m => !store.session(m.id).archived,
	);
	flagCommand("ompPilot.organize.unarchive", "Unarchive which session?", ids => store.setArchived(ids, false), m => !!store.session(m.id).archived);

	reg("ompPilot.organize.editTags", async (arg?: unknown, all?: unknown) => {
		const metas = await targetSessions(arg, all, "Tag which session?");
		if (!metas.length) return;
		if (metas.length === 1) {
			const value = (store.session(metas[0].id).tags ?? []).map(t => `#${t}`).join(" ");
			const input = await vscode.window.showInputBox({ prompt: `Tags of “${metas[0].title}” (space separated; empty removes all)`, value, placeHolder: "#bug #frontend" });
			if (input !== undefined) store.setTags([metas[0].id], input.split(/[\s,]+/));
			return;
		}
		const input = await vscode.window.showInputBox({ prompt: `Tags for ${metas.length} sessions: words add tags, -word removes one`, placeHolder: "#review -wip" });
		if (input === undefined) return;
		const words = input.split(/[\s,]+/).filter(Boolean);
		const add = words.filter(w => !w.startsWith("-"));
		const remove = new Set(words.filter(w => w.startsWith("-")).map(w => w.replace(/^-#?/, "").toLowerCase()));
		store.update(d => {
			for (const m of metas) {
				const e = d.sessions[m.id] ?? {};
				e.tags = [...(e.tags ?? []).filter(t => !remove.has(t.toLowerCase())), ...add];
				d.sessions[m.id] = e;
			}
		});
	});

	reg("ompPilot.organize.setLane", async (arg?: unknown, all?: unknown) => {
		const metas = await targetSessions(arg, all, "Move which session to a board lane?");
		if (!metas.length) return;
		const current = metas.length === 1 ? store.session(metas[0].id).lane : undefined;
		const pick = await vscode.window.showQuickPick(
			[{ label: "$(close) No Lane", lane: undefined, description: undefined }, ...store.lanes().map(l => ({ label: `${l.color ? `${COLOR_EMOJI[l.color]} ` : ""}${l.name}`, lane: l.id, description: l.id === current ? "current" : undefined }))],
			{ placeHolder: "Board lane" },
		);
		if (pick) store.setLane(
			metas.map(m => m.id),
			pick.lane,
		);
	});

	// ---------- manual order ----------
	const moveCommand = (name: string, delta: number | "top") =>
		reg(name, async (arg?: unknown, all?: unknown) => {
			const node = pickedNodes(arg, all)[0] ?? (typeof arg === "string" ? tree.findSession(arg) : undefined);
			if (!node) return;
			if (node.kind === "orgGroup") {
				if (delta === "top") store.moveGroup(node.group.id, node.group.parentId, 0);
				else store.shiftGroup(node.group.id, delta);
				return;
			}
			const sessionNode: SessionNode | undefined = node.kind === "session" ? node : node.kind === "file" ? tree.findSession(node.sessionId) : undefined;
			if (!sessionNode) return;
			const siblings = tree.siblingsOf(sessionNode);
			await ensureManual(siblings);
			if (delta === "top") store.moveToTop([sessionNode.meta.id], siblings);
			else store.move(sessionNode.meta.id, delta, siblings);
		});
	moveCommand("ompPilot.organize.moveUp", -1);
	moveCommand("ompPilot.organize.moveDown", 1);
	moveCommand("ompPilot.organize.moveToTop", "top");

	// ---------- groups ----------
	reg("ompPilot.organize.newSubgroup", async (arg?: unknown, all?: unknown) => {
		const parent = await pickGroupFrom(arg, all, "New sub-group inside which group?");
		if (parent && (await createGroup(parent.id))) offerGroupMode();
	});

	reg("ompPilot.organize.renameGroup", async (arg?: unknown, all?: unknown) => {
		const g = await pickGroupFrom(arg, all, "Rename which group?");
		if (!g) return;
		const name = (await vscode.window.showInputBox({ prompt: "Group name", value: g.name }))?.trim();
		if (name && name !== g.name) store.updateGroup(g.id, { name });
	});

	reg("ompPilot.organize.setGroupIcon", async (arg?: unknown, all?: unknown) => {
		const g = await pickGroupFrom(arg, all, "Change the icon of which group?");
		if (!g) return;
		const pick = await vscode.window.showQuickPick(
			[
				...GROUP_ICONS.map(icon => ({ label: `$(${icon}) ${icon}`, icon, description: icon === (g.icon ?? "folder") ? "current" : undefined })),
				{ label: "$(edit) Other codicon…", icon: "", description: "Any name from code.visualstudio.com/api/references/icons-in-labels" },
			],
			{ placeHolder: `Icon of “${g.name}”` },
		);
		if (!pick) return;
		const icon = pick.icon || (await vscode.window.showInputBox({ prompt: "Codicon name (e.g. rocket, bug, beaker)", validateInput: v => (/^[a-z0-9-]+$/.test(v.trim()) ? undefined : "Lowercase letters, digits and dashes") }))?.trim();
		if (icon) store.updateGroup(g.id, { icon: icon === "folder" ? null : icon });
	});

	reg("ompPilot.organize.deleteGroup", async (arg?: unknown, all?: unknown) => {
		const g = await pickGroupFrom(arg, all, "Delete which group?");
		if (!g) return;
		const ids = subtree(store.data, g.id);
		const count = Object.values(store.data.sessions).filter(e => e.groupId && ids.has(e.groupId)).length;
		const parent = store.group(g.parentId);
		if (count > 0 || ids.size > 1) {
			const ok = await vscode.window.showWarningMessage(
				`Delete the group “${g.name}”?`,
				{ modal: true, detail: `Its sessions and sub-groups move to ${parent ? `“${parent.name}”` : "the top level"}. No session is deleted.` },
				"Delete Group",
			);
			if (ok !== "Delete Group") return;
		}
		store.deleteGroup(g.id);
	});

	reg("ompPilot.organize.newSessionInGroup", async (arg?: unknown, all?: unknown) => {
		const g = await pickGroupFrom(arg, all, "New session in which group?");
		if (!g) return;
		const cwd = await api.pickFolder();
		if (!cwd) return;
		const launched = await api.launchAndOpen({ cwd });
		if (launched) store.setGroup([launched.id], g.id);
	});

	// ---------- bulk lifecycle ----------
	reg("ompPilot.organize.stopSelected", async (arg?: unknown, all?: unknown) => {
		const metas = (await targetSessions(arg, all, "Stop which session?", m => m.status !== "stopped")).filter(m => m.status !== "stopped");
		if (!metas.length) return;
		const working = metas.filter(m => m.status === "working").length;
		if (working || metas.length > 1) {
			const ok = await vscode.window.showWarningMessage(
				`Stop ${metas.length === 1 ? `“${metas[0].title}”` : `${metas.length} sessions`}?`,
				{ modal: true, detail: `${working ? `${working} ${working === 1 ? "is" : "are"} working. ` : ""}omp exits; transcripts are kept and can be resumed.` },
				"Stop",
			);
			if (ok !== "Stop") return;
		}
		await Promise.all(
			metas.map(async m => {
				if (await sendToHost(m, { t: "stop" })) return;
				try {
					process.kill(m.pid, "SIGTERM");
				} catch {
					/* already gone */
				}
			}),
		);
	});

	reg("ompPilot.organize.resumeSelected", async (arg?: unknown, all?: unknown) => {
		const metas = (await targetSessions(arg, all, "Resume which session?", m => m.status === "stopped")).filter(m => m.status === "stopped");
		if (metas.length === 1) {
			await api.launchAndOpen({ cwd: metas[0].cwd, id: metas[0].id });
			return;
		}
		let started = 0;
		for (const m of metas) {
			try {
				sessions.launch({ cwd: m.cwd, id: m.id });
				started++;
			} catch (err) {
				void vscode.window.showErrorMessage(plain(`Could not resume “${m.title}”: ${err instanceof Error ? err.message : String(err)}`));
				break;
			}
		}
		if (started) vscode.window.setStatusBarMessage(`$(debug-start) Resuming ${started} session${started === 1 ? "" : "s"} in the background`, 4000);
	});

	const unpinned = (id: string) => !store.data.sessions[id]?.pinned;
	const refreshPins = () => {
		// Another window can pin a session before the file watcher delivers its change.
		store.reload();
		if (!store.lastError) return true;
		void vscode.window.showErrorMessage(plain(`Stopped bulk removal. Cannot verify pinned sessions: ${store.lastError}`));
		return false;
	};
	const removalDetail = "Deletes OMP Pilot records, task queues, and file snapshots, not native OMP history or Git worktrees. Removal is blocked if it would affect native transcripts or their storage.";

	type StoppedRemoval = { meta: SessionMeta; checkLaunch: SessionLaunchCheck };
	type RemovalSelection = { stopped: StoppedRemoval[]; running: number; picked: number };

	function snapshotRemovalSelection(picked: readonly SessionMeta[]): RemovalSelection {
		const stopped: StoppedRemoval[] = [];
		let running = 0;
		for (const meta of picked) {
			if (meta.status !== "stopped") running++;
			else if (unpinned(meta.id)) stopped.push({ meta, checkLaunch: captureSessionLaunch(meta.id) });
		}
		return { stopped, running, picked: picked.length };
	}

	async function removeStoppedSessions({ stopped, running, picked }: RemovalSelection, projectRoot?: string): Promise<void> {
		const project = projectRoot && (path.basename(projectRoot) || projectRoot);
		if (!stopped.length) {
			if (project) void vscode.window.showInformationMessage(plain(`No stopped sessions to remove in “${project}”.`));
			else if (picked > running) void vscode.window.showInformationMessage("Pinned sessions are kept. Unpin them before bulk removal.");
			else if (running) void vscode.window.showWarningMessage("Stop the sessions before deleting them.");
			return;
		}
		const count = `${stopped.length} stopped session${stopped.length === 1 ? "" : "s"}`;
		const question = project
			? `Remove ${count} from “${project}”?`
			: `Remove ${stopped.length === 1 ? `“${stopped[0].meta.title}”` : count} from the list?`;
		const skipped = running ? ` ${running} running session${running === 1 ? " is" : "s are"} skipped.` : "";
		const ok = await vscode.window.showWarningMessage(question, {
			modal: true,
			detail: `${projectRoot ? `${projectRoot}\n\n` : ""}Pinned sessions are kept.${skipped}\n\n${removalDetail}`,
		}, "Remove");
		if (ok !== "Remove") return;

		// Only narrow the confirmed list, even if the project gains more stopped sessions.
		sessions.refresh();
		if (!refreshPins()) return;
		const eligible = ({ meta }: StoppedRemoval, current = sessions.get(meta.id)) => {
			if (!current || !unpinned(meta.id)) return false;
			if (current.status !== "stopped") {
				void vscode.window.showWarningMessage("Stop the sessions before deleting them.");
				return false;
			}
			return !projectRoot || (current.cwd === meta.cwd && tree.findSession(meta.id)?.project === projectRoot);
		};
		await removeConfirmedSessions(stopped.filter(candidate => eligible(candidate)), eligible);
	}

	async function removeConfirmedSessions<T extends StoppedRemoval>(candidates: T[], eligible: (candidate: T, current: SessionMeta) => boolean): Promise<void> {
		for (const { meta, checkLaunch } of candidates) {
			try {
				await sessions.assertRemovalSafe(meta.id, undefined, checkLaunch);
			} catch (error) {
				void vscode.window.showErrorMessage(plain(`No sessions removed. Could not remove “${meta.title}”: ${error instanceof Error ? error.message : String(error)}`));
				return;
			}
		}
		for (const candidate of candidates) {
			const { meta, checkLaunch } = candidate;
			try {
				await sessions.remove(meta.id, current => refreshPins() && unpinned(meta.id) && eligible(candidate, current), checkLaunch);
				if (store.lastError) return;
			} catch (error) {
				void vscode.window.showErrorMessage(plain(`Could not remove “${meta.title}”: ${error instanceof Error ? error.message : String(error)}`));
			}
		}
	}

	// This Tasks action owns a bulk session removal, not a row or selection command.
	reg("ompPilot.tasks.clearDone", async () => {
		sessions.refresh();
		if (!refreshPins()) return;
		type Cleanup = StoppedRemoval & { queue: TaskQueue };
		const remove: Cleanup[] = [];
		const retain: Cleanup[] = [];
		const inScope = (meta: SessionMeta) => meta.status === "stopped" && sessions.inScope(meta) &&
			!terminalHandoffActive(meta.id) && !backgroundOmpDescendantsUnknown(meta);
		const unchanged = ({ meta, queue }: Cleanup, current: SessionMeta, latest: TaskQueue) =>
			current.id === meta.id && current.createdAt === meta.createdAt && current.cwd === meta.cwd && inScope(current) && isDeepStrictEqual(queue, latest);
		let failed = false;
		const report = (meta: SessionMeta, error: unknown) => {
			failed = true;
			void vscode.window.showErrorMessage(plain(`Could not clear finished tasks in “${meta.title}”: ${error instanceof Error ? error.message : String(error)}`));
		};
		for (const meta of sessions.all()) {
			try {
				if (sessions.get(meta.id) !== meta || !inScope(meta)) continue;
				// Queue summaries do not distinguish skipped tasks from failed ones.
				const queue = sessions.queue(meta.id);
				if (!queue.tasks.some(isFinishedTask)) continue;
				const candidate = { meta, queue, checkLaunch: captureSessionLaunch(meta.id) };
				if (unpinned(meta.id) && !store.data.sessions[meta.id]?.archived && queue.tasks.every(isFinishedTask)) remove.push(candidate);
				else retain.push(candidate);
			} catch (error) { report(meta, error); }
		}

		if (remove.length) {
			const count = `${remove.length} stopped session${remove.length === 1 ? "" : "s"}`;
			const ok = await vscode.window.showWarningMessage(`Clear finished tasks and remove ${count}?`, {
				modal: true,
				detail: `Clears done and skipped tasks from all stopped sessions in scope. Removes only sessions whose queues contain nothing else. Pinned and archived sessions are kept.\n\n${removalDetail}`,
			}, "Remove");
			if (ok !== "Remove") return;
			if (!refreshPins()) return;
		} else if (!retain.length && !failed) {
			void vscode.window.showInformationMessage("No finished tasks in stopped sessions in scope.");
		}

		// Never promote a retained or newly arrived queue to a removal after confirmation.
		// Recheck the authoritative queue under the host lock, including recovery markers.
		for (const candidate of retain) {
			try {
				sessions.editStoppedQueue(candidate.meta.id, [{ op: "clearDone" }], (current, queue) => {
					candidate.checkLaunch();
					return unchanged(candidate, current, queue);
				});
			} catch (error) { report(candidate.meta, error); }
		}
		await removeConfirmedSessions(remove, (candidate, current) => !store.data.sessions[current.id]?.archived &&
			unchanged(candidate, current, sessions.queue(candidate.meta.id)));
		sessions.refresh(true);
	});

	reg("ompPilot.organize.deleteSelected", async (arg?: unknown, all?: unknown) => {
		if (!refreshPins()) return;
		const selected = selectedSessions(arg, all);
		if (selected) {
			await removeStoppedSessions(snapshotRemovalSelection(selected));
			return;
		}
		// The quick pick can stay open while a session starts, too.
		const offered = new Map<string, StoppedRemoval>();
		const id = await api.pickSession("Delete which stopped session?", meta => {
			if (meta.status !== "stopped" || !unpinned(meta.id)) return false;
			offered.set(meta.id, { meta, checkLaunch: captureSessionLaunch(meta.id) });
			return true;
		});
		const picked = id === undefined ? undefined : offered.get(id);
		if (picked) await removeStoppedSessions({ stopped: [picked], running: 0, picked: 1 });
	});

	reg("ompPilot.removeAllStoppedSessions", async (arg?: unknown) => {
		sessions.refresh();
		if (!refreshPins()) return;
		// Resolve the actual tree item, not IDs supplied by a caller or the multi-selection.
		const project = tree.getChildren().find(node => node === arg);
		if (project?.kind === "project") await removeStoppedSessions(snapshotRemovalSelection(project.sessions), project.root);
	});
}
