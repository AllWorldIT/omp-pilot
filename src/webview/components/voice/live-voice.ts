// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { h, icon, post, str } from "../../dom";
import type { OmpFrame } from "../../../shared/protocol";

export function createLiveVoice() {
	const voiceBtn = h("button", { class: "icon-btn voice-btn", title: "Voice mode: talk with omp (omp's realtime voice, on the machine omp runs on)", "aria-label": "Start voice mode", onclick: () => post({ type: "command", name: "voiceStart" }) }, icon("mic"));
	const voiceBar = h("div", { class: "voicebar hidden", role: "status", "aria-live": "polite" });

	let voice: { phase: string; input: number; output: number; lines: Array<{ role: "user" | "assistant"; turn: number; text: string }> } | null = null;
	const VOICE_PHASES: Record<string, string> = { connecting: "Connecting…", listening: "Listening", working: "omp is working", speaking: "Speaking", muted: "Muted" };

	function renderVoice(): void {
		voiceBtn.classList.toggle("active", !!voice);
		if (!voice) {
			voiceBar.classList.add("hidden");
			voiceBar.replaceChildren();
			return;
		}
		const last = voice.lines.slice(-2);
		voiceBar.classList.remove("hidden");
		voiceBar.replaceChildren(
			h("span", { class: `vb-dot ${voice.phase}`, "aria-hidden": "true" }),
			h("span", { class: voice.phase === "listening" ? "vb-phase status-pill listening" : "vb-phase" }, VOICE_PHASES[voice.phase] ?? voice.phase),
			h("span", { class: "vb-level", "aria-hidden": "true" }, h("span", { style: `width:${Math.round(Math.min(1, voice.input * 4) * 100)}%` })),
			h("span", { class: "vb-level vb-output", title: "Voice output level", "aria-label": "Voice output level" }, h("span", { style: `width:${Math.round(Math.min(1, voice.output * 4) * 100)}%` })),
			h("span", { class: "vb-text" }, ...last.map(l => h("span", { class: `vb-line ${l.role}` }, h("b", {}, l.role === "user" ? "You " : "omp "), l.text))),
			h("span", { class: "spacer" }),
			h("button", { class: "mini ghost", title: "Mute or unmute the microphone", onclick: () => post({ type: "command", name: "voiceMute" }) }, voice.phase === "muted" ? "Unmute" : "Mute"),
			h("button", { class: "mini", title: "End voice mode", onclick: () => post({ type: "command", name: "voiceStop" }) }, "End"),
		);
	}

	function onEvent(ev: OmpFrame): void {
		switch (ev.type) {
			case "live_phase": {
				const phase = str(ev.phase) || "listening";
				if (phase === "error") {
					clear();
					return;
				}
				voice ??= { phase, input: 0, output: 0, lines: [] };
				voice.phase = phase;
				renderVoice();
				return;
			}
			case "live_levels":
				if (!voice) return;
				voice.input = typeof ev.input === "number" ? ev.input : 0;
				voice.output = typeof ev.output === "number" ? ev.output : 0;
				voiceBar.querySelector<HTMLElement>(".vb-level > span")?.style.setProperty("width", `${Math.round(Math.min(1, voice.input * 4) * 100)}%`);
				voiceBar.querySelector<HTMLElement>(".vb-output > span")?.style.setProperty("width", `${Math.round(Math.min(1, voice.output * 4) * 100)}%`);
				return;
			case "live_transcript": {
				if (!voice) return;
				const role = ev.role === "assistant" ? "assistant" : "user";
				const turn = typeof ev.turn === "number" ? ev.turn : 0;
				const line = voice.lines.find(l => l.role === role && l.turn === turn);
				if (line) line.text = str(ev.text);
				else voice.lines.push({ role, turn, text: str(ev.text) });
				renderVoice();
				return;
			}
			case "live_end":
				clear();
				return;
		}
	}

	function clear(): void {
		const restoreFocus = voiceBar.contains(document.activeElement);
		voice = null;
		renderVoice();
		if (restoreFocus && !voiceBtn.disabled) voiceBtn.focus();
	}

	return { button: voiceBtn, el: voiceBar, onEvent, clear };
}
