---
description: Show whether Claude Code is currently blocking your computer from sleeping, and list active keep-awake workers.
---

Run the keep-awake status command and show its output to the user verbatim. Do not summarize
or interpret beyond a one-line confirmation.

Run this command:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/dispatch.mjs" status
```

The output reports the detected environment (win32 / wsl / darwin / linux), whether system
sleep is currently blocked and whether the display is being kept on, and any active keep-awake
worker locks with their session id, platform, PID, and liveness. On WSL2 the power state is the
Windows **host** state (queried over interop). On Linux it also names the resolved inhibit
backend and which inhibition each worker holds: a suspend-only one (the default -- the screen
still dims, blanks and locks) or an idle one (`keep_display_on`, or no session bus). The blocked
verdict there comes from `systemd-inhibit --list` for an idle holder and from PowerDevil's policy
agent for a suspend-only one; PowerDevil defers every inhibition by five seconds before enforcing
it, so a check in the first moments of a turn can still read False. On macOS, and on Linux with
no inhibit backend available, the report says the backend is a no-op.
