// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

interface PanePosition {
	readonly top: number;
	readonly left: number;
	readonly diffRows?: number;
}

/** DOM-free UI values for one stable transcript row. */
export interface RowUiState {
	readonly disclosures: ReadonlyMap<string, boolean>;
	readonly positions: ReadonlyMap<string, PanePosition>;
}

// Copy controls are stateless, and wrapping belongs to the panel, not a row.
const panes = "pre, .diff, .eval-table, .md table, .ctx > .md, .sa-task, .sa-error, .sa-result";
// The tool catalogue owns outer card disclosure state, including bulk toggles offscreen.
const surfaces = `details:not(.tool), ${panes}`;

function part(value: string | null): string {
	return value === null ? "-:" : `${value.length}:${value}`;
}

function role(element: Element): string {
	const family = element.classList.item(0);
	let label = element.getAttribute("aria-label");
	if (!label && family === "file-block") label = element.querySelector(":scope > .file-head [data-path]")?.getAttribute("data-path") ?? null;
	if (!family && element.localName === "details") label ??= element.querySelector(":scope > summary")?.textContent ?? null;
	return `role:${part(element.localName)}${part(family)}${part(element.getAttribute("data-kind"))}${part(element.getAttribute("data-turn"))}${part(label)}`;
}

function anchor(element: Element): string | undefined {
	const tool = element.getAttribute("data-tool-call-id");
	if (tool && element.matches("details.tool")) return `tool:${part(tool)}`;
	const agent = element.getAttribute("data-agent-id");
	if (!agent) return;
	const entry = element.getAttribute("data-entry-id");
	if (entry) return `entry:${part(agent)}${part(entry)}`;
	if (element.matches(".subagent")) return `agent:${part(agent)}`;
}

/** Ordinals are local to equivalent siblings; unrelated inserted controls do not shift them. */
function rowKeys(row: HTMLElement): (element: Element) => string | undefined {
	const keys = new Map<Element, string | undefined>();
	function key(element: Element): string | undefined {
		if (keys.has(element)) return keys.get(element);
		if (element === row) {
			const root = anchor(row) ?? (row.matches("details.tool") ? undefined : role(row));
			keys.set(row, root);
			return root;
		}
		const parent = element.parentElement;
		if (!parent) return;
		const prefix = key(parent);
		const counts = new Map<string, number>();
		for (const sibling of parent.children) {
			const id = anchor(sibling);
			if (id !== undefined || prefix === undefined || sibling.matches("details.tool")) {
				keys.set(sibling, id);
				continue;
			}
			const segment = role(sibling);
			const ordinal = counts.get(segment) ?? 0;
			counts.set(segment, ordinal + 1);
			keys.set(sibling, `${prefix}/${segment}:${ordinal}`);
		}
		return keys.get(element);
	}
	return key;
}

function* rowSurfaces(row: HTMLElement): Iterable<HTMLElement> {
	if (row.matches(surfaces)) yield row;
	yield* row.querySelectorAll<HTMLElement>(surfaces);
}

function readyPane(pane: HTMLElement): boolean {
	const content = pane.firstChild;
	if (!content || (content.nodeType === Node.TEXT_NODE && !content.nodeValue && !content.nextSibling) || pane.closest(".hidden, [hidden]")) return false;
	for (let details = pane.closest("details"); details; details = details.parentElement?.closest("details") ?? null) {
		if (!details.open) return false;
	}
	return pane.getClientRects().length > 0;
}

interface Restoration {
	readonly observer: MutationObserver;
	readonly disclosures: Map<string, boolean>;
	readonly positions: Map<string, PanePosition>;
}

const restoring = new WeakMap<HTMLElement, Restoration>();

/** Capture before detaching the row. Keep the previous values of panes not yet visible or rendered. */
export function captureRowUiState(row: HTMLElement, previous?: RowUiState): RowUiState | undefined {
	const pending = restoring.get(row);
	pending?.observer.disconnect();
	restoring.delete(row);
	const disclosures = new Map(previous?.disclosures);
	const positions = new Map(previous?.positions);
	const key = rowKeys(row);
	for (const element of rowSurfaces(row)) {
		const id = key(element);
		if (id === undefined) continue;
		if (element instanceof HTMLDetailsElement) {
			if (!pending?.disclosures.has(id)) disclosures.set(id, element.open);
			continue;
		}
		const top = element.scrollTop;
		const left = element.scrollLeft;
		if (top || left) {
			const diffRows = element.matches(".diff") && !element.querySelector(":scope > button.show-more") ? element.childElementCount : undefined;
			positions.set(id, { top, left, diffRows });
		} else if (positions.has(id) && !pending?.positions.has(id) && readyPane(element)) positions.delete(id);
	}
	return disclosures.size || positions.size ? { disclosures, positions } : undefined;
}

function applyAvailable(row: HTMLElement, disclosures: Map<string, boolean>, positions: Map<string, PanePosition>): boolean {
	const key = rowKeys(row);
	for (const element of rowSurfaces(row)) {
		const id = key(element);
		if (id === undefined) continue;
		if (element instanceof HTMLDetailsElement) {
			const open = disclosures.get(id);
			if (open === undefined) continue;
			disclosures.delete(id);
			if (element.open !== open) element.open = open;
			continue;
		}
		const position = positions.get(id);
		if (!position || !readyPane(element)) continue;
		positions.delete(id);
		if (element.scrollTop || element.scrollLeft) continue;
		// Restore enough of an expanded diff to make its saved scroll position reachable.
		if (position.diffRows !== undefined && position.diffRows >= element.childElementCount) {
			element.querySelector<HTMLButtonElement>(":scope > button.show-more")?.click();
		}
		if (position.top) element.scrollTop = position.top;
		if (position.left) element.scrollLeft = position.left;
	}
	return disclosures.size === 0 && positions.size === 0;
}

function observePending(root: WeakRef<HTMLElement>, disclosures: Map<string, boolean>, positions: Map<string, PanePosition>): MutationObserver {
	return new MutationObserver((_records, observer) => {
		const row = root.deref();
		if (row?.isConnected && !applyAvailable(row, disclosures, positions)) return;
		observer.disconnect();
		if (row) restoring.delete(row);
	});
}

/** Restore after inserting the replacement row, including disclosures or panes rendered later. */
export function restoreRowUiState(row: HTMLElement, state: RowUiState | undefined): void {
	restoring.get(row)?.observer.disconnect();
	restoring.delete(row);
	if (!state) return;
	const disclosures = new Map(state.disclosures);
	const positions = new Map(state.positions);
	if (applyAvailable(row, disclosures, positions)) return;
	const observer = observePending(new WeakRef(row), disclosures, positions);
	observer.observe(row, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["open", "class", "hidden", "data-tool-call-id"] });
	restoring.set(row, { observer, disclosures, positions });
}
