#!/usr/bin/env node
// mcliflare container entrypoint.
//
// Reads line-delimited JSON control frames from stdin, spawns the real
// `claude` binary in a PTY, and writes line-delimited JSON frames to stdout
// containing PTY output. The orchestrator (server/session.js) wraps this
// stdio pipe in a WebSocket to the browser.
//
// Wire protocol (line-delimited JSON on stdio):
//
//   in  → { "type": "spawn",  "cols": 80, "rows": 24, "cwd"?: "…" }
//   in  → { "type": "write",  "data": "<base64 bytes>" }
//   in  → { "type": "resize", "cols": 80, "rows": 24 }
//   in  → { "type": "signal", "sig":  "SIGTERM" }
//
//   out → { "type": "spawned", "pid": 12345 }
//   out → { "type": "data",    "data": "<base64 bytes>" }   // PTY output
//   out → { "type": "exit",    "code": 0, "sig": null }
//   out → { "type": "error",   "error": "…" }
//
// Auth: reads CLAUDE_CODE_OAUTH_TOKEN from env. If unset, claude will bail
// with its own auth error which propagates cleanly to the browser.

'use strict';

const readline = require('node:readline');

let pty;
try { pty = require('node-pty'); }
catch (e) {
  process.stdout.write(JSON.stringify({ type: 'error', error: 'node-pty missing: ' + e.message }) + '\n');
  process.exit(2);
}

let term = null;

function send(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); }
  catch { /* stdout closed — orchestrator disconnected */ }
}

function handleSpawn(msg) {
  if (term) { send({ type: 'error', error: 'already spawned' }); return; }
  const cols = Math.max(1, Number(msg.cols) || 80);
  const rows = Math.max(1, Number(msg.rows) || 24);
  const cwd  = typeof msg.cwd === 'string' ? msg.cwd : process.env.HOME || '/home/session';

  // Explicit env — claude reads CLAUDE_CODE_OAUTH_TOKEN + CLAUDE_CONFIG_DIR.
  // Everything else is inherited from `process.env` (set by Dockerfile).
  const env = { ...process.env };
  if (msg.env && typeof msg.env === 'object') Object.assign(env, msg.env);
  // Guarantee these are present even if orchestrator forgets to set them.
  if (!env.TERM) env.TERM = 'xterm-256color';
  if (!env.LANG) env.LANG = 'C.UTF-8';

  try {
    term = pty.spawn('claude', [], {
      name: 'xterm-256color',
      cols, rows, cwd, env,
    });
  } catch (e) {
    send({ type: 'error', error: 'spawn failed: ' + e.message });
    process.exit(3);
    return;
  }

  send({ type: 'spawned', pid: term.pid });

  term.onData((chunk) => {
    // node-pty emits strings by default. Convert to Buffer → base64 so
    // arbitrary binary (ANSI, box-drawing UTF-8) survives JSON encoding.
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    send({ type: 'data', data: buf.toString('base64') });
  });

  term.onExit(({ exitCode, signal }) => {
    send({ type: 'exit', code: exitCode, sig: signal ?? null });
    // Small drain wait so the last data + exit frames flush over stdio.
    setTimeout(() => process.exit(0), 50);
  });
}

function handleWrite(msg) {
  if (!term) { send({ type: 'error', error: 'not spawned' }); return; }
  try {
    const buf = Buffer.from(msg.data || '', 'base64');
    term.write(buf.toString('utf8'));
  } catch (e) { send({ type: 'error', error: 'write failed: ' + e.message }); }
}

function handleResize(msg) {
  if (!term) return;
  const cols = Math.max(1, Number(msg.cols) || 80);
  const rows = Math.max(1, Number(msg.rows) || 24);
  try { term.resize(cols, rows); }
  catch (e) { send({ type: 'error', error: 'resize failed: ' + e.message }); }
}

function handleSignal(msg) {
  if (!term) return;
  try { term.kill(msg.sig || 'SIGTERM'); } catch {}
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); }
  catch { send({ type: 'error', error: 'invalid json frame' }); return; }
  switch (msg.type) {
    case 'spawn':  return handleSpawn(msg);
    case 'write':  return handleWrite(msg);
    case 'resize': return handleResize(msg);
    case 'signal': return handleSignal(msg);
    default:       return send({ type: 'error', error: `unknown type '${msg.type}'` });
  }
});
rl.on('close', () => {
  // Orchestrator closed stdin → tear down.
  if (term) { try { term.kill(); } catch {} }
  setTimeout(() => process.exit(0), 100);
});

// If nothing spawns within 30s, exit — protects against zombie containers
// when the orchestrator dies mid-handshake.
setTimeout(() => {
  if (!term) { send({ type: 'error', error: 'no spawn within 30s — exiting' }); process.exit(4); }
}, 30_000);
