// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

/** Session ids accepted by the extension's direct local `/open` URI handler. */
export function isSessionId(s: string): boolean {
	return /^[A-Za-z0-9_-]{1,128}$/.test(s);
}

