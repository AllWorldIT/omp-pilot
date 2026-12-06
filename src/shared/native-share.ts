// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

/** Matches OMP RPC's case-sensitive slash lookup on the outgoing text, without trimming. */
export function isNativeSharePrompt(message: string): boolean {
	return /^\/share(?=$|[\s:])/.test(message);
}
