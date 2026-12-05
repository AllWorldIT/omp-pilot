// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { MAX_CONCURRENT } from "../../shared/scheduler-limit";
import { button, el, icon } from "../dom";
import type { SchedulerInfo } from "../board";

export function renderScheduler(s: SchedulerInfo, setConcurrency: (delta?: -1 | 1) => void): HTMLElement {
	const limit = s.max === 0 ? "∞" : String(s.max);
	const minus = button("icon-btn small", "Fewer concurrent tasks", [icon("minus")], () => setConcurrency(-1));
	minus.disabled = s.max === 1;
	const plus = button("icon-btn small", "More concurrent tasks", [icon("plus")], () => setConcurrency(1));
	plus.disabled = s.max === 0 || s.max >= MAX_CONCURRENT;
	const value = button("slots-value", "Concurrent queued tasks across all sessions — click to set (0 = unlimited)", [`Running ${s.running} / ${limit}`], () => setConcurrency());
	return el("div", `slots${s.max !== 0 && s.running >= s.max ? " full" : ""}`, value, minus, plus, s.waiting ? el("span", "slots-waiting", `${s.waiting} waiting`) : null, s.paused ? el("span", "slots-paused", "paused") : null);
}
