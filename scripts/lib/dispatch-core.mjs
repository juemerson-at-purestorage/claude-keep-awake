// Orchestration for the cross-platform dispatcher: choosing a platform holder and running
// the per-session lock model. Both functions are dependency-injected (no direct fs/process
// access), so the full block/unblock/idempotent/sweep/isolation matrix is exercised by fast
// unit tests with in-memory fakes, and dispatch.mjs supplies the real implementations.

import {
  buildReason,
  buildHolderPrelude,
  buildPowerShellHolderInvocation,
  resolveLinuxInhibitor,
  resolveLinuxHolder,
  buildLinuxHolderInvocation,
  buildLinuxReason,
} from './core.mjs';

// Decide how to hold the machine awake for a given environment, or return null when the
// environment has no working backend (so the caller degrades to a benign no-op).
//
//   win32          -> powershell.exe -EncodedCommand holding PowerSetRequest
//   wsl + interop  -> same, launched over WSL interop (holds the request on the HOST)
//   wsl, no interop-> null  (a keep-awake inside the WSL2 VM cannot hold the host awake)
//   linux          -> our own D-Bus holder (or gnome-session-inhibit) blocking automatic suspend
//                     only, or systemd-inhibit / elogind-inhibit / gnome-session-inhibit holding
//                     an idle inhibition, or null when none of them is available
//   darwin         -> null  (native backend not implemented yet; detected but no-op)
export function planHolder({
  env, sessionId, sessionTitle, keepDisplay, maxHours, holderBody, interopAvailable,
  resolveBin, desktop, hasSessionBus, holderScript, nodePath, readyFile,
}) {
  if (env === 'linux') {
    const holder = resolveLinuxHolder({ resolveBin, desktop, keepDisplay, hasSessionBus, holderScript });
    if (!holder) return null;
    const reason = buildLinuxReason({ sessionId, sessionTitle, keepDisplay });
    const invocation = buildLinuxHolderInvocation({ inhibitor: holder, reason, maxHours, nodePath, readyFile });
    // A suspend-only holder depends on something behind org.freedesktop.PowerManagement.Inhibit
    // (or GNOME's session API). Carry the idle-scope invocation with it so block() can re-launch
    // on that when the narrow one does not confirm itself: keeping the screen on is a nuisance,
    // sleeping mid-turn is the bug.
    if (invocation.scope === 'system') {
      const idle = resolveLinuxInhibitor({ resolveBin });
      if (idle) invocation.fallback = buildLinuxHolderInvocation({ inhibitor: idle, reason, maxHours, nodePath });
    }
    return invocation;
  }

  if (env === 'wsl' && !interopAvailable) return null;
  if (env !== 'win32' && env !== 'wsl') return null;

  const reason = buildReason({ sessionId, sessionTitle, keepDisplay });
  const prelude = buildHolderPrelude({ reason, keepDisplay, maxHours });
  const script = prelude + holderBody;
  return buildPowerShellHolderInvocation({ script });
}

// Run one dispatch action ('block' | 'unblock') for a session.
//
// deps: {
//   store: { list(), read(sid), write(sid, rec), remove(sid), touch(sid) },
//   isAlive(pid) -> bool,
//   spawn({command, args}) -> pid | null,   // detached holder launch
//   kill(pid) -> void,                       // best-effort terminate
//   now() -> Date,
//   log(msg) -> void,
//   holderBody: string,                      // contents of holder.ps1
//   interopAvailable?: bool,                 // wsl only
//   resolveBin?: (name) => path | null,      // linux only: PATH lookup for the inhibit binary
//   desktop?: string,                        // linux only: XDG_CURRENT_DESKTOP
//   hasSessionBus?: bool,                    // linux only: DBUS_SESSION_BUS_ADDRESS is set
//   holderScript?: string,                   // linux only: path to linux/inhibit-holder.mjs
//   nodePath?: string,                       // linux only: the node that runs that holder
//   readyFile?: string,                      // linux only: the holder's success handshake file
//   verifyHolder?: ({invocation, pid}) => bool|null,  // linux only: did the holder take hold?
// }
export function runDispatch({ action, env, sessionId, options, deps }) {
  if (action === 'unblock') return unblock({ sessionId, deps });
  return block({ env, sessionId, options, deps });
}

function block({ env, sessionId, options, deps }) {
  // 1) Sweep: drop any lock whose recorded holder PID is gone (crashed, self-released at the
  //    backstop, or a corrupt record). This is also how a stale lock for THIS session clears.
  for (const sid of deps.store.list()) {
    const rec = deps.store.read(sid);
    if (!rec || !deps.isAlive(rec.pid)) deps.store.remove(sid);
  }

  // 2) Idempotent: after the sweep, any surviving lock is live. If this session already has
  //    one, just refresh it and exit -- no second holder.
  const existing = deps.store.read(sessionId);
  if (existing) {
    deps.store.touch(sessionId);
    return { result: 'already-running', pid: existing.pid };
  }

  // 3) Pick a holder for this environment; null means there is nothing useful to run here.
  //    The session name is resolved lazily, here and not earlier, because reading it means
  //    touching the transcript file: every turn after the first takes the idempotent path above
  //    and never gets this far, so the common case pays nothing for it.
  const sessionTitle = typeof deps.readSessionTitle === 'function' ? deps.readSessionTitle() : '';
  let invocation = planHolder({
    env,
    sessionId,
    sessionTitle,
    keepDisplay: options.keepDisplay,
    maxHours: options.maxHours,
    holderBody: deps.holderBody,
    interopAvailable: deps.interopAvailable,
    resolveBin: deps.resolveBin,
    desktop: deps.desktop,
    hasSessionBus: deps.hasSessionBus,
    holderScript: deps.holderScript,
    nodePath: deps.nodePath,
    readyFile: deps.readyFile,
  });
  if (!invocation) {
    deps.log(`keep-awake: no backend for environment '${env}' -- not blocking sleep (no-op).`);
    return { result: 'noop', env };
  }

  // 4) Launch the detached holder. spawn returns the holder's identity { pid, procStart }; a
  //    failed launch (e.g. powershell.exe / node missing) is benign: log and exit without a
  //    lock so we never falsely report a block.
  let launched = deps.spawn(invocation);
  if (!launched || !launched.pid) {
    deps.log(`keep-awake: failed to launch holder for environment '${env}' -- not blocking sleep.`);
    return { result: 'spawn-failed', env };
  }

  // 4b) Verify a suspend-only holder actually took hold -- it confirms its own bus call, and
  //     exits when the call fails because nothing implements the interface here. Fall back to
  //     the idle inhibition when it plainly did not. `verifyHolder` returns null when it cannot
  //     tell (a backend that confirms nothing, or a handshake still in flight), and only an
  //     explicit false triggers the re-launch.
  if (invocation.scope === 'system' && invocation.fallback && typeof deps.verifyHolder === 'function') {
    if (deps.verifyHolder({ invocation, pid: launched.pid }) === false) {
      deps.kill({ pid: launched.pid, procStart: launched.procStart });
      deps.log(`keep-awake: ${invocation.backend} could not take a suspend-only inhibition -- falling back to an idle inhibition (the screen will stay on).`);
      invocation = invocation.fallback;
      launched = deps.spawn(invocation);
      if (!launched || !launched.pid) {
        deps.log(`keep-awake: failed to launch fallback holder for environment '${env}' -- not blocking sleep.`);
        return { result: 'spawn-failed', env };
      }
    }
  }

  // 5) Record the lock so unblock can find and release this exact holder. procStart (the
  //    holder's process start time) is the PID-reuse-safe identity unblock verifies before
  //    killing.
  const record = { pid: launched.pid, platform: env, startedAt: deps.now().toISOString(), procStart: launched.procStart };
  // Which inhibition this holder ended up holding ('system' or 'idle' on Linux). Recorded
  // because the fallback above can make it differ from what the current config would resolve.
  if (invocation.scope) record.scope = invocation.scope;
  // Recorded so `/keep-awake-status` can name the session too, and so it stays the name the
  // holder actually registered under even after the session is re-titled.
  if (sessionTitle) record.title = sessionTitle;
  deps.store.write(sessionId, record);
  return { result: 'started', pid: launched.pid };
}

function unblock({ sessionId, deps }) {
  const rec = deps.store.read(sessionId);
  if (!rec) return { result: 'not-running' };
  // Terminate the recorded holder; the OS releases its power request on process exit. kill
  // receives the whole record so it can confirm the live PID is still our holder (start-time
  // match) before signalling -- a recycled PID belonging to a stranger is left untouched.
  deps.kill(rec);
  deps.store.remove(sessionId);
  return { result: 'released', pid: rec.pid };
}
