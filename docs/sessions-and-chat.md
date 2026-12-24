# Sessions and chat

An OMP Pilot session runs OMP in a working directory on the machine that hosts the
VS Code workspace. Chat is a view onto that session, not the process that runs
it. For installation, workspace trust and provider login, see
[Getting started](getting-started.md).

## Start with an empty chat

A new live chat shows the **Put OMP in the pilot seat!** banner above
**What should omp do?**. Choose a starter card to fill an empty composer. If
the composer already contains a draft, choose **Replace** to use the starter
or **Cancel** to keep your text. Neither choice sends a message. The banner
and starters give way to the conversation when you send your first message.

![An empty OMP Pilot chat showing “Put OMP in the pilot seat!” above five starter prompts and the message composer.](screenshots/empty-chat.png)

## Try a read-only investigation

1. In a trusted folder, open **OMP Pilot** and select **+** in **Sessions**, or
   run **OMP Pilot: New Session**. To choose a permission mode before launch,
   use **OMP Pilot: New Session with Options…** and choose **Plan** in the
   permission picker. **Plan first**, a separate launch option, is not Plan
   permission mode.
2. Before sending, check the working directory in the chat header and wait for
   the live footer to show **Mode: Plan**. A Plan selection in the launch wizard
   is not an acknowledgement, and a ready **Mode: Auto** is not read-only.
   If a different mode is active, select **Plan** from **Permission mode…** in
   **Session actions** and wait for the footer to update. Open a source file,
   select a few lines, and run
   **OMP Pilot: Send Selection to omp**. Despite its name, this inserts the
   selection into the draft. Add a question such as “What calls this function?
   Explain without changing files,” then press `Enter` once Plan is active.
3. Expand any read or search cards to see what OMP actually inspected. A
   **Read** card is evidence of what was returned at the time, not necessarily
   what is on disk now.
4. Choose **Close session** in **Session actions**, then reopen the same
   session from **Sessions**. If you have to resume a stopped session, wait
   for **Mode: Plan** again before sending another prompt for this recipe.
   Use **OMP Pilot: Stop Session** to stop the host and keep its transcript.
   To prevent relaunch, use **Pause Queue** in **Tasks** and check that any
   scheduled time clears before stopping.

## Pick a folder and reconnect

**New Session** uses the only folder in a single-folder workspace, lets you pick
in a multi-root workspace, and opens a folder picker when no workspace folder is
open. Start from a folder's Explorer context menu or from a project row in
**Sessions** to use that directory directly. **New Session with Options…**
also lets you choose model, thinking level, permission mode, launch flags and
an optional goal. The two commands use [different launch defaults](#choose-settings-and-permissions).
Sessions can share a checkout. For separate Git checkouts, use
[managed worktrees](tasks-and-reviews.md); a worktree is not an OS sandbox.

On Remote-SSH, the working directory, OMP executable, configuration and session
state are on the **remote** machine. Reopen a window connected to that host and
use its **Sessions** view or **OMP Pilot: Open Session…**. Reconnecting does
not move a session to the desktop or another host. You can close the editor
or let your SSH client sleep: work continues while the workspace host stays
awake. For a local session, that host is your computer. Host sleep pauses the
work; a reboot ends the process. A lost connection alone does not tell you
whether the turn finished or an interruption succeeded.

|What you want|What to use|
|---|---|
|Read or return to an existing OMP Pilot session|Select it in **Sessions** or run **Open Session…**. A stopped session opens as read-only until resumed.|
|Change where the chat appears|Use **Open in Side Bar** or **Open in Editor Tab**. **Close session** closes the current chat; in the side bar it returns to the chooser. None of these stop OMP.|
|Exit OMP but keep the conversation|**Stop Session** stops the host, not its queue. To prevent relaunch, use **Pause Queue** in Tasks and check that any scheduled time clears before stopping. **Resume** restarts the chat in the same editor tab or side bar without sending the draft or replaying the interrupted turn.|
|Find a session outside the current filter|Use **Show All Sessions** or clear the view filter. Use **Show Archived Sessions** to find archived entries and **Unarchive** to return them to the regular list.|
|Bring a native OMP conversation into OMP Pilot|Use **Resume omp Transcript in Background…**, then choose the original folder and a transcript. It creates a new Pilot record, even if another record already uses that transcript. Exit any other writer first. Native transcripts archived by `omp gc` are restored before resume.|
|Remove OMP Pilot's record|Stop the session, then confirm **Remove Session**. This deletes the Pilot record, including its queue and snapshots, and closes its chats in this window. External transcripts stay in place. If native history is at risk, Pilot refuses removal; [protect the transcripts](how-it-works.md#where-data-lives) before retrying.|
|Remove several stopped sessions at once|Right-click a project row in **Sessions**, choose **Remove All Stopped Sessions**, and confirm the count. Only stopped sessions listed under that row are included. Archived and filtered-out sessions stay in place. Both this command and **Remove Selected Stopped Sessions…** skip pinned sessions, even if you pin one while the confirmation is open.|
|Remove stopped sessions that finished their queues|Choose [**Tasks > … > Clear Finished Tasks**](tasks-and-reviews.md#queue-work-in-vs-code). It checks all stopped sessions in scope, not just selected or filtered rows. Confirm to remove unpinned, unarchived sessions whose nonempty queues contain only done or skipped tasks.|

![The weather-notes project menu in Sessions offers Best-of-N and Remove All Stopped Sessions.](screenshots/project-actions.png)

**Archive** hides the entry by default and prevents the scheduler from
automatically starting that stopped session, even when its work is due. It
does not stop a live host or pause its queue, cancel a scheduled start, or
archive native history. You can still resume it manually; unarchiving makes
its due work eligible for automatic launch again. Use **Pause Queue** to stop
dispatch rather than relying on Archive.

**Resume omp Transcript in Background…** and chat’s **Switch to earlier
transcript…** (`/resume`) both look in the OMP profile and session storage
currently configured for the window, including `--profile` and `--session-dir`
in `ompPilot.extraArgs`. They match transcripts to the recorded working
directory and show only the 200 most recently modified eligible transcripts
before filtering by typed text. If a transcript is missing, [check the original folder and storage settings](troubleshooting.md#upgrade-or-reconnect-a-session).
If the cutoff hides an intact transcript, try [searching for distinctive saved text](#read-evidence-and-recover-history).

To continue the *same* OMP Pilot session in OMP's terminal UI, use **Continue
Session in omp's Terminal UI** from the Sessions row, or `/tui` from a live
chat. The row action also works for a stopped session with a transcript and a
known non-Plan mode. A live session needs an acknowledged policy. Pilot blocks
the handoff in Plan, including inherited Plan, because the native terminal
cannot enforce Pilot’s gate. If the mode is unknown, resume in Pilot and wait
for acknowledgement.
Handoff interrupts a running turn or unanswered chat request; cancelling keeps
it in chat. The terminal opens saved history only. Pilot waits for the background
writer to exit first and normally resumes it after verifying terminal exit.

The handoff reservation only prevents another launch of that same Pilot record.
It does not block a separate import or another native OMP writer from opening
the transcript. Close other writers before handing off and do not import the
transcript while the terminal is using it; simultaneous writers can lead to
divergent histories. If Pilot cannot confirm a writer exited, see
[terminal handoff recovery](troubleshooting.md#resolve-permission-and-terminal-handoff-errors).


## Fork a conversation

When the session is idle and has a saved transcript, choose **Session actions >
Fork conversation** or send `/fork`. Pilot opens a copy in a new editor tab,
including when you start from the side bar. The original chat keeps its draft,
attachments and task queue. The fork starts with the same permission mode and
its own conversation history and queue. **Both sessions edit the same files.**
Use [separate worktrees](tasks-and-reviews.md) for independent checkouts.

In **Sessions**, expand the original session to see its forks. The fork count
shows direct forks in that group. Each fork has a **↳** marker
and can have forks of its own. A fork starts in the same custom group and
inherits the pin, if any. If filtering or grouping separates the two rows, or
you remove the parent, the fork stays accessible as a separate row.

## See one session’s changed files

Select one conversation in **Sessions**, then expand **Changed Files** below it.
The pane starts collapsed. You can leave it open and select a parent or any of
its forks without expanding their descendants. Switching editor tabs does not
change which session the pane follows. Selecting a group, multiple rows or no
session clears the list.

![Changed Files shows README.md for the selected session, separate from the fork tree above.](screenshots/changed-files.png)

The pane header names the selected session and counts distinct file paths.
**Sessions** shows the same count next to the status when it’s nonzero. A
**recorded** row opens the live file when available. A **session history** row
opens **Session Start vs. Current**. If both rows exist for one path, it counts
once. A multiplier such as **×3** means three changes in that row’s history.

Each list belongs to that session, not to its descendants. It isn’t a diff against
the parent. If both sessions edit the same path, it can appear in both lists,
and the live file can include later edits from either session. To see the exact
before and after versions of a recording, use [Compare Recorded Change](tasks-and-reviews.md#review-recorded-changes).

## Give OMP editor context

Select **Add context** (the paperclip) or type `@` in chat to open the same six
context choices. Opening the menu with **Add context** does not type `@` or
change the draft. Press `Escape` to dismiss the menu without changing the draft;
if you opened it by typing `@`, the typed query stays in place.

Choose **@File…**, the first choice, to open VS Code’s **Search files to attach**
picker. Search by filename or session-relative path, then select the file to add
it to the attachment tray. Use **Browse…** for files outside the session folder,
files missing from the results, or to select several files at once. If you
opened the menu by typing `@`, choosing **@File…** removes only the typed query
and returns the caret to that spot on selection or cancellation. If you used
**Add context**, there is no query to remove. The picker does not send the draft.

![Add context lists @File… first, followed by Editor Selection, Active File, Problems, Git Changes and Terminal Output.](screenshots/chat-context.png)

The other five choices insert editor-context shortcuts in the draft. When you
use **Add context**, the shortcut goes at the caret or just after any selected
text, without replacing the selection. OMP Pilot expands these shortcuts when you
send:

|Choice|Shortcut|What OMP Pilot includes|
|---|---|---|
|**@Editor Selection**|`@selection`|Selected text from the current or most recently used editor.|
|**@Active File**|`@file`|The contents of that editor’s file, including unsaved text.|
|**@Problems**|`@problems`|Errors and warnings for files Pilot can attribute to the session folder on the same host. Sibling folders and untitled resources are excluded. Without a session folder, no diagnostics are sent.|
|**@Git Changes**|`@git`|The session repository’s uncommitted diff and untracked filenames.|
|**@Terminal Output**|`@terminal`|The terminal selection or recent command output captured through VS Code shell integration.|

**@Active File** takes up to 60,000 characters, within a shared
150,000-character budget for expanded shortcuts. The sent context marks what
was truncated. For a relevant passage near the end of a large file, send an
**@Editor Selection** rather than relying on **@Active File**. Review what you
intend to send: unsaved editor text and terminal output can contain secrets.

![The draft shows forecast-notes.txt, Editor Selection, an examples folder reference and other context pills above the message.](screenshots/draft-context.png)

- **Add to OMP Pilot Chat** inserts file or folder references from Explorer or
  an editor tab. **Send Selection to omp** inserts the selection, or a file
  reference if nothing is selected. To add terminal output without sending a
  prompt, select the text in the integrated terminal, right-click there, and
  choose **Send Terminal Selection to omp**. OMP Pilot inserts the text in the
  draft and preserves your clipboard. If nothing is selected, it shows a hint
  and leaves the draft unchanged. **Ask omp about this…** adds selected code
  to a live chat’s draft; it does not send a prompt or change a stopped chat.
- **Explain with omp** and **Fix with omp** send prepared prompts rather than
  filling a draft. The Source Control prompts for commit, review, and PR
  descriptions go only to a running session in the selected Git checkout. If
  none is running there, start one there; a different worktree is not a match.
  **Fix Failed Command with omp** sends the invoked terminal’s captured command,
  exit code and output directly to the live session associated with that failure.
  It requires shell integration. If that terminal has no captured failure or its
  session is no longer live, nothing is sent to another chat. To review or trim
  the output first, use **Send Terminal Selection to omp** instead.
- **Focus Chat** returns to the chat you last used, including a stopped chat
  you were reading. Use `Ctrl+Alt+O` (`Cmd+Alt+O` on macOS). **Send Selection
  to omp** uses `Ctrl+Alt+K` (`Cmd+Alt+K` on macOS).

To insert an inline path instead of attaching a file, choose an `@path` result
from completion or type it directly. If the path contains spaces, quote it after
`@`, for example `@"docs/release notes.md"`. Attachments, context shortcuts and
distinct paths share the space above the message field and wrap as needed.
A path pill shows a paperclip, the filename and, when present, its parent path.
Hover for the full path.

Select the body of a file attachment pill or an inline path pill to open
**Search files to attach** and choose one replacement. With the keyboard, focus
its **Replace** button and press `Enter`. An attachment stays an attachment;
an inline path stays inline.
If the same path occurs more than once in the draft, replacing the pill updates
all its occurrences. The separate **×** removes those references or removes an
attachment without editing the message text. Cancelling replacement leaves
the original and the rest of the draft unchanged. Neither replacing nor removing
sends the draft. The **Active File** pill cannot be replaced: it uses the
editor’s text when you send, subject to the shortcut limits above.
Pasted and dropped file pills also support replacement. Open an image preview
to inspect it, or use its separate remove button to take it out of the draft.

By default, `ompPilot.attachDirtyBuffers` includes labelled unsaved text and
notebook content from the session folder in prompts. The capture is bounded to
20 buffers, 32,000 characters per buffer and 128,000 characters total; omitted or
truncated content is marked. Sending does not save those files. Disable the
setting if you don't want automatic dirty-buffer context sent to your model
provider; explicit references and selections are separate.

The VS Code editor bridge is separate from composer context. With
`ompPilot.vscodeTools` enabled, a registered session can request editor context,
diagnostics and language navigation from a matching trusted VS Code window.
It is scoped to the session's working directory and workspace; language-server
navigation can lead into dependencies. An unrelated window can't provide this
context, and editor features can be unavailable while the detached session keeps
running. **VS Code Bridge: Show Status** reports availability. Disabling the
bridge does not disable OMP's own tools or MCP servers.

## Send a message or command

OMP Pilot saves unsent text and attachments for each session on the
[workspace machine](how-it-works.md#where-data-lives). Reopen the session in an
editor tab or the side bar, even after restarting VS Code, to continue without
sending anything. Clearing the composer or removing an attachment clears that
part of the saved draft. A successful send keeps newer edits and attachments.

`Enter` sends a prompt when ready; `Shift+Enter` adds a newline. At the first or
last draft line, the up and down arrows recall prompts. Type `/` to browse the
commands available in that chat. Completion keys take precedence over sending
or switching modes. Open **Session actions → Help** for **Composer shortcuts**
without sending anything; `/help` posts command help in the chat.
**Session actions → Advisor…** and **Session actions → Skillful…** each open
an **On**, **Off**, and **Status** menu. **Status** checks the current setting
without changing it. Plan denies these menu commands, even when they are visible.

Click the **down arrow** next to **Send** to choose a delivery without sending.
The send arrow, `Enter` and the button at the bottom of the menu all use the
selected option.

- **Queue new task** adds just this draft to the [Tasks queue](tasks-and-reviews.md#queue-work-in-vs-code),
  whether OMP is idle or working. It does not interrupt the current turn or
  change your session default. Press `Escape` with the menu open to cancel the choice.
- **When idle**, the default is **Send immediately**.
- **While OMP is working**, choose a [session default](#while-omp-is-working)
  for subsequent drafts. The initial setting is **Steer current turn**.

![Idle Send options with Queue new task selected under This draft and the Queue task button ready to confirm.](screenshots/send-options-idle.png)

`Alt+Enter` (`Option+Return` on macOS) or `Ctrl/Cmd+Shift+Enter` also queues
just this draft. You can queue images and files together
without typing a message. If auto-run is on, the task can start as soon as it's
next in line and the session is ready.

The composer shows **Sending…** while it waits for OMP Pilot to confirm your
submission. On success, the label disappears without a visible success banner
in the composer. Screen readers announce the delivery once, for example
“Message sent.” or “Follow-up queued.” Confirmation does not mean the agent has
finished. Check the message queue or **Tasks** for queued work.

- `/new` starts a fresh conversation in the same session; **New Session** starts
  a separate background session. `/resume` switches a running session to an
  earlier transcript for its folder; **Resume Session** restarts a stopped host.
- `/tree` selects the point in the conversation that OMP uses for the next turn.
  After navigation, the chat marks that point. Later turns remain available to
  read; their presence does not mean they are part of the selected context.
  `/branch` starts a new transcript from an earlier user message and puts the
  selected prompt back in the composer. `/fork` [opens a separate session](#fork-a-conversation)
  without switching the original. None of these commands reverses external side effects.
  For file checkpoints and recorded reviews, see [Tasks and reviews](tasks-and-reviews.md).
- `/goal` manages a goal, `/btw` asks a side question without interrupting the
  current turn, and `/agents` opens subagent controls. Use `/p:<name>` for
  prompt snippets. Choose a snippet from completion to expand it into the draft
  for review. Sending a typed `/p:<name>` expands and submits it without that
  preview. `{{file}}` and `{{selection}}` use the active editor or, when chat
  has focus, the last tracked open editor or a visible editor. That editor can
  be outside the session folder. See the [snippet settings](reference.md#vs-code-settings).
- `!command` runs a shell command in the session. `!!command` excludes output
  from model context only if the runtime advertises that capability. OMP Pilot does
  not fall back to sharing the output. Both are subject to session policy.
- `/login` signs in to a provider for the running session when its policy
  permits. Plan blocks chat login even if you can open the provider picker.
  The separate **OMP Pilot: Log In to a Model Provider** palette command uses
  OMP’s terminal defaults, not the chat’s named profile. If using a named
  profile, sign in through that session in a permitting mode or explicitly
  select the profile in native OMP on the workspace host. See [provider setup](getting-started.md#connect-omp-and-a-provider).
- **Share Session…** and `/share` in Pilot chat ask before publishing. Plan
  blocks `/share` in chat, but the palette action is separate and still asks
  for confirmation. The snapshot can contain prompts, tool output and source
  code. If OMP cannot create a secret GitHub Gist, it can use its configured
  share server without a second prompt. Cancel if that fallback is not
  acceptable. Anyone with the link may be able to read the snapshot; redaction
  is not guaranteed.

### Arm a model handoff with Prewalk

Open the top-right three-dot **Session actions** menu and choose **Prewalk…**
next to **Fast mode**. The entry is available only in a connected live session
whose OMP command registry advertises the native `/prewalk` command. Plan
denies both actions even if the menu is visible.

- **Arm Prewalk** (`/prewalk`) prepares a one-shot handoff to the model selected
  by OMP’s `prewalk.into` setting. Arming does not switch the active model.
  OMP handles the switch when it moves from planning to implementation,
  waiting for a successful todo result first if the todo tool is available.
- **Disarm Prewalk** (`/prewalk off`) cancels a pending handoff without changing
  the active model.

Neither action sends or clears your draft. Check OMP’s command output in chat
for the result; OMP Pilot does not display an armed/off toggle.

[![OMP Pilot’s Prewalk submenu showing Arm Prewalk (/prewalk) and Disarm Prewalk (/prewalk off).](screenshots/prewalk.png)](screenshots/prewalk.png)

### While OMP is working

Open **Send options** and choose a delivery under **Send while working**.
The send arrow and `Enter` use that choice. Selecting
a radio option does not send or clear the draft.

![While OMP works, Queue new task is selected under This draft, above the three Send while working defaults.](screenshots/send-options-working.png)

The delivery preference stays with the session across sends, session switches
and webview restoration. The initial choice follows `ompPilot.sendWhileBusy`
(`steer` by default, or `followUp`).

To add a separate task, select **Queue new task** under **This draft**.
After submission, Send and `Enter` return to your session default. If you need
another task, select **Queue new task** again or press `Alt+Enter`.

OMP Pilot expands `/p:<name>` snippets and captures [editor context](#give-omp-editor-context)
when you queue, not when the task runs. This includes unsaved buffers if
`ompPilot.attachDirtyBuffers` is on. Other drafts starting with `/`, `!` or `$`
become task instructions, not commands for the current turn. To run a command
now, leave **Queue new task** unselected and look for **Send command**.

|Delivery|What to expect|
|---|---|
|**Steer current turn**|OMP consumes it live where supported or at a turn or tool-batch boundary; it may not act immediately.|
|**Queue follow-up**|Delivered when the agent would otherwise stop, not when every background job finishes.|
|**Interrupt and send**|Makes the new prompt's admission depend on aborting the current turn. It is not a hard kill or proof that the earlier work completed.|

An explicit rejection leaves a visible error and keeps the draft and attachments;
OMP Pilot does not try another delivery. Acceptance clears only the submitted
draft and attachments that still match; newer text and files you added or
replaced while waiting stay in the composer. If the acknowledgement times out or
the connection drops after sending, the warning stays visible and admission is
unknown even if the draft stays visible. Before retrying a queued task,
check **Tasks**: the task may already be saved even if chat never showed it.
Before resending a prompt, check the conversation, message queue and any effects
of the earlier attempt. OMP Pilot does not replay the send
automatically. [Host timeout overrides](reference.md#host-environment-variables)
do not extend the editor’s separate acknowledgement deadline.

**Delivery settings…** changes the current session's **Steering queue** and
**Follow-up queue** (`all` or `one-at-a-time`), or **Cooperative interruption**
(`immediate` or `wait`). It doesn't send the draft, change the selected Enter
action or edit global settings. These settings require compatible live state and
are unavailable in Plan mode.

Expand a queued message to read its full text. **Remove** requests retraction;
its presence does not mean OMP removed the message. Plan denies removal, and a
steering message that OMP already picked up can no longer be retracted. If
removal is not confirmed, check the queue and conversation before resending,
reconnecting first if needed.

`Escape` dismisses an open menu, completion list, or delivery chooser. It never
interrupts the agent.

**Stop current turn** requests interruption without closing or stopping the
session. Output and unfinished **Todos** remain while OMP Pilot waits for the
outcome. Acknowledgement is not proof that work stopped.

While the main conversation is working, one spinner at the end of the transcript
shows **Working...** until the provider supplies a nonblank summary line. The
purple label then shows only the last nonblank line of the latest summary that
has one. A new line replaces the old label instead of adding another, and a long
line wraps beside the spinner. This live label is separate from the transcript’s
retained **Thinking ·** entries and does not appear in Find results.

When OMP schedules a retry for the same failed attempt, the transcript shows
one amber notice such as **Retrying (1/10) in 30s: HTTP 429: Rate limit exceeded**,
instead of showing the same error twice. Standalone failures and exhausted
retries appear in red. Any partial output stays visible but is no longer
streaming. A provider failure is not a disconnection, and OMP Pilot does not
start retries on its own.

## Attach files or use voice

Choose [**@File…** from the context menu](#give-omp-editor-context), or paste or
drop a file. PNG, JPEG, GIF and WebP can be sent as model vision input and show a
preview in the attachment tray. Other pasted or dropped files are staged beside
the session on the workspace host and listed in the prompt for OMP to read.
Wait for pasted or dropped files to finish loading before closing the chat or
choosing **Send**. The saved draft includes the contents of inline files and
images, but only the path for files attached by reference. Keep those files
at the same location until OMP has read them. Drafts are not encrypted.
Nothing is sent automatically. Files selected in the picker can be attached by
their existing host path, even when the path cannot be written as an inline
`@` reference.
Replacing an attachment with a supported image can show an image preview;
replacing an inline path with that image leaves only a path in the draft.
An Explorer drag can add an inline `@` path without attaching the file. A
message accepts up to 20 attachments; inline data is capped at 20 MiB per
attachment and 40 MiB total.

Background tasks accept the same attachments and combinations as chat. The
prompt, file paths and encoded images must fit in one OMP request (up to
1 MiB). File contents read by OMP don't count toward that request. OMP Pilot
can resize large still screenshots to fit. If the request is still too large,
the original draft stays in the composer. Try fewer or smaller images, or
split the task. Review what you attach: inline images and anything OMP reads
may reach your provider.

To inspect an image in a draft or conversation, focus its preview and press
`Enter`. Press `Escape` to close it. A remote image does not load until you
choose to load it from the displayed address.

The microphone button or `/voice start` requests OMP’s realtime voice. An
active, unmuted voice conversation streams audio from the microphone on the
**workspace host** to OMP’s configured realtime service, which can differ from
the chat model’s provider. In a remote workspace, voice uses the remote
machine’s microphone and speakers, not your desktop’s. Use **Mute** or
`/voice mute` to pause sending microphone audio, and **End** or `/voice stop`
to finish. `/voice unmute` resumes microphone input.

Plan blocks voice startup even if the microphone button is visible; it still
allows stopping voice. Ordinary text chat with a usable model does not need
voice. In a permitting mode, voice needs a compatible OMP runtime. The default
OpenAI realtime service requires an OpenAI (ChatGPT) login. A custom
`live.endpoint` uses that service’s authentication instead (`live.apiKey` when
configured). Remote windows ask before starting, and a headless workspace host
may have no usable audio devices. A nonempty `ompPilot.voice.name` overrides
OMP’s `live.voice`.

If the session refuses voice because of policy, fixing credentials or audio
will not make it start. If OMP cannot open an audio device, the microphone
highlight clears and **Mute** and **End** disappear. Expand the failed **Voice
conversation** record for the error and check the workspace host’s audio
devices before retrying. For login or provider errors, see
[voice troubleshooting](troubleshooting.md#diagnose-editor-tools-voice-or-missing-output).

## Choose settings and permissions

Use the chat's model and thinking controls for a running session. For saved
launch settings, open **Session Settings…**: select model, thinking, permission
mode, **Max time**, or OMP capabilities such as skills, built-in tools and MCP
servers, then choose **Apply**. Model and thinking changes can take effect live.
Changes that need a new OMP process prompt for a restart now or application on
next resume. Wait for idle where possible. Settings for a stopped session apply
on resume. **Save as project default** saves a preset for ordinary new sessions
in that project; it does not rewrite global OMP configuration.

- **New Session** starts from `ompPilot.extraArgs`. If a project preset applies,
  its saved launch settings replace the model, thinking, permission, time-limit
  and capability flags in those arguments. Other arguments are kept, and the
  preset’s saved capability toggles apply.
- **New Session with Options…** uses the choices you make and the final
  **Extra omp arguments** field, prefilled from `ompPilot.extraArgs`. Even with
  all default choices, it skips the saved project flags and capability toggles.
  Edit competing flags in that field: a later `--approval-mode` can override
  the wizard choice, and a flag such as `--yolo` forces **Auto**.

If the resulting arguments do not set a model or permission mode, OMP Pilot
uses the corresponding per-user default if set, then OMP’s native settings.
If no Pilot mode applies, native `tools.approvalMode: yolo` or an unset native
approval mode appears as **Mode: Auto**. See [launch defaults](reference.md#defaults-outside-vs-code-settings).

Use **Permission mode…** in **Session actions**, **OMP Pilot: Set Permission
Mode…**, or `/mode` in chat to select a mode. With completion closed, `Shift+Tab`
in the composer cycles modes when one is active. `/plan` selects **Plan**.

These modes describe approvals in the primary session when active:

|Mode|Choose it when…|
|---|---|
|**Ask**|You want OMP to ask by default before edits and commands, subject to native per-tool rules. An already approved tool can proceed without a fresh prompt.|
|**Ask and remember**|You want OMP to remember eligible file and folder approvals.|
|**Edits**|You want workspace edits allowed and commands to ask.|
|**Auto**|You intend to allow automatic approvals. Native safety prompts and absolute denies still apply.|
|**Plan**|You want an investigation limited to permitted built-in reads and searches. Writes, shell execution, delegation and MCP calls are denied. Some reads, including symlinks, binary and converter-backed inputs, are refused.|

OMP still owns approval requests and restrictions. Approval to launch a
subagent is not approval for each of its actions: an admitted delegate can
make edits without another prompt from the primary session. Plan denies
delegation and adds a deny-only tool gate to native Ask. It is **not an OS
sandbox** and does not constrain arbitrary code in loaded extensions.

Changing mode can interrupt the current turn and is blocked if background or
delegated work cannot be verified as settled. The live footer shows the
acknowledged mode; a pending or failed policy blocks prompts and queued work.
Use the command picker to set the mode for a stopped session’s next resume.

## Check context usage

The **Context** pill below the composer fills from left to right as the context
window is used, revealing a faint blue-to-red gradient behind the percentage.
An em dash means usage is unavailable. Select the pill to see used and remaining
tokens, response usage, and estimated session cost.

**Compact now** asks OMP to summarize earlier conversation context. It does not
start a new chat. Use **Auto-compaction** to change whether OMP does this
automatically. These actions are next to the token counts. When the chat
stops, you can still read the usage it last reported. Figures it never
reported remain unavailable. If compaction requires a newer host, wait until
the session is idle, then right-click it in **Sessions** and choose **Upgrade
Session Host**, or stop and resume it. Press `Esc`, select **Context** again,
or click outside to dismiss the popup.

![Usage details in a Ready chat, with Compact now and Auto-compaction next to the current token counts.](screenshots/context-usage.png)

## Read evidence and recover history

Select the session title or working-directory path just right of the status dot
to **Jump to last user prompt**. You can also Tab to the title and press `Enter`
or `Space`. A successful jump pauses **Follow output** so you can read what you
asked while OMP continues working. It doesn't rewind the session or change your
draft. In a stopped transcript you can jump through the available history
without resuming the session.

![The session title and path have keyboard focus. Follow output is paused at the last prompt, above the README edit that adds npm install.](screenshots/prompt-navigation.png)

Use **Jump to start** in the chat header to reach the oldest retained evidence
and pause **Follow output**. **Jump to latest** goes straight to the current
tail without turning Follow on or off. Tab to the **Conversation** region to use
`Home` or `End` instead. These shortcuts don't affect the composer. The jump
buttons are unavailable while the transcript is loading or empty.

**Follow output** is on when you open or start a session. Scroll up or click the
closed padlock to pause it. Click the open padlock to jump to the tail and
follow again; scrolling or jumping to the bottom alone doesn't resume it.
Reloading the same chat can restore a paused reading position if that evidence
is still available. Explicitly reopening the session turns Follow back on.

OMP Pilot displays the first page of up to 100 retained items before fetching nearby
pages in both directions. It keeps a rolling set of pages ready as you scroll,
without moving your reading position. Only the visible rows and some nearby
rows are rendered, even in very long chats. Where there is still a gap, use
**Show earlier messages**, **Show later page** or **Show more history** to load
a page on demand. If the transcript for a stopped chat cannot be read, OMP
Pilot labels the cached messages as an excerpt. There is no earlier page to
load from that excerpt.

**Find in conversation**, under **Session actions**, checks retained evidence
beyond the loaded pages, including retained tool output and inline diffs. It
searches the text you read, including a phrase split by bold or italic text,
rather than Markdown punctuation or a link’s hidden destination. Selecting a
match in a long inline diff reveals the matching line.
For provider thinking summaries, Find matches the provider’s text, not the
**Thinking ·** label or details such as duration. Task labels remain searchable.

Use **OMP Pilot: Search Session History…** for saved user and assistant text
across sessions. It does not index tool results or thinking. Changing the
workspace scope changes which sessions are searched, not what text is indexed.
For a term that appeared only in tool output, use **Find in conversation** in
the chat that retained it.

- A collapsed tool card identifies a reported error or truncation without
  requiring you to expand it. Expand the card for the retained result. A
  provisional preview or interrupted partial result is not a final result.
  **Read** cards show returned ranges. **Open current file** opens the
  live file, not the retained read snapshot. Optional **Original tool output**,
  **Complete arguments** and **Raw result evidence** disclosures are off by
  default; see [settings in the reference](reference.md). A summary is not the
  whole artifact; follow an available artifact link for more.
- The icon after **bash** or **eval** identifies Bash, JavaScript, or Python.
  Hover over it for the language name. Expand the card to read the full command
  or code with syntax highlighting. Long lines wrap in the chat panel. The tool
  may still truncate its output.
- In a final edit diff, activate a new-side line number to open that line in
  the current file. A deleted line has no current location; use the recorded
  comparison to inspect it. An omission without a count means the number of
  intervening lines is unknown.
- A provider summary in retained chat or task output starts with
  **Thinking ·** and the provider’s first nonblank line. The heading wraps in a
  narrow panel. A chevron opens any additional lines or readable details. If
  there’s nothing to expand, only a heading with a reported duration receives
  `Tab` focus. Focus or hover over that heading to see the exact reported value.
  If the provider marks a passage as narration for you, it appears in the
  reply instead. **Copy response** includes that narration in order, not the
  private reasoning.
- A background bash or eval job can keep updating the original tool card after
  the invocation itself has settled. **Earlier received output** shows distinct
  prior results when retained. A launch receipt describes the child at launch,
  not its current status. If the child stops without reporting a tool result,
  the last partial output remains available; it does not establish success.
- Look for **Task: …** labels to distinguish child messages and tool calls.
  Expand an outbound message to read its text and delivery status. `/agents`
  can open an available transcript, or **Steer…** or **Cancel** a running
  subagent. A partial progress snapshot or an agent-reported summary is not a
  full transcript.

Reconnecting to the **same live host** keeps its in-memory view of received
output, progress and pending requests. Opening a stopped session instead shows
read-only saved OMP history and available recorded subagent transcripts.
**After a host restart**, only output OMP saved and OMP Pilot can retrieve can be
restored; transient previews, warnings and OMP Pilot-only rows not saved by OMP may
be gone. Older subagent history may include only a tail or a recorded child
transcript, not the full live event stream. Available `/btw` history comes from
OMP. Retained voice transcript text is history, not resumed audio or an active
capture control. None of these views can fill gaps in output that was never
received or saved.

Sending prompts, answering pending requests, steering or cancelling running
subagents and controlling voice require a live host. For a missing transcript
or a failed reattach, see [session recovery](troubleshooting.md#upgrade-or-reconnect-a-session).
For unavailable policy, see [permission troubleshooting](troubleshooting.md#resolve-permission-and-terminal-handoff-errors).
For the distinction between the detached host, the editor and saved data, see
[How it works](how-it-works.md).

## Answer pending questions

For inline questions and forms, the **Questions (N)** bar appears below **Todos**
and above the composer. The count stays visible whether the bar is collapsed or
expanded. The bar starts collapsed. Select **Questions (N)** to show the current
question and its answer controls inside the bar. The transcript shows the question
and available choices for reference only; answer from the bar, not the transcript.
OMP's exclusive built-in `ask` forms stay queued while another form is active.
Their cards remain visible and read-only; the queued question can be previewed,
but only the active form has controls and can be submitted. After submission, the
tool card pairs the question with the actual display answer.

When there is more than one step, use the arrows next to the separate position
indicator (for example, **2 of 3**) to switch questions without losing drafts.
Press `Escape` to collapse the bar without dismissing the request. **Review
request** in the waiting banner focuses the **Questions (N)** button without
opening the bar or answering the question. A standalone confirmation is not
counted in the bar; it has separate **Yes**, **No** and **Dismiss** buttons.
If there is no inline question, **Review request** focuses the confirmation
controls instead.

[![The expanded Questions (2) bar shows the first of two pending forms, with a dropdown, Submit and Dismiss. The read-only transcript above shows the earlier answer “Celsius only.”](screenshots/chat-questions.png)](screenshots/chat-questions.png)

For a request with several questions, select **Accept answer** to accept the
current answer and move to the next unanswered question in that request. Accepted
questions stay in the bar and its count until the request settles. You can go back
to an accepted answer and change it; accept it again to keep the edit. OMP Pilot sends
the answers together only after every question in that request has been accepted.
A contextual form counts as one step, even if it has several
fields, and has its own **Submit** button. Requests settle separately. If a
submission is rejected and you can retry it, ordinary values stay in the form,
but passwords are cleared on submission. Re-enter them before retrying.

Use **Dismiss** to cancel the current request, including any other questions
in it. Closing the chat doesn't answer the request. One ready chat presents
the request; simple requests can use native VS Code controls when chat isn't
available. For a contextual form from OMP 19.1, OMP Pilot instead offers
**Open Chat**. Historical outcomes may be visible but can't submit answers or
grant approval.
