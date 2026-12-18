// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameDecoder } from "../../src/shared/rpc-frame";

function chunks(bytes: Buffer): Record<string, unknown>[] {
	const size = 256 * 1024;
	const count = Math.ceil(bytes.length / size);
	return Array.from({ length: count }, (_, index) => ({
		type: "rpc_chunk", chunkId: "large", index, count, byteLength: bytes.length,
		data: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
	}));
}
function decoder(): RpcFrameDecoder {
	const result = new RpcFrameDecoder();
	result.enableChunks();
	return result;
}
const large = { type: "notice", message: "✓".repeat(400000) };
const encoded = Buffer.from(JSON.stringify(large));

test("v2 reassembles strict UTF-8 across physical and chunk boundaries", () => {
	const frames: Record<string, unknown>[] = [];
	const reader = decoder();
	let receivedBytes = 0;
	let expectedBytes = 0;
	for (const frame of chunks(encoded)) {
		const line = Buffer.from(`${JSON.stringify(frame)}\n`);
		expectedBytes += line.length;
		reader.write(line.subarray(0, 19), (value, bytes) => { frames.push(value); receivedBytes += bytes; });
		reader.write(line.subarray(19), (value, bytes) => { frames.push(value); receivedBytes += bytes; });
	}
	reader.end();
	assert.deepEqual(frames, [large]);
	assert.equal(receivedBytes, expectedBytes);
});

test("physical frame ceiling includes its newline and applies before EOF", () => {
	const reader = new RpcFrameDecoder();
	const overhead = Buffer.byteLength(JSON.stringify({ type: "notice", message: "" })) + 1;
	const exact = Buffer.from(`${JSON.stringify({ type: "notice", message: "x".repeat(MAX_RPC_FRAME_BYTES - overhead) })}\n`);
	assert.equal(exact.length, MAX_RPC_FRAME_BYTES);
	const frames: unknown[] = [];
	reader.write(exact, frame => frames.push(frame));
	assert.equal(frames.length, 1);
	assert.throws(() => new RpcFrameDecoder().write(Buffer.alloc(MAX_RPC_FRAME_BYTES, 32), () => {}), /physical frame/);
});

test("chunk metadata, base64, payload and declared decoded size are validated", () => {
	const first = chunks(encoded)[0];
	for (const patch of [
		{ chunkId: "" }, { chunkId: "x".repeat(129) }, { count: 1 }, { count: 257 },
		{ index: -1 }, { index: 0.5 }, { index: 2 }, { byteLength: MAX_RPC_FRAME_BYTES - 1 },
		{ byteLength: MAX_RPC_REASSEMBLED_BYTES + 1 }, { data: "eA" }, { data: "eB==" },
		{ data: "" }, { data: Buffer.alloc(256 * 1024 + 1).toString("base64") },
	]) {
		assert.throws(() => decoder().push({ ...first, ...patch }));
	}
	assert.throws(() => new RpcFrameDecoder().push(first), /before protocol v2/);
});

test("interleaved, interrupted and incomplete chunk streams cannot lose frames silently", () => {
	const [first, second] = chunks(encoded);
	for (const next of [{ ...first, chunkId: "other" }, first, { ...second, count: 6 }, { type: "notice" }]) {
		const reader = decoder();
		reader.push(first);
		assert.throws(() => reader.push(next), /sequence/);
	}
	const reader = decoder();
	reader.push(first);
	assert.throws(() => reader.end(), /incomplete chunk/);
	const partial = new RpcFrameDecoder();
	partial.write(Buffer.from('{"type":"notice"}'), () => {});
	assert.throws(() => partial.end(), /unterminated/);
});

test("decoded length mismatch, malformed UTF-8 and non-object logical frames fail", () => {
	for (const bytes of [
		Buffer.concat([Buffer.from('{"type":"notice","message":"'), Buffer.alloc(MAX_RPC_FRAME_BYTES, 120), Buffer.from([0xff]), Buffer.from('"}')]),
		Buffer.from(JSON.stringify("x".repeat(MAX_RPC_FRAME_BYTES))),
	]) {
		const reader = decoder();
		assert.throws(() => { for (const frame of chunks(bytes)) reader.push(frame); });
	}
	const reader = decoder();
	assert.throws(() => { for (const frame of chunks(encoded)) reader.push({ ...frame, byteLength: encoded.length + 1 }); }, /length mismatch/);
});

test("invalid JSON and invalid physical UTF-8 fail instead of disappearing", () => {
	assert.throws(() => new RpcFrameDecoder().write(Buffer.from("{broken}\n"), () => {}));
	assert.throws(() => new RpcFrameDecoder().write(Buffer.from([0xff, 10]), () => {}));
	assert.throws(() => new RpcFrameDecoder().write(Buffer.from("[]\n"), () => {}), /must be an object/);
});
