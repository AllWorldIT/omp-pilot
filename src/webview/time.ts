// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Message times: hover titles and day separators ("Today", "Yesterday", …). No DOM.

/** Milliseconds from a message `timestamp` (number ms or ISO string); undefined when absent. */
export function messageTime(v: unknown): number | undefined {
	const ms = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN;
	return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** Local calendar day, e.g. `2026-11-06`; separators are inserted where it changes. */
export function dayKey(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Local date stays searchable even when its relative prefix changes. */
export function dayLabel(ms: number, now: number = Date.now()): string {
	const day = new Date(ms);
	const today = new Date(now);
	const ordinal = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
	const diff = ordinal(today) - ordinal(day);
	const date = day.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
	return diff === 0 ? `Today · ${date}` : diff === 86_400_000 ? `Yesterday · ${date}` : date;
}

/** Next local midnight is not necessarily 24 hours after today's. */
export function nextMidnight(now: number): number {
	return new Date(now).setHours(24, 0, 0, 0);
}
