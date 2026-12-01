// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { constants } from "node:fs";

// A restore must safely open a regular file without following symlinks or blocking on a pipe.
export const recordedRestorePlatformSupported = process.platform !== "win32" && !!constants.O_NOFOLLOW && !!constants.O_NONBLOCK;
