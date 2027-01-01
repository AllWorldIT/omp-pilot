# Tasks and reviews

Use **Tasks** to decide what OMP runs next, the **Sessions Board** to see which
sessions are working or waiting, and chat to inspect what OMP actually did.
Review file changes separately: a task marked **Done** is not a code review,
and a file marked **Reviewed** has not been restored or merged.

## Queue work in VS Code

1. Start a session in the intended folder. For edits you want to keep out of your
   main checkout, [start in a Git worktree](#work-in-a-git-worktree) first. For
   setup, see [Getting started](getting-started.md).
2. In the **OMP Pilot** activity view, open **Tasks** and choose **Add Task…**
   on the session row. Enter a title, or enter
   `Summarize the test layout :: find test folders; list the test commands` to
   add a checklist. Right-click the task and choose **Edit Details…** for scope
   and acceptance criteria.
3. Check the session name, task order and approval mode before running. Drag to
   reorder within the queue or use **Move Up** and **Move Down**. A move to
   another session creates a new pending task with its notes, checklist and
   options, not the previous run's history or files. Running and interrupted
   tasks cannot move between sessions. The destination needs one free slot per
   selected task (500 entries total, including finished tasks). Pilot removes
   the originals only after the destination saves the tasks, and holds the new
   tasks out of dispatch until it confirms removal. If a move is interrupted,
   inspect **both** queues and check for work already started. Do not retry the
   drag or run a held copy until you know which copy to keep.
4. Click the double-play button (**Start Queue**) on the session row. It turns
   green while auto-run is on. The queue stays on even when empty: new tasks
   run in order as soon as the session and scheduler are ready. Click the green
   button (**Pause Queue**) before adding work you don't want to start yet.
   **Run Now** moves a task to the front and also enables auto-run.
5. Use **Open Chat** from the task to inspect the session's response and tool
   output. Review the relevant diff before accepting edits or starting work
   that depends on them.

**Tasks** shows unfinished work first at each level: sessions, tasks, subtasks
and items in OMP's separate plan. This doesn't change which task runs next.
**Move Up** and **Move Down** reorder items within the unfinished or completed
portion of the list.

Completed items are checked off and crossed out. When every task in a nonempty
queue is done, the session name is crossed out too. Adding or reopening a task
removes the line from the session name. Skipped and failed tasks don't count
as done.

Choose **Tasks > … > Clear Finished Tasks** to remove done and skipped tasks
from **all stopped sessions in scope**, regardless of selection or filters in
**Sessions**. Live sessions are untouched. Pending, running and failed tasks
stay, along with their checklists.

If a stopped session had only done or skipped tasks, OMP Pilot asks once
before removing its record and snapshots. **Cancel** leaves all queues and
sessions unchanged. Pinned and archived sessions keep their records, as do
sessions that already had empty queues. Native OMP history and Git worktrees
stay in place. Both **Tasks** and **Sessions** refresh after cleanup.

Whether OMP is idle or working, click the down arrow next to **Send** and
select **Queue new task**. Press `Enter` or click **Queue task** to add just
this draft without changing how later messages are sent.
Use the first line for the title and optional checklist, and subsequent lines
for details. If the title or checklist would shorten the first line or change
its spacing, OMP Pilot keeps the full line in the details. In command text,
`::` stays literal rather than starting a checklist. You can also queue any
combination of [chat attachments](sessions-and-chat.md#attach-files-or-use-voice)
with or without text. OMP Pilot saves images and pasted or dropped files with
the task on the workspace machine. Files attached by path stay references:
keep them available until OMP reads them. Retries, duplicates and tasks moved
to another session keep their attachments.

To queue several drafts in a row, press `Alt+Enter` (`Option+Return` on macOS)
or `Ctrl/Cmd+Shift+Enter` for each one. You can also use `/queue` or `/task`
followed by your task. **Queue follow-up** puts a message in OMP's conversation
queue instead of creating a task.

![Working Send options with Queue new task selected for this draft and the Queue task confirmation button.](screenshots/send-options-working.png)

When you queue a task from chat, OMP Pilot expands prompt snippets and saves the current
[editor context](sessions-and-chat.md#give-omp-editor-context) with the task,
including any unsaved buffers enabled by `ompPilot.attachDirtyBuffers`.
Commands are queued as instructions, not run in the current turn. To focus the
**Tasks** view with `/tasks`, [send the command](sessions-and-chat.md#while-omp-is-working)
without selecting **Queue new task**.

**Task Options…** sets a model, thinking level, fresh context, automatic
retries or a time limit for a task. Fresh context starts a new OMP conversation,
not a fresh checkout. A time limit requests interruption; it does not undo
anything already done. Use retries only when another attempt is safe.

## Control dispatch and inspect the board

- Each session feeds one queued task at a time to OMP. Work must be due, the
  session must be ready and idle with its approval policy applied, and the
  scheduler must allow a start. Neither queue admission nor **Run Now**
  bypasses approvals or frees a slot.
- With one running session in scope, the **Tasks** toolbar shows that session's
  green double-play button when auto-run is on. With several running sessions,
  use the session row or pick a session from the toolbar's separate **Start
  Queue** and **Pause Queue** actions.
- **Pause Queue** stops future automatic dispatch in that session and clears its
  scheduled start. It does not interrupt the current task. Right-click the
  session row for **Schedule Queue Start…**. Enter
  `+30m` or a date and time to set when work becomes eligible, not a guaranteed
  start time. With an existing schedule:
  - **Change scheduled time…** replaces the time; auto-run stays off until due.
  - Dismiss the picker or time input to keep the current time and auto-run state.
  - **Cancel scheduled start** clears the time and leaves auto-run off.
  - **Start Queue** clears the time and enables auto-run now. It does not
    authorize replay of an interrupted entry.
- **OMP Pilot: Pause / Resume Queued Tasks** applies to the shared scheduler on
  the workspace host. It prevents new queued tasks from starting while letting
  running tasks finish. **OMP Pilot: Set Max Concurrent Queued Tasks…** limits
  how many sessions can run queued work at once (`0` is unlimited across
  sessions). Neither control gates ordinary chat messages or caps parallel work
  launched by other means.
- There is no dependency graph between tasks or sessions. Subtasks are a
  checklist sent with the parent prompt, not separate jobs or prerequisites.
  Queue order is not a verification gate. If one task needs a reviewed result
  from another, leave the dependent task out of an enabled queue until you have
  verified that result.

Run **OMP Pilot: Open Sessions Board** from the Command Palette, or use the
layout icon in the chat header. This Kanban board shows **session** cards, not
individual tasks. Use **Status** for **Needs input**, **Working**, **Queued**,
**Idle** and **Stopped**; **Queued** shows active sessions waiting for a scheduler
slot, not every session with pending tasks. **Lanes**, **Groups** and **Priority**
organize the same sessions. Reordering waiting sessions within **Queued** can
change their scheduler rank and priority, not the ordering inside their task
queues. Lane and group membership does not create dependencies or separate
checkouts. The board toolbar shows shared queue capacity or a scheduler error.
For a queue with pending tasks, check its state on the card: a paused queue will not start,
a scheduled queue has a start time, and an armed queue is enabled even if no
task is running yet. Open chat to inspect a session that needs input.
In **Groups** view, collapse a group to hide its cards and nested sections
without changing assignments or hiding cards in other groups.
Project swimlanes group sessions from the same repository, including sessions
started in subdirectories. Bulk actions accept up to 256 sessions at a time.
Deleting a shared lane keeps the sessions but clears their lane assignments,
including assignments outside the current workspace. At least one lane remains.

In the board filter, press `Down` to focus the first visible match. Collapsed
sections stay collapsed. `Escape` dismisses an open card or bulk-action menu
without clearing the selection. **Toggle full width** maximizes or restores
the board’s current editor group without moving its tabs.

![Tasks lists unfinished work above crossed-out completed tasks. The Sessions Board shows four sessions by status, with one running slot in use and one session waiting.](screenshots/sessions-board.png)

When a run fails and any configured retries are exhausted, OMP Pilot marks the task
failed and stops automatic dispatch for that queue. Inspect chat and any side
effects before choosing **Run Now** on the task or **Retry Failed Tasks** from
the session row's context menu. The latter returns failed entries to pending;
it does not start a paused queue. If a crash, reboot or storage failure leaves
an outcome uncertain, **Start Queue** does not authorize replay. An interrupted
task at the head of the pending work blocks later entries. Inspect its effects
before choosing how much work to retry:

- **Run Now** retries the selected entry and enables auto-run for the queue;
  it does not stop after that entry. With interrupted A, pending B, and
  interrupted C, running A lets B follow when eligible. C stays blocked.
- Setting or changing a scheduled start can clear **all ordinary interrupted
  entries in that session’s queue**. Review the count in the confirmation. If
  you accept, A and C both become eligible for replay when the schedule is
  due; a copy held after an uncertain move remains held. Dismissing the prompt
  leaves the markers and time unchanged.

If an older running host cannot verify replay approval, **Run Now** and setting
a start time refuse the edit, even when no task looks interrupted. Use
**Upgrade Session Host**, or pause the queue and stop/resume the session when
idle. Review the current entries before retrying.

External effects are not guaranteed to happen only once. Preserve reported
recovery markers and repair storage before restarting dispatch; see
[Troubleshooting](troubleshooting.md#recover-a-queue).

Closing VS Code does not stop a detached session. A reboot does stop its
processes. The private scheduler can launch stopped sessions with runnable work
when it is running. By default VS Code starts it on open; this does not install
anything to run at login. See [How it works](how-it-works.md) for background
scheduling and the optional Linux/macOS login service. Windows starts on demand.

## Inspect evidence and choose the right diff

The **Tasks** view tracks your queue, including status and available result
summaries. Checking a task, marking it **Done** or choosing **Skip** changes
queue state, not files. Chat's **Background tasks** disclosure shows live work,
including active subagents; an OMP `task` tool card and its child output are
evidence of work within a conversation, not queue entries. The **omp's plan**
checklist, when present in **Tasks**, is also separate from your queue. Neither a
status nor an assistant summary proves that edits are correct or that every side
effect was captured.

When chat has only a recent excerpt from a subagent, expand **Progress
snapshot** to read it. The **Partial** label distinguishes it from the task's
final output. **Snapshot source** shows the retained text before formatting.

|To see|Use|What is compared|
|---|---|---|
|What a particular tool call reported|**Diff** on the tool card, when available|Historical evidence for that call, not a live-file comparison.|
|How a tracked session file looks now|A **session history** row in **Changed Files**, `/changes` in chat, or **OMP Pilot: Review Changes**|The content before the first captured edit versus the live file. This is not a checkout-wide review or a rollback.|
|What OMP recorded for a specific change|**OMP Pilot: Review Recorded Changes…** → **Compare Recorded Change**|That journal entry's recorded before and after, independently of the current file.|
|What changed in a worktree relative to its Git base|**OMP Pilot: Compare Worktree Branch with Base**|The net change from the Git merge base to the working tree, plus nonignored untracked files. This is not a separate index diff.|

Select one session in **Sessions**, expand [**Changed Files**](sessions-and-chat.md#see-one-sessions-changed-files)
and select a **session history** row. Alternatively, run **OMP Pilot: Show
Changed Files…** and pick the session and file. **Session Start vs. Current**
puts the captured version on the left and the live file on the right.

A file changed only by a shell command may not appear in the session list. If
a shell command changes the file before the first captured edit, that shell
change is already part of the baseline. For checkout-wide review, use Git or
the [worktree comparison](#work-in-a-git-worktree).

![VS Code diff for the Weather Notes README: the old quick-start line on the left, and the new install and start commands on the right.](screenshots/review-diff.png)

### Review recorded changes

With system-installed OMP 19 or newer on the workspace host:

1. Run **OMP Pilot: Review Recorded Changes…** from the Command Palette or
   the session's context menu. Choose the session if prompted, then select
   a recording. In an eligible editor, **Review Recorded File…** or **Review
   Hunk…** CodeLens opens the same review actions. Use the command if CodeLens
   is not shown.
2. Choose **Compare Recorded Change** to inspect the historical pair in the
   VS Code Diff editor. Choose **Open File** or select a recorded row in
   **Changed Files** to open the live file when available. The live file can differ
   from the recording. A recording without its before/after content cannot
   supply a comparison.
3. When connected to the session, use **Mark File Reviewed** or select a hunk
   and choose **Mark Hunk Reviewed**. These change only review metadata. They
   do not save, edit, stage, commit or restore the file.

## Work in a Git worktree

Use **OMP Pilot: New Session in Git Worktree…** in a Git repository. Enter the
brief, choose a base, and select **Start working on it** to send the brief as the
first chat prompt or **Just open the chat** to name the session and branch without
sending it. On hosts with a fourth step, keep **Review only** unless you need
[guarded recorded restore](#restore-a-recorded-hunk-or-file). The worktree is a
separate checkout, not a sandbox or a backup for shell, network, database or
other external effects.

To try the same task in parallel, hover over a project row in **Sessions** and
select **+N** (**Best-of-N: Same Task in Parallel Worktrees…**) next to **+**.
Enter the task and choose the models, number of runs and base. Each run gets a
separate worktree without recorded restore.

Neither wizard publishes a conversation from its first task prompt. To share,
open the intended session and use `/share` or **Share Session…** to review the
possible recipients.

In **Sessions**, use **Open Worktree in New Window** to inspect the checkout or
**Compare Worktree Branch with Base** to open all changes or a selected file.
Pilot-created worktrees use their recorded base. If an adopted worktree has no
recorded base, Pilot finds the merge base using the primary checkout's current
branch (or its commit if `HEAD` is detached). Check the `branch vs base` title in
the picker: this fallback can show inherited commits as changes.

This compares against files on disk, not a separate view of staged changes. If
you staged a change but then reverted it only on disk, the comparison can omit
it. Check **Staged Changes** in Source Control or run `git diff --cached` before
a manual commit. Ignored untracked files are not listed, so do not use the
comparison to decide what is safe to remove.

Before reviewing the final diff, use **Pause Queue** in Tasks for **every
session sharing the checkout**. Verify that scheduled starts have cleared and
wait for active work to finish. Stop alone leaves schedules in place. Now
inspect the diff. **Merge Worktree Branch into Main Checkout…** names the
target branch in the main checkout. Commit or stash local changes there first.
Do not switch branches or change either reviewed revision while the prompt is
open. If the checkout, target branch or tip, source revision, or target
cleanliness has changed, Pilot refuses the merge. Review the current diff and
start the command again.

If the worktree has uncommitted changes, **Commit and Merge** stages from disk
again, including nonignored untracked files, and commits before the final merge
prompt. To commit only selected changes, review and commit them yourself.

**Remove Worktree and Session…** is a separate confirmed cleanup action. Preserve
wanted files first. Pilot checks for [native history](how-it-works.md#where-data-lives)
at risk before removing the checkout or its session record. It waits for known
sessions sharing the checkout and their processes to exit. The branch is kept unless you separately
confirm deletion. OMP Pilot does not automatically clean up adopted user resources;
on Windows, unverifiable launcher descendants prevent automatic removal. Check
for remaining processes before any manual cleanup. OMP Pilot cannot account for
unrelated external writers.

## Restore a recorded hunk or file

This is an opt-in editor operation, not a general undo. Only a **new**
OMP Pilot-managed worktree created through **New Session in Git Worktree…** can opt
in: on a supported workspace host, choose **Enable recorded restore** at step
**4 of 4** and use system-installed OMP 19 or newer. Existing sessions, shared
checkouts and Best-of-N cannot opt in. On Windows extension hosts the wizard has
three steps; new sessions are review only, and checkpoint file **Restore** and
**Redo** are unchanged.

Another VS Code window connected to the same session hides **Restore Hunk…**
and **Restore File…**, even if its chat is not open. **Compare Recorded Change**
still works. Close the other window to disconnect it, then reopen the review
actions in the window where you want to restore.

1. Pause the queue and let the session settle. Turn off VS Code **Auto Save**
   if you plan to restore more than one hunk. Open the live file in a visible
   normal text editor. Return to its review actions and choose **Restore Hunk…**
   for just that hunk, or **Restore File…** for the complete recorded before
   image, including Reviewed hunks.
2. Inspect the native Diff editor's proposed change to the live buffer. With
   that preview active, choose **Confirm Restore…** from the notification (or
   **OMP Pilot: Confirm Recorded Restore…** from the Command Palette), then
   **Restore in Editor**. If the file or session changes or the preview
   expires, start over with a new preview. Use **OMP Pilot: Cancel Recorded
   Restore** to abandon the preview without an edit.
3. If you want more hunks from the same recording, repeat the preview and
   confirmation in the same unsaved buffer without making other edits. Saving
   between hunks, including through Auto Save, prevents the next restore.
   Inspect the edited buffer before saving. OMP Pilot does not save it, and
   ordinary editor Undo can undo the edit. If OMP Pilot reports an uncertain
   outcome, inspect both the buffer and disk; it will not retry automatically.

Restore requires a complete, eligible recording of the latest supported edit
and an existing UTF-8 file. The file on disk must still contain the recorded
after image. The editor must match it for the first restore; for later hunks,
the editor must contain only the unsaved restores from that recording.
It does not recreate, delete, move or restore binary files. Older recordings
and entries imported on startup are for inspection, not restore. OMP Pilot refuses
restore if it cannot verify exclusive access among its own sessions and writers,
or if the session is busy, disconnected or in Plan mode. Work such as shell
commands, delegation or switching conversations can disable later restores for
that session because OMP Pilot can no longer establish a safe baseline. Do not use
recorded restore as a substitute for reviewing or backing up a worktree.

**OMP Pilot: Disable Recorded Restore for Session…** permanently disables
recorded restores after confirmation. Let any in-progress restore settle first;
resume the session if it is stopped. Comparisons and Reviewed state remain.
Checkpoint file **Restore** and **Redo** are unavailable in opted-in sessions,
even after disabling recorded restore. In other sessions, prompt checkpoints
(`/undo`, `/redo` or the chat controls) restore only captured file snapshots and
the conversation branch. Confirming an overwrite can replace a conflicting
saved change if it has not changed since the prompt. Cancel to leave it intact.
Dirty editor buffers and edits made after confirmation are not overwritten.
Checkpoints can report partial results; they are not a filesystem transaction or
a rollback of arbitrary external effects.

**Clean Up File Snapshots…** offers stopped sessions with snapshots whose last
saved session update is older than the cutoff. The command starts with the
configured cutoff (14 days by default), but you can enter a different number.
Opening a stopped chat does not reset its age. Review the confirmation before
deleting: cleanup can remove data needed for historical diffs and checkpoint
restores, not just a disposable cache.

Upgrade OMP Pilot and reload VS Code; use **OMP Pilot: Upgrade Session Host** for a
running older host or **OMP Pilot: Resume Session** for a stopped one. Upgrading
does not opt existing sessions in. Never reopen an opted-in session's data or
checkout with an older OMP Pilot build, even after disabling recorded restore: an
older build can bypass the restore safeguards.
