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
- `make test` runs the unit suite. `npm test` runs the unit and host suites;
  neither runs browser tests with `TEST_FILTER` unset. Use `TEST_FILTER` to
  select unit or host test files and `OMP_E2E_GREP` to select desktop test names.
  For just the standalone Chromium files in both suites, run
  `TEST_FILTER='\.browser\.test\.ts$' npm test` with Chromium installed.
- `make test-all` runs the unit, host, Chromium browser, and stable Microsoft
  VS Code desktop fixture suites. The desktop suite drives real VS Code with
  scripted OMP in disposable state. It requires no provider credentials and
  does not prove that real OMP or a provider works. Install Chromium and the
  desktop prerequisites for your platform; headless Linux still needs
  `xvfb-run`, `xauth`, and VS Code's native libraries.
  The runner downloads VS Code when it is not already cached in `.vscode-test/`.
- `make test-live` is separate from the fixture checks. Run it only when you
  need real OMP or provider coverage and are authorized to make provider calls.
  It needs real `omp` on `PATH` and the Plexus values `PLEXUS_API_KEY`,
  `PLEXUS_API_URL`, and `PI_SLOW_MODEL` in your environment. It skips before
  launching VS Code if any value is missing or blank. Live calls may incur
  charges. Never treat a skip or a fixture pass as live coverage.

[CI](.github/workflows/ci.yml) runs lint, unit tests, host tests, the stable
Microsoft VS Code desktop fixture suite, and commit lint on pull requests and
branch pushes. A separate [browser job](.github/workflows/browser.yml) runs
the Chromium regressions for changes to application code, tests, or their build
inputs. Neither job needs provider credentials.

For a desktop failure, use the resolved `OMP_E2E_VSCODE_VERSION` and match the
case's full title with `OMP_E2E_GREP`. The session survival scenario also checks
reattachment after VS Code exits when selected alone. Set `OMP_E2E_ARTIFACTS`
to a directory to save diagnostics from failed runs. Review these logs before
sharing: they can contain paths and transcript data.

Run the desktop history and composer benchmarks only with `make test-perf` or
`npm run test:perf`. They are not part of the standard test targets or CI.
To watch the desktop cases, `make test-all-watch` runs the browser fixtures
headlessly, then opens VS Code for the desktop fixtures and live tests. Leave
the live credentials unset unless you intend to make provider calls.

`make` (or `make package`) and `npm run package` build a pre-release VSIX
without publishing. `make release` builds a stable VSIX; the release workflow
sets `RELEASE_TAG` to use the tagged version. Both builds write to `dist/` and
overwrite an existing VSIX of the same version. Run
`node scripts/release-check.mjs --inspect` to inspect the archive and its
pre-release flag, then smoke-test it in an isolated stable VS Code profile.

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
