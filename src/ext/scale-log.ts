// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { LogLevel, type Disposable, type LogOutputChannel } from "vscode";
import type { HostClient } from "./client";
import { intervalScaleStats, recordScaleTiming, validScaleStats, type ScaleStats, type ScaleTiming, type ScaleWork } from "../shared/scale-stats";

interface ScaleSample {
	id: number;
	generation?: number;
	stats: ScaleStats;
}

interface ScaleSurface {
	visible(): boolean;
	stats(): ScaleStats;
	request(id: number): Thenable<boolean>;
}

interface SampleSlot {
	pending?: { id: number; requestedAt: number };
	latest?: ScaleSample & { probeRoundTripMs: number };
	previous?: ScaleSample;
}

const SAMPLE_INTERVAL_MS = 10_000;

function consume(slot: SampleSlot): ScaleStats | null {
	const current = slot.latest;
	if (!current) return null;
	slot.latest = undefined;
	const previous = slot.previous;
	slot.previous = current;
	return { ...intervalScaleStats(current.stats, previous?.generation === current.generation ? previous?.stats : undefined), generation: current.generation, probeRoundTripMs: current.probeRoundTripMs };
}

function accept(slot: SampleSlot, sample: ScaleSample): void {
	const pending = slot.pending;
	if (pending?.id !== sample.id) return;
	slot.pending = undefined;
	slot.latest = { ...sample, probeRoundTripMs: performance.now() - pending.requestedAt };
}

/** One bounded diagnostic poll per session, independent of ordered chat delivery. */
export class ScaleLog implements Disposable {
	private readonly surfaces = new Map<ScaleSurface, SampleSlot>();
	private readonly subscription: Disposable;
	private timer: NodeJS.Timeout | undefined;
	private publishTimer: NodeJS.Timeout | undefined;
	private host: SampleSlot = {};
	private sequence = 0;
	private lastPublishAt: number | undefined;
	private work: Partial<ScaleWork> | undefined;

	constructor(private readonly session: string, private readonly log: LogOutputChannel, private readonly client: () => HostClient | undefined, private readonly connectionStats: () => ScaleStats) {
		this.subscription = log.onDidChangeLogLevel(() => this.refresh());
	}

	startTiming(): number | undefined {
		return this.work ? performance.now() : undefined;
	}

	finishTiming(name: ScaleTiming, startedAt: number | undefined): void {
		if (startedAt !== undefined && this.work) recordScaleTiming(this.work, name, performance.now() - startedAt);
	}

	recordTiming(name: ScaleTiming, ms: number): void {
		if (this.work) recordScaleTiming(this.work, name, ms);
	}

	register(surface: ScaleSurface): Disposable {
		this.surfaces.set(surface, {});
		this.refresh();
		return { dispose: () => { this.surfaces.delete(surface); this.refresh(); } };
	}

	surfaceReloaded(surface: ScaleSurface): void {
		if (this.surfaces.has(surface)) this.surfaces.set(surface, {});
	}

	surfaceRevealed(surface: ScaleSurface): void {
		const slot = this.surfaces.get(surface);
		if (slot) slot.pending = undefined;
	}

	hostChanged(): void {
		this.host = {};
		this.refresh();
	}

	hostSample(sample: ScaleSample): void {
		if (this.host.pending?.id === sample.id && typeof sample.generation === "number" && Number.isSafeInteger(sample.generation) && sample.generation >= 0 && validScaleStats(sample.stats)) accept(this.host, sample);
	}

	webviewSample(surface: ScaleSurface, sample: ScaleSample): void {
		const slot = this.surfaces.get(surface);
		if (slot) accept(slot, sample);
	}

	private refresh(): void {
		const enabled = this.log.logLevel === LogLevel.Debug || this.log.logLevel === LogLevel.Trace;
		if (!enabled || (!this.client()?.connected && !this.surfaces.size)) this.stop();
		else if (!this.timer) {
			this.work = {};
			const timer = this.timer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS).unref();
			// Existing listeners must send the Debug switch before the first probe.
			queueMicrotask(() => { if (this.timer === timer) this.sample(); });
		}
	}

	private sample(): void {
		if (this.publishTimer) return;
		let surface: ScaleSurface | undefined;
		for (const candidate of this.surfaces.keys()) {
			surface ??= candidate;
			if (candidate.visible()) { surface = candidate; break; }
		}
		const client = this.client();
		// A hung or pre-scale peer may never reply. Never queue multiple probes.
		if (!this.host.pending && !this.host.latest && client?.connected) {
			const pending = { id: ++this.sequence, requestedAt: performance.now() };
			if (client.write({ t: "scale_sample", id: pending.id })) this.host.pending = pending;
		}
		const slot = surface && this.surfaces.get(surface);
		if (surface && slot && !slot.pending && !slot.latest) {
			const pending = slot.pending = { id: ++this.sequence, requestedAt: performance.now() };
			const failed = () => { if (slot.pending === pending) slot.pending = undefined; };
			void surface.request(pending.id).then(accepted => { if (!accepted) failed(); }, failed);
		}
		this.publishTimer = setTimeout(() => {
			this.publishTimer = undefined;
			const webview = surface && this.surfaces.get(surface);
			const now = performance.now();
			const work = this.work;
			this.work = {};
			const publishIntervalMs = this.lastPublishAt === undefined ? undefined : now - this.lastPublishAt;
			this.lastPublishAt = now;
			this.log.debug(`[scale] [${this.session}] ${JSON.stringify({
				extension: {
					...this.connectionStats(), ...work, ...(surface && webview ? surface.stats() : undefined),
					chatSurfaces: this.surfaces.size, publishIntervalMs,
					hostProbePendingMs: this.host.pending ? now - this.host.pending.requestedAt : undefined,
					webviewProbePendingMs: webview?.pending ? now - webview.pending.requestedAt : undefined,
				},
				host: consume(this.host), webview: webview ? consume(webview) : null,
			})}`);
		}, 500).unref();
	}

	private stop(): void {
		clearInterval(this.timer);
		clearTimeout(this.publishTimer);
		this.timer = undefined;
		this.publishTimer = undefined;
		this.lastPublishAt = undefined;
		this.work = undefined;
		this.host = {};
		for (const surface of this.surfaces.keys()) this.surfaces.set(surface, {});
	}

	dispose(): void {
		this.stop();
		this.subscription.dispose();
		this.surfaces.clear();
	}
}
