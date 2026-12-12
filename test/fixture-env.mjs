// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

const portable = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TMP", "TEMP"];
const windows = ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT"];
const displayNames = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS"];

/** GUI endpoints explicitly forwarded to browser and desktop test fixtures. */
export function fixtureDisplayEnv() {
	const env = Object.create(null);
	for (const name of displayNames) {
		if (process.env[name] !== undefined) env[name] = process.env[name];
	}
	return env;
}

/** Child environment for an owned fixture home, not a copy of the user's session. */
export function fixtureProcessEnv(home, overrides = {}) {
	const win32 = process.platform === "win32";
	const env = Object.create(null);
	for (const name of win32 ? [...portable, ...windows] : portable) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	for (const [key, value] of Object.entries(overrides)) {
		const name = win32 ? key.toUpperCase() : key;
		if (value === undefined) delete env[name];
		else env[name] = value;
	}
	env.HOME = home;
	env.USERPROFILE = home;
	return env;
}
