# Review recorded changes

With system-installed OMP 19 or newer, run **OMP Pilot: Review Recorded Changes…**
from the Command Palette, pick a session and select a recording. Choose **Compare
Recorded Change** to see the journal's before and after, or **Open File** to open
the live file when available. Recorded rows in Sessions also open the live file.
Use **Review Recorded File…** or **Review Hunk…** CodeLens in the editor, or keep
using the Command Palette if CodeLens is off. **Mark File Reviewed** and
**Mark Hunk Reviewed** change review state, not file contents.

On Windows extension hosts, **OMP Pilot: New Session in Git Worktree…** ends
after three steps (task, base and start choice). New sessions are review only,
with no recorded restore option and no change to checkpoint file Restore/Redo.

On supported hosts, the native wizard adds step **4 of 4**. Accept **Review
only** (the default) to inspect without restoring, or explicitly select
**Enable recorded restore** to opt in for the new managed worktree. Existing
sessions, shared checkouts and Best-of-N cannot opt in.

In an eligible opted-in session, preview and confirm **Restore Hunk…** for one
hunk or **Restore File…** for the complete recorded before image, including
Reviewed hunks. OMP Pilot edits the buffer without saving it; VS Code Auto Save
still applies. Checkpoint file Restore/Redo is unavailable for that session.

Upgrade OMP Pilot and its session host rather than downgrading. Do not reopen an
opted-in session or its checkout in an older OMP Pilot build, even if recorded
restore was later disabled.

Tool-card **Diff** and `/changes` remain historical views. Prompt checkpoints
are separate.
