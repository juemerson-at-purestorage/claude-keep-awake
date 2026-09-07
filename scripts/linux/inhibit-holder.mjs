#!/usr/bin/env node
// The Linux suspend-only holder.
//
// Holds one `org.freedesktop.PowerManagement.Inhibit` inhibition -- the freedesktop convention
// for "do not suspend automatically", as distinct from `org.freedesktop.ScreenSaver`, which is
// the one that keeps the screen lit. So the machine stays up while Claude works and the screen
// still dims, blanks and locks on its normal timer.
//
// The inhibition lives exactly as long as this process's bus connection: PowerDevil (and every
// other implementation) watches the caller's bus name and releases when it vanishes. That is
// why this is a holder process at all rather than a call the hook could make and return from --
// `dbus-send`, `qdbus` and `busctl` all drop the inhibition the instant they exit.
//
// Speaking D-Bus by hand, over the session bus socket, is what lets the plugin keep its one
// hard dependency: `node`, and nothing else. Only two messages are ever sent (Hello, then
// Inhibit), so the marshalling below covers exactly the types those need.
//
// Usage: node inhibit-holder.mjs --seconds N --who WHO --why WHY [--ready-file PATH]
//
// Exit codes are the dispatcher's signal, so they are meaningful:
//   0  the backstop elapsed (max_lifetime_hours) -- a normal, self-limited end
//   2  bad arguments, or no session bus in the environment
//   3  the bus refused us: auth failed, nobody implements the interface, or it never replied
//
// On success the ready file is created (the dispatcher polls for it) and the process title
// becomes "<WHO>: <WHY>", so `ps` and `pgrep -af` name the session too.

import net from 'node:net';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HANDSHAKE_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key || !key.startsWith('--') || value === undefined) return null;
    opts[key.slice(2)] = value;
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Session bus address
// ---------------------------------------------------------------------------

// DBUS_SESSION_BUS_ADDRESS is a semicolon-separated list of addresses, each a transport plus
// comma-separated key=value pairs, e.g. "unix:path=/run/user/1000/bus,guid=abc". Abstract
// sockets (unix:abstract=NAME) are a Linux namespace outside the filesystem, addressed by a
// leading NUL byte -- which is exactly what node's net expects.
export function firstUnixBusAddress(raw) {
  for (const address of String(raw || '').split(';')) {
    for (const part of address.split(',')) {
      const path = /^(?:unix:)?path=(.+)$/.exec(part);
      if (path) return path[1];
      const abstract = /^(?:unix:)?abstract=(.+)$/.exec(part);
      if (abstract) return `\0${abstract[1]}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// D-Bus marshalling (little-endian; only the types Hello and Inhibit need)
// ---------------------------------------------------------------------------

// Every basic type is aligned to its own size and strings are NUL-terminated with the NUL
// outside the length, so a writer that tracks alignment is the whole of what's needed here.
class Writer {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  raw(buf) {
    this.chunks.push(buf);
    this.length += buf.length;
    return this;
  }

  align(n) {
    const pad = (n - (this.length % n)) % n;
    return pad ? this.raw(Buffer.alloc(pad)) : this;
  }

  byte(v) {
    return this.raw(Buffer.from([v]));
  }

  uint32(v) {
    this.align(4);
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(v >>> 0);
    return this.raw(buf);
  }

  // STRING / OBJECT_PATH: uint32 length, bytes, NUL.
  string(s) {
    const bytes = Buffer.from(String(s), 'utf8');
    return this.uint32(bytes.length).raw(bytes).byte(0);
  }

  // SIGNATURE: a single length byte instead of a uint32, otherwise the same.
  signature(s) {
    const bytes = Buffer.from(String(s), 'ascii');
    return this.byte(bytes.length).raw(bytes).byte(0);
  }

  toBuffer() {
    return Buffer.concat(this.chunks, this.length);
  }
}

// Header fields are an ARRAY of STRUCT(BYTE code, VARIANT value); structs align to 8.
const FIELD_PATH = 1;
const FIELD_INTERFACE = 2;
const FIELD_MEMBER = 3;
const FIELD_ERROR_NAME = 4;
const FIELD_REPLY_SERIAL = 5;
const FIELD_DESTINATION = 6;
const FIELD_SIGNATURE = 8;

function writeField(w, code, type, value) {
  w.align(8).byte(code).signature(type);
  if (type === 'g') w.signature(value);
  else if (type === 'u') w.uint32(value);
  else w.string(value); // 's' and 'o' marshal identically
}

export function encodeMethodCall({ serial, path, destination, iface, member, signature, body }) {
  const fields = new Writer();
  writeField(fields, FIELD_PATH, 'o', path);
  writeField(fields, FIELD_DESTINATION, 's', destination);
  writeField(fields, FIELD_INTERFACE, 's', iface);
  writeField(fields, FIELD_MEMBER, 's', member);
  if (signature) writeField(fields, FIELD_SIGNATURE, 'g', signature);

  const msg = new Writer();
  msg
    .byte(0x6c) // 'l': little-endian
    .byte(1) // METHOD_CALL
    .byte(0) // no flags (we want the replies)
    .byte(1) // protocol version
    .uint32(body ? body.length : 0)
    .uint32(serial)
    .uint32(fields.length)
    .raw(fields.toBuffer())
    .align(8); // the body always starts 8-aligned
  return body ? msg.raw(body).toBuffer() : msg.toBuffer();
}

// ---------------------------------------------------------------------------
// D-Bus unmarshalling (just enough to match a reply to the call that caused it)
// ---------------------------------------------------------------------------

// Split a stream buffer into complete messages. Returns { messages, rest }: a short tail is
// handed back so the caller can prepend it to the next chunk.
export function decodeMessages(buf) {
  const messages = [];
  let offset = 0;
  while (buf.length - offset >= 16) {
    const bodyLength = buf.readUInt32LE(offset + 4);
    const fieldsLength = buf.readUInt32LE(offset + 12);
    const headerLength = 16 + fieldsLength;
    const total = headerLength + ((8 - (headerLength % 8)) % 8) + bodyLength;
    if (buf.length - offset < total) break;
    const message = buf.subarray(offset, offset + total);
    messages.push({
      type: message[1],
      fields: parseHeaderFields(message.subarray(16, 16 + fieldsLength)),
    });
    offset += total;
  }
  return { messages, rest: buf.subarray(offset) };
}

function parseHeaderFields(buf) {
  const fields = {};
  let offset = 0;
  const align = (n) => {
    offset += (n - (offset % n)) % n;
  };
  while (offset < buf.length) {
    align(8);
    if (offset >= buf.length) break;
    const code = buf[offset++];
    const sigLength = buf[offset++];
    const type = buf.subarray(offset, offset + sigLength).toString('ascii');
    offset += sigLength + 1; // signature bytes, then their NUL
    if (type === 'u') {
      align(4);
      fields[code] = buf.readUInt32LE(offset);
      offset += 4;
    } else if (type === 's' || type === 'o' || type === 'g') {
      let length;
      if (type === 'g') {
        length = buf[offset];
        offset += 1;
      } else {
        align(4);
        length = buf.readUInt32LE(offset);
        offset += 4;
      }
      fields[code] = buf.subarray(offset, offset + length).toString('utf8');
      offset += length + 1; // the value's NUL
    } else {
      return fields; // a type we never ask for: stop rather than mis-parse the rest
    }
  }
  return fields;
}

// ---------------------------------------------------------------------------
// The holder
// ---------------------------------------------------------------------------

const MESSAGE_TYPE_RETURN = 2;
const MESSAGE_TYPE_ERROR = 3;

const HELLO_SERIAL = 1;
const INHIBIT_SERIAL = 2;

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const seconds = Number(opts && opts.seconds);
  if (!opts || !Number.isFinite(seconds) || seconds <= 0 || !opts.who || !opts.why) process.exit(2);

  const address = firstUnixBusAddress(process.env.DBUS_SESSION_BUS_ADDRESS);
  if (!address) process.exit(2);

  // Nothing has been inhibited yet, so until the reply lands every exit path is a failure.
  const deadline = setTimeout(() => process.exit(3), HANDSHAKE_TIMEOUT_MS);
  let inhibited = false;

  const socket = net.createConnection(address);
  socket.on('error', () => process.exit(3));
  // The connection IS the inhibition: if the bus drops us the inhibition is gone, and staying
  // alive would leave a lock file claiming a hold we no longer have.
  socket.on('close', () => process.exit(3));

  socket.on('connect', () => {
    // EXTERNAL auth: the credentials are the ones the kernel already attached to the socket, so
    // the "response" is just our uid, hex-encoded as its decimal ASCII digits. The leading NUL
    // byte is required by the protocol before any auth command.
    const uid = Buffer.from(String(process.getuid()), 'ascii').toString('hex');
    socket.write(Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${uid}\r\n`, 'ascii')]));
  });

  let authenticated = false;
  let pending = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    if (!authenticated) {
      // The auth phase is line-based text; anything but OK means we are not getting a bus.
      if (!chunk.toString('ascii').startsWith('OK ')) process.exit(3);
      authenticated = true;
      socket.write('BEGIN\r\n');
      // Hello is mandatory before any other traffic: it is what assigns our unique bus name,
      // and the name is what the inhibition is bound to.
      socket.write(encodeMethodCall({
        serial: HELLO_SERIAL,
        path: '/org/freedesktop/DBus',
        destination: 'org.freedesktop.DBus',
        iface: 'org.freedesktop.DBus',
        member: 'Hello',
      }));
      socket.write(encodeMethodCall({
        serial: INHIBIT_SERIAL,
        path: '/org/freedesktop/PowerManagement/Inhibit',
        destination: 'org.freedesktop.PowerManagement',
        iface: 'org.freedesktop.PowerManagement.Inhibit',
        member: 'Inhibit',
        signature: 'ss',
        body: new Writer().string(opts.who).string(opts.why).toBuffer(),
      }));
      return;
    }

    const decoded = decodeMessages(Buffer.concat([pending, chunk]));
    pending = decoded.rest;

    for (const message of decoded.messages) {
      if (message.fields[FIELD_REPLY_SERIAL] !== INHIBIT_SERIAL) continue;
      // An error here is the ordinary "this desktop has no such service" case (the bus tries to
      // activate org.freedesktop.PowerManagement and fails), which the dispatcher turns into a
      // fall back to the idle inhibition.
      if (message.type === MESSAGE_TYPE_ERROR) process.exit(3);
      if (message.type !== MESSAGE_TYPE_RETURN) continue;

      inhibited = true;
      clearTimeout(deadline);
      // Name the session in the process table, the way the argv of the other backends does.
      try {
        process.title = `${opts.who}: ${opts.why}`;
      } catch {
        /* title length is bounded by the original argv; not worth failing over */
      }
      if (opts['ready-file']) {
        try {
          writeFileSync(opts['ready-file'], `${process.pid}\n`);
        } catch {
          /* the dispatcher falls back to a liveness check when the file never appears */
        }
      }
      // The backstop: max_lifetime_hours, enforced by the holder itself since the inhibition
      // has no duration of its own. Exiting drops the connection, which releases it.
      setTimeout(() => process.exit(0), seconds * 1000);
    }
  });
}

// Importable for the tests (the marshalling and the address parsing are pure); only a direct
// invocation opens a socket.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
