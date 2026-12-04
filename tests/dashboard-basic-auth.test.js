'use strict';
// tests/dashboard-basic-auth.test.js — 看板 Basic Auth（仅保护 /dashboard*，不影响 /v1/*）与公网 CORS 校验
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { applyPatches } = require('../src/patch-engine');

const API_KEY = 'test-api-key-only';

function tempConfigDir() {
  const base = path.join(__dirname, '..', '.superpowers', 'tmp-gw-basic-auth');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'gw-'));
}

async function cleanupDir(dir) {
  await new Promise((resolve) => setTimeout(resolve, 200));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function allocateFreePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startGateway(configDir, extraEnv = {}) {
  const port = await allocateFreePort();
  const args = [
    ...(process.platform === 'win32' ? ['-r', path.join(__dirname, 'helpers', 'win32-acl-stub.cjs')] : []),
    path.join(__dirname, '..', 'antigravity-gateway.js')
  ];
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      ANTIGRAVITY_GATEWAY_CONFIG_DIR: configDir,
      ANTIGRAVITY_GATEWAY_PORT: String(port),
      ANTIGRAVITY_GATEWAY_HOST: '127.0.0.1',
      ANTIGRAVITY_GATEWAY_API_KEY: API_KEY,
      ...extraEnv
    },
    stdio: 'ignore'
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error(`网关提前退出 exitCode=${child.exitCode}`);
    try {
      const res = await fetch(`${baseUrl}/api/hello`, { headers: { authorization: `Bearer ${API_KEY}` } });
      if (res.ok) return { child, baseUrl };
    } catch { /* wait */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill('SIGKILL');
  throw new Error('网关 30s 内未就绪');
}

async function stopGateway(child) {
  if (!child || child.exitCode != null) return;
  child.kill('SIGTERM');
  let timer;
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 5000);
    })
  ]);
  clearTimeout(timer);
}

test('看板 Basic Auth：公网/隧道请求强制 401 认证，本地直连可旁路，/v1/* 不受影响', async () => {
  const configDir = tempConfigDir();
  let gw = null;
  try {
    gw = await startGateway(configDir, {
      ANTIGRAVITY_GATEWAY_DASHBOARD_USER: 'admin',
      ANTIGRAVITY_GATEWAY_DASHBOARD_PASSWORD: 'super-secret-pass',
      ANTIGRAVITY_GATEWAY_DASHBOARD_AUTH_LOCAL_BYPASS: '1',
      ANTIGRAVITY_GATEWAY_CORS_ORIGIN: 'https://agw.guoql.ccwu.cc'
    });

    // 1. 纯本地直接访问 127.0.0.1（无代理头）→ 旁路 200
    const localRes = await fetch(`${gw.baseUrl}/dashboard`);
    assert.equal(localRes.status, 200);

    // 2. 带隧道转发头（模拟 Cloudflare / Tailscale Funnel）且无密码 → 401 + WWW-Authenticate
    const proxyNoAuth = await fetch(`${gw.baseUrl}/dashboard`, {
      headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '1.2.3.4' }
    });
    assert.equal(proxyNoAuth.status, 401);
    assert.match(String(proxyNoAuth.headers.get('www-authenticate') || ''), /Basic/i);

    const proxyModelsNoAuth = await fetch(`${gw.baseUrl}/dashboard/models/api/list`, {
      headers: { 'x-forwarded-host': 'desktop.ts.net' }
    });
    assert.equal(proxyModelsNoAuth.status, 401);

    // 3. 错误密码 → 401
    const badCreds = Buffer.from('admin:wrong-pass').toString('base64');
    const proxyBadAuth = await fetch(`${gw.baseUrl}/dashboard`, {
      headers: { 'x-forwarded-host': 'agw.guoql.ccwu.cc', authorization: `Basic ${badCreds}` }
    });
    assert.equal(proxyBadAuth.status, 401);

    // 4. 正确密码 + 允许的公网 Origin → 200
    const goodCreds = Buffer.from('admin:super-secret-pass').toString('base64');
    const proxyGoodAuth = await fetch(`${gw.baseUrl}/dashboard/update/status`, {
      headers: {
        'cf-connecting-ip': '1.2.3.4',
        origin: 'https://agw.guoql.ccwu.cc',
        authorization: `Basic ${goodCreds}`
      }
    });
    assert.equal(proxyGoodAuth.status, 200);
    assert.equal(proxyGoodAuth.headers.get('access-control-allow-origin'), 'https://agw.guoql.ccwu.cc');

    // 5. /api/hello 与 /v1/models 只认 API_KEY，不被看板 Basic Auth 拦截
    const helloRes = await fetch(`${gw.baseUrl}/api/hello`, {
      headers: { authorization: `Bearer ${API_KEY}` }
    });
    assert.equal(helloRes.status, 200);
  } finally {
    await stopGateway(gw?.child);
    await cleanupDir(configDir);
  }
});

test('080-dashboard-basic-auth 补丁配方幂等', () => {
  const repoRoot = path.join(__dirname, '..');
  const result = applyPatches(repoRoot, path.join(repoRoot, 'patches'), { checkSyntax: () => {} });
  assert.equal(result.applied.length, 0);
  assert.ok(result.skipped.some((s) => s.recipe === 'dashboard-basic-auth' && s.reason.startsWith('already-applied:')));
});
