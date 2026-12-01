// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

const units = [[86_400_000, "d"], [3_600_000, "h"], [60_000, "m"], [1_000, "s"]] as const;

/** Format observed elapsed time for the shared transcript header slot. */
export function formatToolDuration(ms: number): string {
	let remaining = Math.max(0, Math.trunc(ms));
	let text = "";
	for (const [size, unit] of units) {
		const count = Math.floor(remaining / size);
		if (count) text += `${count}${unit}`;
		remaining %= size;
	}
	if (ms <= 2_000 && remaining) text += `${remaining}ms`;
	return text || "0ms";
}
