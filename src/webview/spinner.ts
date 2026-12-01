// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export interface SpinnerOptions {
	readonly frames: readonly { readonly text: string; readonly color: string }[];
	readonly interval: number;
	readonly message: string;
	readonly messageColor?: string;
}

export interface Spinner {
	el: HTMLSpanElement;
	start(): void;
	stop(): void;
	setMessage(message: string, color?: string): void;
}

/** Render literal text; start after mounting and stop when no longer in use. */
export function createSpinner({ frames, interval, message, messageColor }: SpinnerOptions): Spinner {
	const el = document.createElement("span");
	el.className = "pilot-spinner";
	const glyph = document.createElement("span");
	const track = document.createElement("span");
	track.className = "pilot-spinner-track";
	for (const { text, color } of frames) {
		const frame = document.createElement("span");
		frame.textContent = text;
		frame.style.color = color;
		track.append(frame);
	}
	glyph.append(track);
	glyph.className = "pilot-spinner-frame";
	glyph.setAttribute("aria-hidden", "true");
	const label = document.createElement("span");
	const labelText = document.createTextNode("");
	label.append(labelText);
	el.append(glyph, label);

	const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
	let animation: Animation | undefined;
	let running = false;

	function setMessage(text: string, overrideColor = messageColor): void {
		if (labelText.data !== text) labelText.data = text;
		label.style.color = overrideColor ?? "";
	}

	function resetMotion(): void {
		animation?.cancel();
		animation = undefined;
		if (reducedMotion.matches) return;
		// Animate only a transform so Chromium can advance frames on the compositor.
		animation = track.animate([{ transform: "translateY(0)" }, { transform: "translateY(-100%)" }], {
			duration: interval * frames.length,
			iterations: Infinity,
			easing: `steps(${frames.length}, end)`,
		});
	}

	function start(): void {
		if (running || frames.length < 2) return;
		running = true;
		reducedMotion.addEventListener("change", resetMotion);
		resetMotion();
	}

	function stop(): void {
		if (!running) return;
		running = false;
		animation?.pause();
		reducedMotion.removeEventListener("change", resetMotion);
	}

	setMessage(message);
	return { el, start, stop, setMessage };
}

/** Stationary first frame for native surfaces that cannot host the animation. */
export const cornerRollFirstFrame = "⠋";
const cornerRoll = [cornerRollFirstFrame, "⠙", "⠸", "⠴", "⠦", "⠇"];

/** Corner Roll: one full roll per theme color, with an unchanged label. */
export const workingSpinner = {
	interval: 135,
	frames: ["purple", "blue", "green"].flatMap(hue => {
		const color = `var(--vscode-charts-${hue}, currentColor)`;
		return cornerRoll.map(text => ({ text, color }));
	}),
} as const;
