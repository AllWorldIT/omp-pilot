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
HTTP or phone service. A scheduler restart is separate from a session-host
restart. Detached hosts and the login service use content-addressed runtime
bundles outside the extension directory, so installing a new VSIX or reopening
a chat does not replace running code. To move an existing session to a new host
build, see [host upgrades](troubleshooting.md#upgrade-or-reconnect-a-session).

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

**Continue Session in omp's Terminal UI** (or `/tui`) reserves this Pilot
record and stops its background writer. The terminal opens saved history, not
an in-flight turn or unanswered chat request. Do not separately import or open
the same transcript for writing. Pilot normally resumes the background session
once terminal exit is verified. Handoff requires a known non-Plan policy:
stopping a session does not disable a Plan gate inherited from OMP settings.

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

Select the session's mode with **Set Permission Mode…**. OMP Pilot maps the choice
onto OMP's native approval policy:

|Mode|Native mode|What to expect|
|---|---|---|
|**Ask**|`always-ask`|Ask before edits and commands.|
|**Ask and remember**|`always-ask-cached`|OMP can remember file and folder approvals.|
|**Edits**|`write`|Allow workspace edits; ask before commands.|
|**Plan**|`always-ask` plus the OMP Pilot gate|Allow only approved read and search variants.|
|**Auto**|`yolo`|Auto-approve within OMP's policy; safety prompts and absolute denies still apply.|

OMP owns restricted-folder, tool and user policy, and safety prompts. OMP Pilot
presents OMP's requests; it does not infer approval from dialog titles. Selecting
an explicit OMP Pilot mode replaces recognized approval flags for that session, not
unrelated arguments. OMP Pilot supplies a private session overlay without rewriting
OMP's global configuration. See the [defaults reference](reference.md#defaults-outside-vs-code-settings)
for where a new session gets its initial mode.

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

Plan does not contain arbitrary loaded OMP extension code, constrain external
processes, or serve as an OS filesystem sandbox. Use it to limit the supported
agent interface, not to run untrusted code or protect secrets from a process
that already has access to them.

## Where data lives

- **OMP Pilot** defaults to `~/.omp/pilot` on the workspace machine. Each
  `sessions/<id>/` holds metadata, saved launch details and queue recovery
  state. Ordinary file snapshots are in `sessions/<id>/blobs`; recorded review
  has separate retained data in the same session directory. User and project
  defaults, organization, scheduler state and runtime bundles also live under
  the OMP Pilot root.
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

Leave `OMP_PILOT_HOME` unset for the default. To override it, set **one absolute
directory** in the workspace host environment for VS Code, session hosts and
the scheduler. Pilot rejects relative paths rather than resolving them against
each process’s working directory. To recover an existing installation, point
all launchers at the absolute path of the original Pilot directory and restart
them when idle. Selecting another root does not migrate old sessions or change
where OMP stores credentials and transcripts. Treat both roots as sensitive
source and conversation data; Pilot’s state is not a credential store.

**Stop Session** keeps the OMP Pilot record and OMP transcript. **Remove Session**
deletes the stopped session's Pilot state, including its queue and snapshots.
Pilot refuses removal if it would endanger native history, including transcripts
belonging to other sessions. Inspect the reported location, back up the history,
and move it outside the removal target. Update storage settings and any session
references to the old location before retrying. Pilot does not move transcripts
for you. **Clean Up File Snapshots…** only offers eligible
stopped sessions after the configured days of disuse (14 by default) and asks for
confirmation. Removing those blobs removes the material behind affected diffs
and reverts; it is not just cache eviction. It does not delete the transcript or
session record. See [tasks and reviews](tasks-and-reviews.md) for restore limits
and worktree cleanup, which are separate from stopping a session.

## What can leave the machine

OMP Pilot is an editor client, not the model provider. OMP sends prompts and model
context to the configured provider. Chosen files, selected code, terminal
output, diffs, diagnostics, and bounded unsaved buffers or notebook text may
become part of that context. OMP Pilot does not save unsaved source files to send
them; turn off `ompPilot.attachDirtyBuffers` if you do not want automatic dirty
buffer attachments. `!!command` excludes shell output from model context only
when OMP advertises support; OMP Pilot does not fall back to sharing it.

`ompPilot.vscodeTools` enables OMP Pilot's private MCP editor bridge. A request must
belong to a registered OMP Pilot session and its canonical working directory.
Explicit file targets, buffers and diagnostics are workspace-scoped, including
symlink resolution. Read-only language navigation can follow a language-server
result into a dependency from an authorized workspace file. Keep only trusted
editor extensions and language servers enabled. Disabling the bridge prevents
this editor access, not access through tools or MCP servers that OMP loads
independently. Editor language features may be unavailable with no matching
window open, even while OMP continues working.

When you use **Share Session…** or `/share` in Pilot chat, Pilot asks before
OMP publishes a snapshot. It can contain conversation text, tool output and
source code. A secret GitHub Gist is a preference, not the only possible
recipient: if Gist creation fails, OMP can upload the encrypted snapshot to its
configured share server without asking again. Cancel if either destination is
unacceptable. Anyone with the link may be able to read it; redaction is not a
guarantee. Noninteractive Pilot requests cannot approve sharing; use Pilot
chat or **Share Session…** instead. Pilot does not control
sharing in an independently opened terminal. Treat copied diagnostics, voice
text, attachments and existing logs as sensitive. See
[how to collect diagnostics safely](troubleshooting.md#collect-diagnostics).
