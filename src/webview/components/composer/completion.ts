// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { SlashCommand } from "../../../shared/webview";
import { SNIPPET_PREFIX } from "../../../shared/snippets";

export interface CompletionItem {
	label: string;
	detail?: string;
	insert: string;
	badge?: string;
}

/** Aliases remain aliases on insertion; subcommands retain the selected spelling. */
export function slashCompletions(commands: SlashCommand[], query: string): CompletionItem[] {
	const lower = query.toLowerCase();
	const items: CompletionItem[] = [];
	const seen = new Set<string>();
	for (const command of commands) {
		for (const name of [command.name, ...(command.aliases ?? [])]) {
			const badge = command.name.startsWith(SNIPPET_PREFIX) ? "snippet" : command.local ? "vscode" : command.source;
			const entries = [{ name, description: command.description, usage: command.input?.hint }, ...(command.subcommands ?? []).map(subcommand => ({ name: `${name} ${subcommand.name}`, description: subcommand.description ?? command.description, usage: subcommand.usage }))];
			for (const entry of entries) {
				if (!entry.name.toLowerCase().includes(lower) || seen.has(entry.name)) continue;
				seen.add(entry.name);
				items.push({ label: `/${entry.name}${entry.usage ? ` ${entry.usage}` : ""}`, detail: entry.description, insert: `/${entry.name}`, badge });
			}
		}
	}
	return items.sort((a, b) => Number(!a.insert.slice(1).toLowerCase().startsWith(lower)) - Number(!b.insert.slice(1).toLowerCase().startsWith(lower)) || a.insert.localeCompare(b.insert)).slice(0, 60);
}
