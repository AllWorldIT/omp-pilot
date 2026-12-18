# How OMP Pilot works

OMP Pilot connects VS Code to a separately installed [Oh-My-Pi (OMP)](https://omp.sh)
process. The workspace machine runs the extension, the session hosts, the
scheduler and OMP. With Remote-SSH that means the remote machine, not the
computer displaying VS Code. The [getting started guide](getting-started.md)
covers installation on the right host.

## What keeps running

The extension provides the editor and Side Bar chats, task and session views,
and editor integration. Each running session has a detached OMP Pilot host that owns
one `omp --mode rpc-ui` process. The host keeps the live session state and
pending approval or question requests, whether or not a chat is open. When a
window reconnects to the same host, it can receive that state without replaying
the prompt. Closing a chat is not approval; the host accepts the first valid
answer to each pending request.

The per-user scheduler can start stopped sessions that have runnable queues and
can stop the sessions it launched once their work is done. The scheduler and
session hosts use private local interprocess communication; OMP Pilot exposes no
HTTP or phone service. Stopping a standalone scheduler does not itself stop
its session hosts. Hosts and the login service use content-addressed runtime
bundles outside the extension directory, so installing a new VSIX or reopening
a chat does not replace running code. To move an existing session to a new host
build, see [host upgrades](troubleshooting.md#upgrade-or-reconnect-a-session).

**Archive** keeps a stopped session out of automatic scheduling even when its
queue is due. It does not stop a live host, pause its queue, or clear a
scheduled start. Find the record with **Show Archived Sessions**. Resume it
manually, or choose **Unarchive** to make it eligible for automatic launch
again.

Closing VS Code or losing the SSH connection does not itself stop detached work.
It cannot run while the machine is asleep or off, and a reboot ends the running
processes. [Saved state](#where-data-lives) survives a reboot, not the live turn.
After a host restart OMP Pilot recovers the conversation from OMP's saved history;
transient previews, warnings and OMP Pilot-only chat rows that OMP did not save may
be gone. OMP Pilot no longer writes or replays a second conversation output journal.
A missing or invalid resume transcript stops startup with an error instead of
opening a new conversation. Review the effects of an interrupted turn before
explicitly continuing it.

Chat requests bounded transcript pages from the live host or reads available
recordings for a stopped session. Scrolling, endpoint jumps and Find can load
more retained evidence; none of those actions sends a prompt to OMP or the
model provider. See [reading and searching history](sessions-and-chat.md#read-evidence-and-recover-history).

**Continue Session in omp's Terminal UI** (or `/tui`) reserves only this Pilot
record. It needs a usable transcript and a known non-Plan policy: stopping a
session does not disable a Plan gate inherited from OMP settings. Pilot waits
for any background writer to exit before opening saved history in the
terminal. It does not carry over an in-flight turn or unanswered request.

The reservation blocks resuming this record, not another record importing
the same transcript. Close other writers before handoff and do not import the
transcript separately while the terminal is using it; separate writers can
produce divergent histories. Quit OMP in the terminal when you are done.
Pilot normally resumes the background session once it verifies that the
terminal's OMP process exited. Closing the terminal tab alone is not proof
of exit. See [handoff troubleshooting](troubleshooting.md#resolve-permission-and-terminal-handoff-errors)
if Pilot cannot verify that either writer has exited.

### Scheduler startup and reboot recovery

With `ompPilot.server.autoStart` enabled (the default), VS Code starts the
scheduler. This does not install a service. To keep scheduling after a reboot
without reopening VS Code, explicitly install the per-user login service on the
workspace host. Linux uses a systemd user unit and macOS uses a launchd agent.
The service starts at user login, not before it, and restarts the scheduler if
it crashes. Windows starts the scheduler on demand; OMP Pilot does not provide a
Windows login service.

Use **Install omp-pilot Login Service** or change `ompPilot.server.installService`
to `true`. Installation or replacement requires an explicit **Install**
confirmation. Dismissing the prompt or choosing **Cancel** does not install or
replace a service or revert the current setting. A `true` value alone is not
proof a service is installed; activation never installs it automatically.
Turning the setting off removes the installed service matching this state root.
Without the service, reopen VS Code with auto-start enabled or run **Start
omp-pilot Server** to resume scheduling.

On Linux, stopping or removing the login service can interrupt session hosts
and OMP processes it launched: detaching does not take them out of the systemd
unit. Check **Tasks** and let active work finish before changing the service.
If more work is due, [pause the affected queues](tasks-and-reviews.md#control-dispatch-and-inspect-the-board)
first so it does not start while you wait.

Before changing a session or model for a queued task or sending its prompt,
OMP Pilot persists the task's running state. A separate running marker protects
against uncertainty if recording the outcome fails. Queue saves use atomic
replacement after flushing the file; POSIX also flushes the directory. Windows
cannot flush the directory this way, so rename durability after sudden power
loss is not guaranteed. Storage, scheduler configuration or slot acquisition
errors stop dispatch rather than bypassing those protections.

An interrupted task blocks later pending work at the front of the queue until
you resolve or explicitly requeue it. Turning on auto-run does not authorize
replay. Inspect the workspace and any external effects before trying again:
OMP Pilot cannot guarantee exactly-once effects on files, services or other systems.
For recovery steps, see [queue troubleshooting](troubleshooting.md#recover-a-queue).

## Workspace trust and permissions

OMP Pilot is unavailable in Restricted Mode and in virtual workspaces. OMP can run
commands, edit files and load project configuration and extensions with your
workspace account's access. Trust only workspaces whose code and configuration
you intend to let OMP use. The executable and machine-wide extra arguments come
from user or remote-machine settings, not the repository. VS Code trust gates
extension use; closing the editor or changing its trust is not a way to stop an
already detached process. Use **Stop Session** to stop it. Pause its queue first
if you do not want the scheduler to launch it again for runnable work.

Select the primary session's mode with **Set Permission Mode…**. OMP Pilot maps
the selected mode onto OMP's native approval policy:

|Mode|Native mode|What to expect|
|---|---|---|
|**Ask**|`always-ask`|In this mode, prompt for edits and commands unless native per-tool rules already allow or deny the action.|
|**Ask and remember**|`always-ask-cached`|OMP can remember file and folder approvals.|
|**Edits**|`write`|Allow workspace edits; ask before commands.|
|**Plan**|`always-ask` plus the OMP Pilot gate|Allow only approved read and search variants.|
|**Auto**|`yolo`|Auto-approve within OMP's policy; safety prompts and absolute denies still apply.|

OMP owns restricted-folder, tool and user policy, and safety prompts. OMP Pilot
presents OMP's requests; it does not infer approval from dialog titles. Selecting
an explicit OMP Pilot mode replaces recognized approval flags for that session, not
unrelated arguments. OMP Pilot supplies a private session overlay without rewriting
OMP's global configuration. Admitting a delegated task is not approval for
each action the delegate takes. A delegate can edit without another prompt
from the primary session. **Plan** denies delegation altogether.

Ordinary **New Session** uses `ompPilot.extraArgs` and, when there is a project
preset, applies its launch flags and capability settings. **New Session with
Options…** uses the wizard's arguments, including its extra-arguments field,
and skips the project preset even if every choice is left at its default. If
the launch arguments do not select a permission mode, OMP Pilot uses the
per-user default if set, then OMP's native configuration. An unset Pilot
default does not imply **Ask**. See the
[launch defaults reference](reference.md#defaults-outside-vs-code-settings).
For example, with a saved project Plan preset, native Ask and no other
approval overrides, ordinary launch uses Plan, but the all-default wizard
uses Ask.

For a [read-only investigation](sessions-and-chat.md#try-a-read-only-investigation),
wait until the live chat footer shows **Mode: Plan**, including after resume.
That footer reports the acknowledged mode. **Mode: Auto** is not read-only,
even if you selected Plan in the wizard; extra approval flags can change
the effective mode.

### Plan is a tool gate, not a sandbox

Plan adds a packaged deny-only gate. Only reviewed built-in variants of `read`,
`grep`, `glob`, `find` and `ast_grep` may pass. Plan denies writes, execution,
delegation, unknown or custom tools, and MCP calls, including OMP Pilot's editor
bridge. Direct shell shortcuts and write-capable RPC operations do not bypass
it. `read` accepts directories and exact regular UTF-8 files up to 1 MiB; it
rejects symlinks, binary or SQLite input, archives and formats that may invoke a
converter. A tool called `read` is not safe merely because of its name.

The host requires an acknowledgement tied to the session, OMP process and
current policy revision before accepting prompts or dispatching tasks. Pending
or failed policy is not an active mode. Missing or changed state, incompatible
OMP policy APIs and native approval drift block execution. Changing mode
interrupts and settles current work; a live or unverifiable delegated or
background writer can prevent the change. See [permission troubleshooting](troubleshooting.md#resolve-permission-and-terminal-handoff-errors)
if the policy does not become ready.

The host can refuse an action even if its control is visible. In Plan,
ordinary text prompts still work with a usable model, but chat commands such
as `/login` and voice start are blocked. You can still stop voice. Palette
login runs in a separate terminal and does not inherit the chat's profile;
see [login troubleshooting](troubleshooting.md#start-omp-pilot-and-omp).

Plan does not contain arbitrary loaded OMP extension code, constrain external
processes, or serve as an OS filesystem sandbox. Use it to limit the supported
agent interface, not to run untrusted code or protect secrets from a process
that already has access to them.

## Where data lives

- **OMP Pilot** defaults to `~/.omp/pilot` on the workspace machine. Each
  `sessions/<id>/` holds metadata, saved launch details, queue recovery state,
  unsent chat text in `draft.json` and draft attachments in
  `draft-attachments.json`. Ordinary file snapshots are in
  `sessions/<id>/blobs`; recorded review has separate retained data in the
  same session directory. User and project defaults, organization, scheduler
  state and runtime bundles also live under the OMP Pilot root.
- **OMP** owns transcripts, native model settings, provider credentials, skills,
  plugins and MCP settings. The default agent directory is `~/.omp/agent`;
  native environment overrides, profiles and arguments such as `--session-dir`
  can change actual locations. Keep custom transcript storage outside Pilot's
  session records and worktrees you intend to remove. Use OMP's native history
  commands to locate transcripts rather than assuming a fixed path.
- **VS Code and the service manager** own diagnostic log persistence. OMP Pilot
  sends host and scheduler diagnostics to **OMP Pilot** Output and does not
  create separate host or scheduler diagnostic files. systemd or launchd may
  collect scheduler stderr.

Leave `OMP_PILOT_HOME` unset for the default. To override it, use the same
**absolute directory** for VS Code, session hosts and the scheduler, including
the login service if installed. Pilot rejects relative paths. The login
service records the path at installation; changing the editor environment
does not update it. To recover an existing installation, point all launchers
at the original absolute path and restart them when idle. If the login service
points elsewhere, [check its configuration](troubleshooting.md#login-service-stopped-starting)
before replacing it. Selecting another root does not migrate old sessions or
change where OMP stores credentials and transcripts. Treat both roots as
sensitive source and conversation data; Pilot's state is not a credential store.

**Stop Session** keeps the OMP Pilot record and OMP transcript. **Remove Session**
deletes the stopped session's Pilot state, including its queue and snapshots.
Pilot refuses removal if it would endanger native history, including transcripts
belonging to other sessions. Inspect the reported location, back up the history,
and move it outside the removal target. Update storage settings and any session
references to the old location before retrying. Pilot does not move transcripts
for you.

**Clean Up File Snapshots…** checks stopped sessions with snapshots against
their last saved session update, not the last time you viewed the chat. The
dialog starts at [`ompPilot.snapshotRetentionDays`](reference.md#session-views-usage-and-reviews)
(14 days by default). You can change the cutoff for this run; nothing is
deleted until you confirm. Opening a stopped chat last updated 20 days ago
does not remove it from a 14-day cleanup preview. Deleting snapshots takes
away the affected diffs and reverts, but not the transcript or session record.
See [tasks and reviews](tasks-and-reviews.md) for restore limits
and worktree cleanup, which are separate from stopping a session.

## What can leave the machine

OMP Pilot is an editor client, not the model provider. OMP sends prompts and model
context to the configured provider. Chosen files, selected code, terminal
output, diffs, diagnostics, and bounded unsaved buffers or notebook text may
become part of that context. OMP Pilot does not save unsaved source files to send
them; turn off `ompPilot.attachDirtyBuffers` if you do not want automatic dirty
buffer attachments. `!!command` excludes shell output from model context only
when OMP advertises support; OMP Pilot does not fall back to sharing it.

Active, unmuted realtime voice streams audio from the workspace host's
microphone to a realtime voice service. In a remote window, that is the remote
host's microphone, not your desktop microphone. OMP uses OpenAI by default.
If you set OMP's `live.endpoint`, that server sets up the audio connection
instead. The realtime recipient can differ from the text chat provider;
ordinary text chat does not stream microphone audio. Use the
[voice controls](sessions-and-chat.md#attach-files-or-use-voice) to mute or
stop the stream.

The private MCP editor bridge only serves registered Pilot sessions. After
resolving symlinks, explicit file targets, buffers and diagnostics must be
inside both the session's working directory and a workspace folder open in
the serving window. Read-only language navigation can show a dependency
outside that scope when the language server finds it from an authorized
file. Keep only trusted editor extensions and language servers enabled.

`ompPilot.vscodeTools` affects three different scopes:

- **This window:** Turning it off stops this window from serving editor data.
  A session with the bridge can still use another enabled, matching window.
  With no enabled, matching window, the bridge cannot supply editor data,
  even though OMP can continue working.
- **The Pilot state root:** Windows that share a root update one launch switch.
  Another window can turn it off for future launches even when this window's
  listener is enabled.
- **The current OMP process:** Pilot registers bridge tools at launch. Toggling
  the setting does not remove or add that registration, and a passing local
  bridge check does not show that the current session registered the tools.

If the session started without bridge tools, enable `ompPilot.vscodeTools`
in the matching window and check for conflicting settings in other windows
that share the root. Then stop and resume the session, or start a fresh one.
If the tools are already registered and only diagnostics are missing, check
the matching window and language server rather than restarting. See
[editor tool troubleshooting](troubleshooting.md#diagnose-editor-tools-voice-or-missing-output).
The setting does not control tools or MCP servers that OMP loads independently.

Use **Share Session…** to publish a saved transcript after confirmation. Pilot
also asks before sending `/share` from chat; Plan denies the chat command, not
the separately confirmed **Share Session…** action. The published snapshot can
contain conversation text, tool output and source code. A secret GitHub Gist
is a preference, not the only possible recipient: if Gist creation fails,
OMP can upload the encrypted snapshot to its configured share server without
asking again. Cancel if either destination is unacceptable. Anyone with the
link may be able to read it; redaction is not a guarantee. Noninteractive Pilot
requests cannot approve sharing. Pilot does
not control sharing in an independently opened terminal. Treat copied
diagnostics, voice text, attachments and existing logs as sensitive. See
[how to collect diagnostics safely](troubleshooting.md#collect-diagnostics).
