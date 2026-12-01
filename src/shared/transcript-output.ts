// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { OmpFrame, UiRequest } from "./protocol";

export interface VoiceTranscriptTurn {
	role: string;
	turn: number;
	text: string;
	final?: boolean;
}
export interface VoiceTranscriptRecord {
	id: string;
	status: "running" | "completed" | "error" | "interrupted";
	turns: VoiceTranscriptTurn[];
	error?: string;
	voiceSegment?: string;
	rawHistorical?: boolean;
}
export interface QuestionOption {
	label: string;
	preview?: string;
	description?: string;
}
export interface TranscriptQuestion {
	id: string;
	question?: string;
	header?: string;
	multi?: boolean;
	recommended?: number;
	options?: QuestionOption[];
}
export interface TranscriptAnswer {
	id: string;
	selectedOptions: string[];
	customInput?: string;
}
export interface QuestionTranscriptRecord {
	id: string;
	method: string;
	title: string;
	status: "pending" | "resolved" | "cancelled" | "withdrawn" | "timed-out" | "failed";
	message?: string;
	placeholder?: string;
	prefill?: string;
	options?: string[];
	questions?: TranscriptQuestion[];
	answer?: string | boolean;
	optionDetails?: QuestionOption[];
	initialIndex?: number;
	checkedIndices?: number[];
	selectionMarker?: string;
	markableCount?: number;
	answers?: TranscriptAnswer[];
	secret?: boolean;
	redacted?: boolean;
	automatic?: boolean;
	error?: string;
	reason?: string;
	timeout?: number;
	source?: string;
	owner?: string;
	extensionName?: string;
	extensionId?: string;
}

/** Methods that explicitly request an answer, unlike an unclassified confirmation. */
export function isAnswerRequestMethod(method: unknown): boolean {
	return method === "ask" || method === "form" || method === "select" || method === "input" || method === "editor";
}

export interface TranscriptOutputMessage {
	role: "custom";
	customType: "pilot-voice" | "pilot-question";
	display: true;
	record: VoiceTranscriptRecord | QuestionTranscriptRecord;
	content: string;
	timestamp: number;
	messageId: string;
}
export interface TranscriptOutputFrame extends OmpFrame {
	type: "message_end";
	messageId: string;
	message: TranscriptOutputMessage;
}

/** A sender-side receipt, not an OMP message or proof that a subagent consumed the text. */
export const SUBAGENT_STEERING_TYPE = "pilot-subagent-steering";

export function isHostTranscriptType(value: unknown): value is TranscriptOutputMessage["customType"] | typeof SUBAGENT_STEERING_TYPE {
	return value === "pilot-voice" || value === "pilot-question" || value === SUBAGENT_STEERING_TYPE;
}

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const textFields = <K extends string>(value: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, string>> => Object.fromEntries(keys.flatMap(key => typeof value[key] === "string" ? [[key, value[key]]] : [])) as Partial<Record<K, string>>;

/** Complete plain-text export fallback; no executable extension rendering or raw request dump. */
export function transcriptOutputFrame(messageId: string, timestamp: number, record: VoiceTranscriptRecord | QuestionTranscriptRecord): TranscriptOutputFrame {
	const voice = "turns" in record;
	const lines = voice
		? [`Voice conversation — ${record.status}`, ...record.turns.map(turn => `${turn.role} (turn ${turn.turn}${turn.final === false ? ", partial" : ""}): ${turn.text}`)]
		: [`${record.title} — ${record.status}`, `Extension request: ${record.method} (${record.id})`, ...(record.automatic === true ? ["Automatic selection; not a human answer"] : []), ...(record.method === "form" ? ["Form contents and answers are not retained in this record."] : record.secret ? ["Secret input: values and prefill are not retained."] : [
			...(record.message === undefined ? [] : [record.message]),
			...(record.placeholder === undefined ? [] : [`Placeholder: ${record.placeholder}`]),
			...(record.prefill === undefined ? [] : [`Prefill: ${record.prefill}`]),
			...(record.source === undefined ? [] : [`Source: ${record.source}`]),
			...(record.owner === undefined ? [] : [`Owner: ${record.owner}`]),
			...(record.extensionName === undefined ? [] : [`Extension: ${record.extensionName}`]),
			...(record.extensionId === undefined ? [] : [`Extension ID: ${record.extensionId}`]),
			...(record.timeout === undefined ? [] : [`Requested timeout: ${record.timeout}`]),
			...(record.reason === undefined ? [] : [`Outcome reason: ${record.reason}`]),
			...(record.options ?? []).map((option, index) => `Option: ${option}${record.initialIndex === index ? " (initial focus)" : ""}${record.checkedIndices?.includes(index) ? " (initially checked)" : ""}${record.optionDetails?.[index]?.description === undefined ? "" : ` — ${record.optionDetails[index].description}`}${record.optionDetails?.[index]?.preview === undefined ? "" : `\n${record.optionDetails[index].preview}`}`),
			...(record.questions ?? []).flatMap(question => [`${question.header ?? question.id}: ${question.question ?? ""}${question.multi ? " (multiple selections)" : ""}`, ...(question.options ?? []).map((option, index) => `Option: ${option.label}${question.recommended === index ? " (recommended)" : ""}${option.description === undefined ? "" : ` — ${option.description}`}${option.preview === undefined ? "" : `\n${option.preview}`}`)]),
			...(record.answer === undefined ? [] : [`Answer: ${String(record.answer)}`]),
			...(record.answers ?? []).flatMap(answer => [`Answer (${answer.id}): ${answer.selectedOptions.join(", ")}`, ...(answer.customInput === undefined ? [] : [`Custom input: ${answer.customInput}`])]),
		])];
	if (record.error) lines.push(`Error: ${record.error}`);
	return { type: "message_end", messageId, message: { role: "custom", customType: voice ? "pilot-voice" : "pilot-question", display: true, record, content: lines.join("\n\n"), timestamp, messageId } };
}

/** Pure historical fallback. Segment identity comes from retained order, never transcript text. */
export function projectRawVoiceHistory(events: readonly OmpFrame[], canonicalMessages: readonly unknown[]): TranscriptOutputMessage[] {
	const canonical = new Set(canonicalMessages.flatMap(value => {
		const message = object(value);
		const segment = object(message?.record)?.voiceSegment;
		return message?.customType === "pilot-voice" && typeof segment === "string" ? [segment] : [];
	}));
	const reducer = new TranscriptOutput("retained-voice");
	const projected = new Map<string, TranscriptOutputMessage>();
	let ordinal = 0;
	let segment: string | undefined;
	let ended = true;
	for (const event of events) {
		if (event.type === "message_end") {
			const message = object(event.message);
			const identity = object(message?.record)?.voiceSegment;
			if (message?.customType === "pilot-voice" && typeof identity === "string") canonical.add(identity);
			continue;
		}
		if (!["live_phase", "live_transcript", "live_end"].includes(event.type)) continue;
		if (segment === undefined || ended || event.type === "live_phase" && event.phase === "connecting") {
			segment = typeof event.voiceSegment === "string" ? event.voiceSegment : `retained-voice:${++ordinal}`;
			reducer.beginVoice(segment);
		}
		ended = event.type === "live_end";
		const frame = reducer.voice({ ...event, voiceSegment: segment });
		if (!frame) continue;
		const record = frame.message.record;
		if (!("turns" in record)) continue;
		projected.set(segment, transcriptOutputFrame(`raw-voice:${segment}`, typeof event.timestamp === "number" ? event.timestamp : 0, { ...record, id: `raw-voice:${segment}`, voiceSegment: segment, rawHistorical: true, status: record.status === "running" ? "interrupted" : record.status }).message);
	}
	return [...projected].filter(([key, message]) => !canonical.has(key) && "turns" in message.record && (message.record.turns.length > 0 || message.record.error !== undefined)).map(([, message]) => message);
}

/** Host-owned, immutable snapshots. Raw UI requests and responses never enter this state. */
export class TranscriptOutput {
	private sequence = 0;
	private voices = new Map<string, { messageId: string; timestamp: number; record: VoiceTranscriptRecord }>();
	private questions = new Map<string, { messageId: string; timestamp: number; record: QuestionTranscriptRecord }>();
	private liveKey: string | undefined;
	constructor(private readonly namespace: string) {}

	/** Reattach an active canonical record before processing a later terminal frame. */
	restoreVoice(message: unknown): void {
		const value = object(message);
		const record = object(value?.record);
		if (value?.customType !== "pilot-voice" || typeof value.messageId !== "string" || record?.status !== "running" || !Array.isArray(record.turns) || typeof record.id !== "string") return;
		const key = typeof record.voiceSegment === "string" ? record.voiceSegment : record.id;
		this.liveKey = key;
		const turns = record.turns.flatMap(value => {
			const turn = object(value);
			return turn && typeof turn.role === "string" && typeof turn.turn === "number" && typeof turn.text === "string" ? [{ role: turn.role, turn: turn.turn, text: turn.text, ...(typeof turn.final === "boolean" ? { final: turn.final } : {}) }] : [];
		});
		this.voices.set(key, { messageId: value.messageId, timestamp: typeof value.timestamp === "number" ? value.timestamp : 0, record: { id: record.id, status: "running", voiceSegment: key, turns } });
	}

	beginVoice(identity?: unknown): TranscriptOutputFrame | undefined {
		const entry = this.liveKey === undefined ? undefined : this.voices.get(this.liveKey);
		const key = typeof identity === "string" ? identity : undefined;
		this.liveKey = key;
		if (key !== undefined) this.voices.delete(key);
		if (!entry || entry.record.status !== "running") return;
		const record: VoiceTranscriptRecord = { ...entry.record, status: "interrupted" };
		for (const [priorKey, value] of this.voices) if (value === entry) this.voices.set(priorKey, { ...entry, record });
		return transcriptOutputFrame(entry.messageId, entry.timestamp, record);
	}

	voice(frame: OmpFrame): TranscriptOutputFrame | undefined {
		if (!["live_phase", "live_transcript", "live_end"].includes(frame.type)) return;
		const supplied = frame.voiceSegment;
		const key = typeof supplied === "string" ? supplied : this.liveKey ?? `live:${++this.sequence}`;
		let entry = this.voices.get(key);
		if (entry && entry.record.status !== "running") return;
		if (!entry) entry = { messageId: `${this.namespace}:voice:${++this.sequence}`, timestamp: typeof frame.timestamp === "number" ? frame.timestamp : Date.now(), record: { id: `${this.namespace}:${key}:${this.sequence}`, voiceSegment: key, status: "running", turns: [] } };
		this.liveKey = key;
		let turns = entry.record.turns;
		if (typeof frame.text === "string") {
			const role = typeof frame.role === "string" ? frame.role : "user";
			const turn = typeof frame.turn === "number" ? frame.turn : 0;
			const next: VoiceTranscriptTurn = { role, turn, text: frame.text, ...(typeof frame.final === "boolean" ? { final: frame.final } : frame.type.endsWith("_end") ? { final: true } : {}) };
			const index = turns.findIndex(value => value.role === role && value.turn === turn);
			if (index >= 0 && turns[index].final === true && next.final !== true) {
				if (frame.type !== "live_end") return;
			} else turns = index < 0 ? [...turns, next] : turns.map((value, position) => position === index ? next : value);
		}
		const error = typeof frame.error === "string" ? frame.error : typeof frame.errorMessage === "string" ? frame.errorMessage : undefined;
		const ended = frame.type.endsWith("_end");
		const interrupted = frame.interrupted === true || frame.cancelled === true;
		entry = { ...entry, record: { ...entry.record, turns, status: error ? "error" : interrupted ? "interrupted" : ended ? "completed" : "running", ...(error ? { error } : {}) } };
		this.voices.set(key, entry);
		return transcriptOutputFrame(entry.messageId, entry.timestamp, entry.record);
	}

	question(request: UiRequest): TranscriptOutputFrame | undefined {
		if (this.questions.get(request.id)?.record.status === "pending") return;
		const form = request.method === "form";
		const secret = request.secret === true || (Array.isArray(request.questions) && request.questions.some(value => object(value)?.secret === true));
		const record: QuestionTranscriptRecord = { id: request.id, method: request.method, title: form ? "Form from omp" : typeof request.title === "string" ? request.title : "Extension question", status: "pending", ...(form ? {} : secret ? { secret: true } : {
			...textFields(request, ["message", "placeholder", "prefill"]),
			...textFields(request, ["source", "owner", "extensionName", "extensionId"]),
			...(typeof request.timeout === "number" && Number.isFinite(request.timeout) ? { timeout: request.timeout } : {}),
			...(Array.isArray(request.optionDetails) ? { optionDetails: request.optionDetails.map((value, index) => ({ label: strings(request.options)[index] ?? "", ...textFields(object(value) ?? {}, ["description", "preview"]) })) } : {}),
			...(typeof request.initialIndex === "number" ? { initialIndex: request.initialIndex } : {}),
			...(typeof request.markableCount === "number" ? { markableCount: request.markableCount } : {}),
			...(typeof request.selectionMarker === "string" ? { selectionMarker: request.selectionMarker } : {}),
			...(Array.isArray(request.checkedIndices) ? { checkedIndices: request.checkedIndices.filter((value): value is number => typeof value === "number") } : {}),
			...(Array.isArray(request.options) ? { options: strings(request.options) } : {}),
			...(Array.isArray(request.questions) ? { questions: request.questions.flatMap(value => {
				const question = object(value);
				if (!question || typeof question.id !== "string") return [];
				return [{ id: question.id, ...textFields(question, ["question", "header"]), ...(typeof question.recommended === "number" ? { recommended: question.recommended } : {}), ...(typeof question.multi === "boolean" ? { multi: question.multi } : {}), ...(Array.isArray(question.options) ? { options: question.options.flatMap(value => {
					const option = object(value);
					return option && typeof option.label === "string" ? [{ label: option.label, ...textFields(option, ["description", "preview"]) }] : [];
				}) } : {}) }];
			}) } : {}),
		}) };
		const entry = { messageId: `${this.namespace}:question:${++this.sequence}`, timestamp: Date.now(), record };
		this.questions.set(request.id, entry);
		return transcriptOutputFrame(entry.messageId, entry.timestamp, record);
	}

	resolveQuestion(id: string, status: QuestionTranscriptRecord["status"], response?: Record<string, unknown>, outcome?: { reason?: string; error?: string }): TranscriptOutputFrame | undefined {
		const entry = this.questions.get(id);
		if (!entry || entry.record.status !== "pending") return;
		// A form can contain credentials among its named values, prefill, or hidden fields.
		const record: QuestionTranscriptRecord = { ...entry.record, status, ...(entry.record.method === "form" ? { redacted: true } : entry.record.secret ? { redacted: true } : {
			...(outcome ?? {}),
			...(typeof response?.value === "string" ? { answer: response.value } : typeof response?.confirmed === "boolean" ? { answer: response.confirmed } : {}),
			...(Array.isArray(response?.answers) ? { answers: response.answers.flatMap(value => {
				const answer = object(value);
				return answer && typeof answer.id === "string" ? [{ id: answer.id, selectedOptions: strings(answer.selectedOptions), ...textFields(answer, ["customInput"]) }] : [];
			}) } : {}),
		}), ...(response?.automatic === true ? { automatic: true } : {}) };
		this.questions.set(id, { ...entry, record });
		return transcriptOutputFrame(entry.messageId, entry.timestamp, record);
	}

	interrupt(): TranscriptOutputFrame[] {
		const frames: TranscriptOutputFrame[] = [];
		for (const [key, entry] of this.voices) if (entry.record.status === "running") {
			const record: VoiceTranscriptRecord = { ...entry.record, status: "interrupted" };
			this.voices.set(key, { ...entry, record });
			frames.push(transcriptOutputFrame(entry.messageId, entry.timestamp, record));
		}
		for (const [id] of this.questions) {
			const frame = this.resolveQuestion(id, "failed", undefined, { reason: "Host stopped before this extension request completed." });
			if (frame) frames.push(frame);
		}
		this.liveKey = undefined;
		return frames;
	}
}
