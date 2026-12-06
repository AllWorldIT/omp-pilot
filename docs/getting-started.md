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

1. In the integrated terminal, run `omp --version`. If the command is missing,
   use **OMP Pilot: Install omp…** in the Command Palette. Inspect the proposed
   command before choosing **Run in Terminal** or **Copy Command**. The
   [OMP installation instructions](https://omp.sh) cover Bun and the agent.
2. If OMP works in a shell but OMP Pilot cannot find it, run **OMP Pilot: Set omp
   Executable Path…**, select the executable and run **OMP Pilot: Run Doctor**.
   The `ompPilot.path` setting belongs to the machine, not the repository.
3. Use **OMP Pilot: Run omp Setup** and, if your provider requires it, **OMP
   Pilot: Log In to a Model Provider**. Both open native OMP terminal flows.
   **OMP Pilot: Browse Models…** lists models available to that installation.
   Provider credentials belong to OMP, not to OMP Pilot settings.

For Remote-SSH, these steps happen on the **remote machine**. An `omp` binary
or provider login on your laptop does not configure the remote extension host.

## Try a read-only first turn

1. Open **OMP Pilot** in the Activity Bar. In **Sessions**, choose **+**
   (**OMP Pilot: New Session**) and pick the working folder if asked.
2. Ask a question about a file you know is there, for example: “Read README.md
   and tell me how to run this project. Do not change any files.” Review any
   approval request before answering. A prompt is not a permission boundary;
   see [how permission modes work](how-it-works.md).
3. Inspect the reply and expand the tool card to see what OMP actually read.
   Close the chat, then select the same entry in **Sessions**. Reopening it
   reconnects to the existing session; it does not resend your prompt.
4. To keep OMP stopped, use **Pause Queue** in Tasks if auto-run is enabled or
   a start is scheduled. Check that the scheduled time clears, then run **OMP
   Pilot: Stop Session**. Stop alone preserves that schedule; closing chat or
   VS Code does not stop the host. Use **Resume Session** to continue later.

Next: [attach a selection or steer a busy session](sessions-and-chat.md),
[queue a task and review its changes](tasks-and-reviews.md), or
[diagnose startup and authentication problems](troubleshooting.md).
