# OMP Pilot

![Put OMP in the pilot seat!](docs/images/pilot-banner.png)

[![CI](https://github.com/AllWorldIT/omp-pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/AllWorldIT/omp-pilot/actions/workflows/ci.yml)
[![Agent: Oh-My-Pi](https://img.shields.io/badge/Agent-Oh--My--Pi-6e40c9)](https://omp.sh)
[![Open VSX version](https://img.shields.io/open-vsx/v/AllWorldIT/omp-pilot)](https://open-vsx.org/extension/AllWorldIT/omp-pilot)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/AllWorldIT/omp-pilot)](https://open-vsx.org/extension/AllWorldIT/omp-pilot)
[![License: MIT](https://img.shields.io/badge/License-MIT-green)](#license-and-credits)

**OMP Pilot** is a VS Code extension that runs [Oh-My-Pi](https://omp.sh)
with the models and tools you’ve configured in OMP. Send selected code or
terminal output to OMP in chat, then review its edits as diffs in the editor.

[Start your first session](#start-your-first-session) · [Feature tour](#work-with-the-agent) · [All guides](docs/README.md)

## Work with the agent

### Give OMP the code and the error

A [new chat](docs/sessions-and-chat.md#start-with-an-empty-chat) shows the OMP Pilot
banner and starter prompts until the conversation begins.

Select **Add context** (the paperclip) or type `@` in chat to open the context
menu. Choose **@File…** to search the session’s files and attach one without
sending the draft. Choose **@Active File** for the current editor’s contents or
**@Editor Selection** for selected text. Pick **@Problems** for diagnostics,
**@Git Changes** for uncommitted changes, or **@Terminal Output** for a selected
error or recent command output. Type `@` and start a path to find an inline
reference, or use **Add to OMP Pilot Chat** on a file to insert one without
attaching it.

Select a file attachment or inline path pill to choose a replacement without
sending. An attachment stays an attachment, and an inline path stays inline.
Cancel to keep the original, or use the separate **×** to remove it.

[![The draft shows forecast-notes.txt, Editor Selection, an examples folder reference and other context pills above the message.](docs/screenshots/draft-context.png)](docs/screenshots/draft-context.png)

Check the chat footer for the active permission mode. With **Ask** selected,
the primary session requests approval for edits and commands by default, subject
to OMP’s per-tool rules. A preapproved tool may run without a fresh prompt, and
approving delegation does not require separate approval for every subagent action.
Choose **Plan** to limit an investigation to supported reads and searches.
If you spot a clue mid-turn, choose **Steer current turn** rather than starting over.

Here, the quick start skips dependency installation. The **edit** card shows
where OMP added `npm install` before `npm start`. **Diff** opens the change
from that tool call.

[![The README edit shows npm install and npm start in the inline diff. The chat is Ready, with Send options beside the Send arrow.](docs/screenshots/session-chat.png)](docs/screenshots/session-chat.png)

Select **Context** below the composer to see remaining tokens, **Compact now**,
or change **Auto-compaction**. [Check and manage context usage](docs/sessions-and-chat.md#check-context-usage).

The [Working indicator](docs/sessions-and-chat.md#while-omp-is-working) at the
end of the transcript shows one spinner with the latest nonblank provider
summary line when available.

Select the session title or path beside the status dot to jump to your last
prompt and pause **Follow output**. **Jump to latest** still goes to the last
output. With the transcript focused, use `Home` or `End` to reach either edge.
[Navigate the transcript and search its history](docs/sessions-and-chat.md#read-evidence-and-recover-history).

Expand a Bash or Eval card to read the full script with [syntax highlighting](docs/sessions-and-chat.md#read-evidence-and-recover-history).

[Editor context and chat controls](docs/sessions-and-chat.md#give-omp-editor-context) · [Permission modes](docs/how-it-works.md#workspace-trust-and-permissions)

### Arm a one-shot model handoff

Open the three-dot **Session actions** menu and choose **Prewalk…** next to
**Fast mode**. Arm a handoff to OMP’s configured model or disarm a pending one
without sending your draft or switching models immediately.
[Prewalk availability and commands](docs/sessions-and-chat.md#arm-a-model-handoff-with-prewalk)

[![OMP Pilot’s Prewalk submenu showing Arm Prewalk (/prewalk) and Disarm Prewalk (/prewalk off).](docs/screenshots/prewalk.png)](docs/screenshots/prewalk.png)

### See which session needs you

Choose [**Fork conversation**](docs/sessions-and-chat.md#fork-a-conversation) to
try a different approach in a new chat tab. **Sessions** nests forks under the
original. The conversations stay separate, but they share the same files.

Select one session and expand [**Changed Files**](docs/sessions-and-chat.md#see-one-sessions-changed-files)
below **Sessions**. The pane lists only that session’s files. Select a different
fork to see its files without changing which conversations are expanded.

[![Sessions shows a conversation and its fork. Changed Files lists the selected session’s README.md.](docs/screenshots/changed-files.png)](docs/screenshots/changed-files.png)

Use **Tasks** to order the work *inside* a session. Start its queue now or
schedule it for later. The **Sessions Board** shows work *across* sessions:
here, **Forecast validation** has the one running slot, **Release checklist**
is queued, and **Temperature units** is waiting for an answer. Open that
session’s chat to reply while the forecast check keeps running.

[![The Sessions Board shows Needs input, Working, Queued and Idle beside Tasks, where unfinished work comes before crossed-out completed items.](docs/screenshots/sessions-board.png)](docs/screenshots/sessions-board.png)

[Build a queue and clean up finished work in stopped sessions](docs/tasks-and-reviews.md#queue-work-in-vs-code) · [Schedule work and set the concurrency limit](docs/tasks-and-reviews.md#control-dispatch-and-inspect-the-board)

In chat, open **Questions (N)** above the composer to answer one question at a time.
When more than one step is pending, right-aligned arrows and a separate position
indicator help you navigate. The transcript shows read-only question summaries;
queued built-in ask forms can be previewed, but only the active form can be submitted.
Completed ask cards show the actual answer beside its question. [Learn more](docs/sessions-and-chat.md#answer-pending-questions).

[![The Questions bar shows the active form, 1 of 2, with a detail dropdown and Submit and Dismiss buttons. The read-only transcript above shows the earlier answer “Celsius only.”](docs/screenshots/chat-questions.png)](docs/screenshots/chat-questions.png)

### Review the patch before you merge

Give a session its own Git worktree to keep its edits out of your checkout.
Want two approaches to the same bug? **Best-of-N** sends the same brief to
separate worktrees. Compare each branch with its base before choosing one.

For a single file, **Show Changed Files…** compares the content before the
first *captured* edit with the live file. It can miss shell-only changes; use
[the Git comparison](docs/tasks-and-reviews.md#work-in-a-git-worktree) to review
the checkout.

[![VS Code’s Diff editor compares the captured README baseline with the current quick start, which adds the install step.](docs/screenshots/review-diff.png)](docs/screenshots/review-diff.png)

With **OMP 19 or newer**, you can also review a recorded before/after pair and
mark a file or hunk **Reviewed** without editing or staging it.
[Git worktrees](docs/tasks-and-reviews.md#work-in-a-git-worktree) · [Recorded changes](docs/tasks-and-reviews.md#review-recorded-changes)

Select a screenshot to view it at full size. The screenshots show OMP Pilot running
in VS Code in a sample workspace with scripted OMP responses.

## Start your first session

1. **Install OMP Pilot.** In desktop VS Code **1.143 or newer**, open a trusted
   folder and choose **Extensions → … → Install from VSIX…**. Select the
   versioned OMP Pilot package from [GitHub Releases](https://github.com/AllWorldIT/omp-pilot/releases), where each release lists its changes.
   For Remote-SSH, install it in the remote window.
2. **Connect OMP.** Run `omp --version` in the workspace terminal. If OMP is
   missing, install it on the workspace host; if it is installed but Pilot
   cannot find it, select the existing executable. See
   [OMP and provider setup](docs/getting-started.md#connect-omp-and-a-provider),
   including how to log in to a named profile.
3. **Try a first turn.** In the **OMP Pilot** Activity Bar view, choose **+**
   in **Sessions**. Select **Plan** and wait for **Mode: Plan** in the chat
   footer before sending a [read-only question](docs/getting-started.md#try-a-read-only-first-turn).
   Close the tab, then select that session again to reconnect.

[Installation, provider setup and the first-run walkthrough](docs/getting-started.md)

## Beyond the chat tab

- **Use OMP’s terminal UI.** Enter `/tui` in a live chat or use **Continue
  Session in omp’s Terminal UI** from the Sessions row. Pilot reserves that
  session, not the transcript. Close other writers before handing off.
  [Terminal handoff and its limits](docs/sessions-and-chat.md#pick-a-folder-and-reconnect)
- **Attach what’s hard to describe.** Paste a screenshot or drop a file into
  the composer. Active, unmuted voice streams audio from the machine running
  OMP, not your laptop over SSH, to a realtime service that can differ from
  your chat provider. If audio setup fails, the mic resets and chat shows the
  error details.
  [Attachments and voice](docs/sessions-and-chat.md#attach-files-or-use-voice)
- **Add terminal output to your draft.** Select output in the integrated
  terminal and choose **Send Terminal Selection to omp** from its context
  menu. [Editor and terminal context](docs/sessions-and-chat.md#give-omp-editor-context)
- **Find yesterday’s work.** **Search Session History…** searches saved user and
  assistant text. The **Usage Dashboard** summarizes recorded usage.
  [History and usage commands](docs/reference.md#session-commands)

## What runs where

Closing VS Code does not stop the session. The workspace machine must stay
awake; a reboot ends the running process. **Stop Session** stops the host; it
does not explicitly pause its queue or cancel a scheduled start. To prevent
automatic relaunch, choose **Pause Queue** in Tasks first and verify the
scheduled time is gone.

OMP owns the credentials. Prompts and attached context can reach your
configured provider, including unsaved editor text when dirty-buffer
attachment is enabled. [Processes, permissions and data](docs/how-it-works.md) ·
[Commands and settings](docs/reference.md) · [Troubleshooting](docs/troubleshooting.md)

## License and credits

OMP Pilot is an unofficial, independently maintained OMP integration, licensed
under MIT. Copyright 2026, AllWorldIT. See the [third-party notices](THIRD_PARTY_NOTICES.md)
for upstream attribution and retained licenses.
