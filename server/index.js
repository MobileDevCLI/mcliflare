#!/usr/bin/env node
// mcliflare orchestrator — the single Node process that runs on your host.
//
// Endpoints:
//   GET  /                  → static xterm.js frontend (web/index.html)
//   GET  /assets/*          → vendored xterm.js, css, addon-fit
//   POST /api/session       → { token } → spawn container → { sessionId, wsUrl }
//   WS   /pty?sid=<id>      → bridges browser xterm ↔ container stdio
//   POST /api/kill          → { sessionId } → docker kill + cleanup
//   GET  /api/healthz       → { ok: true, version, sessions }
//
// Design notes:
//   - Every session is a fresh Docker container spawned from
//     `mcliflare/claude:2.1.112`. Container isolation = kernel-level.
//   - Visitor's OAuth token is injected as CLAUDE_CODE_OAUTH_TOKEN env
//     ONLY on container spawn. Never logged, never persisted to disk on the
//     host, never sent to any third party.
//   - Container is killed on: browser WS close, 30-min inactivity, /api/kill.
//   - Uses `docker` CLI (not dockerode) — one less native dep, works on
//     Termux Docker (Invention #171), works everywhere Docker CLI works.
//
// Env:
//   MCLIFLARE_PORT       default 8130
//   MCLIFLARE_HOST       default 0.0.0.0
//   MCLIFLARE_IMAGE      default mcliflare/claude:2.1.112
//   MCLIFLARE_IDLE_MS    default 1800000 (30 min)
//   MCLIFLARE_MAX_SESSIONS default 20 (per-host cap)
//   MCLIFLARE_ORIGIN     comma-separated allow-list, default *
//                        (set to https://mcli.mobilecli.com in production)

'use strict';

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');

const VERSION = require('../package.json').version;

const PORT = Number(process.env.MCLIFLARE_PORT || 8130);
const HOST = process.env.MCLIFLARE_HOST || '0.0.0.0';
const IMAGE = process.env.MCLIFLARE_IMAGE || 'mcliflare/claude:2.1.112';
const IDLE_MS = Number(process.env.MCLIFLARE_IDLE_MS || 1800_000);
const MAX_SESSIONS = Number(process.env.MCLIFLARE_MAX_SESSIONS || 20);
const ORIGIN = (process.env.MCLIFLARE_ORIGIN || '*').split(',').map(s => s.trim());

const WEB_ROOT = path.resolve(__dirname, '..', 'web');
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// ── Session bookkeeping ────────────────────────────────────────────────
// { sessionId: {
//     containerId, proc, ws, createdAt, lastActivity, idleTimer,
//     spawned, writeQueue: [Buffer],
// } }
const SESSIONS = new Map();

function log(...args) {
  const t = new Date().toISOString();
  console.log(`[${t}]`, ...args);
}

function corsOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true;   // same-origin or curl
  if (ORIGIN.includes('*')) return true;
  return ORIGIN.includes(origin);
}
function corsHeaders(req) {
  const origin = req.headers.origin || '*';
  const allowed = corsOk(req);
  return {
    'access-control-allow-origin': allowed ? origin : 'null',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': req.headers['access-control-request-headers'] || 'content-type, authorization',
    'access-control-allow-credentials': 'false',
    'access-control-max-age': '600',
  };
}

// ── Static file serving ────────────────────────────────────────────────
function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let filePath;
  if (url.pathname === '/' || url.pathname === '/index.html') {
    filePath = path.join(WEB_ROOT, 'index.html');
  } else if (url.pathname.startsWith('/assets/')) {
    const rel = url.pathname.slice('/assets/'.length).replace(/^\/+/, '');
    filePath = path.join(WEB_ROOT, 'vendor', rel);
    const guard = path.resolve(filePath);
    const vendorRoot = path.resolve(WEB_ROOT, 'vendor') + path.sep;
    if (!guard.startsWith(vendorRoot)) {
      res.writeHead(403, corsHeaders(req)); res.end('forbidden'); return true;
    }
  } else {
    return false;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, corsHeaders(req)); res.end('not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    const mime = STATIC_MIME[ext] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-cache', ...corsHeaders(req) });
    res.end(data);
  });
  return true;
}

// ── Docker helpers ─────────────────────────────────────────────────────
function isDockerAvailable() {
  return new Promise((resolve) => {
    const p = spawn('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: ['ignore', 'ignore', 'ignore'] });
    p.on('exit', (code) => resolve(code === 0));
    p.on('error', () => resolve(false));
  });
}

function ensureImage() {
  return new Promise((resolve) => {
    const p = spawn('docker', ['image', 'inspect', IMAGE], { stdio: ['ignore', 'ignore', 'ignore'] });
    p.on('exit', (code) => resolve(code === 0));
    p.on('error', () => resolve(false));
  });
}

// ── Session lifecycle ──────────────────────────────────────────────────
function newSessionId() {
  return 'ses_' + crypto.randomBytes(8).toString('hex');
}

function validateToken(t) {
  if (typeof t !== 'string') return false;
  if (t.length > 4096) return false;                     // sanity
  // Accept any subscription OAuth shape Anthropic uses. Explicitly REJECT
  // API keys (sk-ant-api*) — mcliflare is subscription-only per policy.
  if (t.startsWith('sk-ant-api')) return false;
  return /^sk-ant-oat/.test(t) || /^sk-ant-ort/.test(t);
}

function spawnContainer(sessionId, token) {
  // `docker run` args:
  //   --rm                       auto-remove on exit (no host disk leak)
  //   -i                         stdin open (for stdio wire protocol)
  //   --network=none             no outbound net EXCEPT what host allows
  //     (Note: claude needs api.anthropic.com — we override below.)
  //   --network=bridge           default outbound (needed for claude)
  //   --memory=512m --cpus=0.5   per-session resource cap
  //   --tmpfs /tmp:size=64m      writable /tmp, wiped on stop
  //   --read-only                root FS read-only, only /tmp + $HOME writable
  //     (dropped for MVP — claude writes to ~/.claude and node needs /tmp)
  //   --cap-drop=ALL             strip Linux capabilities
  //   --security-opt=no-new-privileges
  //   -e CLAUDE_CODE_OAUTH_TOKEN=…  the ONLY per-session secret
  const args = [
    'run', '--rm', '-i',
    '--name', sessionId,
    '--network=bridge',
    '--memory=512m', '--cpus=0.5',
    '--pids-limit=200',
    '--tmpfs', '/tmp:size=64m',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '-e', `CLAUDE_CODE_OAUTH_TOKEN=${token}`,
    IMAGE,
  ];

  const proc = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });

  const sess = {
    sessionId,
    containerId: null,        // filled once docker starts (via inspect)
    proc,
    ws: null,                 // filled when browser attaches
    createdAt: Date.now(),
    lastActivity: Date.now(),
    idleTimer: null,
    spawned: false,
    writeQueue: [],
    stdoutBuf: '',
  };
  SESSIONS.set(sessionId, sess);

  proc.on('exit', (code) => {
    log(`[${sessionId}] container exit code=${code}`);
    if (sess.ws && sess.ws.readyState === 1) {
      try { sess.ws.send(JSON.stringify({ type: 'pty_exit', id: sessionId, code, sig: null })); } catch {}
      try { sess.ws.close(); } catch {}
    }
    if (sess.idleTimer) clearTimeout(sess.idleTimer);
    SESSIONS.delete(sessionId);
  });
  proc.on('error', (e) => {
    log(`[${sessionId}] container error:`, e.message);
    if (sess.ws) try { sess.ws.send(JSON.stringify({ type: 'error', id: sessionId, error: 'container: ' + e.message })); } catch {}
  });
  proc.stderr.on('data', (b) => log(`[${sessionId}] stderr:`, b.toString().trim()));

  // Parse line-delimited JSON frames from container's stdout, route to WS.
  proc.stdout.on('data', (buf) => {
    sess.stdoutBuf += buf.toString('utf8');
    let idx;
    while ((idx = sess.stdoutBuf.indexOf('\n')) !== -1) {
      const line = sess.stdoutBuf.slice(0, idx);
      sess.stdoutBuf = sess.stdoutBuf.slice(idx + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); }
      catch { continue; }
      routeContainerFrame(sess, frame);
    }
  });

  resetIdleTimer(sess);
  return sess;
}

function routeContainerFrame(sess, frame) {
  sess.lastActivity = Date.now();
  resetIdleTimer(sess);
  const ws = sess.ws;
  if (!ws || ws.readyState !== 1) return;
  // Translate container-side frame → browser-side frame.
  if (frame.type === 'spawned') {
    sess.spawned = true;
    try { ws.send(JSON.stringify({ type: 'pty_spawned', id: sess.sessionId, pid: frame.pid })); } catch {}
    // Flush any queued writes.
    for (const q of sess.writeQueue) writeToContainer(sess, q);
    sess.writeQueue.length = 0;
  } else if (frame.type === 'data') {
    try { ws.send(JSON.stringify({ type: 'pty_data', id: sess.sessionId, data: frame.data })); } catch {}
  } else if (frame.type === 'exit') {
    try { ws.send(JSON.stringify({ type: 'pty_exit', id: sess.sessionId, code: frame.code, sig: frame.sig })); } catch {}
  } else if (frame.type === 'error') {
    try { ws.send(JSON.stringify({ type: 'error', id: sess.sessionId, error: frame.error })); } catch {}
  }
}

function writeToContainer(sess, frame) {
  try { sess.proc.stdin.write(JSON.stringify(frame) + '\n'); }
  catch (e) { log(`[${sess.sessionId}] stdin write failed:`, e.message); }
}

function resetIdleTimer(sess) {
  if (sess.idleTimer) clearTimeout(sess.idleTimer);
  sess.idleTimer = setTimeout(() => {
    log(`[${sess.sessionId}] idle timeout after ${IDLE_MS}ms — killing`);
    killSession(sess.sessionId);
  }, IDLE_MS);
}

function killSession(sessionId) {
  const sess = SESSIONS.get(sessionId);
  if (!sess) return false;
  if (sess.idleTimer) clearTimeout(sess.idleTimer);
  try { sess.proc.stdin.end(); } catch {}
  // Best-effort external kill so the container dies even if stdin hang.
  spawn('docker', ['kill', sessionId], { stdio: 'ignore' }).on('error', () => {});
  if (sess.ws) try { sess.ws.close(); } catch {}
  SESSIONS.delete(sessionId);
  return true;
}

// ── HTTP handler ───────────────────────────────────────────────────────
const httpServer = http.createServer((req, res) => {
  const headers = corsHeaders(req);
  if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return; }

  // Static
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html' ||
                                req.url.startsWith('/?') ||
                                req.url.startsWith('/assets/'))) {
    if (serveStatic(req, res)) return;
  }

  // GET /api/healthz
  if (req.method === 'GET' && (req.url === '/api/healthz' || req.url.startsWith('/api/healthz?'))) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify({ ok: true, version: VERSION, sessions: SESSIONS.size, image: IMAGE }));
    return;
  }

  // POST /api/session
  if (req.method === 'POST' && (req.url === '/api/session' || req.url.startsWith('/api/session?'))) {
    if (!corsOk(req)) { res.writeHead(403, headers); res.end('cross-origin blocked'); return; }
    if (SESSIONS.size >= MAX_SESSIONS) {
      res.writeHead(429, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify({ error: `max ${MAX_SESSIONS} concurrent sessions` }));
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 8192) { req.destroy(); }
    });
    req.on('end', () => {
      let json;
      try { json = JSON.parse(body); } catch { res.writeHead(400, headers); res.end('{"error":"invalid json"}'); return; }
      const token = json?.token;
      if (!validateToken(token)) {
        res.writeHead(400, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify({ error: 'token must be a subscription OAuth token (sk-ant-oat…). API keys not accepted — mcliflare is subscription-only.' }));
        return;
      }
      const sessionId = newSessionId();
      try {
        spawnContainer(sessionId, token);
      } catch (e) {
        res.writeHead(500, headers); res.end(JSON.stringify({ error: 'spawn failed: ' + e.message }));
        return;
      }
      const wsUrl = `/pty?sid=${encodeURIComponent(sessionId)}`;
      res.writeHead(200, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify({ sessionId, wsUrl, expiresIn: Math.floor(IDLE_MS / 1000) }));
    });
    return;
  }

  // POST /api/kill
  if (req.method === 'POST' && (req.url === '/api/kill' || req.url.startsWith('/api/kill?'))) {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
      let json;
      try { json = JSON.parse(body); } catch { res.writeHead(400, headers); res.end('{"error":"invalid json"}'); return; }
      const killed = killSession(json?.sessionId);
      res.writeHead(killed ? 200 : 404, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify({ killed }));
    });
    return;
  }

  res.writeHead(404, headers); res.end('not found');
});

// ── WebSocket server for PTY bridging ──────────────────────────────────
const wss = new WebSocketServer({ noServer: true });
httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/pty') { socket.destroy(); return; }
  const sid = url.searchParams.get('sid');
  const sess = SESSIONS.get(sid);
  if (!sess) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  // Enforce Origin allow-list (mirrors HTTP corsOk).
  if (!corsOk(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    attachBrowser(sess, ws);
  });
});

function attachBrowser(sess, ws) {
  sess.ws = ws;
  sess.lastActivity = Date.now();
  resetIdleTimer(sess);

  // Once WS is attached, tell the container to spawn (initial cols/rows
  // will be updated by the first pty_resize the browser sends).
  writeToContainer(sess, { type: 'spawn', cols: 80, rows: 24 });

  ws.on('message', (raw) => {
    sess.lastActivity = Date.now();
    resetIdleTimer(sess);
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'pty_write') {
      const frame = { type: 'write', data: msg.data };
      if (sess.spawned) writeToContainer(sess, frame);
      else sess.writeQueue.push(frame);
    } else if (msg.type === 'pty_resize') {
      writeToContainer(sess, { type: 'resize', cols: msg.cols, rows: msg.rows });
    } else if (msg.type === 'pty_kill') {
      writeToContainer(sess, { type: 'signal', sig: msg.sig || 'SIGTERM' });
    } else if (msg.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong', ts: Date.now() })); } catch {}
    }
  });
  ws.on('close', () => {
    log(`[${sess.sessionId}] browser disconnected — killing container`);
    killSession(sess.sessionId);
  });
  ws.on('error', (e) => log(`[${sess.sessionId}] ws error:`, e.message));
}

// ── Boot ───────────────────────────────────────────────────────────────
async function main() {
  const hasDocker = await isDockerAvailable();
  if (!hasDocker) {
    console.error('FATAL: docker CLI not available on PATH. Install Docker or Termux Docker (Invention #171).');
    process.exit(1);
  }
  const hasImage = await ensureImage();
  if (!hasImage) {
    console.error(`WARN: image ${IMAGE} not present. Build it via:  docker build -t ${IMAGE} container/`);
    console.error('     Continuing — first /api/session request will fail until image exists.');
  }
  httpServer.listen(PORT, HOST, () => {
    log(`mcliflare v${VERSION} listening on http://${HOST}:${PORT}`);
    log(`image=${IMAGE}  idle=${IDLE_MS}ms  max_sessions=${MAX_SESSIONS}  origin=${ORIGIN.join(',')}`);
  });
}

process.on('SIGTERM', () => {
  log('SIGTERM — killing all sessions and exiting');
  for (const sid of SESSIONS.keys()) killSession(sid);
  setTimeout(() => process.exit(0), 300);
});
process.on('SIGINT', () => {
  log('SIGINT — killing all sessions and exiting');
  for (const sid of SESSIONS.keys()) killSession(sid);
  setTimeout(() => process.exit(0), 300);
});

main().catch((e) => { console.error('boot failed:', e); process.exit(1); });

module.exports = { __constants: { validateToken, corsOk } };
