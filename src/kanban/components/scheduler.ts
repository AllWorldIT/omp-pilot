// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { MAX_CONCURRENT } from "../../shared/scheduler-limit";
import { button, el, icon } from "../dom";
import type { SchedulerInfo } from "../board";

export function renderScheduler(s: SchedulerInfo, setConcurrency: (delta?: -1 | 1) => void): HTMLElement {
	if ("error" in s) {
		const status = el("div", "slots slots-error", el("div", "slots-paused", "Queue paused: scheduler error"), el("div", "", s.error));
		status.setAttribute("role", "status");
		return status;
	}
	const limit = s.max === 0 ? "∞" : String(s.max);
	const minus = button("icon-btn small", "Fewer concurrent tasks", [icon("minus")], () => setConcurrency(-1));
	minus.dataset.action = "scheduler-fewer";
	minus.disabled = s.max === 1;
	const plus = button("icon-btn small", "More concurrent tasks", [icon("plus")], () => setConcurrency(1));
	plus.dataset.action = "scheduler-more";
	plus.disabled = s.max === 0 || s.max >= MAX_CONCURRENT;
	const text = `Running ${s.running} / ${limit}`;
	const name = `${text}${s.max === 0 ? " (unlimited)" : ""}${s.waiting ? `, ${s.waiting} waiting` : ""}${s.paused ? ", paused" : ""}`;
	const instructions = "Set the concurrent queued task limit across all sessions (0 = unlimited)";
	const value = button("slots-value", name, [text], () => setConcurrency());
	value.title = instructions;
	value.setAttribute("aria-description", instructions);
	value.dataset.action = "scheduler-limit";
	return el("div", `slots${s.max !== 0 && s.running >= s.max ? " full" : ""}`, value, minus, plus, s.waiting ? el("span", "slots-waiting", `${s.waiting} waiting`) : null, s.paused ? el("span", "slots-paused", "paused") : null);
}
