// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Compare displayed ages without formatting every row on each update. */
export function ageBucket(ts: number, now: number): number {
	const elapsed = Math.max(0, now - ts);
	const unit = elapsed < HOUR_MS ? MINUTE_MS : elapsed < DAY_MS ? HOUR_MS : DAY_MS;
	return Math.floor(elapsed / unit) * unit;
}

export function relTime(age: number): string {
	if (age === 0) return "just now";
	if (age < HOUR_MS) return `${age / MINUTE_MS}m ago`;
	if (age < DAY_MS) return `${age / HOUR_MS}h ago`;
	return `${age / DAY_MS}d ago`;
}
