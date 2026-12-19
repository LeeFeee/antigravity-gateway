'use strict';
// tests/gateway-quota-refresh.test.js — 一键刷新开启账号额度 + 单账号刷新额度集成与补丁重放测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { applyPatches, loadRecipes } = require('../src/patch-engine');

const API_KEY = 'test-quota-refresh-key';

function tempConfigDir() {
  const base = path.join(__dirname, '..', '.superpowers', 'tmp-gw-quota-refresh');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'gw-'));
}

async function cleanupDir(dir) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function writeCloudCodeAccount(configDir, { id, email, token, enabled = true }) {
  const accountsDir = path.join(configDir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const safeFile = `${email.replace(/[^a-z0-9._-]+/gi, '-')}.json`;
  fs.writeFileSync(path.join(accountsDir, safeFile), `${JSON.stringify({
    id,
    providerType: 'cloudcode',
    accountType: 'antigravity',
    subjectId: `subj-${id}`,
    email,
    accessToken: token,
    refreshToken: `rt-${id}`,
    expiresAt: new Date(now + 2 * 3600_000).toISOString(),
    projectId: 'proj-quota-test',
    authMethod: 'consumer',
    enabled,
    weight: 1,
    createdAt: new Date(now - 60_000).toISOString(),
    updatedAt: new Date(now - 60_000).toISOString()
  }, null, 2)}\n`, { mode: 0o600 });
}

async function startMockQuotaUpstream() {
  const state = {
    quotaCalls: [],
    fractionByAccount: {
      'acc-enabled': 0.85,
      'acc-disabled': 0.42
    }
  };

  const tokenToAccount = new Map([
    ['Bearer tok-enabled', 'acc-enabled'],
    ['Bearer tok-disabled', 'acc-disabled']
  ]);

  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const accountId = tokenToAccount.get(String(req.headers.authorization || '')) || 'unknown';

    if (url.pathname === '/v1internal:loadCodeAssist') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ cloudaicompanionProject: 'proj-quota-test', paidTier: { id: 'pro' } }));
      return;
    }
    if (url.pathname === '/v1internal:fetchAvailableModels') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        models: {
          'gemini-3.8-flash-low': {
            displayName: 'Gemini 3.8 Flash Low',
            maxTokens: 1048576,
            maxOutputTokens: 65536,
            quotaInfo: { remainingFraction: state.fractionByAccount[accountId] ?? 0.5, resetTime: '2026-11-28T00:00:00.000Z' }
          }
        }
      }));
      return;
    }
    if (url.pathname === '/v1internal:retrieveUserQuotaSummary') {
      state.quotaCalls.push(accountId);
      const frac = state.fractionByAccount[accountId] ?? 0.5;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        groups: [{
          groupId: 'gemini',
          displayName: 'Gemini',
          buckets: [{
            bucketId: 'gemini-5h',
            window: '5h',
            remainingFraction: frac,
            resetTime: '2026-11-28T00:00:00.000Z'
          }]
        }]
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}

async function allocateFreePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startGateway(configDir, upstreamBaseUrl) {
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
      ANTIGRAVITY_DIRECT_BASE_URL: upstreamBaseUrl,
      ANTIGRAVITY_DIRECT_MAX_RETRIES: '0'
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

test('看板额度刷新：一键刷新仅对开启账号生效，单账号刷新校验开启状态并更新快照', async () => {
  const configDir = tempConfigDir();
  writeCloudCodeAccount(configDir, { id: 'acc-enabled', email: 'on@example.com', token: 'tok-enabled', enabled: true });
  writeCloudCodeAccount(configDir, { id: 'acc-disabled', email: 'off@example.com', token: 'tok-disabled', enabled: false });

  const mock = await startMockQuotaUpstream();
  let gw = null;
  try {
    gw = await startGateway(configDir, mock.baseUrl);
    // 等待启动后 1s 自动刷新的首次任务落定，然后清空计数并修改上游新额度值
    await new Promise((resolve) => setTimeout(resolve, 1300));
    mock.state.quotaCalls.length = 0;
    mock.state.fractionByAccount['acc-enabled'] = 0.61;
    mock.state.fractionByAccount['acc-disabled'] = 0.23;

    // 1. UI 按钮标记存在
    const html = await (await fetch(`${gw.baseUrl}/dashboard`)).text();
    assert.ok(html.includes('id="refreshAllQuotas"'), '应有一键刷新额度按钮');
    assert.ok(html.includes('一键刷新额度'), '应有一键刷新额度文案');
    assert.ok(html.includes('data-account-action="refresh-quota"'), '每个账号卡片应有单账号刷新额度动作');

    // 2. 一键刷新额度：仅刷新开启的 acc-enabled，绝不请求停用的 acc-disabled
    const batchRes = await fetch(`${gw.baseUrl}/dashboard/accounts/refresh-quota`, { method: 'POST' });
    assert.equal(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.equal(batchBody.totalEnabled, 1);
    assert.equal(batchBody.refreshed, 1);
    assert.equal(batchBody.skippedDisabled, 1);
    assert.equal(batchBody.failed, 0);
    assert.deepEqual(mock.state.quotaCalls, ['acc-enabled']);

    const dataAfterBatch = await (await fetch(`${gw.baseUrl}/dashboard/data`)).json();
    const enabledAcc = dataAfterBatch.accounts.find((a) => a.id === 'acc-enabled');
    assert.equal(enabledAcc.quota.groups[0].buckets[0].remainingFraction, 0.61);

    // 3. 单账号刷新停用账号 → 409 account_disabled，且不请求上游
    mock.state.quotaCalls.length = 0;
    const disabledSingleRes = await fetch(`${gw.baseUrl}/dashboard/accounts/acc-disabled/refresh-quota?provider=cloudcode`, { method: 'POST' });
    assert.equal(disabledSingleRes.status, 409);
    const disabledErr = await disabledSingleRes.json();
    assert.equal(disabledErr.error.type, 'account_disabled');
    assert.equal(mock.state.quotaCalls.length, 0);

    // 4. 全部账号均关闭时，一键刷新返回 refreshed=0, totalEnabled=0，不请求上游
    await fetch(`${gw.baseUrl}/dashboard/accounts/acc-enabled/enabled?provider=cloudcode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    mock.state.quotaCalls.length = 0;
    const allOffRes = await fetch(`${gw.baseUrl}/dashboard/accounts/refresh-quota`, { method: 'POST' });
    assert.equal(allOffRes.status, 200);
    const allOffBody = await allOffRes.json();
    assert.equal(allOffBody.totalEnabled, 0);
    assert.equal(allOffBody.refreshed, 0);
    assert.equal(allOffBody.skippedDisabled, 2);
    assert.equal(mock.state.quotaCalls.length, 0);

    // 5. 开启 acc-disabled 后执行单账号刷新额度 → 200 并更新到 0.23；不存在账号 → 404
    await fetch(`${gw.baseUrl}/dashboard/accounts/acc-disabled/enabled?provider=cloudcode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    // 等待启用触发的异步刷新完成，再改新值验证强制单号刷新绕过节流立即生效
    await new Promise((resolve) => setTimeout(resolve, 250));
    mock.state.quotaCalls.length = 0;
    mock.state.fractionByAccount['acc-disabled'] = 0.77;

    const singleOkRes = await fetch(`${gw.baseUrl}/dashboard/accounts/acc-disabled/refresh-quota?provider=cloudcode`, { method: 'POST' });
    assert.equal(singleOkRes.status, 200);
    const singleOkBody = await singleOkRes.json();
    assert.equal(singleOkBody.accountId, 'acc-disabled');
    assert.equal(singleOkBody.quota.groups[0].buckets[0].remainingFraction, 0.77);
    assert.deepEqual(mock.state.quotaCalls, ['acc-disabled']);

    const notFoundRes = await fetch(`${gw.baseUrl}/dashboard/accounts/acc-missing/refresh-quota?provider=cloudcode`, { method: 'POST' });
    assert.equal(notFoundRes.status, 404);
  } finally {
    await stopGateway(gw?.child);
    await mock.close();
    await cleanupDir(configDir);
  }
});

test('全部补丁配方双向验证：当前仓库全部 already-applied，逆序反演后正向重放全数 applied / 0 skipped', () => {
  const repoRoot = path.join(__dirname, '..');
  const patchesDir = path.join(repoRoot, 'patches');
  const files = fs.readdirSync(patchesDir).filter((name) => name.endsWith('.json')).sort();
  assert.ok(files.length >= 12);
  assert.ok(files.includes('070-gateway-quota-refresh.json'));
  assert.ok(files.includes('071-dashboard-quota-refresh.json'));

  const idempotentRun = applyPatches(repoRoot, patchesDir, { checkSyntax: () => {} });
  assert.equal(idempotentRun.applied.length, 0);
  assert.equal(idempotentRun.skipped.length, files.length);
  for (const item of idempotentRun.skipped) {
    assert.ok(item.reason.startsWith('already-applied:'), `配方 ${item.recipe} 应为 already-applied，实际为 ${item.reason}`);
  }

  const recipes = loadRecipes(patchesDir);
  const memFiles = new Map();
  for (const r of recipes) {
    const abs = path.resolve(repoRoot, r.file);
    if (!memFiles.has(abs)) memFiles.set(abs, fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'));
  }
  for (const r of [...recipes].reverse()) {
    const abs = path.resolve(repoRoot, r.file);
    let content = memFiles.get(abs);
    for (const op of [...r.operations].reverse()) {
      const rep = op.replacement.replace(/\r\n/g, '\n');
      const anc = op.anchor.replace(/\r\n/g, '\n');
      assert.ok(content.includes(rep), `反演校验失败: ${r.name} 缺少预期 replacement`);
      content = content.replace(rep, anc);
    }
    memFiles.set(abs, content);
  }
  const memFs = {
    readdirSync: (d) => fs.readdirSync(d),
    readFileSync: (p, enc) => memFiles.get(path.resolve(p)) ?? fs.readFileSync(p, enc),
    writeFileSync: (p, data) => { memFiles.set(path.resolve(p), String(data)); }
  };
  const freshRun = applyPatches(repoRoot, patchesDir, { fsImpl: memFs, checkSyntax: () => {} });
  assert.equal(freshRun.applied.length, files.length);
  assert.equal(freshRun.skipped.length, 0);
});
