# Copyright 2026, AllWorldIT
# SPDX-License-Identifier: MIT

.DEFAULT_GOAL := package

.PHONY: package release lint test test-live test-perf test-all test-all-watch

package:
	npm run package

release:
	npm run package -- --release $${RELEASE_TAG:+"$$RELEASE_TAG"}

lint:
	npm run typecheck

test:
	npm run test:unit

test-live:
	OMP_E2E_VSCODE_VERSION=stable OMP_E2E_GREP= npm run test:e2e:live

test-perf:
	OMP_E2E_VSCODE_VERSION=stable npm run test:perf

test-all:
	TEST_FILTER='.*' npm test
	OMP_E2E_VSCODE_VERSION=stable OMP_E2E_GREP= npm run test:e2e:desktop

test-all-watch:
	USE_HEADLESS_TESTS=yes TEST_FILTER='\.browser\.test\.ts$$' npm test
	USE_HEADLESS_TESTS=no OMP_E2E_VSCODE_VERSION=stable OMP_E2E_GREP= npm run test:e2e:desktop
	$(MAKE) USE_HEADLESS_TESTS=no test-live
