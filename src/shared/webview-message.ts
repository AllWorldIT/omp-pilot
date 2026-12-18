// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { THINKING_LEVELS } from "./thinking";
import { BUSY_SEND_ACTIONS, type DraftAttachments, EVENT_DROP_REASONS, type FileAttachment, type FromWebview, type StoredDraft } from "./webview";
import { validScaleStats } from "./scale-stats";

/** Limits apply before decoding or dispatching any webview-controlled payload. */
export const WEBVIEW_LIMITS = { text: 1_000_000, path: 8192, items: 256, attachments: 20, attachmentBytes: 20 * 1024 * 1024, totalAttachmentBytes: 40 * 1024 * 1024 } as const;
export const messageRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
export const boundedString = (v: unknown, max: number = WEBVIEW_LIMITS.text, min = 0): v is string => typeof v === "string" && v.length >= min && v.length <= max && !v.includes("\0");
export const messageId = (v: unknown): v is string => boundedString(v, 512, 1) && !["__proto__", "constructor", "prototype"].includes(v);
export const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export const fields = (v: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(v).every(k => allowed.includes(k));
const optional = (v: unknown, check: (v: unknown) => boolean): boolean => v === undefined || check(v);
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const text = (v: unknown): v is string => boundedString(v);
const short = (v: unknown): v is string => boundedString(v, 8192, 1);
const pathString = (v: unknown): v is string => short(v) && !/[\r\n]/.test(v);
const list = (v: unknown, check: (v: unknown) => boolean, max: number = WEBVIEW_LIMITS.items): v is unknown[] => Array.isArray(v) && v.length <= max && Object.keys(v).length === v.length && v.every(check);
const oneOf = (v: unknown, values: readonly string[]): boolean => typeof v === "string" && values.includes(v);
const filename = (v: unknown): boolean => boundedString(v, 255, 1) && !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(v) && v !== "." && v !== ".." && !/[. ]$/.test(v);
const mime = (v: unknown): boolean => boundedString(v, 127, 1) && /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(v);
const composerContext = (v: unknown): boolean => messageRecord(v) && fields(v, ["sessionId", "generation"]) && messageId(v.sessionId) && integer(v.generation);

function promptText(value: unknown): boolean {
	if (typeof value !== "string") return false;
	if (value.length <= WEBVIEW_LIMITS.text) return text(value);
	// Only the fixed task envelope is exempt; any extra whitespace counts as draft text.
	const queue = "/queue ";
	const task = "/task ";
	return ((value.length <= WEBVIEW_LIMITS.text + queue.length && value.startsWith(queue)) ||
		(value.length <= WEBVIEW_LIMITS.text + task.length && value.startsWith(task))) && !value.includes("\0");
}

export function isStoredDraft(v: unknown): v is StoredDraft {
	return messageRecord(v) && fields(v, ["id", "text", "revision"]) && messageId(v.id) && text(v.text) && optional(v.revision, messageId);
}

function decodedSize(v: unknown): number | undefined {
	if (typeof v !== "string" || v.length % 4 !== 0 || v.length > Math.ceil(WEBVIEW_LIMITS.attachmentBytes / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) return;
	const padding = v.endsWith("==") ? 2 : v.endsWith("=") ? 1 : 0;
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	if (padding && (alphabet.indexOf(v[v.length - padding - 1]) & (padding === 2 ? 15 : 3)) !== 0) return;
	const size = v.length / 4 * 3 - padding;
	return size >= 0 && size <= WEBVIEW_LIMITS.attachmentBytes ? size : undefined;
}

export function isImageMimeType(value: unknown): value is string {
	return oneOf(value, ["image/png", "image/jpeg", "image/gif", "image/webp"]);
}

export function validFileMetadata(file: Record<string, unknown>): file is Record<string, unknown> & Pick<FileAttachment, "name" | "mimeType" | "size"> {
	return filename(file.name) && optional(file.mimeType, mime) && optional(file.size, n => integer(n));
}

export function validAttachmentPath(value: unknown): value is string {
	return pathString(value) && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value);
}

export function validAttachments(v: Record<string, unknown>): v is Record<string, unknown> & Partial<Pick<DraftAttachments, "images" | "files">> {
	let total = 0;
	const images = v.images === undefined ? [] : v.images;
	const files = v.files === undefined ? [] : v.files;
	if (!Array.isArray(images) || !Array.isArray(files) || images.length + files.length > WEBVIEW_LIMITS.attachments) return false;
	for (const image of images) {
		if (!messageRecord(image) || !fields(image, ["data", "mimeType", "name"]) || !isImageMimeType(image.mimeType) || !optional(image.name, filename)) return false;
		const size = decodedSize(image.data);
		if (size === undefined || size === 0) return false;
		total += size;
	}
	for (const file of files) {
		if (!messageRecord(file) || !fields(file, ["name", "mimeType", "size", "data", "path"]) || !validFileMetadata(file)) return false;
		if ((file.data === undefined) === (file.path === undefined)) return false;
		if (file.data !== undefined) {
			const size = decodedSize(file.data);
			if (size === undefined || (file.size !== undefined && size !== file.size)) return false;
			total += size;
		} else if (!validAttachmentPath(file.path)) return false;
	}
	return total <= WEBVIEW_LIMITS.totalAttachmentBytes;
}

function attachmentIds(value: unknown): value is string[] {
	return list(value, messageId, WEBVIEW_LIMITS.attachments) && new Set(value).size === value.length;
}

export function isDraftAttachments(value: unknown): value is DraftAttachments {
	return messageRecord(value) && fields(value, ["ids", "images", "files"]) && attachmentIds(value.ids) &&
		Array.isArray(value.images) && Array.isArray(value.files) && value.ids.length === value.images.length + value.files.length && validAttachments(value);
}

/** Form data is a bounded record of named scalar or multiple-choice values. */
export function validFormData(value: unknown): boolean {
	if (!messageRecord(value)) return false;
	const names = Object.keys(value);
	if (names.length > WEBVIEW_LIMITS.items) return false;
	let size = 0;
	for (const name of names) {
		if (!boundedString(name, 512, 1)) return false;
		size += name.length;
		const answer = value[name];
		if (typeof answer === "number" && Number.isFinite(answer)) continue;
		if (text(answer)) size += answer.length;
		else if (Array.isArray(answer) && answer.length <= WEBVIEW_LIMITS.items && Object.keys(answer).length === answer.length) {
			for (const choice of answer) {
				if (!text(choice)) return false;
				size += choice.length;
				if (size > WEBVIEW_LIMITS.text) return false;
			}
		} else return false;
		if (size > WEBVIEW_LIMITS.text) return false;
	}
	return true;
}

function response(v: unknown): boolean {
	if (!messageRecord(v) || !fields(v, ["id", "cancelled", "confirmed", "value", "answers", "data"]) || !messageId(v.id) || !optional(v.cancelled, bool) || !optional(v.confirmed, bool) || !optional(v.value, text) || !optional(v.data, validFormData)) return false;
	if (!optional(v.answers, a => list(a, answer => messageRecord(answer) && fields(answer, ["id", "selectedOptions", "customInput"]) && messageId(answer.id) && list(answer.selectedOptions, short) && optional(answer.customInput, text)))) return false;
	return [v.cancelled, v.confirmed, v.value, v.answers, v.data].filter(x => x !== undefined).length === 1;
}

const commands = ["compact", "newSession", "newInPlace", "stopSession", "closeSession", "resumeSession", "resumeTranscript", "rename", "sessionChanges", "reviewChanges", "fork", "rewind", "stats", "copyLast", "toggleFast", "toggleAutoCompact", "goal", "login", "logout", "agents", "help", "settings", "undoTurn", "redoTurn", "voiceStart", "voiceStop", "voiceMute", "openDashboard", "openBoard", "openTui"];

/** Validate shape only; consumers must authorize IDs and local paths against their live session. */
export function parseFromWebview(raw: unknown): FromWebview | undefined {
	if (!messageRecord(raw)) return;
	const v = raw;
	const shape = (keys: string[]) => fields(v, ["type", ...keys]);
	let valid = false;
	switch (v.type) {
		case "ready": valid = shape(["anchor", "followOutputId"]) && optional(v.anchor, messageId) && optional(v.followOutputId, messageId); break;
		case "scaleSample": valid = shape(["id", "generation", "stats"]) && integer(v.id, 1) && optional(v.generation, integer) && validScaleStats(v.stats); break;
		case "requestTranscriptPage": valid = shape(["generation", "requestId", "before", "anchor", "direction"]) && integer(v.generation) && integer(v.requestId) &&
			(v.direction === "oldest" ? v.before === null && v.anchor === undefined
				: v.before === null ? v.direction === undefined && optional(v.anchor, messageId)
					: messageId(v.before) && v.anchor === undefined && (v.direction === undefined || v.direction === "newer")); break;
		case "chatFocused": case "chatBlurred": case "getModels": valid = shape([]); break;
		case "pickFiles": valid = shape(["operationId", "target"]) && (v.operationId === undefined ? v.target === undefined : integer(v.operationId, 1) && oneOf(v.target, ["attachment", "reference"])); break;
		case "eventBatchStage": valid = shape(["receipt", "stage", "at"]) && integer(v.receipt, 1) && oneOf(v.stage, ["received", "applied"]) && integer(v.at); break;
		case "eventBatchApplied": valid = shape(["receipt", "handled", "drops"]) && integer(v.receipt, 1) && integer(v.handled) &&
			(v.drops === undefined || (messageRecord(v.drops) && Object.entries(v.drops).every(([reason, count]) => oneOf(reason, EVENT_DROP_REASONS) && integer(count, 1)))); break;
		case "eventDrop": valid = shape(["reason"]) && oneOf(v.reason, EVENT_DROP_REASONS); break;
		case "abort": valid = shape(["requestId", "context"]) && optional(v.requestId, integer) && optional(v.context, composerContext); break;
		case "deliverySettings": valid = shape(["context"]) && composerContext(v.context); break;
		case "saveDraft": valid = shape(["sessionId", "previousId", "draft"]) && messageId(v.sessionId) && optional(v.previousId, messageId) && isStoredDraft(v.draft) && v.previousId !== v.draft.id; break;
		case "saveDraftAttachments": valid = shape(["sessionId", "previousIds", "attachments"]) && messageId(v.sessionId) && attachmentIds(v.previousIds) && isDraftAttachments(v.attachments); break;
		case "prompt": valid = shape(["text", "images", "files", "requestId", "context", "delivery", "draftId", "attachmentIds"]) &&
			(v.delivery === undefined ? promptText(v.text) : text(v.text)) && validAttachments(v) && optional(v.requestId, integer) && optional(v.context, composerContext) &&
			optional(v.draftId, messageId) && optional(v.delivery, d => oneOf(d, BUSY_SEND_ACTIONS)) &&
			(v.attachmentIds === undefined || attachmentIds(v.attachmentIds) && v.attachmentIds.length === (Array.isArray(v.images) ? v.images.length : 0) + (Array.isArray(v.files) ? v.files.length : 0)) &&
			((v.delivery === undefined && v.draftId === undefined && v.attachmentIds === undefined) || (integer(v.requestId) && composerContext(v.context))); break;
		case "uiResponse": valid = shape(["res"]) && response(v.res); break;
		case "openFile": valid = shape(["path", "line", "column"]) && pathString(v.path) && optional(v.line, n => integer(n, 1, 10_000_000)) && optional(v.column, n => integer(n, 1, 10_000_000)); break;
		case "openDiff": valid = shape(["toolCallId", "path"]) && messageId(v.toolCallId) && optional(v.path, pathString); break;
		case "requestDiff": valid = shape(["generation", "toolCallId", "revision"]) && integer(v.generation) && messageId(v.toolCallId) && integer(v.revision); break;
		case "openLink": valid = shape(["url"]) && short(v.url); break;
		case "resolvePaths": valid = shape(["reqId", "candidates"]) && integer(v.reqId) && list(v.candidates, pathString); break;
		case "suggestFiles": valid = shape(["reqId", "query"]) && integer(v.reqId) && boundedString(v.query, 8192); break;
		case "symbolInfo": case "openSymbol": case "expandSnippet": valid = shape(["name"]) && short(v.name); break;
		case "setModel": case "starModel": valid = shape(["provider", "id"]) && messageId(v.provider) && short(v.id); break;
		case "setThinking": valid = shape(["level"]) && oneOf(v.level, THINKING_LEVELS); break;
		case "skillful":
		case "advisor": valid = shape(["action"]) && oneOf(v.action, ["on", "off", "status"]); break;
		case "prewalk": valid = shape(["action"]) && oneOf(v.action, ["arm", "disarm"]); break;
		case "removeQueued": valid = shape(["text", "queue"]) && text(v.text) && oneOf(v.queue, ["steering", "followUp"]); break;
		case "command": valid = oneOf(v.name, commands) && (v.name === "compact" || v.name === "toggleAutoCompact"
			? shape(["name", "contextGeneration"]) && integer(v.contextGeneration) : shape(["name"])); break;
		case "copy": case "rewindTo": case "forkFrom": case "restoreCheckpoint": valid = shape(["text"]) && text(v.text); break;
		case "setMode": valid = shape(["mode"]) && oneOf(v.mode, ["ask", "cached", "edits", "plan", "auto"]); break;
	}
	return valid ? raw as FromWebview : undefined;
}
