# OMP Pilot reference

Use **OMP Pilot: Command Center** (`ompPilot.commandCenter`) to browse grouped
commands. In the Command Palette, search for `OMP Pilot:` followed by the
label. A command's ID is useful for VS Code keybindings. Some commands are
available only on a session, task, file, selection, terminal, or Git context
menu; those commands may need a target and are not all listed in the palette.

## Session commands

<!-- markdownlint-disable MD013 -->

|Action|Command label|ID|
|---|---|---|
|Create|**New Session**|`ompPilot.newSession`|
|Choose launch settings|**New Session with Options…**|`ompPilot.newSessionWithOptions`|
|Find an existing session|**Open Session…**|`ompPilot.openSession`|
|Focus chat|**Focus Chat**|`ompPilot.focus`|
|Change chat placement|**Open in Side Bar** / **Open in Editor Tab**|`ompPilot.openInSidebar` / `ompPilot.openInEditor`|
|Manage the background process|**Stop Session** / **Resume Session**|`ompPilot.stopSession` / `ompPilot.resumeSession`|
|Remove a stopped session's OMP Pilot state|**Remove Session**|`ompPilot.deleteSession`|
|Remove the stopped sessions listed under a project row|**Remove All Stopped Sessions**|`ompPilot.removeAllStoppedSessions`|
|Change session settings or permission mode|**Session Settings…** / **Set Permission Mode…**|`ompPilot.sessionSettings` / `ompPilot.setPermissionMode`|
|Set per-user launch defaults|**Set Default Model for New Sessions…** / **Set Default Permission Mode for New Sessions…**|`ompPilot.setDefaultModel` / `ompPilot.setDefaultMode`|
|Organize the Sessions view|**Group Sessions By…** / **Sort Sessions By…** / **Filter Sessions…** / **New Group…**|`ompPilot.toggleGrouping` / `ompPilot.organize.sortBy` / `ompPilot.organize.filter` / `ompPilot.organize.newGroup`|
|Change the list scope|**Show All Sessions** / **Show This Workspace's Sessions**|`ompPilot.sessions.showAll` / `ompPilot.sessions.showWorkspace`|
|Search or reuse a saved OMP transcript|**Search Session History…** / **Resume omp Transcript in Background…**|`ompPilot.searchHistory` / `ompPilot.resumeFromHistory`|
|Inspect transcript-derived usage|**Usage Dashboard** / **Show Today's Spend**|`ompPilot.dashboard` / `ompPilot.todayCost`|
|Publish with OMP's sharing configuration|**Share Session…**|`ompPilot.share`|
|Move a session to OMP's native terminal UI|**Continue Session in omp's Terminal UI** (chat: `/tui`)|`ompPilot.continueInTerminal`|

The **Usage Dashboard** shows daily cost, tokens and model calls. Expand the
daily breakdown to read those values without hovering over the chart. If some
transcripts are unreadable, the dashboard marks the totals as partial. If it
finds known transcripts but cannot read any, it reports usage as unavailable
rather than zero. A session that has never recorded a call still shows no usage.
**Include terminal sessions** changes the workspace setting when one is set;
otherwise it changes the user setting.

See [sessions and chat](sessions-and-chat.md) for the chat controls and
[how OMP Pilot works](how-it-works.md) for process ownership and permissions.

## Tasks, worktrees and reviews

|Action|Command label|ID|
|---|---|---|
|Add queued work|**Add Task…** / **Add Subtask…**|`ompPilot.tasks.add` / `ompPilot.tasks.addSubtask`|
|Set per-task launch options|**Task Options…**|`ompPilot.tasks.editOptions`|
|Start or requeue a task|**Run Now** / **Mark Pending (re-run)**|`ompPilot.tasks.runNow` / `ompPilot.tasks.markPending`|
|Manage the session queue|**Start Queue** / **Pause Queue** / **Schedule Queue Start…** / **Retry Failed Tasks**|`ompPilot.tasks.start` / `ompPilot.tasks.pause` / `ompPilot.tasks.schedule` / `ompPilot.tasks.retryFailed`|
|Clear done and skipped tasks in all stopped sessions in scope and confirm removal of fully finished sessions|**Clear Finished Tasks**|`ompPilot.tasks.clearDone`|
|Inspect sessions and queue capacity|**Open Sessions Board** / **Set Max Concurrent Queued Tasks…** / **Pause / Resume Queued Tasks**|`ompPilot.board` / `ompPilot.scheduler.setConcurrency` / `ompPilot.scheduler.togglePause`|
|Start in a separate checkout|**New Session in Git Worktree…** / **Best-of-N: Same Task in Parallel Worktrees…**|`ompPilot.newWorktreeSession` / `ompPilot.bestOfN`|
|Manage a session worktree|**Compare Worktree Branch with Base** / **Merge Worktree Branch into Main Checkout…** / **Remove Worktree and Session…**|`ompPilot.worktree.diff` / `ompPilot.worktree.merge` / `ompPilot.worktree.remove`|
|Review changes|**Review Changes** / **Show Changed Files…** / **Review Recorded Changes…**|`ompPilot.reviewChanges` / `ompPilot.showChanges` / `ompPilot.reviewRecordedChanges`|
|Manage restore material|**Disable Recorded Restore for Session…** / **Clean Up File Snapshots…**|`ompPilot.disableRecordedRestore` / `ompPilot.cleanUpSnapshots`|

See [tasks and reviews](tasks-and-reviews.md) for queue operation, worktree
ownership and the difference between ordinary and recorded reviews.

## Editor, terminal and Git context

|Where|Command label|ID|
|---|---|---|
|File in Explorer or editor without a selection|**Add to OMP Pilot Chat**|`ompPilot.addToChat`|
|Editor selection|**Send Selection to omp** / **Explain Selection with omp** / **Ask omp about Selection…**|`ompPilot.sendSelection` / `ompPilot.explainSelection` / `ompPilot.askAboutSelection`|
|Writable file editor|**Edit with omp…**|`ompPilot.editWithOmp`|
|Terminal with a selection|**Send Terminal Selection to omp**|`ompPilot.sendTerminalSelection`|
|Terminal with a captured failure and its original live session|**Fix Failed Command with omp** (direct send; use **Send Terminal Selection to omp** for a draft)|`ompPilot.fixLastFailedCommand`|
|Editor or workspace diagnostics|**Fix Problems at Cursor with omp** / **Fix File Problems with OMP Pilot** / **Fix Workspace Errors with omp**|`ompPilot.fixDiagnostics` / `ompPilot.fixFileProblems` / `ompPilot.fixWorkspaceProblems`|
|Git Source Control actions|**Commit with omp** / **Review Uncommitted Changes with omp** / **Write PR Description with omp** / **Open omp Git UI**|`ompPilot.scm.commit` / `ompPilot.scm.review` / `ompPilot.scm.pr` / `ompPilot.gitUi`|

## OMP configuration and OMP Pilot maintenance

|Action|Command label|ID|
|---|---|---|
|Install or locate the native executable|**Install omp…** / **Set omp Executable Path…**|`ompPilot.installOmp` / `ompPilot.setOmpPath`|
|Configure native OMP|**Log In to a Model Provider** / **Run omp Setup** / **Open omp Config File**|`ompPilot.login` / `ompPilot.setup` / `ompPilot.openConfig`|
|Inspect or manage OMP capabilities|**Browse Models…** / **Manage Plugins…** / **Manage Skills…**|`ompPilot.models` / `ompPilot.plugins` / `ompPilot.skills`|
|Gather diagnostics|**Run Doctor** / **Copy Diagnostics** / **Report Issue…** / **Show Output**|`ompPilot.doctor` / `ompPilot.copyDiagnostics` / `ompPilot.reportIssue` / `ompPilot.showOutput`|
|Inspect editor-tool access|**VS Code Bridge: Show Status**|`ompPilot.bridgeStatus`|
|Update the native executable|**Update omp**|`ompPilot.update`|
|Move to the current detached host build|**Upgrade Session Host** / **Upgrade All Session Hosts**|`ompPilot.upgradeSession` / `ompPilot.upgradeAllSessions`|
|Manage the scheduler process|**Start omp-pilot Server** / **Restart omp-pilot Server** / **Show omp-pilot Status in Output**|`ompPilot.server.start` / `ompPilot.server.restart` / `ompPilot.server.statusInTerminal`|
|Install the opt-in per-user scheduler service|**Install omp-pilot Login Service**|`ompPilot.server.install`|

<!-- markdownlint-enable MD013 -->

## Keyboard shortcuts

|Command|Windows/Linux|macOS|Context|
|---|---|---|---|
|**Focus Chat**|`Ctrl+Alt+O`|`Cmd+Option+O`|Any focus.|
|**Command Center**|`Ctrl+Alt+P`|`Cmd+Option+P`|Any focus.|
|**Send Selection to omp**|`Ctrl+Alt+K`|`Cmd+Option+K`|Editor text focus.|
|**Edit with omp…**|`Ctrl+Alt+E`|`Cmd+Option+E`|Writable file editor with text focus.|

**OMP Pilot: Keyboard Shortcuts** opens the VS Code keybindings editor filtered
for OMP Pilot. In chat, `Ctrl+F` (`Cmd+F` on macOS) searches the conversation and
`Alt+T` (`Option+T`) toggles all tool cards. In the composer, `Shift+Tab` cycles
permission modes when completion is closed and a running session has an active
mode. Check the selected mode before sending work.

Tab to the **Conversation** region, then press `Home` to jump to the oldest
retained evidence and pause Follow output. Press `End` to jump to the latest
output without changing Follow. These are transcript shortcuts, not global
keybindings. See [reading and searching history](sessions-and-chat.md#read-evidence-and-recover-history).

## VS Code settings

Search for `ompPilot` in VS Code Settings. **Window** settings can be set at user
or workspace scope. **Machine** settings belong in User Settings for a local
window or Remote Settings for a remote host, not in workspace settings.

### Executable and background scheduler

<!-- markdownlint-disable MD013 -->

|Setting|Default|Scope|Effect|
|---|---|---|---|
|`ompPilot.path`|`""`|Machine|OMP executable on the workspace host: absolute path, `~/…` or command name. Empty searches PATH and common install locations.|
|`ompPilot.extraArgs`|`[]`|Machine|Extra OMP CLI arguments for new sessions.|
|`ompPilot.server.autoStart`|`true`|Window|Start the private queue scheduler when VS Code opens. Independent of service installation.|
|`ompPilot.server.installService`|`false`|Machine|Request the confirmed Linux/macOS login-service install; turning this off removes the matching service. Opening VS Code does not install it.|

### Session views, usage and reviews

|Setting|Default|Scope|Effect|
|---|---|---|---|
|`ompPilot.chatLocation`|`"editor"`|Window|Open clicked sessions in the `editor` or `sidebar`.|
|`ompPilot.panelLocation`|`"beside"`|Window|Open editor chat `beside` or in the `active` editor column.|
|`ompPilot.sessionScope`|`"workspace"`|Window|Use `workspace` or `all` as the workspace filter for Sessions, Tasks, the Sessions Board and status counts. A folderless window uses `all`.|
|`ompPilot.groupBy`|`"project"`|Window|Group by `project`, `group`, `status` or `none`.|
|`ompPilot.sortBy`|`"auto"`|Window|Sort by `auto`, `manual`, `activity`, `priority`, `name`, `created` or `cost`.|
|`ompPilot.showTodayCost`|`true`|Window|Show today's transcript-derived spend in the status bar on days with model calls.|
|`ompPilot.dashboard.includeTerminalSessions`|`false`|Window|Include non-Pilot OMP transcripts in the dashboard and today's spend.|
|`ompPilot.snapshotRetentionDays`|`14`|Window|Default cleanup cutoff in days since a stopped session's last saved update. Minimum `0`; no automatic deletion.|
|`ompPilot.showChangeDecorations`|`true`|Window|Show changed-file Explorer decorations, changed-line markers and review CodeLens actions.|

Session scope does not change what each view includes. In a folderless window,
an unarchived stopped session with an empty queue appears in unfiltered
**Sessions**, not in **Tasks** or the status bar's running count. Use the
**Sessions Board** to check status and **Tasks** for queue actions.

**Clean Up File Snapshots…** lets you change the cutoff before previewing
deletion. For example, viewing a stopped session whose last saved update was
20 days ago does not make its snapshots ineligible at a 14-day cutoff.

### Sending, notifications and editor access

|Setting|Default|Scope|Effect|
|---|---|---|---|
|`ompPilot.sendWhileBusy`|`"steer"`|Window|Initial Send/Enter delivery during work: `steer` or `followUp`. The session's busy-delivery choice overrides it.|
|`ompPilot.attachDirtyBuffers`|`true`|Window|Attach bounded unsaved text and notebook context from the session folder without saving source files.|
|`ompPilot.notifications`|`true`|Window|Notify when a session finishes unless its chat is visible in an editor tab or side bar in the focused window. Does not turn native approval or question dialogs off.|
|`ompPilot.notifyAllSessions`|`false`|Window|Notify for sessions outside the window's workspace as well.|
|`ompPilot.terminalHints`|`true`|Window|Show a 15-second hint for a captured terminal failure. The hint sends that capture to its original live session, not the most recently active chat. Both hint and fix action require VS Code shell integration.|
|`ompPilot.chat.snippets`|`[]`|Window|Add configured snippets to `/p:<name>` composer completion. A session-folder snippet with the same normalized name takes precedence.|
|`ompPilot.voice.name`|`""`|Window|Override OMP's realtime voice; empty uses OMP's `live.voice`.|
|`ompPilot.vscodeTools`|`true`|Window|Control this window's private editor bridge and update the launch switch shared by windows using the same Pilot state root.|

### Chat output and evidence

|Setting|Default|Scope|Effect|
|---|---|---|---|
|`ompPilot.chat.toolCardsCollapsed`|`true`|Window|Start tool cards collapsed, except edits and questions.|
|`ompPilot.chat.evidence`|`{}`|Window|Opt in to complete arguments and raw result evidence by effective tool name. Configure read cards separately.|
|`ompPilot.chat.read.showOriginalOutput`|`false`|Window|Show the **Original tool output** disclosure on read cards.|
|`ompPilot.chat.read.showCompleteArguments`|`false`|Window|Show the **Complete arguments** disclosure on read cards.|
|`ompPilot.chat.read.showRawResultEvidence`|`false`|Window|Show the **Raw result evidence** disclosure on read cards.|

<!-- markdownlint-enable MD013 -->

For example, this `settings.json` enables complete task arguments and raw wait
evidence independently. These options do not hide normal output or diagnostics.

```json
{
  "ompPilot.chat.evidence": {
    "task": { "showCompleteArguments": true },
    "wait": { "showRawResultEvidence": true }
  },
  "ompPilot.chat.snippets": [
    { "name": "review", "prompt": "Review {{file}}: {{selection}}" }
  ]
}
```

Snippet objects require `name` and `prompt` strings and accept an optional
`description` string. The composer also offers Markdown snippets from the
session folder's `.omp/prompts/`, with optional `description` front matter.
Names are lowercased and runs of internal spaces become hyphens. For example,
`.omp/prompts/Review PR.md` and a configured `review-pr` produce one
`/p:review-pr` completion that uses the file's body.

`{{selection}}` and `{{file}}` use the active text editor when available. With
chat focused, they can use the last focused editor if it is still open, or a
visible editor, even outside the session folder. Choose a snippet from
completion to inspect the expanded text in the draft before sending. Submitting
a typed `/p:<name>` directly expands and sends it without a draft preview.

Voice names are `arbor`, `breeze`, `cove`, `ember`, `juniper`, `maple`, `sol`,
`spruce` and `vale`, or empty for OMP's default. Availability depends on OMP
and the provider; supported names are not a guarantee of audio on the host.

Turning off `ompPilot.vscodeTools` stops this window from serving bridge
requests. A running session with editor tools already registered may still use
another enabled, matching window. The shared launch switch determines whether
new OMP processes load the bridge; even a launch from an enabled window can
omit it if another window turned the switch off. Turning it on or passing the
local bridge self-test does not add tools to an existing OMP process. If the
session launched without the bridge, re-enable it and stop and resume the
session, or start a new one. If the tools are registered but diagnostics are
missing, check the matching VS Code window instead. See
[editor-tool troubleshooting](troubleshooting.md#diagnose-editor-tools-voice-or-missing-output).

Remove the obsolete `ompPilot.saveBeforePrompt` key; it has no compatibility
alias. With `ompPilot.attachDirtyBuffers` on, OMP Pilot may send labeled unsaved
contents as context instead of saving them.

## Defaults outside VS Code settings

- **New Session** uses `ompPilot.extraArgs` unless **Session Settings…** has a
  saved project preset. A preset supplies the project's managed launch flags
  and capability toggles; unrelated extra arguments still apply.
- **New Session with Options…** uses the wizard's selections and its editable
  **Extra omp arguments** field, prefilled from `ompPilot.extraArgs`. It does
  not use the project preset, even when every wizard choice is left at its
  default. Approval flags in the extra arguments can override the mode picker.
- For either launch path, a model or permission mode not set by the resulting
  launch arguments falls back to **Set Default Model for New Sessions…** or
  **Set Default Permission Mode for New Sessions…**, respectively. These
  per-user defaults and project presets are stored in Pilot state on the
  workspace host, not in VS Code settings or OMP's global configuration. If
  no Pilot default applies, OMP uses its own model and `tools.approvalMode`
  settings. In **Ask**, OMP asks before edits and commands by default, subject
  to native per-tool policy.
- Scheduler capacity and pause are shared across queues using the same state root,
  not contributed VS Code settings. **Set Max Concurrent Queued Tasks…** accepts
  `0` (the default, unlimited) or a limit from `1` to `64`. **Pause / Resume Queued
  Tasks** affects new queue dispatch, not work already running.

For example, with project **Plan**, OMP configured for **Ask**, and no extra
arguments or per-user overrides, **New Session** starts in Plan but an
all-default wizard starts in Ask. For a read-only investigation, wait until the
live chat footer acknowledges **Plan** before sending. See the
[read-only walkthrough](sessions-and-chat.md#try-a-read-only-investigation).

## Host environment variables

Set these on the workspace host before starting the process that needs them.
Changing a variable does not reconfigure a running process.

|Variable|Default|Effect|
|---|---|---|
|`OMP_PILOT_HOME`|`~/.omp/pilot`|Pilot state directory on the workspace host.|
|`OMP_PILOT_STARTUP_TIMEOUT_MS`|`60000` ms|OMP startup execution deadline.|
|`OMP_PILOT_RPC_TIMEOUT_MS`|`30000` ms|Session host's RPC request deadline.|

Use the same absolute `OMP_PILOT_HOME` path for the editor, host and scheduler.
Relative overrides are rejected. Changing the path does not migrate sessions
or move OMP's own data.

The timeout overrides accept positive integers up to `300000`. Waiting for a
human startup dialog pauses the corresponding startup budgets. Try overrides
only for genuinely slow execution after checking
[startup troubleshooting](troubleshooting.md#start-omp-pilot-and-omp).

A session host inherits the timeout overrides from its launcher. Set them in
the VS Code extension host's environment for launches from VS Code, or in the
scheduler's environment for automatic dispatch. A scheduler running as a
login service does not inherit timeout overrides set only in VS Code, even if
you reinstall the service from VS Code.

These overrides do not extend VS Code's separate acknowledgement deadline. An
explicit rejection means Pilot did not admit the request. A timeout or lost
acknowledgement leaves admission unknown: the client can stop waiting without
cancelling the request. Before resending, check **Tasks** for a queued
task, or check chat, its message queue and any side effects for a prompt. A
reported lost-frame error stops the original host. Check the exit reason and
recover from saved history; missing live output cannot be reconstructed. If
only the client disconnected, it may be able to reattach. See
[missing-output troubleshooting](troubleshooting.md#diagnose-editor-tools-voice-or-missing-output).
