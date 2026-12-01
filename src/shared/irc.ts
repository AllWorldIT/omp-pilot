// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

type Message = Record<string, unknown>;
type IrcCustomType = "irc:incoming" | "irc:autoreply" | "irc:relay" | "irc:workpool";

function record(value: unknown): Message | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined;
}

/** Dedicated IRC events carry CustomMessage, including legacy custom types. */
export function ircEventMessage(value: unknown): Message | undefined {
	const message = record(value);
	return message?.role === "custom" && typeof message.customType === "string" && message.customType.trim() ? message : undefined;
}

/** The known native and historical custom message variants. */
export function ircCustomType(message: Message): IrcCustomType | undefined {
	if (message.role !== "custom") return;
	const type = message.customType;
	if (type === "irc:incoming" || type === "irc:autoreply" || type === "irc:relay" || type === "irc:workpool") return type;
}

/** Parent steers are represented as user messages, but are never human prompts. */
export function parentIrcRecord(message: Message): { from: string; body: string } | undefined {
	if (message.role !== "user") return;
	const parent = record(message.parentIrc);
	if (typeof parent?.from === "string" && typeof parent.body === "string") return { from: parent.from, body: parent.body };
}

function orderedJson(_key: string, value: unknown): unknown {
	const item = record(value);
	return item ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : value;
}

/** Use only within one transcript owner. No-ID records match only by exact native JSON. */
export function ircMessageKey(message: Record<string, unknown>): string | undefined {
	const type = ircCustomType(message);
	if (!type && !parentIrcRecord(message)) return;
	const incomingId = type === "irc:incoming" ? record(message.details)?.id : undefined;
	if (typeof incomingId === "string" && incomingId) return `irc:incoming:id:${incomingId}`;
	// Pilot copies the RPC lifecycle frame ID onto retained messages; it is not IRC identity.
	const { messageId: _transportId, ...native } = message;
	return `irc:record:${JSON.stringify(native, orderedJson)}`;
}
