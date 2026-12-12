// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import semver from "semver";

export function validateRunningEditor(product, actual, engine) {
	const name = product === "vscode" ? "Visual Studio Code" : product === "vscodium" ? "VSCodium" : undefined;
	if (!name) throw new Error(`Unknown desktop editor product ${JSON.stringify(product)}`);
	if (actual.name !== name && actual.name !== `${name} - Insiders`) {
		throw new Error(`Expected ${name}, but the running editor reported ${JSON.stringify(actual.name)}`);
	}

	const upstream = semver.valid(actual.version)
		?? (product === "vscodium" ? actual.version.match(/^(\d+)\.(\d+)\.([0-5])\d{4}$/)?.slice(1).join(".") : null);
	if (!upstream) {
		throw new Error(`${actual.name} reported an invalid version: ${JSON.stringify(actual.version)}`);
	}
	if (!semver.satisfies(upstream, engine, { includePrerelease: true })) {
		throw new Error(`${actual.name} ${actual.version} (VS Code API ${upstream}) does not satisfy engines.vscode ${engine}`);
	}
}
