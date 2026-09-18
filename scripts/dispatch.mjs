#!/usr/bin/env node
// Universal cross-platform entry point for every claude-keep-awake hook.
//
// Invoked by hooks.json as:  node "${CLAUDE_PLUGIN_ROOT}/scripts/dispatch.mjs" <block|unblock>
// No `shell` field is used -- `node` is the single portable runtime that branches per-OS, so
// the same command works on Windows, WSL2, macOS, and Linux (see the v1.2.0 design notes).
//
// Responsibilities: read the hook's stdin JSON for the session id, detect the environment,
// read the user options, and run the per-session lock model (block/unblock). All real I/O is
// concentrated here; the decision logic lives in ./lib (pure, unit-tested).
//
// INVARIANT: a hook must never block Claude. Everything is wrapped so we ALWAYS exit 0, and we
// never emit a blocking decision. A missing `node`, missing `powershell.exe`, disabled WSL
// interop, or an unsupported OS all degrade to a benign no-op.

import { readFileSync, writeFileSync, unlinkSync, readdirSync, mkdirSync, utimesSync, accessSync, existsSync, openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  detectEnvironment,
  isInteropAvailable,
  extractSessionTitle,
  sessionIdFromHookInput,
  toBoolFlag,
  toLifetimeHours,
  serializeLock,
  parseLock,
  buildStartProcessLauncher,
  encodePowerShellCommand,
  parseHolderLaunch,
  buildVerifyAndKillCommand,
  parseProbeOutput,
  formatStatusReport,
  resolveLinuxHolder,
  LINUX_DBUS_BACKEND,
  parseInhibitList,
  isIdleBlocked,
  parseProcStartTime,
  parseHookInput,
  shouldDeferRelease,
  summarizeBackgroundTasks,
  LINUX_INHIBIT_WHO,
} from './lib/core.mjs';
import { runDispatch } from './lib/dispatch-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// Read a file as text, returning null on any failure (used both for /proc detection and the
// holder body). Detection MUST tolerate absence -- /proc does not exist on Windows.
function readFileText(path) {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

// Read the hook event JSON from stdin. Hooks deliver it on a closed pipe, so a synchronous
// read returns immediately; guard against a TTY (manual run) where it would otherwise block.
function readStdin() {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

// How much of a transcript's tail to scan for the session name. Claude Code re-emits the
// ai-title record on every re-title, so the newest one sits near the end: measured at 21-22 KB
// from EOF on 1.5 MB and 2.6 MB transcripts. 256 KB is an order of magnitude of headroom while
// keeping a hook off the path of reading a multi-megabyte file.
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

// Read the last chunk of the transcript, or null if anything at all goes wrong. The path comes
// from the hook payload (`transcript_path`, present on both UserPromptSubmit and Stop), so it is
// not ours to trust: absence, permissions and races all have to degrade to "no name".
function readTranscriptTail(path, bytes = TRANSCRIPT_TAIL_BYTES) {
  if (!path || typeof path !== 'string') return null;
  let fd = null;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    const length = Math.min(size, bytes);
    if (length <= 0) return null;
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf-8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch { /* ignore */ }
    }
  }
}

// Per-user lock dir. Overridable via CLAUDE_KEEP_AWAKE_DIR (used for isolated testing so we
// never collide with a real session's locks); defaults under the OS temp dir.
function lockDir() {
  const dir = process.env.CLAUDE_KEEP_AWAKE_DIR || join(tmpdir(), 'claude-keep-awake');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function lockPath(dir, sessionId) {
  return join(dir, `${sessionId}.lock`);
}

// fs-backed implementation of the lock store contract consumed by runDispatch.
function makeStore(dir) {
  return {
    list() {
      try {
        return readdirSync(dir)
          .filter((f) => f.endsWith('.lock'))
          .map((f) => f.slice(0, -'.lock'.length));
      } catch {
        return [];
      }
    },
    read(sessionId) {
      return parseLock(readFileText(lockPath(dir, sessionId)));
    },
    write(sessionId, record) {
      writeFileSync(lockPath(dir, sessionId), serializeLock(record));
    },
    remove(sessionId) {
      try {
        unlinkSync(lockPath(dir, sessionId));
      } catch {
        /* already gone */
      }
    },
    touch(sessionId) {
      try {
        const now = new Date();
        utimesSync(lockPath(dir, sessionId), now, now);
      } catch {
        /* lock vanished between read and touch; harmless */
      }
    },
  };
}

// Run a short PowerShell command, capturing stdout. On win32 this is the local powershell.exe;
// on wsl it is the host's powershell.exe over interop. Returns { status, stdout } (status null
// if the launch itself failed, e.g. powershell.exe not found / interop disabled).
function runPowerShell(command) {
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(command)], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { status: res.error ? null : res.status, stdout: res.stdout || '' };
}

// Launch the detached holder via Start-Process and return its identity { pid, procStart } (on
// wsl, the real Windows host PID + its start time). procStart is captured from the same
// -PassThru launch -- no extra process query. Returns null if the launch failed.
function launchHolder(invocation) {
  const { status, stdout } = runPowerShell(buildStartProcessLauncher(invocation));
  if (status !== 0) return null;
  const { pid, procStart } = parseHolderLaunch(stdout);
  return pid ? { pid, procStart } : null;
}

// ---------------------------------------------------------------------------
// Linux: PATH lookup, lid discovery, detached inhibitor launch
// ---------------------------------------------------------------------------

// Minimal `which`: first executable named `name` on PATH, or null. Avoids shelling out to
// which/command -v (one less process, and no shell quoting).
function resolveBin(name) {
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* not here; keep looking */
    }
  }
  return null;
}

// Launch the detached inhibitor and return its identity { pid, procStart }.
//
// - `detached: true` puts the holder in its own process group (so pgid === pid) AND detaches it
//   from this hook's lifetime, which is what lets it outlive the hook the way Start-Process
//   does on Windows.
// - `stdio: 'ignore'` is load-bearing: a detached child inheriting the hook's stdout pipe holds
//   that pipe open, and Claude Code waits for EOF -- the hook would appear to hang.
// - The 'error' listener is required too; an unhandled 'error' event on a ChildProcess throws.
function launchPosixHolder({ command, args, argv0 }) {
  try {
    const options = { detached: true, stdio: 'ignore' };
    // A backend with nowhere to put the session name (kde-inhibit takes no reason string)
    // carries it in argv[0] instead, so the process table says which window this holder is for.
    if (argv0) options.argv0 = argv0;
    const child = spawn(command, args, options);
    child.on('error', () => { /* exec failed; reported via the absent pid below */ });
    if (!child.pid) return null;
    child.unref();
    // uv_spawn has already fork+exec'd by the time spawn() returns, so /proc/<pid> exists.
    return { pid: child.pid, procStart: parseProcStartTime(readFileText(`/proc/${child.pid}/stat`)) };
  } catch {
    return null;
  }
}

// Liveness + termination, keyed by environment.
//   isAlive(pid): a cheap liveness probe used by block's sweep/idempotent fast path -- node's
//     process.kill(pid, 0) on win32 (no PowerShell), interop Get-Process on wsl.
//   kill(record): used only at unblock. Verifies the live PID still has the recorded start
//     time, then terminates -- in ONE PowerShell call, so a recycled PID belonging to an
//     unrelated process is never signalled (PID-reuse-safe), with no check-then-kill race.
function makeLifecycle(env) {
  const verifyAndKill = (record) => {
    if (!record || !record.pid) return;
    if (record.procStart === undefined || record.procStart === null) {
      // No identity captured (e.g. a pre-identity lock). Favor NOT killing over possibly
      // signalling the wrong process; the holder self-releases at its backstop.
      return;
    }
    runPowerShell(buildVerifyAndKillCommand(record.pid, record.procStart));
  };

  // Linux: same contract, /proc instead of PowerShell. The identity is the holder's start time
  // (field 22 of /proc/<pid>/stat), and the signal goes to the whole process GROUP:
  // systemd-inhibit forks the backstop command as a child, so terminating the leader alone
  // releases the inhibition but leaves that child running until its duration expires. Since the
  // holder was spawned detached, its pgid equals its pid.
  const verifyAndKillPosix = (record) => {
    if (!record || !record.pid) return;
    if (record.procStart === undefined || record.procStart === null) return;
    const live = parseProcStartTime(readFileText(`/proc/${record.pid}/stat`));
    if (live === null || live !== String(record.procStart)) return; // dead, or a recycled PID
    try {
      process.kill(-record.pid, 'SIGTERM');
    } catch {
      // Group signal refused (e.g. the leader already exited and the group is gone). Fall back
      // to the leader itself: that still releases the inhibition, which is the thing that
      // matters -- the orphaned backstop exits on its own timer.
      try {
        process.kill(record.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  };

  if (env === 'wsl') {
    return {
      isAlive: (pid) => runPowerShell(`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }`).status === 0,
      kill: verifyAndKill,
    };
  }

  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e && e.code === 'EPERM'; // exists, just not signallable by us
    }
  };

  if (env === 'linux') return { isAlive, kill: verifyAndKillPosix };
  return { isAlive, kill: verifyAndKill };
}

// PowerDevil's policy agent is the one place a Plasma session will say whether anything is
// blocking automatic suspend right now. It is the desktop analogue of the Windows
// SYSTEM_REQUIRED probe -- system-wide, so it answers "something is holding it", not "we are".
const KDE_POLICY_AGENT = [
  'org.kde.Solid.PowerManagement',
  '/org/kde/Solid/PowerManagement/PolicyAgent',
  'org.kde.Solid.PowerManagement.PolicyAgent.HasInhibition',
];
// PowerDevil::PolicyAgent::InterruptSession, the bit that gates automatic suspend. The screen
// half is a separate bit -- precisely the one a suspend-only holder does not set.
const KDE_INTERRUPT_SESSION = '1';

// Plasma 6 ships the Qt6 tool as `qdbus6` on some distros and plain `qdbus` on others.
function resolveQdbus() {
  return resolveBin('qdbus6') || resolveBin('qdbus') || resolveBin('qdbus-qt6');
}

// true / false / null when we cannot tell (no qdbus, or PowerDevil not answering).
function kdeSuspendInhibited() {
  const bin = resolveQdbus();
  if (!bin) return null;
  const res = spawnSync(bin, [...KDE_POLICY_AGENT, KDE_INTERRUPT_SESSION], { encoding: 'utf8', timeout: 3000 });
  if (res.error || res.status !== 0) return null;
  const out = String(res.stdout || '').trim();
  if (out === 'true') return true;
  if (out === 'false') return false;
  return null;
}

// Block the calling thread for `ms`. Used only on the once-per-session launch path, to give the
// desktop a beat to register a just-launched inhibition before we probe for it.
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* SharedArrayBuffer unavailable: skip the wait rather than fail the hook */
  }
}

// Did a just-launched suspend-only holder actually take hold? Our holder confirms its own bus
// call by creating its ready file, and exits when the call fails (nothing implements
// org.freedesktop.PowerManagement.Inhibit on this desktop). So: ready file -> yes, dead process
// -> no, still starting after the budget -> null, which block() reads as "leave it alone".
//
// Note this deliberately does NOT ask the desktop whether an inhibition is in effect: PowerDevil
// defers every inhibition by 5 seconds before enforcing it, so such a probe would report a false
// negative on every launch and would fall back to the idle inhibition every single time.
const HOLDER_HANDSHAKE_BUDGET_MS = 1500;

function verifyLinuxHolder({ invocation, pid }) {
  const readyFile = invocation && invocation.readyFile;
  if (!readyFile) return null; // a backend with no handshake to wait for
  try {
    for (let waited = 0; waited <= HOLDER_HANDSHAKE_BUDGET_MS; waited += 50) {
      if (existsSync(readyFile)) return true;
      try {
        process.kill(pid, 0);
      } catch (e) {
        if (!e || e.code !== 'EPERM') return false; // the holder gave up: no inhibition taken
      }
      sleepSync(50);
    }
    return null;
  } finally {
    try {
      unlinkSync(readyFile);
    } catch {
      /* never created, or already gone */
    }
  }
}

// Probe the live Linux inhibition state: which backend a block would use right now, whether
// anything is currently blocking sleep, and how much of it is ours. The verdict is the Linux
// analogue of the Windows SYSTEM_REQUIRED probe, so `/keep-awake-status` supports the same
// differential check (True while a turn runs, False after it ends). Two backends cannot answer
// it: gnome-session-inhibit's `--list` has a format we don't parse, and GNOME exposes no
// suspend-inhibition verdict at all, so there it is honestly reported as unknown.
function probeLinuxState({ lockPids, keepDisplay, desktop, hasSessionBus, holderScript }) {
  const holder = resolveLinuxHolder({ resolveBin, desktop, keepDisplay, hasSessionBus, holderScript });
  const notes = [];

  if (!holder) {
    notes.push('(No inhibit backend found: install systemd, elogind, or gnome-session-inhibit.)');
    return { supported: false, notes };
  }

  let systemBlocked = null;
  let ours = null;

  if (holder.scope === 'system') {
    // A suspend-only holder lives on the desktop's own bus interface, not in logind, so it never
    // appears in `systemd-inhibit --list`. On Plasma, PowerDevil's policy agent answers instead.
    systemBlocked = kdeSuspendInhibited();
    notes.push('(Suspend-only inhibition: the machine will not idle-suspend, and the screen still');
    notes.push(' dims, blanks and locks on its normal timer. Turn on keep_display_on to hold an');
    notes.push(' idle inhibition instead and keep the screen lit too.)');
    notes.push('(Held on org.freedesktop.PowerManagement.Inhibit, so it is absent from');
    notes.push(' `systemd-inhibit --list` and shows up in Plasma\'s battery applet instead, named');
    notes.push(' after the session. The verdict above is system-wide, and lags a launch by ~5s:');
    notes.push(' PowerDevil deliberately defers every inhibition before enforcing it.)');
  } else {
    if (holder.name !== 'gnome-session-inhibit') {
      const res = spawnSync(holder.path, ['--list'], {
        encoding: 'utf8',
        env: { ...process.env, SYSTEMD_PAGER: 'cat', SYSTEMD_COLORS: '0' },
      });
      if (!res.error && res.status === 0) {
        const rows = parseInhibitList(res.stdout);
        systemBlocked = isIdleBlocked(rows);
        // Match on the recorded holder PIDs, not on WHO: any other tool is free to register
        // under the same name, and counting those would overstate what this plugin is holding.
        ours = rows.filter((r) => lockPids.has(r.pid) && r.who === LINUX_INHIBIT_WHO).length;
      }
    }
    if (ours !== null) notes.push(`Idle inhibitors held by this plugin: ${ours}`);
    notes.push('(Idle inhibition, the kind a media player holds: blocks idle sleep and the screen');
    notes.push(' lock. Deliberate suspend still works, lid close included.)');
  }

  const scope = holder.scope === 'system' ? 'suspend only' : 'idle inhibition';
  const backend = holder.name === LINUX_DBUS_BACKEND
    ? 'org.freedesktop.PowerManagement.Inhibit (own holder)'
    : `${holder.name} (${holder.path})`;
  return { supported: true, backend: `${backend} -- ${scope}`, systemBlocked, notes };
}

// Read and print the cross-platform status report (the /keep-awake-status command). Writes to
// stdout so the user sees it; never throws out (a status read must not fail the session).
function runStatus(env, lifecycle, options) {
  const store = makeStore(lockDir());
  const locks = store.list().map((sessionId) => {
    const record = store.read(sessionId);
    return { sessionId, record, alive: record ? lifecycle.isAlive(record.pid) : false };
  });

  let state;
  if (env === 'win32' || env === 'wsl') {
    // Probe the live power state. On wsl this runs over interop and reports the HOST state.
    const probe = runPowerShell(readFileText(join(HERE, 'windows', 'probe-state.ps1')) ?? '');
    const parsed = parseProbeOutput(probe.stdout);
    state = { supported: true, ...parsed };
  } else if (env === 'linux') {
    state = probeLinuxState({
      lockPids: new Set(locks.map((l) => l.record && l.record.pid).filter(Boolean)),
      keepDisplay: options.keepDisplay,
      desktop: process.env.XDG_CURRENT_DESKTOP,
      hasSessionBus: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS),
      holderScript: join(HERE, 'linux', 'inhibit-holder.mjs'),
    });
  } else {
    state = { supported: false };
  }

  process.stdout.write(formatStatusReport({ env, state, locks, now: new Date() }) + '\n');
}

function main() {
  const action = process.argv[2];
  if (action !== 'block' && action !== 'unblock' && action !== 'status') {
    // Misconfigured hook command -- do nothing, but never fail.
    return;
  }

  const env = detectEnvironment({ platform: process.platform, env: process.env, readFileText });
  const lifecycle = makeLifecycle(env);

  // Read before the status branch too: on Linux keep_display_on chooses which of the two
  // inhibitions a block would hold, so status has to resolve the same backend.
  const options = {
    keepDisplay: toBoolFlag(process.env.CLAUDE_PLUGIN_OPTION_KEEP_DISPLAY_ON, false),
    maxHours: toLifetimeHours(process.env.CLAUDE_PLUGIN_OPTION_MAX_LIFETIME_HOURS, { default: 8, min: 1, max: 24 }),
  };

  if (action === 'status') {
    runStatus(env, lifecycle, options);
    return;
  }

  const raw = readStdin();
  const sessionId = sessionIdFromHookInput(raw);
  const input = parseHookInput(raw);

  // The holder's success handshake. Cleared before every launch so a file left behind by an
  // earlier holder can never be mistaken for this one confirming itself.
  const readyFile = join(lockDir(), `${sessionId}.ready`);
  try {
    unlinkSync(readyFile);
  } catch {
    /* nothing to clear */
  }

  const deps = {
    store: makeStore(lockDir()),
    isAlive: lifecycle.isAlive,
    // Windows and WSL2 launch through PowerShell's Start-Process; Linux spawns the inhibitor
    // directly (detached, its own process group).
    spawn: env === 'linux' ? launchPosixHolder : launchHolder,
    kill: lifecycle.kill,
    now: () => new Date(),
    log: (msg) => { try { process.stderr.write(`${msg}\n`); } catch { /* ignore */ } },
    holderBody: readFileText(join(HERE, 'windows', 'holder.ps1')) ?? '',
    // Called only when a holder is actually about to launch (see dispatch-core's block()).
    readSessionTitle: () => extractSessionTitle(readTranscriptTail(input && input.transcript_path)),
    interopAvailable: env === 'wsl' ? isInteropAvailable({ readFileText }) : false,
    resolveBin,
    // Linux holder wiring. The suspend-only backend is our own script, run by the same node
    // that is running this hook, and it reports success by creating the ready file.
    desktop: process.env.XDG_CURRENT_DESKTOP,
    hasSessionBus: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS),
    holderScript: join(HERE, 'linux', 'inhibit-holder.mjs'),
    nodePath: process.execPath,
    readyFile,
    verifyHolder: env === 'linux' ? verifyLinuxHolder : undefined,
  };

  // `Stop` fires when the turn ends, which is not the same thing as the session being idle: a
  // backgrounded shell or subagent keeps running past it. Hold the existing holder in that case
  // and let a later Stop (or SessionEnd) release it.
  if (action === 'unblock') {
    const { defer, tasks, ignored } = shouldDeferRelease(input);
    if (defer) {
      deps.store.touch(sessionId);
      deps.log(`keep-awake: holding through Stop -- ${tasks.length} background task(s) in flight: ${summarizeBackgroundTasks(tasks)}`);
      return;
    }
    // In-flight tasks that are not held for (a perpetual artifact watch, housekeeping, or a
    // label this version does not know) are still named, so the hook log shows exactly what
    // was passed over when the release turns out to have been wrong.
    if (ignored.length > 0) {
      deps.log(`keep-awake: releasing on Stop -- not holding for ${ignored.length} in-flight task(s): ${summarizeBackgroundTasks(ignored)}`);
    }
  }

  runDispatch({ action, env, sessionId, options, deps });
}

// Only run when invoked directly (keeps the module import-safe for any future test harness).
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch {
    // Last-resort guard: a hook must never break Claude.
  }
  process.exit(0);
}
