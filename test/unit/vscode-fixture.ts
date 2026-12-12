// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// VS Code values shared by the extension-boundary bundles running under node:test.
export class EventEmitter<T> {
	private readonly listeners = new Set<(value: T) => void>();
	readonly event = (listener: (value: T) => void) => {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	};
	fire(value: T) { for (const listener of this.listeners) listener(value); }
	dispose() { this.listeners.clear(); }
}

export class MarkdownString {
	constructor(public value = "", readonly supportThemeIcons = false) {}
	appendMarkdown(text: string) {
		this.value += text;
		return this;
	}
}

export class ThemeIcon {
	constructor(readonly id: string, readonly color?: unknown) {}
}
