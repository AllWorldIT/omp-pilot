// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT
// Upstream copyright and license: see THIRD_PARTY_NOTICES.md.
// Node-only implementation of OMP's documented JSONL / protocol-v2 framing contract.
export const MAX_RPC_FRAME_BYTES = 1024 * 1024;
export const MAX_RPC_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const CHUNK_PAYLOAD_BYTES = 256 * 1024;

interface PendingChunks {
	id: string;
	count: number;
	byteLength: number;
	next: number;
	received: number;
	encodedBytes: number;
	parts: Buffer[];
}

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("RPC frame must be an object");
	return value as Record<string, unknown>;
}

/** Bounds physical bytes before parsing, and validates lossless v2 chunk sequences. Errors are fatal to the stream. */
export class RpcFrameDecoder {
	private pending?: PendingChunks;
	private chunksEnabled = false;
	private lastEncodedBytes = 0;

	enableChunks(): void {
		this.chunksEnabled = true;
	}
	private lineParts: Buffer[] = [];
	private lineBytes = 0;
	private maxFrameBytes = MAX_RPC_FRAME_BYTES;
	private maxReassembledBytes = MAX_RPC_REASSEMBLED_BYTES;

	setLimits(maxFrameBytes: number, maxReassembledBytes: number): void {
		if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1 || maxFrameBytes > MAX_RPC_FRAME_BYTES ||
			!Number.isSafeInteger(maxReassembledBytes) || maxReassembledBytes < maxFrameBytes || maxReassembledBytes > MAX_RPC_REASSEMBLED_BYTES) {
			throw new Error("Unsupported RPC transport limits");
		}
		this.maxFrameBytes = maxFrameBytes;
		this.maxReassembledBytes = maxReassembledBytes;
	}

	/** Consumes raw stdout so an unterminated or oversized physical line cannot bypass the limit. */
	write(data: Buffer, onFrame: (frame: Record<string, unknown>, encodedBytes: number) => void): void {
		let offset = 0;
		while (offset < data.length) {
			const newline = data.indexOf(10, offset);
			const end = newline < 0 ? data.length : newline;
			const part = data.subarray(offset, end);
			this.lineBytes += part.length;
			if (this.lineBytes + 1 > this.maxFrameBytes) throw new Error("RPC physical frame exceeds the transport limit");
			if (part.length) this.lineParts.push(part);
			if (newline < 0) return;
			const encodedBytes = this.lineBytes + 1;
			const bytes = this.lineParts.length === 1 ? this.lineParts[0] : Buffer.concat(this.lineParts, this.lineBytes);
			this.lineParts = [];
			this.lineBytes = 0;
			const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			if (text.trim()) {
				const frame = this.push(JSON.parse(text), encodedBytes);
				if (frame) onFrame(frame, this.lastEncodedBytes);
			} else if (this.pending) throw new Error("RPC chunk sequence interrupted");
			offset = newline + 1;
		}
	}

	push(value: unknown, encodedBytes = 0): Record<string, unknown> | undefined {
		const frame = record(value);
		if (frame.type !== "rpc_chunk") {
			if (this.pending) throw new Error("RPC chunk sequence interrupted");
			this.lastEncodedBytes = encodedBytes;
			return frame;
		}
		if (!this.chunksEnabled) throw new Error("RPC chunks received before protocol v2 negotiation");
		const { chunkId, index, count, byteLength, data } = frame;
		if (typeof chunkId !== "string" || !chunkId.length || chunkId.length > 128 ||
			typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
			typeof count !== "number" || !Number.isSafeInteger(count) || count < 2 || count > Math.ceil(this.maxReassembledBytes / CHUNK_PAYLOAD_BYTES) || index >= count ||
			typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < this.maxFrameBytes || byteLength > this.maxReassembledBytes) {
			throw new Error("Invalid RPC chunk metadata");
		}
		if (typeof data !== "string" || !data.length || data.length > Math.ceil(CHUNK_PAYLOAD_BYTES / 3) * 4 || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) {
			throw new Error("Invalid RPC chunk base64");
		}
		const bytes = Buffer.from(data, "base64");
		if (bytes.toString("base64") !== data) throw new Error("Invalid RPC chunk base64");
		if (bytes.length > CHUNK_PAYLOAD_BYTES) throw new Error("RPC chunk payload exceeds the transport limit");
		if (!this.pending) {
			if (index !== 0) throw new Error("RPC chunk sequence must start at index 0");
			this.pending = { id: chunkId, count, byteLength, next: 0, received: 0, encodedBytes: 0, parts: [] };
		}
		const pending = this.pending;
		if (pending.id !== chunkId || pending.count !== count || pending.byteLength !== byteLength || pending.next !== index) {
			throw new Error("RPC chunk sequence mismatch");
		}
		pending.parts.push(bytes);
		pending.received += bytes.length;
		pending.encodedBytes += encodedBytes;
		pending.next++;
		if (pending.received > byteLength) throw new Error("RPC chunk sequence exceeds declared length");
		if (pending.next < count) return undefined;
		if (pending.received !== byteLength) throw new Error("RPC chunk sequence length mismatch");
		this.pending = undefined;
		const decoded = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(pending.parts, byteLength))));
		if (decoded.type === "rpc_chunk") throw new Error("Nested RPC chunks are not allowed");
		this.lastEncodedBytes = pending.encodedBytes;
		return decoded;
	}

	/** Must be called at stdout EOF; incomplete data is never silently discarded. */
	end(): void {
		if (this.lineBytes) throw new Error("RPC stream ended with an unterminated physical frame");
		if (this.pending) throw new Error("RPC stream ended with an incomplete chunk sequence");
	}
}
