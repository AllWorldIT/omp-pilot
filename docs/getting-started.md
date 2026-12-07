# Install and start a session

You need desktop VS Code 1.143 or newer, a folder you trust on a real
filesystem and an OMP installation that supports protocol-v2 `rpc-ui`. OMP Pilot
is a client for OMP; installing the extension does not install the agent,
sign you in or choose a provider.

## Install OMP Pilot

1. In VS Code, open the folder where you want OMP to work. For Remote-SSH,
   connect to the host and open the remote folder **before** installing.
2. In **Extensions**, open the **…** menu, choose **Install from VSIX…** and
   select the `omp-pilot-<version>.vsix` file.
3. In a remote window, check that **OMP Pilot** is installed on the SSH host,
   not just under **Local**. If VS Code requests a reload, reload that window.
4. Grant Workspace Trust only if you intend to let OMP run commands, read files
   and make changes there. Restricted Mode and virtual filesystems are not
   supported. A Git checkout is useful for review, but not required for chat.

For a tagged build, the [GitHub Release](https://github.com/AllWorldIT/omp-pilot/releases)
describes that version. After installing it, open **OMP Pilot → Changelog** in
the Extensions view to read the changes since the previous stable release and
the earlier stable release history. Tagged versions show their Git dates in UTC.

## Connect OMP and a provider

1. In the workspace's integrated terminal, run `omp --version`. If OMP is not
   installed on that machine, use **OMP Pilot: Install omp…** in the Command
   Palette. Inspect the proposed command before choosing **Run in Terminal** or
   **Copy Command**. The [OMP installation instructions](https://omp.sh) cover
   Bun and the agent.
2. If OMP is installed but OMP Pilot cannot find it, run **OMP Pilot: Set omp
   Executable Path…** and select the existing executable. The `ompPilot.path`
   setting belongs to the machine, not the repository. If Pilot finds OMP but
   cannot run it, use **OMP Pilot: Run Doctor** and follow the reported error.
3. Use **OMP Pilot: Run omp Setup** and, if your provider requires it, **OMP
   Pilot: Log In to a Model Provider**. **OMP Pilot: Browse Models…** lists
   available models. These palette commands use OMP's default launch context;
   they do not inherit an explicit profile from the open chat. Provider
   credentials belong to OMP, not to OMP Pilot settings.

For Remote-SSH, these steps happen on the **remote machine**. An `omp` binary
or provider login on your laptop does not configure the remote extension host.

If a session uses a named OMP profile, use `/login` in that session when
available. **Plan** blocks `/login`; in that case, explicitly select the same
profile in native OMP on the workspace host and log in there. Check the models
in the affected session or in native OMP with that profile selected. A successful
login or model list from the default profile does not verify the named one.

## Try a read-only first turn

1. Open **OMP Pilot** in the Activity Bar. In **Sessions**, choose **+**
   (**OMP Pilot: New Session**) and pick the working folder if asked.
2. Open the mode picker in the chat footer, select **Plan**, and wait until the
   live footer says **Mode: Plan**. A ready **Auto** footer or a pending policy
   does not qualify. If the footer shows a policy error, use
   [permission troubleshooting](troubleshooting.md#resolve-permission-and-terminal-handoff-errors)
   before sending the question.
3. Ask a question about a file you know is there, for example: “Read README.md
   and tell me how to run this project. Do not change any files.” Review any
   approval request before answering. A prompt is not a permission boundary;
   see [how permission modes work](how-it-works.md#workspace-trust-and-permissions).
4. Inspect the reply and expand the tool card to see what OMP actually read.
   Close the chat, then select the same entry in **Sessions**. Reopening it
   reconnects to the existing session; it does not resend your prompt.
5. To keep OMP stopped, use **Pause Queue** in Tasks if auto-run is enabled or
   a start is scheduled. Check that the scheduled time clears, then run **OMP
   Pilot: Stop Session**. Stop alone preserves that schedule; closing chat or
   VS Code does not stop the host. Use **Resume Session** to continue later.

Ordinary **New Session** uses the configured launch arguments with any saved
project preset applied. **New Session with Options…** uses the wizard's choices
and extra arguments instead, even if you accept every default; it skips the
project preset. Model and mode choices not set by the launch arguments fall
back to the per-user Pilot defaults, then to OMP’s own settings. A new session
can start in **Auto**, and extra approval flags can override a wizard choice.
Check the live footer either way. See the
[launch defaults reference](reference.md#defaults-outside-vs-code-settings).

Next: [attach a selection or steer a busy session](sessions-and-chat.md),
[queue a task and review its changes](tasks-and-reviews.md), or
[diagnose startup and authentication problems](troubleshooting.md).
