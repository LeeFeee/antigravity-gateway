'use strict';
// tests/supervisor.test.js — 指针文件语义（任务 2 裁决：/data/current 改为 current.txt 单行指针）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ensureCurrentPointer, currentTarget, rollback, waitHealthy, forwardSignalToChild } = require('../supervisor');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'sup-')); }
const pointerOf = configDir => path.join(configDir, 'current.txt');

function writePointer(configDir, dir) {
  fs.writeFileSync(pointerOf(configDir), `${dir}\n`, { mode: 0o600 });
}

test('ensureCurrentPointer: 缺失时写入 baseDir，存在时保留', () => {
  const configDir = tempDir(), baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  ensureCurrentPointer({ configDir, baseDir });
  assert.equal(fs.readFileSync(pointerOf(configDir), 'utf8').trim(), baseDir);
  const release = path.join(configDir, 'releases', 'v9.9.9');
  fs.mkdirSync(release, { recursive: true });
  writePointer(configDir, release);
  ensureCurrentPointer({ configDir, baseDir });
  assert.equal(fs.readFileSync(pointerOf(configDir), 'utf8').trim(), release);
});

test('currentTarget: 返回指针目标（trim 换行），缺失/空回退 baseDir', () => {
  const configDir = tempDir(), baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  assert.equal(currentTarget({ configDir, baseDir }), baseDir);
  writePointer(configDir, path.join(configDir, 'releases', 'v2.0.0'));
  assert.equal(currentTarget({ configDir, baseDir }), path.join(configDir, 'releases', 'v2.0.0'));
  fs.writeFileSync(pointerOf(configDir), '   \n');
  assert.equal(currentTarget({ configDir, baseDir }), baseDir);
});

test('rollback: 恢复 previous 指针并写 journal rolled-back', () => {
  const configDir = tempDir(), baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  const journalFile = path.join(configDir, 'update', 'journal.json');
  fs.mkdirSync(path.dirname(journalFile), { recursive: true });
  const previousDir = path.join(configDir, 'releases', 'v1.0.0');
  fs.mkdirSync(previousDir, { recursive: true });
  writePointer(configDir, path.join(configDir, 'releases', 'v2.0.0'));
  fs.writeFileSync(journalFile, JSON.stringify({
    status: 'verifying',
    previous: { release: 'v1.0.0', dir: previousDir, version: '1.0.0' },
    target: { release: 'v2.0.0', dir: path.join(configDir, 'releases', 'v2.0.0'), version: '2.0.0' }
  }));
  const context = { configDir, baseDir, journalFile, log: () => {}, logError: () => {} };
  rollback(context);
  assert.equal(fs.readFileSync(pointerOf(configDir), 'utf8').trim(), previousDir);
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  assert.equal(journal.status, 'rolled-back');
  assert.ok(journal.rolledBackAt);
});

test('rollback: journal 无 previous 时保持指针不变', () => {
  const configDir = tempDir(), baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  const journalFile = path.join(configDir, 'update', 'journal.json');
  fs.mkdirSync(path.dirname(journalFile), { recursive: true });
  fs.writeFileSync(journalFile, JSON.stringify({ status: 'done' }));
  writePointer(configDir, baseDir);
  const context = { configDir, baseDir, journalFile, log: () => {}, logError: () => {} };
  rollback(context);
  assert.equal(fs.readFileSync(pointerOf(configDir), 'utf8').trim(), baseDir);
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'done');
});

test('waitHealthy: /api/hello 返回匹配版本时通过', async () => {
  const server = http.createServer((req, res) => {
    res.end(JSON.stringify({ status: 'ok', version: '2.0.0' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await waitHealthy({ port, version: '2.0.0', timeoutMs: 4000 }), true);
  assert.equal(await waitHealthy({ port, version: '9.9.9', timeoutMs: 4000 }), false);
  server.close();
});

test('waitHealthy: 带 Bearer key 的请求头', async () => {
  let seenAuthorization = '';
  const server = http.createServer((req, res) => {
    seenAuthorization = req.headers.authorization || '';
    res.end(JSON.stringify({ status: 'ok', version: '2.0.0' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await waitHealthy({ port, version: '2.0.0', apiKey: 'test-key', timeoutMs: 4000 }), true);
  assert.equal(seenAuthorization, 'Bearer test-key');
  server.close();
});

test('forwardSignalToChild: null 或已退出的子进程安全返回 false', async () => {
  assert.equal(forwardSignalToChild(null), false);
  const exited = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise(resolve => exited.once('exit', resolve));
  assert.equal(forwardSignalToChild(exited), false);
});

test('forwardSignalToChild: 存活子进程收到信号并退出', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  await new Promise(resolve => setTimeout(resolve, 300)); // 等待 spawn 完成
  assert.equal(child.exitCode, null);
  assert.equal(forwardSignalToChild(child), true);
  const result = await Promise.race([
    new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))),
    new Promise((_, reject) => setTimeout(() => reject(new Error('子进程 5s 内未退出')), 5000))
  ]);
  // Windows: TerminateProcess（code 1）；Linux: 信号终止（signal SIGTERM）。两者都证明转发成功。
  assert.ok(result.code !== null || result.signal === 'SIGTERM', JSON.stringify(result));
});

// Windows 上外部 SIGTERM 被 TerminateProcess 取代，信号处理器永不触发；
// 该接线语义在 Linux 容器内有效，由 T6 容器 E2E（docker stop）复验。
test('shutdown 接线：父进程 SIGTERM 转发给网关子进程', { skip: process.platform === 'win32' }, async () => {
  const configDir = tempDir();
  const gatewayDir = path.join(configDir, 'base');
  fs.mkdirSync(gatewayDir, { recursive: true });
  const marker = path.join(configDir, 'sigterm-marker.txt');
  fs.writeFileSync(path.join(gatewayDir, 'antigravity-gateway.js'), [
    `const fs = require('node:fs');`,
    `const marker = ${JSON.stringify(marker)};`,
    `fs.appendFileSync(marker, 'alive:');`,
    `process.on('SIGTERM', () => { fs.appendFileSync(marker, 'sigterm:'); process.exit(0); });`,
    `setInterval(() => {}, 1000);`
  ].join('\n'));
  const supervisor = spawn(process.execPath, [path.join(__dirname, '..', 'supervisor.js')], {
    env: { ...process.env, ANTIGRAVITY_GATEWAY_CONFIG_DIR: configDir, AGY_BASE_DIR: gatewayDir },
    stdio: 'ignore'
  });
  try {
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(fs.existsSync(marker), '假网关未启动');
    process.kill(supervisor.pid, 'SIGTERM');
    await Promise.race([
      new Promise(resolve => supervisor.once('exit', resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('supervisor 10s 内未退出')), 10000))
    ]);
    assert.ok(fs.readFileSync(marker, 'utf8').includes('sigterm:'), '子进程未收到 SIGTERM');
  } finally {
    try { supervisor.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
});
