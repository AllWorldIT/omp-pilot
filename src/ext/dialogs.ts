// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type * as vscode from "vscode";
import type { HostClient } from "./client";
import type { HostSnapshot } from "./host-snapshot";
import type { HostToClient, UiRequest } from "../shared/protocol";
import { validUiResponse } from "../host/dialogs";
import type { ScaleLog } from "./scale-log";
import type { SessionDraft } from "./session-draft";

export interface SessionConnection {
	readonly client: HostClient | undefined;
	readonly mirror: HostSnapshot;
	readonly dialogs: DialogRouter;
	readonly draft: SessionDraft;
	readonly scale?: ScaleLog;
	onMessage: vscode.Event<HostToClient>;
	onConnection: vscode.Event<boolean>;
}


export interface DialogSurface {
	available(): boolean;
	assign(requests: UiRequest[]): void;
}
export type NativeDialog = (request: UiRequest, signal: AbortSignal) => Promise<Record<string, unknown> | undefined>;

/** All sessions in a window share one native prompt lane. */
export class NativeDialogQueue {
	private tail: Promise<void> = Promise.resolve();
	constructor(private readonly present: NativeDialog) {}
	readonly show: NativeDialog = async (request, signal) => {
		const previous = this.tail;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.tail = promise;
		await previous;
		try { return signal.aborted ? undefined : await this.present(request, signal); }
		finally { resolve(); }
	};
}

/** One owner per session; withdrawals never count as user cancellation. */
export class DialogRouter {
	private readonly surfaces = new Set<DialogSurface>();
	private requests: UiRequest[] = [];
	private connected = false;
	private disposed = false;
	private owner: DialogSurface | undefined;
	private active: { id: string; abort: AbortController } | undefined;
	private readonly submitted = new Set<string>();
	private readonly failed = new Set<string>();
	private readonly announcedForms = new Set<string>();
	private readonly assignments = new Map<DialogSurface, UiRequest[]>();

	constructor(private readonly native: NativeDialog, private readonly send: (response: { id: string; [key: string]: unknown }) => boolean, private readonly onError: (error: unknown) => void, private readonly onFormWaiting: (id: string) => void) {}

	register(surface: DialogSurface): () => void {
		this.surfaces.add(surface);
		this.refresh();
		return () => {
			this.surfaces.delete(surface);
			this.assignments.delete(surface);
			this.refresh();
		};
	}

	update(requests: UiRequest[], connected: boolean, freshSnapshot = false): void {
		this.requests = requests;
		this.connected = connected;
		// A fresh host snapshot resolves uncertain delivery; present pending requests anew,
		// but never retain or replay the previous answer itself.
		if (freshSnapshot) this.submitted.clear();
		for (const id of this.submitted) if (!requests.some(request => request.id === id)) this.submitted.delete(id);
		for (const id of this.failed) if (!requests.some(request => request.id === id)) this.failed.delete(id);
		for (const id of this.announcedForms) if (!requests.some(request => request.id === id)) this.announcedForms.delete(id);
		this.refresh();
	}

	scaleStats() {
		return { dialogAssignments: this.assignments.size, dialogSubmitted: this.submitted.size,
			dialogFailed: this.failed.size, dialogAnnouncedForms: this.announcedForms.size, nativeDialogActive: Number(this.active !== undefined) };
	}

	rejected(id: string): void {
		this.submitted.delete(id);
		// Re-enable the pending request without replaying the rejected answer.
		this.refresh();
	}

	assigned(surface: DialogSurface): UiRequest[] {
		// Keep the same inline controls alive until the host settles the request.
		return this.connected && surface === this.owner ? this.requests.slice() : [];
	}

	answer(surface: DialogSurface, response: { id: string; [key: string]: unknown }): string | undefined {
		if (surface !== this.owner || !surface.available()) return "This chat no longer owns the request.";
		return this.submit(response);
	}

	private submit(response: { id: string; [key: string]: unknown }): string | undefined {
		const request = this.requests.find(request => request.id === response.id);
		if (this.disposed || !this.connected || !request) return "The request is no longer available.";
		if (this.submitted.has(response.id)) return "An answer has already been sent.";
		if (!validUiResponse(request, response)) return "Invalid dialog answer; review it and try again.";
		if (!this.send(response)) return "Could not send this answer to the session host; try again.";
		this.submitted.add(response.id);
		this.refresh();
		return;
	}

	refresh(): void {
		if (this.disposed) return;
		const owner = this.connected ? (this.owner && this.surfaces.has(this.owner) && this.owner.available() ? this.owner : [...this.surfaces].find(surface => surface.available())) : undefined;
		this.owner = owner;
		for (const surface of this.surfaces) {
			const requests = this.assigned(surface);
			const previous = this.assignments.get(surface);
			if (previous && previous.length === requests.length && previous.every((request, index) => request === requests[index])) continue;
			this.assignments.set(surface, requests);
			surface.assign(requests);
		}
		if (!owner && this.connected) for (const request of this.requests) {
			if (request.method !== "form" || this.announcedForms.has(request.id) || this.submitted.has(request.id)) continue;
			this.announcedForms.add(request.id);
			this.onFormWaiting(request.id);
		}
		const next = !owner && this.connected ? this.requests.find(request => request.method !== "form" && !this.submitted.has(request.id) && !this.failed.has(request.id)) : undefined;
		if (this.active && this.active.id !== next?.id) this.active.abort.abort();
		if (this.active || !next) return;
		const active = { id: next.id, abort: new AbortController() };
		this.active = active;
		void this.native(next, active.abort.signal).then(response => {
			if (this.active !== active || active.abort.signal.aborted || this.owner || !response) return;
			const error = this.submit({ ...response, id: next.id });
			if (error) throw new Error(error);
		}).catch(error => {
			if (!active.abort.signal.aborted && !this.disposed) { this.failed.add(next.id); this.onError(error); }
		}).finally(() => {
			if (this.active === active) this.active = undefined;
			this.refresh();
		});
	}

	dispose(): void {
		this.disposed = true;
		this.active?.abort.abort();
		for (const surface of this.surfaces) surface.assign([]);
		this.surfaces.clear();
	}
}
