// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h, icon, post, str } from "../../dom";
import type { OmpFrame } from "../../../shared/protocol";

export function createLiveVoice(focusComposer: () => void) {
	const voiceBtn = h("button", { class: "icon-btn voice-btn", title: "Voice mode: talk with omp (omp's realtime voice, on the machine omp runs on)", "aria-label": "Start voice mode", onclick: () => post({ type: "command", name: "voiceStart" }) }, icon("mic"));
	const voiceBar = h("div", { class: "voicebar hidden", role: "status", "aria-live": "polite" });
	const dot = h("span", { class: "vb-dot", "aria-hidden": "true" });
	const phaseLabel = h("span", { class: "vb-phase" });
	const inputLevel = h("span", {});
	const outputLevel = h("span", {});
	const inputMeter = h("span", { class: "vb-level", "aria-hidden": "true" }, inputLevel);
	const outputMeter = h("span", { class: "vb-level vb-output", title: "Voice output level", "aria-label": "Voice output level" }, outputLevel);
	const transcript = h("span", { class: "vb-text" });
	const spacer = h("span", { class: "spacer" });
	const mute = h("button", { class: "mini ghost", title: "Mute or unmute the microphone", onclick: () => post({ type: "command", name: "voiceMute" }) }, "Mute");
	const end = h("button", { class: "mini", title: "End voice mode", onclick: () => post({ type: "command", name: "voiceStop" }) }, "End");
	const VOICE_PHASES: Record<string, string> = { connecting: "Connecting…", listening: "Listening", working: "omp is working", speaking: "Speaking", muted: "Muted" };
	const lines: Array<{ role: "user" | "assistant"; turn: number; text: string }> = [];
	let phase: string | undefined;

	function updatePhase(next: string): void {
		if (phase === next) return;
		dot.className = `vb-dot ${next}`;
		phaseLabel.className = next === "listening" ? "vb-phase status-pill listening" : "vb-phase";
		phaseLabel.textContent = VOICE_PHASES[next] ?? next;
		mute.textContent = next === "muted" ? "Unmute" : "Mute";
		if (phase === undefined) {
			updateLevel(inputLevel);
			updateLevel(outputLevel);
			voiceBtn.classList.add("active");
			voiceBar.append(dot, phaseLabel, inputMeter, outputMeter, transcript, spacer, mute, end);
			voiceBar.classList.remove("hidden");
		}
		phase = next;
	}

	function updateLevel(level: HTMLElement, value?: unknown): void {
		level.style.width = `${Math.round(Math.min(1, typeof value === "number" ? value * 4 : 0) * 100)}%`;
	}

	function onEvent(ev: OmpFrame): void {
		switch (ev.type) {
			case "live_phase": {
				const next = str(ev.phase) || "listening";
				if (next === "error") clear();
				else updatePhase(next);
				return;
			}
			case "live_levels":
				if (phase === undefined) return;
				updateLevel(inputLevel, ev.input);
				updateLevel(outputLevel, ev.output);
				return;
			case "live_transcript": {
				if (phase === undefined) return;
				const role = ev.role === "assistant" ? "assistant" : "user";
				const turn = typeof ev.turn === "number" ? ev.turn : 0;
				const line = lines.find(l => l.role === role && l.turn === turn);
				if (line) line.text = str(ev.text);
				else lines.push({ role, turn, text: str(ev.text) });
				transcript.replaceChildren(...lines.slice(-2).map(l => h("span", { class: `vb-line ${l.role}` }, h("b", {}, l.role === "user" ? "You " : "omp "), l.text)));
				return;
			}
			case "live_end":
				clear();
				return;
		}
	}

	function clear(preferStart = true): void {
		const restoreFocus = voiceBar.contains(document.activeElement) || !preferStart && document.activeElement === voiceBtn;
		if (phase !== undefined) {
			phase = undefined;
			lines.length = 0;
			voiceBtn.classList.remove("active");
			voiceBar.classList.add("hidden");
			voiceBar.replaceChildren();
			transcript.replaceChildren();
		}
		if (restoreFocus) {
			if (preferStart && !voiceBtn.disabled) voiceBtn.focus();
			else focusComposer();
		}
	}

	function restore(snapshotPhase: string | null | undefined): void {
		if (snapshotPhase === null || snapshotPhase === "error") clear();
		else if (snapshotPhase) updatePhase(snapshotPhase);
	}

	return { button: voiceBtn, el: voiceBar, onEvent, clear, restore };
}
