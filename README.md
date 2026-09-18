# keep-awake

[![CI](https://github.com/juemerson-at-purestorage/claude-keep-awake/actions/workflows/ci.yml/badge.svg)](https://github.com/juemerson-at-purestorage/claude-keep-awake/actions/workflows/ci.yml)

A [Claude Code](https://code.claude.com) plugin that keeps your **computer** from going to
sleep while Claude is working, and lets it sleep normally again as soon as the turn ends.

If you kick off a long task and walk away, your machine no longer dozes off mid-run. It is
scoped per Claude session, so running several Claude windows at once is safe: one window
finishing never lets another window's machine sleep.

## Platform support

| Platform | Status | Mechanism |
|----------|--------|-----------|
| **Windows** | ✅ Implemented | `PowerSetRequest(PowerRequestSystemRequired)` held by a detached `powershell.exe` |
| **WSL2** (on Windows) | ✅ Implemented | Delegates to the **Windows host** over interop (a keep-awake *inside* WSL2 can't stop the host sleeping) |
| **Linux** (bare metal) | ✅ Implemented | A detached holder taking `org.freedesktop.PowerManagement.Inhibit` — **automatic suspend only** — or `gnome-session-inhibit --inhibit suspend`, or a `systemd-inhibit` (or `elogind-inhibit`) **idle** inhibition |
| **macOS** | ⏳ Detected, no-op | Reserved for `caffeinate` — contributions welcome |

On macOS, and on Linux with none of the inhibit binaries installed, the plugin detects
the environment and exits cleanly (a harmless no-op), so it is safe to install anywhere.

### Requirements

**Node.js must be on your `PATH`.** Every hook runs through a single Node dispatcher
(`scripts/dispatch.mjs`), which is what lets one plugin work across Windows, WSL2, macOS, and
Linux. Node ships with npm installs of Claude Code; if you used the native installer without a
separate Node, install it:

- **Windows:** `winget install OpenJS.NodeJS`
- **macOS:** `brew install node`
- **Linux/WSL2:** your distro's package (e.g. `sudo apt install nodejs`)

If Node isn't present the hooks simply don't run — a benign, non-blocking no-op — and your
machine is never kept awake. (Need a pure-PowerShell, no-Node Windows build? Use the tagged
**v1.1.0** release.)

## How it works

A single Node dispatcher backs every hook and branches per environment — no `shell` field, so
the same `hooks.json` works everywhere:

- On **`UserPromptSubmit`** → `node dispatch.mjs block`: detect the environment, then start a
  detached, session-scoped *holder* that blocks idle system sleep.
- On **`Stop`** and **`SessionEnd`** → `node dispatch.mjs unblock`: stop that session's holder.

The dispatcher records each holder in a per-session JSON lock file
(`<os-temp>/claude-keep-awake/<session_id>.lock`) and releases by the recorded PID.

**Windows.** The holder is a detached `powershell.exe` (launched via `Start-Process`,
delivered as an `-EncodedCommand`) holding a
[`PowerSetRequest`](https://learn.microsoft.com/windows/win32/api/winnt/ne-winnt-power_request_type)
of type `PowerRequestSystemRequired`, which blocks automatic system sleep while still letting
the monitor dim. With [`keep_display_on`](#configuration) it also holds
`PowerRequestDisplayRequired`. Windows clears the request automatically when the holder exits.

**WSL2.** A keep-awake running *inside* WSL2 can't help — when Windows sleeps it suspends the
entire WSL2 VM, and `systemd-inhibit` inside the VM is useless. So the dispatcher delegates to
the **Windows host**: over [interop](https://learn.microsoft.com/windows/wsl/interop) it launches
the *same* `powershell.exe` holder on the host, captures the host's real PID, and on unblock
terminates it by PID (`Stop-Process` over interop). If interop is disabled, it degrades to a
benign no-op.

**Linux.** By default the holder blocks the desktop's **automatic suspend and nothing else**.
It is `node scripts/linux/inhibit-holder.mjs`, which takes an
[`org.freedesktop.PowerManagement.Inhibit`](https://www.freedesktop.org/wiki/Specifications/power-management-spec/)
inhibition — the freedesktop convention for *don't suspend automatically*, as opposed to
`org.freedesktop.ScreenSaver`, which is the one that keeps the screen lit. So your screen still
dims, blanks and locks on its normal timer while Claude works; only the machine is kept running.
On GNOME, which doesn't implement that interface, it's `gnome-session-inhibit --inhibit suspend`
(flag 4) instead. With [`keep_display_on`](#configuration) — or when there's no session bus to
talk to — the holder is a
[`systemd-inhibit`](https://www.freedesktop.org/software/systemd/man/systemd-inhibit.html)
holding `--what=idle --mode=block` instead: the inhibition a media player holds, which
suppresses the whole idle chain, screen included. If `systemd-inhibit` is absent that falls back
to `elogind-inhibit` (Void, Artix, Gentoo OpenRC, Devuan, Alpine; same CLI) and then to
`gnome-session-inhibit`; with nothing available at all it is a benign no-op.

| Holder | Idle suspend | Screen dim / blank / lock | `systemctl suspend` | Closing the lid |
|---|---|---|---|---|
| `PowerManagement.Inhibit`, `gnome-session-inhibit --inhibit suspend` (**default**) | blocked | **normal** | works | **suspends** |
| `systemd-inhibit --what=idle` (`keep_display_on`, or no session bus) | blocked | blocked | works | **suspends** |
| `--what=sleep --mode=block` (never used here) | blocked | normal | **refused** | **does nothing** |

**No backend ever inhibits `sleep`.** `--what=sleep --mode=block` tells logind to refuse suspend
outright, which takes away the power menu and the lid, so a laptop would sit in a bag running
hot. Every holder here leaves deliberate suspend working.

**Why a holder process rather than a call?** The inhibition is bound to the caller's bus name:
PowerDevil and friends watch it and release the moment it disappears. `dbus-send`, `qdbus` and
`busctl` all exit immediately, taking the inhibition with them — so the holder's job is to make
the call and then simply stay alive, and killing it is the release. It speaks the D-Bus wire
protocol directly (EXTERNAL auth, `Hello`, `Inhibit`, about 200 lines) because Node ships no
D-Bus binding and this plugin's one dependency is `node`.

The desktop is **not** guessed at. Anything with a session bus gets the suspend-only holder —
that interface is implemented by PowerDevil, XFCE, Cinnamon and MATE alike — and a desktop with
nothing behind it simply answers the call with an error. The holder then exits, and the
dispatcher re-launches on the idle inhibition. That direction is deliberate: an idle inhibition
where the narrow one was wanted only leaves the screen on, while holding nothing at all would
let the machine sleep mid-turn.

The inhibition names the session, so your desktop can tell you *which window* is holding the
machine awake rather than only that something is. On Plasma it appears in the battery applet's
inhibition list, as `Claude Code` — `Working on Test something (c4b94408)`:

```
$ qdbus --literal org.kde.Solid.PowerManagement /org/kde/Solid/PowerManagement/PolicyAgent \
    org.freedesktop.DBus.Properties.Get org.kde.Solid.PowerManagement.PolicyAgent ActiveInhibitions
"sleep", "Claude Code", "Working on Test something (c4b94408)", "block"
```

That `sleep` is PowerDevil's own word for *this blocks sleep, not screen locking* — the proof
that the narrow scope is what actually landed. Two caveats worth knowing: PowerDevil
[deliberately defers every inhibition by five seconds](https://invent.kde.org/plasma/powerdevil/-/blob/master/daemon/powerdevilpolicyagent.cpp)
before enforcing and listing it, so a status check in the first moments of a turn shows nothing
yet; and a suspend-only inhibition is not a logind one, so it never appears in `systemd-inhibit
--list` (that lists the `keep_display_on` holder, with the same name in its `WHY`).

The holder also renames itself, so the process table answers the same question:

```
$ pgrep -af 'Claude Code'
2892955 Claude Code: Working on Test something (c4b94408)
```

The name is the one `/status` shows, followed by a short session id in the style of a git short
SHA. The full id stays on the lock file and in `/keep-awake-status`. The name comes from the
transcript and Claude Code assigns it after the first exchange, so the opening turn of a new
session shows `Working on session c4b94408` instead. Note that this string is readable by every
user on the machine, and a session name is derived from what you typed.

### Robustness

- **Idempotent:** re-prompting in a session that already has a live holder just refreshes the
  lock; it never stacks duplicate holders.
- **Stale-lock reaping:** each `block` sweeps lock files whose recorded process is gone.
- **PID-reuse-safe release:** the holder's start time is captured at launch (`StartTime.Ticks`
  on Windows, field 22 of `/proc/<pid>/stat` on Linux) and `unblock` only terminates the PID if
  its live start time still matches — so a recycled PID belonging to an unrelated process is
  never signalled. On Linux the signal goes to the whole process *group*, because
  `systemd-inhibit` runs the backstop as a child that would otherwise be stranded.
- **Max-lifetime backstop:** if a session crashes without firing `Stop`/`SessionEnd`, its
  holder self-releases after a hard ceiling (default 8 hours) instead of surviving until reboot.
- **Hooks never block Claude:** the dispatcher wraps everything and always exits 0; a missing
  `node`/`powershell.exe`, disabled interop, or an unsupported OS all degrade to a no-op.

### When your machine sleeps vs. stays awake

The block is held only while a turn is actively running:

- **Claude is working** (thinking, running commands, including long-running commands and
  subagents) — the system stays awake.
- **The turn finishes with nothing left in flight** — the holder is released (on `Stop`), so
  your machine sleeps normally. Nothing to do; this is automatic, so walking away after Claude
  is done does *not* keep the machine up.
- **The turn finishes but background work is still running** — a backgrounded shell
  (`run_in_background`), subagent, workflow, teammate, MCP task, or a Monitor call polling an
  MCP tool — the machine **stays awake**. `Stop` reports that work in `background_tasks`, so
  the release is deferred until a later `Stop` finds nothing in flight. Without this the machine
  could idle-sleep in the middle of a background build, and it could not recover on its own:
  sleeping suspends the very task whose completion notification would have re-armed the holder.
  `SessionEnd` always releases regardless — once the session is gone nothing would ever come
  back to do it.

  Only work that ends on its own counts. A session that has published an artifact watches it
  for live updates for the rest of its life, and Claude Code reports that watch as a `monitor`
  task that is always `running`; holding for it would keep the machine up after every idle turn
  until the max-lifetime backstop. So the deferral is an allowlist of finite task kinds, and a
  `monitor` counts only when it names the MCP server or tool it is polling — the artifact watch
  never does. Housekeeping tasks and labels this version does not recognize release too, and
  the hook log names whatever was passed over (`keep-awake: releasing on Stop -- not holding
  for …`) so a wrong call is visible rather than silent.
- **Claude is paused mid-turn waiting for you to approve a permission prompt** — the machine
  **stays awake** while the prompt is pending. This is deliberate: Claude Code fires no hook
  at the instant you approve, and a pending permission prompt is indistinguishable from a
  long-running command in the hook stream, so releasing during the wait could let the machine
  sleep *in the middle of the command you just approved*. Staying awake is the safe choice. If
  you've stepped away and don't intend to approve, cancel the turn (Esc) — that returns to the
  waiting-for-prompt state above, and the machine can sleep.

## Install

```
/plugin marketplace add github:juemerson-at-purestorage/claude-keep-awake
/plugin install keep-awake@claude-keep-awake
```

> The repository is both the plugin and its own marketplace, so a single
> `marketplace add` is enough.

Make sure [Node.js is installed](#requirements), then restart Claude Code (or reload) so the
hooks register. Nothing else to configure — there are no paths to set up.

## Configuration

The plugin works out of the box; these options are optional. Claude Code prompts for them
when you enable the plugin and stores them in your `settings.json` under `pluginConfigs`.

| Option | Default | What it does |
|--------|---------|--------------|
| **Keep the display on too** (`keep_display_on`) | off | Also keeps the monitor lit while Claude works, not just the system awake. **Does not prevent the lock screen** on Windows (see below). On Linux it switches the holder from the suspend-only inhibition to an idle one, which does also suppress blanking and (on Plasma) the lock screen. |
| **Max keep-awake hours** (`max_lifetime_hours`) | `8` | Safety backstop: a holder self-releases after this many hours (range 1–24) if a session ever crashes without cleaning up. No normal turn comes close. |

> **On Windows, `keep_display_on` keeps the screen powered, not unlocked.** It prevents the
> monitor from dimming/turning off on the power-idle timer, but it does **not** stop your
> screensaver or your organization's inactivity policy from locking the machine — those run off
> the *input*-idle timer, which power requests don't touch. So expect: system never sleeps,
> screen stays on, but the machine can still lock.
>
> **On Linux the option changes which inhibition is held.** Off (the default), the holder blocks
> automatic suspend only and your screen dims, blanks and locks on its normal timer. On, the
> holder is a logind *idle* inhibition — there is a single idle notion there, so keeping the
> display on necessarily suppresses blanking and, on Plasma, the screen lock as well. With no
> session bus in the environment the idle inhibition is all there is, and the screen stays on
> either way.

**Changing options later:** Claude Code captures these at *enable* time and doesn't yet
offer an in-place editor. To change them, either re-enable the plugin via `/plugin`, or edit
the `pluginConfigs["keep-awake@claude-keep-awake"].options` block in your `settings.json`
directly.

## Verify it works

Run the bundled status command (no admin needed):

```
/keep-awake-status
```

or directly:

```
node "<plugin-root>/scripts/dispatch.mjs" status
```

It reports the detected environment, a `System sleep blocked : True/False` verdict (the
Windows **host** state on WSL2; on Linux the live `--list` verdict, or PowerDevil's answer when
the suspend-only holder is in use — which lags a launch by PowerDevil's five-second delay), whether the display is being kept on, and any active holders
with their session name, session id, platform, PID, liveness, and which of the two inhibitions
each one holds. On Linux it also names the resolved backend. The decisive test is differential —
submit a prompt and you should see `True` while Claude works, returning to `False` after the
turn ends.

## Limitations

- macOS is not implemented yet (clean no-op there) — contributions welcome.
- A holder orphaned by a hard crash persists until the max-lifetime backstop fires (default
  8 hours, configurable; the next prompt in any session also reaps it once its process is gone).
- On Windows, never prevents the **lock screen** — only system sleep and (optionally)
  display-off. On Linux the default holder doesn't either; `keep_display_on` switches to an idle
  inhibition, which does suppress the Plasma lock screen as a side-effect. See
  [Configuration](#configuration).
- The suspend-only inhibition is not visible to `systemd-inhibit --list` (it isn't a logind
  inhibition) and, on Plasma, takes five seconds to appear in the applet — PowerDevil defers
  every inhibition that long before enforcing it.
- On Windows and Linux alike, blocks *system* sleep only by default and lets the display turn
  off; set `keep_display_on` to keep the monitor lit as well. Where there is no session bus to
  talk to, the Linux idle inhibition is the only option and the display is covered either way.
- On Linux, never blocks a *deliberate* suspend. Closing the lid or picking Sleep from the
  power menu still suspends the machine, mid-turn, exactly as it does while a video is playing.
- Requires Node.js on `PATH` (see [Requirements](#requirements)).

## Architecture & contributing

Everything routes through the Node dispatcher; the decision logic is pure and unit-tested,
and the side effects are concentrated in one file:

```
scripts/
  dispatch.mjs          universal entry: stdin → session id, detect env, run the lock model
  lib/core.mjs          pure helpers: detection, option parsing, locks, holder/launcher, status
  lib/dispatch-core.mjs orchestration: planHolder() + runDispatch() (dependency-injected)
  linux/inhibit-holder.mjs  the suspend-only holder: a minimal D-Bus client, no dependencies
  windows/holder.ps1    the PowerSetRequest holder body (win32 + wsl, via -EncodedCommand)
  windows/probe-state.ps1  the power-state probe used by `status`
hooks/hooks.json        platform-agnostic hook wiring (node dispatch.mjs block|unblock)
tests/node/             node --test unit suite for the dispatcher
tests/windows/          PSScriptAnalyzer settings for the remaining PowerShell
```

**Adding macOS** is a focused change: teach `planHolder()` in
`scripts/lib/dispatch-core.mjs` to return a holder for that environment instead of `null`, and
have `dispatch.mjs` launch/terminate it (the Linux backend is the worked example). The two
`userConfig` options map like this:

| Concept | Windows / WSL2 | Linux | macOS |
|---------|----------------|-------|-------|
| Block system sleep (always) | `PowerRequestSystemRequired` | `org.freedesktop.PowerManagement.Inhibit` / `gnome-session-inhibit --inhibit suspend`, else `systemd-inhibit --what=idle --mode=block` | `caffeinate -i` |
| `keep_display_on` | `PowerRequestDisplayRequired` | switches the holder to the idle inhibition (no separate flag) | `caffeinate -d` |
| `max_lifetime_hours` backstop | holder self-exit timer | duration of the wrapped `sleep` | `caffeinate -t` |

Notes: neither `systemd-inhibit` nor `caffeinate` has a way to hold an inhibition without
wrapping a command, so the backstop is the wrapped command's duration. `caffeinate -t` gives
macOS the same ceiling for free.

## Development

```bash
npm test        # node --test over tests/node/  (pure, runs on any OS)
```

Or directly: `node --test` (auto-discovers the `tests/node/` suite).

CI runs on every push and pull request ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)):

- **Validate manifests** (platform-neutral): every `*.json` parses, and `plugin.json` /
  `marketplace.json` / `package.json` agree on the plugin name and version.
- **Node dispatcher tests**: `node --test` on Ubuntu and Windows.
- **Windows PowerShell lint**:
  [PSScriptAnalyzer](https://github.com/PowerShell/PSScriptAnalyzer) over `scripts/`.

The Linux suite (`tests/node/linux.test.mjs`) asserts the exact argv for every backend and
option permutation on any OS, round-trips the hand-rolled D-Bus marshalling against its own
decoder (a padding mistake surfaces there rather than as a silent disconnect), and adds two
integration tests. The first launches a real `systemd-inhibit`, finds it in `--list`, and checks
the group kill releases it; it skips itself unless `systemd-inhibit`/`elogind-inhibit` is
present, so it runs on the Ubuntu CI lane and is skipped on Windows. The second launches the
real holder against the live session bus and asserts it confirms its own inhibition, renames its
process, and — on Plasma — appears in PowerDevil's inhibition list under our own name as a
`sleep` (not `idle`) inhibition, then disappears when killed. It skips without a session bus,
and skips the PowerDevil half off Plasma.

The detached-holder *survival* across the hook process exiting is the one behavior that can
only be confirmed by a real plugin run (test harnesses reap background processes); the rest of
the lifecycle is covered by the Node suite and the [status](#verify-it-works) differential.

## License

[Apache-2.0](./LICENSE).
