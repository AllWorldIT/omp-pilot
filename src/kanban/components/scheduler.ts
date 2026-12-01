// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { button, el, icon } from "../dom";
import type { SchedulerInfo } from "../board";

export function renderScheduler(s: SchedulerInfo, setConcurrency: (max?: number) => void): HTMLElement {
	const limit = s.max === 0 ? "∞" : String(s.max);
	const minus = button("icon-btn small", "Fewer concurrent tasks", [icon("minus")], () => setConcurrency(s.max === 0 ? Math.max(1, s.running) : s.max - 1));
	minus.disabled = s.max === 1;
	const plus = button("icon-btn small", "More concurrent tasks", [icon("plus")], () => setConcurrency(s.max + 1));
	plus.disabled = s.max === 0;
	const value = button("slots-value", "Concurrent queued tasks across all sessions — click to set (0 = unlimited)", [`Running ${s.running} / ${limit}`], () => setConcurrency());
	return el("div", `slots${s.max !== 0 && s.running >= s.max ? " full" : ""}`, value, minus, plus, s.waiting ? el("span", "slots-waiting", `${s.waiting} waiting`) : null, s.paused ? el("span", "slots-paused", "paused") : null);
}
