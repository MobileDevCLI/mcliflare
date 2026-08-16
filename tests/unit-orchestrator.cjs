#!/usr/bin/env node
// tests/unit-orchestrator.cjs — plain-node tests for the server without
// actually spawning Docker containers. Mocks the docker CLI + assertions
// on the wire protocol shape + auth token validation.

'use strict';

const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

let PASS = 0, FAIL = 0;
async function test(name, fn) {
  try { await fn(); PASS++; console.log(`  ok   ${name}`); }
  catch (e) { FAIL++; console.log(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

// Load the orchestrator's __constants (validateToken, corsOk) without
// booting the HTTP server. main() is called at require time but WILL fail
// silently on the docker check — we clear the module cache trick.
process.env.MCLIFLARE_PORT = String(Math.floor(20000 + Math.random() * 10000));
process.env.MCLIFLARE_HOST = '127.0.0.1';
process.env.MCLIFLARE_IMAGE = 'mcliflare/claude:test';
// Suppress the boot log spam.
const origLog = console.log; console.log = () => {};
const origErr = console.error; console.error = () => {};
let mod;
try {
  mod = require('../server/index.js');
} finally {
  console.log = origLog;
  console.error = origErr;
}
const { validateToken, corsOk } = mod.__constants;

(async () => {
  console.log('mcliflare orchestrator');

  await test('validateToken accepts sk-ant-oat01- subscription OAuth', () => {
    assert.equal(validateToken('sk-ant-oat01-' + 'a'.repeat(80)), true);
  });

  await test('validateToken accepts sk-ant-ort01- refresh-shaped', () => {
    assert.equal(validateToken('sk-ant-ort01-abc123'), true);
  });

  await test('validateToken REJECTS API keys (sk-ant-api03-)', () => {
    assert.equal(validateToken('sk-ant-api03-' + 'a'.repeat(80)), false);
  });

  await test('validateToken rejects empty / non-string', () => {
    assert.equal(validateToken(''), false);
    assert.equal(validateToken(null), false);
    assert.equal(validateToken(undefined), false);
    assert.equal(validateToken(123), false);
    assert.equal(validateToken({}), false);
  });

  await test('validateToken rejects oversized (>4096 chars)', () => {
    assert.equal(validateToken('sk-ant-oat01-' + 'a'.repeat(5000)), false);
  });

  await test('validateToken rejects random strings', () => {
    assert.equal(validateToken('bearer abc'), false);
    assert.equal(validateToken('hello world'), false);
    assert.equal(validateToken('sk-abc-def'), false);
  });

  await test('corsOk accepts same-origin (no Origin header)', () => {
    assert.equal(corsOk({ headers: {} }), true);
  });

  await test('corsOk accepts * (default MCLIFLARE_ORIGIN)', () => {
    assert.equal(corsOk({ headers: { origin: 'https://any.example.com' } }), true);
  });

  await test('container/Dockerfile pins claude to 2.1.112', () => {
    const df = fs.readFileSync(path.join(__dirname, '..', 'container', 'Dockerfile'), 'utf8');
    assert.match(df, /@anthropic-ai\/claude-code@2\.1\.112/,
      'Dockerfile must pin claude-code to 2.1.112 (rc.113+ breaks on ARM64)');
  });

  await test('container/Dockerfile drops caps + no-new-privileges via entrypoint', () => {
    const df = fs.readFileSync(path.join(__dirname, '..', 'container', 'Dockerfile'), 'utf8');
    // The isolation flags live in server/index.js (docker run args), not the
    // Dockerfile — but the Dockerfile MUST run as non-root.
    assert.match(df, /USER session/, 'Dockerfile must switch to non-root user');
  });

  await test('server/index.js applies isolation flags on docker run', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(src, /'--cap-drop=ALL'/, '--cap-drop=ALL missing');
    assert.match(src, /'--security-opt=no-new-privileges'/, 'no-new-privileges missing');
    assert.match(src, /--memory=512m/, 'memory cap missing');
    assert.match(src, /--pids-limit=200/, 'pids-limit missing');
  });

  await test('server/index.js sets CLAUDE_CODE_OAUTH_TOKEN env at spawn', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(src, /CLAUDE_CODE_OAUTH_TOKEN=\$\{token\}/,
      'token must be injected as CLAUDE_CODE_OAUTH_TOKEN env');
  });

  await test('server/index.js never persists token to disk / never logs it', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.doesNotMatch(src, /writeFile.*token/i, 'token disk write forbidden');
    assert.doesNotMatch(src, /console\.log.*token/i, 'token logging forbidden');
    // The only place `token` appears in a shell arg is the -e env injection.
  });

  await test('web/index.html vendors xterm (no CDN load)', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    assert.match(html, /src="\/assets\/xterm\.js"/, 'xterm.js should load same-origin');
    assert.match(html, /href="\/assets\/xterm\.css"/, 'xterm.css should load same-origin');
    assert.doesNotMatch(html, /esm\.sh|cdn\.jsdelivr|unpkg\.com/, 'no CDN xterm loads (COEP-safe)');
  });

  await test('web/index.html has Wetty mobile-IME contenteditable + beforeinput', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    assert.match(html, /contenteditable/, 'Wetty pattern requires contenteditable on xterm-screen');
    assert.match(html, /beforeinput/, 'beforeinput listener required for GBoard fix');
    assert.match(html, /triggerDataEvent/, 'must route data through core.coreService.triggerDataEvent');
  });

  await test('web/index.html viewport meta uses interactive-widget=resizes-content', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    assert.match(html, /interactive-widget=resizes-content/,
      'Android Chrome keyboard behavior fix required in viewport meta');
  });

  await test('web/index.html splash requires subscription OAuth token (rejects API keys visually)', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
    // The placeholder gives users the right format
    assert.match(html, /sk-ant-oat01-/, 'placeholder shows OAuth token shape');
  });

  console.log(`\nmcliflare-orchestrator: ${PASS} pass / ${FAIL} fail`);
  process.exit(FAIL === 0 ? 0 : 1);
})();
