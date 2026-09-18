# Changelog

All notable changes to this project are documented here. This project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Linux (bare metal) support.** `planHolder()` now returns a real holder on `linux`. By
  default it blocks the desktop's **automatic suspend and nothing else**, so the screen still
  dims, blanks and locks on its normal timer while Claude works. That is
  `scripts/linux/inhibit-holder.mjs` taking an `org.freedesktop.PowerManagement.Inhibit`
  inhibition -- the freedesktop convention for "do not suspend automatically", as opposed to
  `org.freedesktop.ScreenSaver`, which is the one that keeps the screen lit -- or, on GNOME,
  `gnome-session-inhibit --inhibit suspend` (flag 4). With `keep_display_on`, or with no session
  bus to talk to, the holder is a `systemd-inhibit --what=idle --mode=block` wrapping the
  max-lifetime backstop instead, falling back to `elogind-inhibit` (Void, Artix, Gentoo OpenRC,
  Devuan, Alpine; identical CLI) and then `gnome-session-inhibit`; with nothing available the
  behaviour is the previous benign no-op. No backend ever inhibits `sleep`, so `systemctl
  suspend`, the power menu and lid close all keep working under either scope.

  The inhibition is bound to the caller's bus name and released the moment it vanishes, so
  `dbus-send`/`qdbus`/`busctl` cannot hold one -- hence a holder process whose whole job, after
  the call, is to stay alive. It speaks the D-Bus wire protocol directly (EXTERNAL auth,
  `Hello`, `Inhibit`) because Node ships no D-Bus binding and the plugin's one dependency is
  `node`. Killing it is the release, exactly as with the other backends.

  The desktop is not guessed at: anything with a session bus gets the suspend-only holder (the
  interface is implemented by PowerDevil, XFCE, Cinnamon and MATE), and a desktop with nothing
  behind it answers with an error, whereupon the holder exits and `block()` re-launches on the
  idle inhibition. That direction is deliberate -- an idle inhibition where the narrow one was
  wanted merely leaves the screen on, while holding nothing at all would let the machine sleep
  mid-turn, the one thing this plugin exists to prevent.

  `keep_display_on` therefore means on Linux what it already meant on Windows -- keep the screen
  lit too -- instead of being a documented no-op. And the session name survives the narrower
  scope: because the holder makes the call itself, it passes our own WHO and WHY, so Plasma's
  battery applet lists `Claude Code` / `Working on Test something (c4b94408)` rather than the
  `Running Script` / `sleep` that `kde-inhibit` would register. The holder renames its own
  process to match, so `pgrep -af 'Claude Code'` answers the same question.

  Verified live on Plasma 6.6 / Wayland: the inhibition reaches PowerDevil under our own name as
  a `sleep` (not `idle`) inhibition -- PowerDevil's own word for "blocks sleep, not screen
  locking" -- and disappears when the holder is killed.
- **Linux `status` probe.** `/keep-awake-status` reports the resolved backend and which of the
  two inhibitions it would hold, a `System sleep blocked` verdict -- parsed from `systemd-inhibit
  --list` for an idle holder, read from PowerDevil's policy agent for a suspend-only one -- how
  many idle inhibitors Claude currently holds, and, per worker, the scope that worker actually
  took (they can differ: the option can change between sessions, and a narrow holder that could
  not take hold falls back to the idle one).
- **`tests/node/linux.test.mjs`**: argv assertions for every backend and option permutation, the
  scope decision, absent-backend fallback, backstop arithmetic, `--list` and `/proc` parsing, and
  a round trip of the hand-rolled D-Bus marshalling against its own decoder -- alignment being
  the one thing that fails silently. Plus two integration tests: one launches a real
  `systemd-inhibit` and confirms the group kill releases it (skipped without systemd/elogind),
  and one launches the real holder against the live session bus, checking that it confirms its
  own inhibition, renames its process, reaches PowerDevil under our name, and releases on kill
  (skipped without a session bus, and its PowerDevil half skipped off Plasma).
- **`tests/node/dispatch-core.test.mjs`**: the scope decision in `planHolder()`, and the
  verify-then-fall-back path in `block()` -- including that an unverifiable holder is kept rather
  than second-guessed, and that a replaced one is killed instead of left running under a lock
  pointing at its replacement.

- **Hold the machine awake through background work that outlives the turn.** `Stop` fires when
  the turn ends, which is not the same thing as the session being idle: a backgrounded shell
  (`run_in_background`), subagent, monitor or workflow keeps running past it, and the release was
  unconditional. Measured on Plasma 6: a background shell ran for ~39s with no inhibitor held at
  all, the machine free to idle-sleep the whole time. That failure could not self-heal either --
  sleeping suspends the very task whose completion notification would have re-armed the holder,
  so the session stays down until a human touches it.

  Claude Code's `Stop` payload already carries the signal: `background_tasks`, documented as
  "In-flight background work (running/pending + backgrounded) registered in this session. Lets
  hooks distinguish 'session is done' from 'session is paused waiting for background work to wake
  it'." `unblock` now defers when that array has a live entry, and a later `Stop` with nothing in
  flight does the release. Statuses are `pending | running | completed | failed | killed |
  paused`; anything unrecognized counts as in flight, so an unknown value errs toward staying
  awake rather than sleeping mid-task.

  `SessionEnd` still releases unconditionally -- the session is gone, so nothing would ever come
  back to do it -- and an older Claude Code that omits the field releases exactly as before.
- **`tests/node/background.test.mjs`**: the status matrix, absent/malformed payloads, the
  `SessionEnd`-always-releases rule, and log-line sanitization (a task description cannot forge
  a `keep-awake:` line).

- **The inhibit reason now names the session, not just its id.** `systemd-inhibit --list` used
  to read `Working on session c4b94408-3b66-4843-8d0f-a9ab78500c53`, which identifies the
  session precisely and tells you nothing about which window to go and look at -- the only
  question you have when two or three sessions are holding at once. It now leads with the
  session name and carries a short id after it, reading like a git log line:

  ```
  Working on Test something (c4b94408)
  ```

  The id is shortened the way git shortens a SHA: 36 characters of a one-line status field went
  on something nobody types out, and the first UUID segment is already enough to tell two
  sessions apart. The full id is still on the lock file and in `/keep-awake-status`. Nothing
  matches on this string (`status` counts our inhibitors by holder PID and `WHO`), so it is
  cosmetic by construction.

  The name comes from the `ai-title` record in the session transcript, reached via the
  `transcript_path` both hook payloads carry. Claude Code assigns it after the first exchange,
  so the first turn of a brand-new session has no name to show and prints exactly the string it
  always did. The name is read lazily, only when a holder is actually about to launch, so the
  idempotent path that every later turn takes never touches the file; and only the last 256 KB
  of the transcript is scanned (the record sits ~21 KB from EOF in practice). Windows gets the
  same treatment in `powercfg /requests`, and `/keep-awake-status` reports the name too.

  A name is model-authored text landing in a world-readable system string, so it is flattened to
  one line and capped at 60 characters.
- **`tests/node/session-name.test.mjs`**: transcript parsing (last record wins, truncated tail
  lines, decoy records), sanitization, both reason builders with and without a name, the argv
  wiring, and the assertion that the transcript is read once per holder rather than once per
  turn.

### Fixed
- **An artifact watch no longer holds the machine awake after the turn.** A session that has
  published an artifact keeps a live-updates watch open for the rest of its life, and Claude
  Code reports it to the `Stop` hook as a `monitor` task that is always `running`. The
  hold-through-background-work rule treated any in-flight task as work, so every `Stop` in such
  a session deferred the release and the holder ran to the max-lifetime backstop (eight hours
  by default) after the last turn had ended. The deferral is now an allowlist of task kinds
  that finish on their own -- `shell`, `subagent`, `workflow`, `teammate`, `MCP task`, and a
  `monitor` that names its MCP `server` or `tool` -- which is the one field that separates a
  finite Monitor call from the websocket watch (the payload exports no ambient flag).
  Housekeeping kinds and unrecognized labels release rather than hold, and any in-flight task
  passed over is named in the hook log.

### Changed
- **`keep_display_on`'s config-dialog description is now platform-accurate.** It previously
  read "Also keep the monitor lit ... the screen may still dim/turn off" on every platform,
  which is wrong on Linux: the idle inhibition already covers the display, so the toggle
  changes nothing there. `README.md` already said so; only `plugin.json` -- the text users
  actually see in `/plugin` -- was stale. Wording only; no behaviour change.

### Notes
- The inhibition is **`idle`, never `sleep`**, which is the same inhibition a media player
  holds while playing. It blocks idle sleep and screen blanking, and leaves every deliberate
  suspend path working: `systemctl suspend`, the power menu, and closing the lid all still
  suspend the machine. `--what=sleep --mode=block` would take those away, leaving a laptop
  running hot in a bag. Plasma's battery applet names the difference directly: an `idle`
  inhibition reads "is blocking screen locking", a `sleep:idle` one reads "is blocking sleep
  and screen locking".
- `keep_display_on` is not a separate lever on Linux: an idle inhibition already covers
  display-off, and on Plasma it suppresses the screen lock too. The option still tags the
  reason string shown by `systemd-inhibit --list`.
- PID-reuse safety uses field 22 of `/proc/<pid>/stat` as the identity, and `unblock` signals
  the process **group**: `systemd-inhibit` runs the backstop as a child, which killing the
  leader alone would strand.

## [1.2.0] - 2026-06-14

Cross-platform release. The plugin is no longer Windows-only: a single Node dispatcher backs
every hook and branches per environment.

### Added
- **WSL2 support.** A keep-awake running inside WSL2 cannot hold the host awake (the host
  suspends the whole VM on sleep), so the dispatcher delegates to the **Windows host** over
  interop: it launches a `powershell.exe` holder that holds `PowerSetRequest`, captures the
  real host PID, and releases it on unblock via `Stop-Process` over interop. Verified live
  (block from WSL keeps the host awake; unblock releases it).
- **Cross-platform environment detection** distinguishing `win32` / `wsl` / `darwin` /
  `linux`. WSL is detected via `WSL_INTEROP`/`WSL_DISTRO_NAME` or a `microsoft` marker in
  `/proc/sys/kernel/osrelease`, with interop confirmed via the `WSLInterop` binfmt entry.
- **Node test suite** (`tests/node/`, run with `node --test`): the dispatcher's logic
  (detection, option parsing, lock model, holder/launcher construction, status formatting) is
  pure and dependency-injected, so the full block/unblock/idempotent/sweep/isolation matrix
  runs as fast unit tests on every OS.
- **`status` action** for the dispatcher; `/keep-awake-status` is now cross-platform (reports
  the Windows **host** state on WSL2 via interop, and clearly says "no-op" on macOS/Linux).

### Changed
- **Hooks now invoke `node` instead of `powershell.exe` directly** (`node dispatch.mjs
  block|unblock`, no `shell` field). The Windows keep-awake behavior is otherwise unchanged
  and was re-verified live (clean `0→1→0` execution-state differential, idempotency,
  per-session isolation, `keep_display_on`).
- The PowerShell holder is delivered via `-EncodedCommand` (one source, no file-path/`wslpath`/
  UNC translation) and launched via `Start-Process` (the survival mechanism proven by v1.1.0).
- Lock files are now JSON (`{pid, platform, startedAt, procStart}`) and live in `os.tmpdir()/
  claude-keep-awake` (the same location as before on Windows). Override with the
  `CLAUDE_KEEP_AWAKE_DIR` env var.
- **PID-reuse safety is preserved** with a cross-platform mechanism: the holder's process
  start time is captured at launch (from the same `Start-Process -PassThru` result, no extra
  query) and stored as `procStart`. On `unblock`, the holder is terminated only if the live
  PID still has that exact start time — checked and killed in one PowerShell call. A recycled
  PID belonging to an unrelated process never matches and is never signalled. Block's fast
  path stays liveness-only (no added PowerShell calls).

### Removed
- The v1.1.0 PowerShell entry points (`block-sleep.ps1`, `unblock-sleep.ps1`,
  `keepawake-worker.ps1`, `_common.ps1`, `check-keepawake.ps1`) and their Pester tests. Their
  logic now lives in the Node dispatcher (`scripts/dispatch.mjs` + `scripts/lib/`) and the two
  remaining PowerShell files (`holder.ps1`, `probe-state.ps1`).

### ⚠️ Upgrading from 1.1.0
- **Node.js is now required on PATH.** It ships with npm installs of Claude Code; if you used
  the native installer without a separate Node, install it (`winget install OpenJS.NodeJS`,
  `brew install node`, or your distro's package). Without Node the hooks simply don't run
  (benign, non-blocking) and your machine is never kept awake.
- **Native-Windows-without-Node users:** v1.1.0 (pure PowerShell, no Node) remains available
  as a tagged release/download for this exact case.

## [1.1.0] - 2026-06-13

### Added
- User-configurable options via the plugin's `userConfig` (prompted by Claude Code at enable
  time; stored in `settings.json` under `pluginConfigs`):
  - **`keep_display_on`** (default off) - also holds `PowerRequestDisplayRequired` so the
    monitor stays lit, not just the system awake. Does not prevent the lock screen.
  - **`max_lifetime_hours`** (default 8, range 1-24) - makes the worker backstop configurable
    instead of hard-coded.
- `check-keepawake.ps1` / `/keep-awake-status` now also reports whether the display is being
  kept on (`ES_DISPLAY_REQUIRED`).
- Test + CI tooling (development-only; no runtime/behavior change):
  - Pester unit tests (`tests/windows/`) for the deterministic `_common.ps1` helpers -
    option parsing (`ConvertTo-BoolFlag`, `ConvertTo-LifetimeHours`, `Get-PluginOption`)
    and the PID-reuse guard's negative paths.
  - PSScriptAnalyzer lint with a project settings file
    (`tests/windows/PSScriptAnalyzerSettings.psd1`).
  - GitHub Actions CI (`.github/workflows/ci.yml`): a platform-neutral manifest-validation
    job (JSON parse + plugin/marketplace version agreement) and a Windows job running the
    lint and Pester suite.
- README "Development" section and CI badge documenting the per-platform `scripts/<os>` +
  `tests/<os>` layout and how to run the checks locally.

### Changed
- Worker identity is now verified by command line (`keepawake-worker.ps1` + `-SessionId`) via
  `Test-IsOurWorker`, replacing bare-PID trust. This guards stale-lock reaping, idempotency,
  and stop against Windows PID reuse, so a recycled PID can never cause an unrelated process
  to be killed.
- Options are read at runtime from the `CLAUDE_PLUGIN_OPTION_*` environment Claude Code
  exports, falling back to built-in defaults when unset, rather than being substituted into
  the hook command. This means the plugin never fails to run when an option is left
  unconfigured (e.g. the config dialog was skipped).
- `Get-SessionId` now assigns an explicit empty-string fallback in its catch block instead
  of swallowing errors silently (clearer intent; satisfies `PSAvoidUsingEmptyCatchBlock`).
  Behavior is unchanged - unreadable/non-JSON stdin still falls back to the `default` session.

### Documentation
- README: added a "Configuration" section and a "When your machine sleeps vs. stays awake"
  section documenting that mid-turn permission-prompt waits intentionally keep the machine
  awake (no reliable signal exists to release safely during them).

## [1.0.0] - 2026-06-13

### Added
- Initial release as a Claude Code plugin (`keep-awake`).
- Windows keep-awake via `PowerSetRequest(PowerRequestSystemRequired)`, held by a detached
  worker for the duration of a Claude turn.
- Per-session scoping via lock files (`%TEMP%\claude-keep-awake\<session_id>.lock`), making
  multiple concurrent Claude windows safe.
- Stale-lock reaping on each prompt and an 8-hour worker max-lifetime backstop for sessions
  that crash without firing `Stop`/`SessionEnd`.
- `/keep-awake-status` diagnostic command (and `check-keepawake.ps1`) that reports the live
  system execution state with no admin required.
