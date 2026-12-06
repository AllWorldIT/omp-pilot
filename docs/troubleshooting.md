# Troubleshooting OMP Pilot

Start with **OMP Pilot: Run Doctor** in the affected window. It checks the
workspace host's OMP executable, state-directory access, session status,
scheduler and login service. **OMP Pilot: Show Output** opens the shared
**OMP Pilot** log channel. For queues, **Show omp-pilot Status in Output** adds
scheduler and machine status to that channel without starting the scheduler.
Use the window that owns the workspace: a local window does not diagnose its
Remote-SSH counterpart.

## Start OMP Pilot and OMP

- **OMP Pilot is unavailable in Restricted Mode or a virtual workspace.** Use a
  real filesystem workspace, local or on the remote host. Trust only a workspace
  whose code and configuration you intend to let OMP use. Reload the window if
  needed to activate OMP Pilot. See [getting started](getting-started.md) for local
  VSIX and remote installation.
- **OMP is missing or Doctor cannot run it.** Run `omp --version` in a terminal
  on the workspace machine. An executable available to an interactive shell
  may be missing from the extension host's PATH, or its launcher may not find
  its runtime there. Use **Set omp Executable Path…** to select the executable,
  or set `ompPilot.path` in the local User or Remote settings. Run Doctor again
  to see which executable it resolves.
- **A model is unavailable or authentication fails.** Use **Log In to a Model
  Provider** or `/login` in a running chat. Check the provider, model and native
  OMP profile used by the session. If the session uses a named profile, make sure
  you log in to that same profile. A login on the local desktop does not
  authenticate the remote host. OMP Pilot does not repair provider credentials.
- **The OMP startup or RPC deadline expires.** Open the affected chat to check
  for a pending native startup dialog and inspect **OMP Pilot** Output and
  Doctor's exit reason. Try native OMP on that machine in the same folder and
  profile to isolate startup errors. If OMP is genuinely slow, use the bounded
  [host timeout overrides](reference.md#host-environment-variables) before
  starting a fresh process. A longer timeout does not fix protocol or policy
  incompatibility.
- **Doctor reports that Unix socket paths are too long.** OMP Pilot uses a shorter
  temporary socket path when the state path is too long. If both paths are too
  long, use a shorter `TMPDIR` or `OMP_PILOT_HOME` on that host. OMP Pilot rejects
  unsafe socket directories; do not loosen permissions to make one work.
  Changing `OMP_PILOT_HOME` shows a different set of sessions, not migrated data.
- **Relative `OMP_PILOT_HOME` rejected.** Find the original Pilot directory on
  the workspace host. Set its full absolute path in the environment used to
  launch VS Code, session hosts and the scheduler, or unset the variable if you
  used the default. Restart those processes when idle. Do not copy, merge or
  delete state trees just to clear this error.

## Upgrade or reconnect a session

OMP Pilot requires OMP's protocol-v2 `rpc-ui` transport and compatible native policy
APIs. For a native protocol incompatibility, use **Update omp** on the workspace
machine, verify `omp --version`, and stop/resume the affected session so a fresh
OMP process reads the updated executable. A new client window does not hot-swap
OMP or the detached OMP Pilot host.

An **Incompatible Pilot session host** error is a private IPC mismatch. Use
**Upgrade Session Host** or **Upgrade All Session Hosts**. Wait for idle if
possible: **Restart Now** interrupts the current turn, which must be continued
explicitly after checking its effects. For stopped sessions, **Resume Session**
starts the current host version. For a scheduler mismatch use **Restart
omp-pilot Server** instead. Do not delete state or weaken compatibility checks.
An open Doctor report refreshes in the background without taking focus from chat.
**Upgrade idle sessions** upgrades the hosts Doctor finds idle. It does not
schedule busy hosts to restart when their turns finish.

If a live session does not reappear, confirm that you are in the intended
local/remote window and using the same `OMP_PILOT_HOME`. Check whether the list
is limited to the current workspace and use **Show All Sessions** if needed.
Run Doctor to distinguish a stopped host from one with a socket problem.
**Open Session…** attaches to an existing running session; it does not replay
its last prompt.

If a transcript jump or page reports that history is unavailable while chat
is disconnected, you can still read the rows already loaded. Wait for the same
host to reconnect and retry. An unavailable page does not mean the conversation
is empty or that the retained history was deleted.

If the **resume transcript is missing or corrupt**, restore the actual OMP
transcript from a trusted backup or choose an intact one with **Resume omp
Transcript in Background…**. OMP profiles and `--session-dir` can change its
location. Preserve the failed record for diagnosis. OMP Pilot deliberately does
not open a replacement conversation. After a crash, only OMP's saved history
can restore chat output; unsaved live previews are not recoverable on reconnect
to a new process.

## Recover a queue

1. Open the session's queue in **Tasks** or **Open Sessions Board**. Check the
   queue's pause state and scheduled time, any waiting approval or question,
   and whether the session's permission policy is ready. At machine level, check
   scheduler pause and concurrency slots using **Show omp-pilot Status in
   Output**. A stopped session with a runnable queue needs the scheduler to start
   it automatically; use **Start omp-pilot Server** if the scheduler is offline.
2. If a task is **interrupted**, inspect its changes and external effects
   first. **Run Now** retries the selected entry and enables later eligible
   work in the same queue; it is not a one-task run. **Start Queue** enables
   dispatch but does not clear an interruption. **Schedule Queue Start…** can
   clear every ordinary interrupted entry in that queue, not just the first.
   Review the count before confirming. Dismiss to keep the entries and time as
   they were. To remove just the time, choose **Cancel scheduled start**; this
   does not start the queue. If an effect is already accounted for, complete or
   skip the task instead of replaying it. **Retry Failed Tasks** applies to
   failed tasks, not interrupted ones.
3. If Output reports a storage, scheduler configuration or recovery marker
   error, leave dispatch paused. Preserve the state directory and the reported
   file, including `queue.json.running` if present. Resolve the specific disk
   space, permissions or corruption problem before restarting. Use a trusted
   backup or seek help for uncertain recovery state. Do not delete a marker
   merely to clear a warning; it may be the only evidence that a task ran.

### Login service stopped starting

Run Doctor to see whether the installed service points at this state root and
whether its executable and runtime files still exist. If VS Code's bundled
Node path disappeared after an update, run **Install omp-pilot Login Service**
again and confirm replacement. OMP Pilot prefers a discoverable system Node 22 or
newer for the scheduler; this avoids depending on a versioned VS Code path.
Check the service manager under the workspace account: `omp-pilot.service` is
its systemd user unit name, and `dev.omp.pilot-server` is its launchd label.
On Windows start on demand; there is no OMP Pilot login service to repair.

## Resolve permission and terminal handoff errors

If the mode is **pending** or in **error**, read the native-policy error in chat
or Output. Let current voice, background work and subagents settle, then retry
**Set Permission Mode…**. Update OMP if the error reports an incompatible
policy capability, and restart the affected process as needed. Do not edit
policy files to force readiness or open a terminal to bypass a failed change.
[Permission modes and the Plan gate](how-it-works.md#workspace-trust-and-permissions)
explain what OMP Pilot verifies before sending work.

If you intend to leave Plan, explicitly select a non-Plan mode. If the policy
is unknown, resume in Pilot and wait for acknowledgement before trying again.

- **No terminal opened:** if the background host did not exit, inspect the
  session in Pilot and use **Stop Session**. A surviving OMP child still owns
  the transcript even if the host has exited. On Windows, a `.cmd` launcher can
  leave children Pilot cannot identify. If exit cannot be verified, a workspace
  host reboot establishes that the old writers are gone. Pilot can recognize a
  reboot only when it has a verifiable boot or process identity; an older record
  may still refuse handoff. Use a directly executable OMP for new sessions to
  avoid this launcher uncertainty. There is no new terminal process to close.
- **A terminal opened:** exit OMP in that terminal. Closing the tab alone does
  not prove its writer has exited. For a known process, **Resume Session** is
  available after verified exit. If Pilot never identified the process, Resume
  cannot clear its reservation. Have the workspace host administrator verify
  that both writers have exited before treating the reservation as stale.

Do not clear a reservation while either writer may still be alive.

## Recover a diff or restore

If a snapshot is missing or corrupt, check whether it was removed by snapshot
cleanup. Keep the newer file or dirty editor buffer and inspect any partial
restore report before retrying. If you have a trusted backup, use it to recover
missing snapshot material. Rewinding a conversation does not undo arbitrary
shell commands, generated files, network requests or other external effects.

If a **recorded restore** is unavailable, check the eligibility rules and the
reported file or review conflict in [tasks and reviews](tasks-and-reviews.md).
Do not downgrade to an older OMP Pilot build to bypass a restore restriction. If a
worktree removal is blocked by an unverifiable process, confirm its exit at the
OS level before any manual cleanup, particularly on Windows.

## Diagnose editor tools, voice or missing output

- **Editor bridge unavailable or diagnostics absent.** Enable
  `ompPilot.vscodeTools` outside Plan mode, open the matching trusted workspace
  and an affected source file, and wait for its language server. Run **VS Code
  Bridge: Show Status** for the connected windows and local tool checks. Another
  project window cannot provide context for this session. The status report may
  include paths and source excerpts; inspect it before sharing.
- **No failed-terminal-command hint.** Verify VS Code shell integration in the
  terminal and its current directory. Hints also require `ompPilot.terminalHints`
  and a running session for the terminal folder. With hints off, **Fix Failed
  Command with omp** still works in the terminal that failed if its recorded
  session is live. Otherwise select the output you want to send and use **Send
  Terminal Selection to omp** to review it in a draft.
- **Voice does not start.** Resume the session, confirm a compatible OMP
  runtime with realtime voice support, and log in with OpenAI (ChatGPT). Check
  microphone and speaker availability on the machine running OMP. Remote audio
  is not forwarded from the desktop; headless hosts may have no audio device.
- **OMP reports `rpc_frame_error` or a lost event.** OMP could not deliver that
  event within the negotiated frame limit. OMP Pilot cannot reconstruct missing
  bytes. For a preview or summary, follow the supplied artifact link if there is
  one. On the same live host, reconnect can recover retained output; a restarted
  host can load only history OMP saved. Use the diagnostics below if a chat looks
  stuck or you need to distinguish an OMP transport failure from a UI issue.

## Collect diagnostics

Use **Copy Diagnostics** for a Markdown Doctor report. **Report Issue…** opens
that report locally for inspection; it does not submit anything. The export
shortens the home path and masks recognized secret patterns, not all sensitive
data. Before saving or posting any report, Output excerpt or status dump, remove
local and remote paths, identifying names, proprietary prompts or code, tool
output, tokens and credentials. Share only the relevant time range and include
what you were trying to do, the host platform, and the VS Code, OMP Pilot and OMP
versions.

Host and scheduler processes keep their latest 200 diagnostic entries in memory
for later connections; that buffer is lost when the process exits. Doctor can
show a saved exit reason, but there are no OMP Pilot host or scheduler disk-log
tails. VS Code may persist its native Output, and a service manager may collect
scheduler stderr.

### Choose the lowest useful log level

- **Info** for a chat stuck on **Working** or missing task events: copy the
  affected session's `[lifecycle]` lines from just before the problem. They
  summarize status, activity and event counts without transcript contents.
  `post=accepted` means VS Code accepted delivery; `applied batch=N` means
  chat drained that batch.
- **Debug** to see why a batch was coalesced or skipped: include the related
  `[event-drop]` and batch membership lines. For typing lag or a growing chat
  backlog, capture `[scale]` samples before, during and after the slowdown;
  these report collection sizes, queue depths and timings without event payloads.
- **Trace** only for raw OMP traffic. Use **Developer: Set Log Level…** or the
  Output channel's **Set Log Level** action to select **Trace** for **OMP Pilot**.
  The channel's effective level (including inherited Trace) controls capture.
  Set it before launching a session if you need startup traffic; those frames
  arrive after the first snapshot. Otherwise capture is live for sessions
  attached to the window, even with chats closed, and does not backfill gaps.

Trace logs logical frames as `[sessionId] recv <JSON>` or `[sessionId] send
<JSON>`, including internal OMP traffic. Send trace covers calls written to OMP,
not rejected calls or OMP Pilot's own IPC. Outgoing `extension_ui_response` entries
omit submitted values, but other frames are unredacted and may contain prompts,
source or secrets. Leave **Trace** when finished; changing log level does not
erase existing output. Avoid sharing the full channel.
