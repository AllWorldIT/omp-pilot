# Contributing to OMP Pilot

## Set up a source checkout

Use Git, GNU Make, Node.js (see [`.node-version`](.node-version)),
and npm. From the repository root,
confirm the active versions and install from the committed lockfile:

```sh
node --version
npm --version
npm ci --include=dev
```

To try a change in VS Code, select **Run Extension (isolated session state)**
in **Run and Debug** and press **F5**. This isolates OMP Pilot state, not your
filesystem or OMP credentials. Use a disposable workspace and synthetic data.

## Choose the right checks

Run `make lint` and the checks that cover your change before requesting review.
The [Makefile](Makefile) and [package scripts](package.json) are the source of
truth for these commands:

- `make lint` runs `npm run typecheck`; there is no second lint step to run.
- `make test` runs only the unit suite. `npm run test:unit` and
  `npm run test:host` are independent entry points; `npm test` runs both and
  excludes browser files unless `TEST_FILTER` selects them. Use
  `TEST_FILTER='\.browser\.test\.ts$' npm test` to run just the standalone
  Chromium files in both suites, with Chromium installed.
- `make test-all` runs unit, host, and standalone Chromium tests, then the full
  deterministic desktop batches for both VS Code and VSCodium. These fixture tests
  run scripted OMP in disposable state and require no provider credentials. Linux
  needs Xvfb (`xvfb` on Debian/Ubuntu, `xorg-x11-server-Xvfb` on Fedora, or
  `xorg-server-xvfb` on Arch), `dbus-daemon`, and each editor's native libraries.
  The desktop runner downloads editors when needed; Bun is also required.
  The batches run in a fixed order (sessions, native-ui, worktrees, chat), each in
  a fresh editor; invocations run sequentially. The sessions batch opens Welcome
  then session tests. A title regex or batch selection matching zero tests across
  the entire product run fails; empty batches are allowed when another selected
  batch matches.
- `npm run test:e2e:desktop -- --editor vscode|vscodium|both` selects the product;
  VS Code is the default. Add `--batch sessions|native-ui|worktrees|chat` to run a
  named batch, or set `OMP_E2E_GREP` to a Mocha title regex. A filtered or single
  batch run is not full-suite coverage. `OMP_E2E_VSCODE_PATH` and
  `OMP_E2E_VSCODIUM_PATH` select a local native executable (not a CLI launcher,
  app bundle, or directory); invalid explicit paths fail without download fallback.
  Otherwise `OMP_E2E_VSCODE_VERSION` selects a `@vscode/test-electron` version
  (default `stable`) and `OMP_E2E_VSCODIUM_VERSION` selects an official VSCodium
  release tag (default `stable`). Explicit paths take precedence over versions.
- `make test-live` remains separate. It needs real `omp` on `PATH` and the Plexus
  values `PLEXUS_API_KEY`, `PLEXUS_API_URL`, and `PI_SLOW_MODEL`. It skips before
  launching an editor if any value is missing or blank. Live calls may incur
  charges; do not treat a skip or fixture pass as live coverage.

[CI](.github/workflows/ci.yml) runs lint, unit, and host checks independently. The
required `desktop` status is an aggregate: separate VS Code and VSCodium workers
run the full deterministic batches, and the aggregate succeeds only when both
succeed. CI needs no provider credentials. A separate [browser workflow](.github/workflows/browser.yml)
runs standalone Chromium regressions for changes to application code, tests, or
their build inputs.

For desktop failures, use the resolved product-specific version and match the
case's full title with `OMP_E2E_GREP`. Set `OMP_E2E_ARTIFACTS` to save product and
batch diagnostics; review logs before sharing because they can contain paths and
transcript data. A successful run writes `desktop-summary.json` with the selected
batches and each editor's name, version, and executable.

`make test-all-watch` first runs standalone Chromium headlessly, then opens desktop
fixture and authorized live runs in the private, read-only `Desktop E2E (read-only)`
viewer. On Linux, watch requires `ffmpeg` with `x11grab`, `ffplay`, `dbus-daemon`,
and a usable graphical desktop (`DISPLAY`/X11 auth or a working SDL Wayland backend
with `WAYLAND_DISPLAY` and `XDG_RUNTIME_DIR`). The editor remains on a private Xvfb
display; `ffplay` presents the read-only view on the desktop. Viewer input controls
playback only and is never forwarded to the editor. There is no automatic physical-
display fallback. For manual debugging, explicitly run
`npm run test:e2e:desktop -- --interactive`; set `USE_HEADLESS_TESTS=no` only for
this explicit legacy interactive mode on a usable graphical display. On non-Linux,
use `--interactive` for physical-display debugging; `--watch` is supported only on
Linux.

Run the desktop history and composer benchmarks only with `make test-perf` or
`npm run test:perf`. They are not part of standard test targets or CI.

`make` (or `make package`) and `npm run package` build a pre-release VSIX without
publishing. `make release` builds a stable VSIX; the release workflow sets
`RELEASE_TAG` to use the tagged version. Both builds write to `dist/` and overwrite
an existing VSIX of the same version. The optional release receipt command is
`node scripts/release-check.mjs --desktop`; it records VS Code and VSCodium
separately with runtime identities and successful full-batch counts. Without
`--desktop` the desktop gate is `not-run`, not a generic green result. Inspect
the archive with `node scripts/release-check.mjs --inspect`, then smoke-test it
in an isolated stable VS Code profile.

## Report an issue or submit a change

Report suspected vulnerabilities privately using [the security policy](SECURITY.md).
Do not post vulnerability details in public issues or pull requests.

1. Search for an existing issue first. For bugs, use the issue form where
   available and include a minimal reproduction, expected and actual behavior,
   host OS and architecture, whether the workspace is local or remote, and the
   VS Code, OMP Pilot, and OMP versions. For a feature, describe the problem and
   the workflow it would improve. Discuss substantial changes before investing
   in an implementation.
2. Work on a branch and keep the change focused. Add regression coverage for
   behavior changes and update the affected documentation when the workflow
   changes.
3. Open a GitHub pull request and link the related issue. Explain what changed
   and why. List the exact checks you ran and their results, including any
   relevant failures, skips, or checks not run. For a desktop run, record the
   actual VS Code version, not just `stable`.

## Sign off every commit

Each commit you contribute must include a `Signed-off-by` trailer with your own
name and email. By adding that trailer, you accept the Developer Certificate of
Origin (DCO) 1.1 below for that commit. You certify that you have the right to
submit the contribution and agree that your sign-off becomes part of the public
record. A sign-off is not a cryptographic commit signature.

Run `git commit -s` to add `Signed-off-by: Name <email>` using your Git identity.
Make sure your configured name and email match the commit's author identity. To
sign off your own most recent commit without changing its subject or body, run:

```sh
git commit --amend --no-edit -s
```

To fix an earlier commit on your branch, use `git rebase -i <base>` (substituting
the commit before the ones you want to edit). Mark each of your unsigned commits
as `edit`, run the amend command above at each stop, then run
`git rebase --continue`. If you already pushed your own branch, update it with
`git push --force-with-lease`. If another author is missing a sign-off, ask them
to add their own; do not sign off on their behalf.

### Developer Certificate of Origin 1.1

```text
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.
660 York Street, Suite 102,
San Francisco, CA 94110 USA

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.


Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

## Share diagnostics safely

Start with [troubleshooting](docs/troubleshooting.md#collect-diagnostics) for
Doctor and Output collection. Doctor's redaction is incomplete, and trace logs
can contain raw prompts, source, and secrets. Share only a reviewed excerpt from
the relevant time range. Before posting text, screenshots, or attachments,
remove credentials, tokens, local and remote paths, identifying names, private
prompts or transcripts, proprietary source, and sensitive tool output. Use
synthetic examples instead of personal or customer data. Keep raw logs and
retained test state private, and never commit credentials or paste them into an
issue or pull request.
