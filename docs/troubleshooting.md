# Troubleshooting OMP Pilot

Start with **OMP Pilot: Run Doctor** in the affected window. It checks the
workspace host's OMP executable, state-directory access, session status,
scheduler and login service. **OMP Pilot: Show Output** opens the shared
**OMP Pilot** log channel. At **Info** or more verbose, **Show omp-pilot Status
in Output** prints scheduler and machine status (or a read error) without
starting the scheduler. At **Warning**, **Error** or **Off**, use Doctor's
**Scheduler** row instead; Output may open without a fresh result.
Use the window that owns the workspace: a local window does not diagnose its
Remote-SSH counterpart.

## Start OMP Pilot and OMP

- **OMP Pilot is unavailable in Restricted Mode or a virtual workspace.** Use a
  real filesystem workspace, local or on the remote host. Trust only a workspace
  whose code and configuration you intend to let OMP use. Reload the window if
  needed to activate OMP Pilot. See [getting started](getting-started.md) for local
  VSIX and remote installation.
- **OMP is missing or Doctor cannot run it.** If OMP is not installed on the
  workspace host, use **Install omp…** in that window. If it is installed but
  Pilot cannot find it, select the existing binary with **Set omp Executable
  Path…** or set `ompPilot.path` in local User or Remote settings. If Doctor
  resolves a binary but cannot run it, use its error to diagnose the executable
  or its runtime. Run Doctor again after making a change. A failed `omp --version`
  in an integrated terminal alone does not distinguish these cases.
- **A model is unavailable or authentication fails.** Check the provider,
  model and OMP profile used by the affected chat. Use `/login` in that running
  chat if its permission mode allows it. Otherwise authenticate in native OMP
  on the workspace host. **Log In to a Model Provider** opens a terminal in
  its default profile; for a named-profile chat, explicitly select that profile
  with `--profile` in native OMP for login and model checks. Palette setup and
  model browsing also use the window's defaults, not the chat's profile.
  Confirm that the intended model works in the affected chat. A successful
  login in another profile is not enough, and a local login does not configure
  a remote host. See [provider setup](getting-started.md#connect-omp-and-a-provider).
- **The OMP startup or RPC deadline expires.** Check the affected chat for a
  pending startup dialog, and read **OMP Pilot** Output and Doctor's exit
  reason. Try native OMP on that host in the same folder and profile. For a
  genuinely slow startup or host-owned RPC, set the bounded [host timeout
  overrides](reference.md#host-environment-variables) in the environment of the
  launcher before starting a fresh host. A VS Code launch inherits the
  extension host's environment; an automatic queue launch inherits the
  scheduler's. Installing the login service again does not copy VS Code's
  timeout overrides. Longer host deadlines do not fix protocol or policy
  incompatibility or extend the VS Code client's wait for acknowledgement.

  The composer replaces **Sending…** with an error or warning when submission
  fails or cannot be confirmed. If it explicitly says nothing was admitted,
  fix the cause before retrying. A timeout or lost connection while waiting for
  acknowledgement does not cancel the request. The outcome may be unknown, and
  Pilot does not replay it. Check **Tasks** for background work, even if the draft
  remains. For a prompt, check the chat, its message queue and any changes or
  external effects before resending.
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

An **Incompatible Pilot session host** error is a private IPC mismatch. **Upgrade
All Session Hosts** leaves a host running if it cannot verify that the host is
idle. For an older host, use **Upgrade Session Host** to confirm an individual
restart. **Restart Now** can interrupt a turn or pending question; check what
completed before continuing it. For stopped sessions, **Resume Session** starts
the current host version. For a scheduler mismatch use **Restart omp-pilot
Server** instead. Do not delete state or weaken compatibility checks.
An open Doctor report refreshes in the background after the initial bulk pass
without taking focus from chat. Choose **Re-run** after an individual upgrade
or after a deferred restart finishes, whether it was queued with **Upgrade
When Idle** or **Upgrade All Session Hosts**. **Upgrade idle sessions** only
upgrades idle hosts; it does not schedule busy hosts for later.

If a session does not reappear, confirm that you are in the intended
local/remote window and using the same `OMP_PILOT_HOME`. Check whether the list
is limited to the current workspace and use **Show All Sessions** if needed.
In a folderless window, all-session scope removes the workspace filter, not
each view's eligibility rules. For example, a stopped, unarchived session with
an empty queue can appear in **Sessions** but not in **Tasks** or the running
session count. Run Doctor to distinguish a stopped host from one with a socket
problem. **Open Session…** attaches to a running session or opens a stopped
session read-only. Neither opening nor resuming a session replays its last prompt.

If a transcript jump or page reports that history is unavailable while chat
is disconnected, you can still read the rows already loaded. If the same host
is still running, wait for it to reconnect and retry. An unavailable page does
not mean the conversation is empty or that the retained history was deleted.

If the **resume transcript is missing or corrupt**, restore the actual OMP
transcript from a trusted backup. Preserve the failed record for diagnosis;
OMP Pilot does not open a replacement conversation. To open another intact
transcript, use **Resume omp Transcript in Background…** and select the folder
recorded in the transcript. In a running chat, **Switch to earlier transcript…**
uses that chat's folder. Both pickers use the current profile and session
directories, including overrides in `ompPilot.extraArgs`. For a transcript
stored elsewhere, select its original profile with `--profile` or point
`--session-dir` at its original directory on the workspace host.

Both pickers offer only the newest 200 eligible transcripts before filtering
the list as you type. If the limit hides an older conversation, use
[**Search Session History…**](sessions-and-chat.md#read-evidence-and-recover-history)
to search for distinctive saved user or assistant text. For an unimported
transcript with a recorded folder, choose **Resume in Background** from the
search result. Background import creates a separate Pilot record; it does not
change the current chat. Exit any other writer before opening the transcript.

## Recover a queue

1. Use **Open Sessions Board** to check queue summaries. Opening a card opens
   chat, not the queue. For recovery, switch to **Tasks** in the OMP Pilot
   sidebar, expand the session, and find the affected task. Check the queue's
   pause state and scheduled time, any waiting approval or question, and
   whether the session's permission policy is ready. Check scheduler pause
   and concurrency slots in Doctor's **Scheduler** row or with **Show
   omp-pilot Status in Output** at **Info** or more verbose. Neither starts the
   scheduler. If you want a stopped session's runnable queue to launch
   automatically and the scheduler is offline, use **Start omp-pilot Server**.
2. If a task is **interrupted**, inspect its changes and external effects
   first. **Run Now** retries the selected entry and enables later eligible
   work in the same queue; other interrupted tasks stay blocked.
   **Start Queue** enables dispatch but does not clear an interruption.
   **Schedule Queue Start…** can clear every ordinary interrupted entry in
   that queue, not just the first.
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

If the session is archived, its stopped host will not launch automatically.
Unarchive it only after checking what is ready to run. Archiving a running
session does not pause its queue. See [queue dispatch and Board status](tasks-and-reviews.md#control-dispatch-and-inspect-the-board).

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

Even with an acknowledged **Plan** footer, the host denies some visible
actions, including **Prewalk**, **Advisor**, **Skillful**, chat `/login` and
sharing commands, queued-message removal, and voice startup. If a removal is
denied or unconfirmed, the message may still be delivered. Stopping existing
voice and sending ordinary text with a usable model are allowed in Plan.
Palette login uses a separate native terminal flow; palette **Share Session…**
asks for separate confirmation before publishing. Neither makes the equivalent
chat command available in Plan.

If you intend to leave Plan, explicitly select a non-Plan mode. If the policy
is unknown, resume in Pilot and wait for acknowledgement before trying again.

Terminal handoff continues saved history, not an in-flight turn or unanswered
chat request. Back out of the confirmation to keep the request in Pilot. If
you confirm, the active turn is interrupted. Exit any other writer and do not
import the same transcript into another record during handoff; the reservation
protects only this Pilot record.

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

- **Editor bridge unavailable or diagnostics absent.** Open the matching trusted
  workspace and source file. Enable `ompPilot.vscodeTools` in that window and
  use a mode that permits editor tools. **VS Code Bridge: Show Status** checks
  the local window and may include paths or source excerpts; inspect it before
  sharing. A passing local check does not register tools in a running OMP
  process. Each window controls its own bridge listener, but windows sharing a
  Pilot state root update one launch switch. Turning off one listener does not
  unregister tools from the live session, which can still use another enabled
  matching window. If the session started without editor tools, re-enable the
  bridge and stop and resume the session, or start a new one. If the tools are
  already registered and only diagnostics are missing, wait for the source
  file's language server instead of restarting the session.
- **No failed-terminal-command hint.** Verify VS Code shell integration in the
  terminal and its current directory. Hints also require `ompPilot.terminalHints`
  and a running session for the terminal folder. With hints off, **Fix Failed
  Command with omp** still works in the terminal that failed if its recorded
  session is live. Otherwise select the output you want to send and use **Send
  Terminal Selection to omp** to review it in a draft.
- **Voice does not start.** Resume the session and read the reported error. A
  Plan refusal is not an audio or login failure: use text chat or deliberately
  switch to a mode that permits voice and wait for acknowledgement. For an
  unsupported voice command, use **Update omp**. For an authentication error
  with the default realtime service, check the session profile’s OpenAI
  (ChatGPT) login. For a custom `live.endpoint`, check the endpoint and its
  `live.apiKey` if configured. For an audio device error, check the microphone
  and speakers on the machine running OMP. Remote audio is not forwarded from
  the desktop; headless hosts may have no audio device.
  See [voice controls](sessions-and-chat.md#attach-files-or-use-voice).
- **OMP reports `rpc_frame_error` or an explicit lost event.** This transport
  failure stops the original host. Check Doctor's exit reason and inspect any
  changes or external effects before using **Resume Session**. The new host
  loads OMP's saved history; it cannot reconstruct missing bytes or unsaved
  previews. Follow any available artifact link for output saved separately.
- **Chat disconnected without a fatal host error.** If Doctor shows the same
  host is still running, wait for the window to reconnect. Use **Open
  Session…** if the chat is closed, then inspect retained output and the
  message queue before resending.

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
  For startup traffic, turn on Trace before you launch or resume from the
  same window that will collect it, and keep it enabled through the first
  connection. Buffered frames arrive after the first snapshot. A scheduler
  launch or a launch from another window does not backfill startup traffic
  when you attach later. Once attached, live Trace works after either kind of
  launch, even with chats closed.

Trace logs logical frames as `[sessionId] recv <JSON>` or `[sessionId] send
<JSON>`, including internal OMP traffic. Send trace covers calls written to OMP,
not rejected calls or OMP Pilot's own IPC. Outgoing `extension_ui_response` entries
omit submitted values, but other frames are unredacted and may contain prompts,
source or secrets. Leave **Trace** when finished; changing log level does not
erase existing output. Avoid sharing the full channel.
