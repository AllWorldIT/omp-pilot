// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { MAX_BOARD_EDITS, type FromBoard } from "../kanban/board";
import { MAX_CONCURRENT } from "./scheduler-limit";
import { boundedString, fields, integer, messageId, messageRecord } from "./webview-message";

/** Board edits are bounded and atomic: one invalid patch rejects the entire message. */
export function parseFromBoard(raw: unknown): FromBoard | undefined {
	if (!messageRecord(raw)) return;
	const v = raw;
	const shape = (keys: string[]) => fields(v, ["type", ...keys]);
	const ids = (items: unknown): items is string[] => Array.isArray(items) && items.length > 0 && items.length <= MAX_BOARD_EDITS && Object.keys(items).length === items.length && items.every(messageId) && new Set(items).size === items.length;
	const priority = (p: unknown) => typeof p === "string" && ["urgent", "high", "normal", "low"].includes(p);
	let valid = false;
	switch (v.type) {
		case "ready": case "newSession": case "maximize": valid = shape([]); break;
		case "open": case "deleteLane": valid = shape(["id"]) && messageId(v.id); break;
		case "stop": case "resume": valid = shape(["ids"]) && ids(v.ids); break;
		case "reorderQueued": {
			const anchor = v.beforeId !== undefined ? v.beforeId : v.afterId;
			valid = shape(["ids", "beforeId", "afterId"]) && ids(v.ids) && (v.beforeId === undefined || v.afterId === undefined)
				&& messageId(anchor) && !v.ids.includes(anchor);
			break;
		}
		case "setPriority": valid = shape(["ids", "priority"]) && ids(v.ids) && priority(v.priority); break;
		case "setColor": valid = shape(["ids", "color"]) && ids(v.ids) && (v.color === null || (typeof v.color === "string" && ["red", "orange", "yellow", "green", "blue", "purple", "pink", "gray"].includes(v.color))); break;
		case "setArchived": valid = shape(["ids", "archived"]) && ids(v.ids) && typeof v.archived === "boolean"; break;
		case "addLane": valid = shape(["name"]) && boundedString(v.name, 200, 1) && v.name.trim().length > 0; break;
		case "renameLane": valid = shape(["id", "name"]) && messageId(v.id) && boundedString(v.name, 200, 1) && v.name.trim().length > 0; break;
		case "moveLane": valid = shape(["id", "delta"]) && messageId(v.id) && (v.delta === -1 || v.delta === 1); break;
		case "concurrency": valid = (shape(["max"]) && (v.max === undefined || integer(v.max, 0, MAX_CONCURRENT))) || (shape(["delta"]) && (v.delta === -1 || v.delta === 1)); break;
		case "apply": {
			if (!shape(["updates"]) || !Array.isArray(v.updates) || v.updates.length === 0 || v.updates.length > MAX_BOARD_EDITS || Object.keys(v.updates).length !== v.updates.length) break;
			const seen = new Set<string>();
			valid = v.updates.every(u => {
				if (!messageRecord(u) || !fields(u, ["id", "patch"]) || !messageId(u.id) || seen.has(u.id) || !messageRecord(u.patch)) return false;
				seen.add(u.id);
				const p = u.patch;
				return Object.keys(p).length > 0 && fields(p, ["lane", "group", "priority", "rank"]) && (p.lane === undefined || p.lane === "" || messageId(p.lane)) && (p.group === undefined || p.group === null || p.group === "" || messageId(p.group)) && (p.priority === undefined || priority(p.priority)) && (p.rank === undefined || (typeof p.rank === "number" && Number.isFinite(p.rank) && Math.abs(p.rank) <= Number.MAX_SAFE_INTEGER));
			});
			break;
		}
	}
	return valid ? raw as FromBoard : undefined;
}
