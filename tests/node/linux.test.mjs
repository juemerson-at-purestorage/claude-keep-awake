import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, constants, existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';

import {
  LINUX_INHIBIT_WHO,
  LINUX_INHIBIT_BACKENDS,
  LINUX_DBUS_BACKEND,
  LINUX_SESSION_API_DESKTOPS,
  desktopTokens,
  resolveLinuxInhibitor,
  resolveLinuxSuspendInhibitor,
  resolveLinuxHolder,
  buildBackstopCommand,
  buildLinuxHolderInvocation,
  buildLinuxReason,
  parseInhibitList,
  isIdleBlocked,
  parseProcStartTime,
} from '../../scripts/lib/core.mjs';
import { firstUnixBusAddress, encodeMethodCall, decodeMessages } from '../../scripts/linux/inhibit-holder.mjs';

// The Linux backend is built out of pure functions taking an injected `resolveBin`, so the full
// backend/config matrix is asserted here on any OS. Only the launch itself needs a real Linux
// host, and that is covered by the integration test at the bottom (skipped elsewhere).

// A fake PATH: `resolveBin` finds only the named binaries.
const pathWith = (...names) => (name) => (names.includes(name) ? `/usr/bin/${name}` : null);

// --- backend resolution order ---

test('resolveLinuxInhibitor: prefers systemd-inhibit when several are present', () => {
  const found = resolveLinuxInhibitor({ resolveBin: pathWith('systemd-inhibit', 'elogind-inhibit', 'gnome-session-inhibit') });
  assert.deepEqual(found, { name: 'systemd-inhibit', path: '/usr/bin/systemd-inhibit', scope: 'idle' });
});

test('resolveLinuxInhibitor: falls back to elogind-inhibit (Void/Artix/Devuan/Alpine)', () => {
  const found = resolveLinuxInhibitor({ resolveBin: pathWith('elogind-inhibit', 'gnome-session-inhibit') });
  assert.equal(found.name, 'elogind-inhibit');
});

test('resolveLinuxInhibitor: falls back to gnome-session-inhibit last', () => {
  assert.equal(resolveLinuxInhibitor({ resolveBin: pathWith('gnome-session-inhibit') }).name, 'gnome-session-inhibit');
});

test('resolveLinuxInhibitor: no backend installed -> null (caller degrades to a no-op)', () => {
  assert.equal(resolveLinuxInhibitor({ resolveBin: () => null }), null);
});

test('LINUX_INHIBIT_BACKENDS: the documented preference order', () => {
  assert.deepEqual(LINUX_INHIBIT_BACKENDS, ['systemd-inhibit', 'elogind-inhibit', 'gnome-session-inhibit']);
});

// --- desktop gating for the suspend-only (narrow) backends ---

test('desktopTokens: splits the colon list and compares case-insensitively', () => {
  assert.deepEqual(desktopTokens('ubuntu:GNOME'), ['UBUNTU', 'GNOME']);
  assert.deepEqual(desktopTokens('KDE'), ['KDE']);
  assert.deepEqual(desktopTokens('kde'), ['KDE']);
  assert.deepEqual(desktopTokens(''), []);
  assert.deepEqual(desktopTokens(undefined), []);
});

test('LINUX_SESSION_API_DESKTOPS: only GNOME gets a desktop-specific backend', () => {
  // Everything else goes through org.freedesktop.PowerManagement.Inhibit, which is not a
  // desktop-specific interface -- PowerDevil, XFCE, Cinnamon and MATE all implement it.
  assert.deepEqual(LINUX_SESSION_API_DESKTOPS, ['GNOME']);
});

test('resolveLinuxSuspendInhibitor: a session bus -> our own holder, scope system', () => {
  const found = resolveLinuxSuspendInhibitor({
    resolveBin: pathWith('systemd-inhibit'),
    desktop: 'KDE',
    hasSessionBus: true,
    holderScript: '/plugin/scripts/linux/inhibit-holder.mjs',
  });
  assert.deepEqual(found, {
    name: LINUX_DBUS_BACKEND,
    path: '/plugin/scripts/linux/inhibit-holder.mjs',
    scope: 'system',
  });
});

test('resolveLinuxSuspendInhibitor: the desktop is not guessed at -- any session bus qualifies', () => {
  // The bus call either works or comes back an error, and block() falls back on the latter.
  // That beats a desktop allowlist, which would exclude XFCE/Cinnamon/MATE for no reason.
  for (const desktop of ['KDE', 'XFCE', 'X-Cinnamon', 'MATE', 'sway', '']) {
    const found = resolveLinuxSuspendInhibitor({
      resolveBin: () => null,
      desktop,
      hasSessionBus: true,
      holderScript: '/plugin/holder.mjs',
    });
    assert.equal(found.name, LINUX_DBUS_BACKEND, `expected the holder on ${desktop || '(no desktop)'}`);
  }
});

test('resolveLinuxSuspendInhibitor: GNOME uses its own session API instead', () => {
  // GNOME does not implement org.freedesktop.PowerManagement; gnome-session-inhibit speaks to
  // gnome-session directly and carries the reason string just as well.
  const found = resolveLinuxSuspendInhibitor({
    resolveBin: pathWith('gnome-session-inhibit'),
    desktop: 'ubuntu:GNOME',
    hasSessionBus: true,
    holderScript: '/plugin/holder.mjs',
  });
  assert.equal(found.name, 'gnome-session-inhibit');
  assert.equal(found.scope, 'system');
});

test('resolveLinuxSuspendInhibitor: no session bus at all -> null (a tty, a bare service user)', () => {
  assert.equal(
    resolveLinuxSuspendInhibitor({
      resolveBin: pathWith('systemd-inhibit'),
      desktop: 'KDE',
      hasSessionBus: false,
      holderScript: '/plugin/holder.mjs',
    }),
    null,
  );
});

// --- resolveLinuxHolder: the scope decision, which is what keep_display_on now selects ---

const HOLDER_ARGS = { hasSessionBus: true, holderScript: '/plugin/holder.mjs' };

test('resolveLinuxHolder: default -> the suspend-only holder', () => {
  const holder = resolveLinuxHolder({
    ...HOLDER_ARGS,
    resolveBin: pathWith('systemd-inhibit'),
    desktop: 'KDE',
    keepDisplay: false,
  });
  assert.equal(holder.name, LINUX_DBUS_BACKEND);
  assert.equal(holder.scope, 'system');
});

test('resolveLinuxHolder: keep_display_on -> the idle inhibition instead', () => {
  const holder = resolveLinuxHolder({
    ...HOLDER_ARGS,
    resolveBin: pathWith('systemd-inhibit'),
    desktop: 'KDE',
    keepDisplay: true,
  });
  assert.equal(holder.name, 'systemd-inhibit');
  assert.equal(holder.scope, 'idle');
});

test('resolveLinuxHolder: no session bus falls back to the idle chain, never to nothing', () => {
  // Holding an idle inhibition where the narrow one was wanted only leaves the screen on.
  // Holding nothing would let the machine sleep mid-turn, which is the bug this plugin exists
  // to prevent -- so the fallback always goes this direction.
  const holder = resolveLinuxHolder({
    resolveBin: pathWith('systemd-inhibit'),
    desktop: 'sway',
    keepDisplay: false,
    hasSessionBus: false,
  });
  assert.equal(holder.name, 'systemd-inhibit');
  assert.equal(holder.scope, 'idle');
});

test('resolveLinuxHolder: nothing available at all -> null (benign no-op)', () => {
  assert.equal(
    resolveLinuxHolder({ resolveBin: () => null, desktop: 'KDE', keepDisplay: false, hasSessionBus: false }),
    null,
  );
});

// --- backstop command (max_lifetime_hours parity: systemd-inhibit has no timeout flag) ---

test('buildBackstopCommand: a sleep of maxHours in seconds', () => {
  assert.deepEqual(buildBackstopCommand({ maxHours: 8 }), ['sleep', '28800']);
  assert.deepEqual(buildBackstopCommand({ maxHours: 1 }), ['sleep', '3600']);
});

test('buildBackstopCommand: fractional hours round to whole seconds', () => {
  assert.deepEqual(buildBackstopCommand({ maxHours: 1.5 }), ['sleep', '5400']);
});

test('buildBackstopCommand: a non-finite maxHours throws rather than emitting garbage', () => {
  assert.throws(() => buildBackstopCommand({ maxHours: NaN }), TypeError);
});

// --- reason string (what desktop UIs render) ---

test('buildLinuxReason: reads as a continuation of WHO, not a repeat of it', () => {
  // Plasma's battery applet renders "<WHO> is blocking screen locking. (<WHY>)".
  assert.equal(buildLinuxReason({ sessionId: 'abc', keepDisplay: false }), 'Working on session abc');
});

test('buildLinuxReason: keep_display_on tags the reason so --list shows what was asked', () => {
  assert.equal(buildLinuxReason({ sessionId: 'abc', keepDisplay: true }), 'Working on session abc [display]');
});

// --- holder invocation per backend ---

const INHIBITOR = { name: 'systemd-inhibit', path: '/usr/bin/systemd-inhibit' };
const REASON = 'Working on session AAA';

test('buildLinuxHolderInvocation: systemd-inhibit argv (idle, block, who/why, backstop)', () => {
  const inv = buildLinuxHolderInvocation({ inhibitor: INHIBITOR, reason: REASON, maxHours: 8 });
  assert.equal(inv.command, '/usr/bin/systemd-inhibit');
  assert.deepEqual(inv.args, [
    '--what=idle',
    `--who=${LINUX_INHIBIT_WHO}`,
    `--why=${REASON}`,
    '--mode=block',
    'sleep',
    '28800',
  ]);
});

// This is the load-bearing assertion of the whole backend. `--what=sleep --mode=block` tells
// logind to refuse suspend outright, which takes away `systemctl suspend`, the power menu, and
// lid close. `idle` is the inhibition a media player holds: it stops the machine idling into
// suspend and leaves every deliberate suspend path working.
test('buildLinuxHolderInvocation: inhibits idle ONLY, never sleep', () => {
  for (const keepDisplay of [false, true]) {
    const inv = buildLinuxHolderInvocation({
      inhibitor: INHIBITOR,
      reason: buildLinuxReason({ sessionId: 'AAA', keepDisplay }),
      maxHours: 8,
    });
    const what = inv.args.find((a) => a.startsWith('--what='));
    assert.equal(what, '--what=idle');
    assert.ok(!what.includes('sleep'), 'a sleep inhibition would break lid close and `systemctl suspend`');
  }
});

test('buildLinuxHolderInvocation: an idle-scope holder carries its backend and scope', () => {
  const inv = buildLinuxHolderInvocation({ inhibitor: INHIBITOR, reason: 'r [display]', maxHours: 8 });
  assert.equal(inv.backend, 'systemd-inhibit');
  assert.equal(inv.scope, 'idle');
  // keep_display_on still tags the reason, which is what `systemd-inhibit --list` shows.
  assert.ok(inv.args.includes('--why=r [display]'));
});

// --- suspend-only holders: block automatic suspend, leave the screen to its own timer ---

const HOLDER = { name: LINUX_DBUS_BACKEND, path: '/plugin/holder.mjs', scope: 'system' };

test('buildLinuxHolderInvocation: the D-Bus holder runs under this node, carrying who and why', () => {
  const inv = buildLinuxHolderInvocation({
    inhibitor: HOLDER,
    reason: REASON,
    maxHours: 8,
    nodePath: '/usr/bin/node',
    readyFile: '/tmp/locks/AAA.ready',
  });
  assert.equal(inv.command, '/usr/bin/node');
  assert.deepEqual(inv.args, [
    '/plugin/holder.mjs',
    '--seconds', '28800',
    '--who', LINUX_INHIBIT_WHO,
    '--why', REASON,
    '--ready-file', '/tmp/locks/AAA.ready',
  ]);
  assert.equal(inv.scope, 'system');
  // block() needs the handshake file to tell "the desktop refused" from "still starting".
  assert.equal(inv.readyFile, '/tmp/locks/AAA.ready');
});

test('buildLinuxHolderInvocation: the holder names the session, which is the point of it', () => {
  // kde-inhibit reaches the same interface but hardcodes "Running Script" as the app name, so
  // Plasma's applet cannot say which window is holding the machine awake. Ours passes both.
  const inv = buildLinuxHolderInvocation({ inhibitor: HOLDER, reason: REASON, maxHours: 8, nodePath: 'node' });
  assert.ok(inv.args.includes(LINUX_INHIBIT_WHO), 'the WHO the applet lists');
  assert.ok(inv.args.includes(REASON), 'the WHY the applet lists');
  assert.ok(!inv.args.some((a) => a.includes('Running Script')));
});

test('buildLinuxHolderInvocation: no ready file -> the flag is simply absent', () => {
  const inv = buildLinuxHolderInvocation({ inhibitor: HOLDER, reason: REASON, maxHours: 1, nodePath: 'node' });
  assert.ok(!inv.args.includes('--ready-file'));
  assert.deepEqual(inv.args.slice(1, 3), ['--seconds', '3600']);
});

test('buildLinuxHolderInvocation: gnome narrow uses --inhibit suspend (flag 4), not idle (8)', () => {
  const inv = buildLinuxHolderInvocation({
    inhibitor: { name: 'gnome-session-inhibit', path: '/usr/bin/gnome-session-inhibit', scope: 'system' },
    reason: REASON,
    maxHours: 8,
  });
  assert.deepEqual(inv.args, [
    '--app-id',
    LINUX_INHIBIT_WHO,
    '--reason',
    REASON,
    '--inhibit',
    'suspend',
    'sleep',
    '28800',
  ]);
  assert.ok(!inv.args.includes('idle'), 'the idle flag is the one that also blanks and locks');
});

test('buildLinuxHolderInvocation: no suspend-only backend ever inhibits sleep either', () => {
  const gnome = { name: 'gnome-session-inhibit', path: '/g', scope: 'system' };
  const inv = buildLinuxHolderInvocation({ inhibitor: gnome, reason: REASON, maxHours: 8 });
  assert.ok(!inv.args.some((a) => a.includes('sleep:') || a === '--what=sleep'));
  // The backstop is still the wrapped command, so max_lifetime_hours holds for both scopes.
  assert.deepEqual(inv.args.slice(-2), ['sleep', '28800']);
  // The D-Bus holder has no command to wrap, so it takes the same ceiling as a duration.
  const held = buildLinuxHolderInvocation({ inhibitor: HOLDER, reason: REASON, maxHours: 8, nodePath: 'node' });
  assert.deepEqual(held.args.slice(1, 3), ['--seconds', '28800']);
});

test('buildLinuxHolderInvocation: elogind-inhibit shares the systemd CLI surface', () => {
  const inv = buildLinuxHolderInvocation({
    inhibitor: { name: 'elogind-inhibit', path: '/usr/bin/elogind-inhibit' },
    reason: REASON,
    maxHours: 2,
  });
  assert.equal(inv.command, '/usr/bin/elogind-inhibit');
  assert.ok(inv.args.includes('--what=idle'));
  assert.ok(inv.args.includes('--mode=block'));
  assert.deepEqual(inv.args.slice(-2), ['sleep', '7200']);
});

test('buildLinuxHolderInvocation: gnome-session-inhibit uses its own flag spelling', () => {
  const inv = buildLinuxHolderInvocation({
    inhibitor: { name: 'gnome-session-inhibit', path: '/usr/bin/gnome-session-inhibit' },
    reason: REASON,
    maxHours: 8,
  });
  assert.deepEqual(inv.args, [
    '--app-id',
    LINUX_INHIBIT_WHO,
    '--reason',
    REASON,
    '--inhibit',
    'idle',
    'sleep',
    '28800',
  ]);
  // `--inhibit suspend` would stop GNOME suspending on lid close; idle only, same as logind.
  assert.ok(!inv.args.includes('suspend'));
});

// --- `systemd-inhibit --list` parsing (the status differential) ---

const LIST = `WHO                          UID  USER PID  COMM            WHAT                          WHY                                     MODE
NetworkManager               0    root 1645 NetworkManager  sleep                         NetworkManager needs to turn off nets   delay
Claude Code                  1000 remi 4114007 systemd-inhibit idle                       Working on session AAA                  block
PowerDevil                   1000 remi 2930 org_kde_powerde handle-power-key:handle-lid-switch KDE handles power events           block

4 inhibitors listed.`;

test('parseInhibitList: reads every row, skipping the header and footer', () => {
  const rows = parseInhibitList(LIST);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.who), ['NetworkManager', 'Claude Code', 'PowerDevil']);
});

test('parseInhibitList: keeps multi-word WHO and WHY intact', () => {
  const ours = parseInhibitList(LIST).find((r) => r.who === LINUX_INHIBIT_WHO);
  assert.equal(ours.pid, 4114007);
  assert.equal(ours.comm, 'systemd-inhibit');
  assert.equal(ours.what, 'idle');
  assert.equal(ours.mode, 'block');
  assert.equal(ours.why, 'Working on session AAA');
});

test('parseInhibitList: garbage in -> empty list, not a throw', () => {
  assert.deepEqual(parseInhibitList('command not found'), []);
  assert.deepEqual(parseInhibitList(''), []);
  assert.deepEqual(parseInhibitList(null), []);
});

test('isIdleBlocked: true only for a blocking idle inhibitor', () => {
  assert.equal(isIdleBlocked(parseInhibitList(LIST)), true);
  assert.equal(isIdleBlocked([{ what: 'sleep', mode: 'block' }]), false);
  assert.equal(isIdleBlocked([{ what: 'idle', mode: 'delay' }]), false);
  assert.equal(isIdleBlocked([]), false);
});

test('isIdleBlocked: matches a whole element of a colon-joined WHAT, not a substring', () => {
  assert.equal(isIdleBlocked([{ what: 'sleep:idle', mode: 'block' }]), true);
  // "handle-lid-switch" contains no idle element, and neither does this decoy.
  assert.equal(isIdleBlocked([{ what: 'idleness', mode: 'block' }]), false);
});

// --- the holder's hand-rolled D-Bus wire format ---

test('firstUnixBusAddress: reads the socket path out of DBUS_SESSION_BUS_ADDRESS', () => {
  assert.equal(firstUnixBusAddress('unix:path=/run/user/1000/bus'), '/run/user/1000/bus');
  assert.equal(firstUnixBusAddress('unix:path=/run/user/1000/bus,guid=deadbeef'), '/run/user/1000/bus');
});

test('firstUnixBusAddress: abstract sockets get their leading NUL (the Linux namespace)', () => {
  assert.equal(firstUnixBusAddress('unix:abstract=/tmp/dbus-Ab12,guid=x'), '\0/tmp/dbus-Ab12');
});

test('firstUnixBusAddress: takes the first usable of several addresses; none -> null', () => {
  assert.equal(firstUnixBusAddress('tcp:host=localhost,port=1;unix:path=/run/bus'), '/run/bus');
  assert.equal(firstUnixBusAddress('tcp:host=localhost,port=1'), null);
  assert.equal(firstUnixBusAddress(''), null);
  assert.equal(firstUnixBusAddress(undefined), null);
});

test('encodeMethodCall/decodeMessages: a call survives its own round trip', () => {
  // Marshalling is all alignment rules, so encoding and decoding each other is the assertion
  // that matters: a padding mistake shows up here rather than as a silent bus disconnect.
  const body = Buffer.concat([
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(11); return b; })(),
    Buffer.from('Claude Code\0', 'utf8'),
  ]);
  const encoded = encodeMethodCall({
    serial: 2,
    path: '/org/freedesktop/PowerManagement/Inhibit',
    destination: 'org.freedesktop.PowerManagement',
    iface: 'org.freedesktop.PowerManagement.Inhibit',
    member: 'Inhibit',
    signature: 's',
    body,
  });
  assert.equal(encoded[0], 0x6c, 'little-endian marker');
  assert.equal(encoded[1], 1, 'METHOD_CALL');
  assert.equal(encoded.length % 8, 0, 'the body starts 8-aligned, so a padded call stays aligned');

  const { messages, rest } = decodeMessages(encoded);
  assert.equal(rest.length, 0);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 1);
  assert.equal(messages[0].fields[1], '/org/freedesktop/PowerManagement/Inhibit'); // PATH
  assert.equal(messages[0].fields[2], 'org.freedesktop.PowerManagement.Inhibit'); // INTERFACE
  assert.equal(messages[0].fields[3], 'Inhibit'); // MEMBER
  assert.equal(messages[0].fields[6], 'org.freedesktop.PowerManagement'); // DESTINATION
});

test('decodeMessages: a split stream yields nothing until the message is whole', () => {
  const one = encodeMethodCall({
    serial: 1, path: '/org/freedesktop/DBus', destination: 'org.freedesktop.DBus',
    iface: 'org.freedesktop.DBus', member: 'Hello',
  });
  const half = decodeMessages(one.subarray(0, one.length - 4));
  assert.equal(half.messages.length, 0);
  assert.equal(half.rest.length, one.length - 4, 'the partial message is handed back intact');

  // Two messages arriving in one read is the common case for Hello + Inhibit replies.
  const both = decodeMessages(Buffer.concat([one, one]));
  assert.equal(both.messages.length, 2);
  assert.equal(both.rest.length, 0);
});

// --- /proc/<pid>/stat field 22 (the PID-reuse-safe identity) ---

test('parseProcStartTime: reads field 22 as an exact string', () => {
  const stat = '4114007 (systemd-inhibit) S 1 4114007 4114007 0 -1 4194304 ' +
    // fields 9..21
    '511 0 0 0 1 0 0 0 20 0 1 0 ' +
    '60432625 12345 678 18446744073709551615';
  assert.equal(parseProcStartTime(stat), '60432625');
});

test('parseProcStartTime: tolerates a comm containing spaces and parens', () => {
  const stat = '77 (my (weird) proc) S 1 77 77 0 -1 4194304 ' +
    '511 0 0 0 1 0 0 0 20 0 1 0 ' +
    '99887766 1 2 3';
  assert.equal(parseProcStartTime(stat), '99887766');
});

test('parseProcStartTime: missing/garbled input -> null (never a wrong identity)', () => {
  assert.equal(parseProcStartTime(null), null);
  assert.equal(parseProcStartTime(''), null);
  assert.equal(parseProcStartTime('no parens here'), null);
  assert.equal(parseProcStartTime('1 (short) S 1 1'), null);
});

// ---------------------------------------------------------------------------
// Integration: a real inhibitor on a real host. Skipped everywhere else.
// ---------------------------------------------------------------------------

// A tiny local PATH scan: dispatch.mjs is deliberately not imported (it runs on invocation),
// and this keeps the test self-contained.
function realResolveBin(name) {
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

const realBin = process.platform === 'linux' ? resolveLinuxInhibitor({ resolveBin: realResolveBin }) : null;
// gnome-session-inhibit's `--list` has a different format we don't parse, so the assertions
// below only apply to the systemd/elogind backends.
const canIntegrate = Boolean(realBin) && realBin.name !== 'gnome-session-inhibit';

// PIDs whose parent is `ppid`, read straight from /proc (field 4 of stat, after the comm).
function childrenOf(ppid) {
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch {
      continue; // exited between readdir and read
    }
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (Number.parseInt(fields[1], 10) === ppid) found.push(Number.parseInt(entry, 10));
  }
  return found;
}

const settle = () => new Promise((r) => setTimeout(r, 500));

test('integration: a launched holder registers an idle inhibitor and releases on group kill', { skip: !canIntegrate }, async () => {
  const reason = buildLinuxReason({ sessionId: `test-${process.pid}`, keepDisplay: false });
  const inv = buildLinuxHolderInvocation({ inhibitor: realBin, reason, maxHours: 0.05 });

  const child = spawn(inv.command, inv.args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  assert.ok(child.pid, 'holder should launch');
  child.unref();

  const list = () => execFileSync(realBin.path, ['--list'], { encoding: 'utf8', env: { ...process.env, SYSTEMD_PAGER: 'cat' } });
  await settle();

  const rows = parseInhibitList(list());
  const ours = rows.find((r) => r.pid === child.pid);
  assert.ok(ours, 'our holder should appear in --list');
  // Exactly `idle`, not `sleep:idle`: the machine must still suspend on a lid close.
  assert.equal(ours.what, 'idle');
  assert.equal(ours.mode, 'block');
  assert.equal(ours.why, reason);
  assert.equal(ours.who, LINUX_INHIBIT_WHO);
  assert.ok(isIdleBlocked(rows));

  // The identity unblock verifies before signalling.
  const procStart = parseProcStartTime(readFileSync(`/proc/${child.pid}/stat`, 'utf8'));
  assert.match(procStart ?? '', /^\d+$/);

  // The wrapped backstop runs as a child of the inhibitor, which is why unblock signals the
  // whole group: killing the leader alone releases the inhibition but strands this process.
  const backstop = childrenOf(child.pid);
  assert.equal(backstop.length, 1, 'the inhibitor wraps exactly one backstop process');

  process.kill(-child.pid, 'SIGTERM');
  await settle();

  assert.ok(!parseInhibitList(list()).some((r) => r.pid === child.pid), 'inhibitor should be released');
  assert.throws(() => process.kill(backstop[0], 0), 'the wrapped backstop must not outlive the holder');
});

// ---------------------------------------------------------------------------
// Integration: the real holder against a real session bus. Skipped everywhere else.
// ---------------------------------------------------------------------------

// This is the load-bearing behaviour of the whole suspend-only path: the holder takes an
// org.freedesktop.PowerManagement.Inhibit inhibition under OUR name, and drops it when killed.
const HOLDER_SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'linux', 'inhibit-holder.mjs');
const canHold = process.platform === 'linux' && Boolean(process.env.DBUS_SESSION_BUS_ADDRESS);

const qdbusBin = canHold
  ? realResolveBin('qdbus6') || realResolveBin('qdbus') || realResolveBin('qdbus-qt6')
  : null;

// PowerDevil's inhibition list -- the one Plasma's battery applet renders. Returns the raw
// text, or '' when this desktop is not Plasma (the applet assertions then skip themselves).
function powerDevilInhibitions() {
  if (!qdbusBin) return '';
  try {
    return execFileSync(
      qdbusBin,
      [
        '--literal',
        'org.kde.Solid.PowerManagement',
        '/org/kde/Solid/PowerManagement/PolicyAgent',
        'org.freedesktop.DBus.Properties.Get',
        'org.kde.Solid.PowerManagement.PolicyAgent',
        'ActiveInhibitions',
      ],
      { encoding: 'utf8' },
    );
  } catch {
    return '';
  }
}

async function waitFor(predicate, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
}

test('integration: the holder takes a named suspend-only inhibition and releases it', { skip: !canHold }, async () => {
  const reason = buildLinuxReason({ sessionId: `test-${process.pid}`, sessionTitle: 'Holder integration' });
  const readyFile = join(tmpdir(), `claude-keep-awake-test-${process.pid}.ready`);
  const inv = buildLinuxHolderInvocation({
    inhibitor: { name: LINUX_DBUS_BACKEND, path: HOLDER_SCRIPT, scope: 'system' },
    reason,
    maxHours: 0.05,
    nodePath: process.execPath,
    readyFile,
  });

  const child = spawn(inv.command, inv.args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  assert.ok(child.pid, 'holder should launch');
  child.unref();

  try {
    // The handshake block() waits on: the holder confirms its own bus call.
    assert.ok(await waitFor(() => existsSync(readyFile), 5000), 'holder should confirm the inhibition');
    // And names the session in the process table, as the other backends do through their argv.
    const cmdline = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0');
    assert.equal(cmdline[0], `${LINUX_INHIBIT_WHO}: ${reason}`);

    // Only Plasma answers this; anywhere else the applet assertions skip themselves.
    if (powerDevilInhibitions().includes('a(ssssu)')) {
      // PowerDevil defers every inhibition by 5s before enforcing it, so this needs a real wait.
      assert.ok(
        await waitFor(() => powerDevilInhibitions().includes(reason)),
        'the inhibition should reach PowerDevil under our own reason string',
      );
      // "sleep", not "idle": the applet reads this as blocking sleep, leaving the screen alone.
      assert.match(powerDevilInhibitions(), new RegExp(`"sleep", "${LINUX_INHIBIT_WHO}", "${reason.replace(/[()]/g, '\\$&')}"`));
    }
  } finally {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      process.kill(child.pid, 'SIGTERM');
    }
    try {
      unlinkSync(readyFile);
    } catch {
      /* already gone */
    }
  }

  // Killing the holder drops the bus connection, which is what releases the inhibition.
  if (powerDevilInhibitions().includes('a(ssssu)')) {
    assert.ok(await waitFor(() => !powerDevilInhibitions().includes(reason)), 'inhibition should be released');
  }
});
