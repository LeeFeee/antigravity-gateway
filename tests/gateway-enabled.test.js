'use strict';
// tests/gateway-enabled.test.js — 真实网关子进程验证 enabled 路由与 update status 路由。
// 前置：仓库源码已应用 patches/010 与 020（本文件第二个测试断言配方幂等命中）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { applyPatches } = require('../src/patch-engine');
function tempDir() {
  // 上游目录守卫要求 Number.isSafeInteger(stat.ino)；C:\Users 临时目录的 NTFS
  // File ID 会超出 2^53，故临时目录建在仓库 .superpowers/（D 盘、git 已忽略）。
  const base = path.join(__dirname, '..', '.superpowers', 'tmp-gateway-enabled');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'gw-'));
}

function writeAccount(configDir) {
  const accounts = path.join(configDir, 'accounts');
  fs.mkdirSync(accounts, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(accounts, 'tester-gmail.com.json'), JSON.stringify({
    id: 'account-test0000000000', providerType: 'cloudcode', accountType: 'antigravity',
    subjectId: 'subject-1', email: 'tester@gmail.com',
    accessToken: 'at-fake', refreshToken: 'rt-fake', enabled: true,
    authMethod: 'consumer', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  }, null, 2));
}

async function startGateway(configDir, port) {
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'helpers', 'win32-acl-stub.cjs'), path.join(__dirname, '..', 'antigravity-gateway.js')], {
    env: {
      ...process.env,
      ANTIGRAVITY_GATEWAY_CONFIG_DIR: configDir,
      ANTIGRAVITY_GATEWAY_PORT: String(port),
      ANTIGRAVITY_GATEWAY_HOST: '127.0.0.1',
      ANTIGRAVITY_GATEWAY_API_KEY: 'test-key'
    }, stdio: 'ignore'
  });
  // 轮询 /api/hello 直到就绪（30s 超时）
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/hello`, { headers: { authorization: 'Bearer test-key' } });
      if (response.ok) return child;
    } catch { /* 未就绪 */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  child.kill('SIGKILL');
  throw new Error('网关 30s 内未就绪');
}

test('enabled 路由：停用与恢复，状态持久化', async () => {
  const configDir = tempDir();
  writeAccount(configDir);
  const port = 19000 + Math.floor(Math.random() * 2000);
  const child = await startGateway(configDir, port);
  try {
    // 更新 status 路由已接线
    const status = await (await fetch(`http://127.0.0.1:${port}/dashboard/update/status`)).json();
    assert.equal(status.current, require('../package.json').version);
    assert.equal(status.autoEnabled, false);
    // 停用
    const disabled = await (await fetch(
      `http://127.0.0.1:${port}/dashboard/accounts/account-test0000000000/enabled?provider=cloudcode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) }
    )).json();
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.state, 'disabled');
    // 持久化：文件内 enabled=false
    const file = path.join(configDir, 'accounts', 'tester-gmail.com.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).enabled, false);
    // 恢复
    const enabled = await (await fetch(
      `http://127.0.0.1:${port}/dashboard/accounts/account-test0000000000/enabled?provider=cloudcode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) }
    )).json();
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.state, 'available');
    // 非布尔 body → 400
    const bad = await fetch(
      `http://127.0.0.1:${port}/dashboard/accounts/account-test0000000000/enabled?provider=cloudcode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: 'yes' }) }
    );
    assert.equal(bad.status, 400);
    // 账号不存在 → 404
    const missing = await fetch(
      `http://127.0.0.1:${port}/dashboard/accounts/account-nonexistent0000/enabled?provider=cloudcode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) }
    );
    assert.equal(missing.status, 404);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => { if (child.exitCode != null) resolve(); else child.once('exit', resolve); });
    await new Promise(resolve => setTimeout(resolve, 200));
    fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('dashboard 冒烟：开关与更新面板标记齐全', async () => {
  const configDir = tempDir();
  writeAccount(configDir);
  const port = 19200 + Math.floor(Math.random() * 2000);
  const child = await startGateway(configDir, port);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/dashboard`);
    assert.equal(response.status, 200);
    const html = await response.text();
    // P3 补丁标记：更新面板、滑动开关、停用样式、toggle 交互分支、load 时刷新版本条
    for (const marker of ['id="updateBar"', 'account-toggle', 'account-disabled',
      'data-account-action="toggle"', '/enabled?provider=', 'loadUpdateStatus()']) {
      assert.ok(html.includes(marker), `dashboard 缺少标记: ${marker}`);
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => { if (child.exitCode != null) resolve(); else child.once('exit', resolve); });
    await new Promise(resolve => setTimeout(resolve, 200));
    fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('补丁配方对真实源码全部幂等命中', () => {
  const repo = path.join(__dirname, '..');
  const patchesDir = path.join(repo, 'patches');
  const result = applyPatches(repo, patchesDir, { checkSyntax: () => {} });
  // 对真实仓库（已含全部补丁）只允许 already-applied / anchor 类跳过，
  // 不允许 ambiguous；配方数量与 patches 目录一致
  assert.equal(result.skipped.some(s => s.reason.startsWith('anchor-ambiguous')), false);
  const recipeCount = fs.readdirSync(patchesDir).filter(n => n.endsWith('.json')).length;
  assert.equal(result.applied.length + result.skipped.length, recipeCount);
});
