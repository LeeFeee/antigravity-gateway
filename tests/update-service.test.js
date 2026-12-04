'use strict';
// tests/update-service.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { UpdateService, compareVersions } = require('../src/update-service');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'updsvc-')); }

test('compareVersions: 语义化版本比较', () => {
  assert.ok(compareVersions('2.4.0', '2.3.0') > 0);
  assert.ok(compareVersions('2.3.0', '2.3.0') === 0);
  assert.ok(compareVersions('2.3.0', '2.10.0') < 0);
  assert.ok(compareVersions('2.3.0', '2.3.0-beta.1') > 0);
  assert.ok(compareVersions('v2.4.0', '2.3.9') > 0);
});

function makeService({ configDir, baseVersion = '1.0.0', targetVersion = '2.0.0', repoFiles = {} }) {
  const baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'package.json'), JSON.stringify({ version: baseVersion }));
  // 构造 release tarball（GitHub archive 结构：<repo-dir>/…）
  const stage = path.join(configDir, 'stage', 'antigravity-gateway-main');
  fs.mkdirSync(path.join(stage, 'src'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ version: targetVersion }));
  fs.writeFileSync(path.join(stage, 'src', 'oauth-flow.js'), "const x = 1;\nserver.listen(port, '127.0.0.1');\n");
  for (const [name, text] of Object.entries(repoFiles)) fs.writeFileSync(path.join(stage, name), text);
  const tarball = path.join(configDir, 'fixture.tar.gz');
  execFileSync('tar', ['--force-local', '-czf', tarball.replaceAll('\\', '/'), '-C', path.join(configDir, 'stage').replaceAll('\\', '/'), 'antigravity-gateway-main']);
  // 本地模块覆盖层（全部 10 个本地运行时模块）
  const localSrc = path.join(configDir, 'local-src');
  fs.mkdirSync(localSrc, { recursive: true });
  fs.writeFileSync(path.join(localSrc, 'update-service.js'), "'use strict';\n// local update-service\n");
  fs.writeFileSync(path.join(localSrc, 'patch-engine.js'), "'use strict';\n// local patch-engine\n");
  fs.writeFileSync(path.join(localSrc, 'model-store.js'), "'use strict';\n// local model-store\n");
  fs.writeFileSync(path.join(localSrc, 'dashboard-models.js'), "'use strict';\n// local dashboard-models\n");
  fs.writeFileSync(path.join(localSrc, 'dashboard-models.html'), '<!doctype html><!-- local dashboard-models.html -->\n');
  fs.writeFileSync(path.join(localSrc, 'call-log-store.js'), "'use strict';\n// local call-log-store\n");
  fs.writeFileSync(path.join(localSrc, 'dashboard-logs.js'), "'use strict';\n// local dashboard-logs\n");
  fs.writeFileSync(path.join(localSrc, 'dashboard-logs.html'), '<!doctype html><!-- local dashboard-logs.html -->\n');
  fs.writeFileSync(path.join(localSrc, 'account-importer.js'), "'use strict';\n// local account-importer\n");
  fs.writeFileSync(path.join(localSrc, 'dashboard-account-import-ui.js'), "'use strict';\n// local dashboard-account-import-ui\n");
  // 补丁配方
  const patchesDir = path.join(configDir, 'patches');
  fs.mkdirSync(patchesDir, { recursive: true });
  fs.writeFileSync(path.join(patchesDir, '010-listen.json'), JSON.stringify({
    name: 'listen', file: 'src/oauth-flow.js',
    operations: [{ anchor: "server.listen(port, '127.0.0.1');", replacement: "server.listen(port, '0.0.0.0');" }]
  }));
  const responses = {
    'raw.githubusercontent.com': new Response(JSON.stringify({ version: targetVersion })),
    'codeload.github.com': new Response(fs.readFileSync(tarball))
  };
  const fetchImpl = async (url) => {
    const key = new URL(url).host;
    if (!responses[key]) throw new Error(`unexpected fetch ${url}`);
    return responses[key];
  };
  return new UpdateService({
    configDir, gatewayVersion: baseVersion, apiKey: 'test-key',
    patchesDir, baseDir, localSrc, fetchImpl, log: () => {}
  });
}

test('check: 发现新版本', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  const result = await service.check();
  assert.equal(result.current, '1.0.0');
  assert.equal(result.latest, '2.0.0');
  assert.equal(result.updateAvailable, true);
});

test('check: 已是最新', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir, baseVersion: '2.0.0' });
  const result = await service.check();
  assert.equal(result.updateAvailable, false);
});

test('run: 完整安装（下载→解压→打补丁→覆盖层→激活→journal）', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  const result = await service.run();
  assert.equal(result.updated, true);
  assert.equal(result.version, '2.0.0');
  const current = fs.readFileSync(service.currentFile, 'utf8').trim();
  assert.ok(current.endsWith('v2.0.0'));
  // 补丁已应用
  const patched = fs.readFileSync(path.join(current, 'src', 'oauth-flow.js'), 'utf8');
  assert.ok(patched.includes("server.listen(port, '0.0.0.0');"));
  // 覆盖层全部 10 个本地模块均已注入 release/src/
  for (const name of [
    'update-service.js',
    'patch-engine.js',
    'model-store.js',
    'dashboard-models.js',
    'dashboard-models.html',
    'call-log-store.js',
    'dashboard-logs.js',
    'dashboard-logs.html',
    'account-importer.js',
    'dashboard-account-import-ui.js'
  ]) {
    const dest = path.join(current, 'src', name);
    assert.ok(fs.existsSync(dest), `应将本地模块 ${name} 复制到 release/src/`);
    assert.equal(
      fs.readFileSync(dest, 'utf8'),
      fs.readFileSync(path.join(service.localSrc, name), 'utf8'),
      `复制后的 ${name} 内容应与 localSrc 一致`
    );
  }
  // journal 记录激活事务
  const journal = JSON.parse(fs.readFileSync(service.journalFile, 'utf8'));
  assert.equal(journal.status, 'activating');
  assert.equal(journal.previous.version, '1.0.0');
  assert.equal(journal.target.version, '2.0.0');
  // state 记录完成
  const state = JSON.parse(fs.readFileSync(path.join(configDir, 'update', 'state.json'), 'utf8'));
  assert.equal(state.status, 'done');
});

test('run: 安装时从基线同步 node_modules 到 release', async () => {
  const configDir = tempDir();
  // 基线里放一个假依赖包，安装后 release 必须能在自身目录下解析到它
  const service = makeService({ configDir });
  const baseModules = path.join(service.baseDir, 'node_modules', 'html2canvas', 'dist');
  fs.mkdirSync(baseModules, { recursive: true });
  fs.writeFileSync(path.join(baseModules, 'html2canvas.min.js'), '/* fake html2canvas */');
  const result = await service.run();
  assert.equal(result.updated, true);
  const current = fs.readFileSync(service.currentFile, 'utf8').trim();
  assert.ok(
    fs.existsSync(path.join(current, 'node_modules', 'html2canvas', 'dist', 'html2canvas.min.js')),
    'release 应包含从基线复制过来的 node_modules'
  );
});

// fixture 的 package.json 无 dependencies：syncDependencies 必须完全跳过 npm，
// 不会在测试环境里尝试真实网络安装（node_modules 也不应被凭空创建）。
test('run: 无依赖清单时不执行 npm install', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  const original = service.runTar;
  // 借用 runTar 的调用记录探测不到 npm（它是独立 execFileSync），
  // 改为监视 child_process：直接观察结果即可——无依赖时 release 不应出现
  // node_modules 目录（fixture 基线也没有 node_modules）。
  await service.run();
  const current = fs.readFileSync(service.currentFile, 'utf8').trim();
  assert.ok(current.endsWith('v2.0.0'));
  assert.equal(
    fs.existsSync(path.join(current, 'node_modules')), false,
    '无依赖清单且基线无 node_modules 时不应创建 node_modules'
  );
});

test('run: 无新版本时不安装', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir, baseVersion: '2.0.0' });
  const result = await service.run();
  assert.equal(result.updated, false);
});

test('run: busy 锁拒绝并发', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  service.busy = true;
  await assert.rejects(() => service.run(), /已有更新任务/);
  service.busy = false;
});

test('run: check 挂起期间的并发触发被同步置位的 busy 锁拒绝', async () => {
  const configDir = tempDir();
  const baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  // 手动控制 resolve 的 fetch：第一次 check 挂起，模拟网络等待
  let releaseCheck;
  const checkGate = new Promise(resolve => { releaseCheck = resolve; });
  const fetchImpl = async (url) => {
    if (new URL(url).host === 'raw.githubusercontent.com') {
      await checkGate;
      return new Response(JSON.stringify({ version: '1.0.0' }));
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const service = new UpdateService({
    configDir, gatewayVersion: '1.0.0', apiKey: 'test-key',
    baseDir, fetchImpl, log: () => {}
  });
  // 第一次 run 挂起在 check 的 fetch 上，此时 busy 已同步置位
  const first = service.run();
  await Promise.resolve();
  assert.equal(service.busy, true);
  // 并发的第二次触发必须被拒绝，而不是也进入 check
  await assert.rejects(() => service.run(), /已有更新任务/);
  releaseCheck();
  const result = await first;
  assert.equal(result.updated, false); // 回到 1.0.0，无更新可装
  assert.equal(service.busy, false); // finally 复位
});

test('run: 授权进行中拒绝更新', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  service.dashboardAuths = [{ job: { status: 'waiting' } }];
  await assert.rejects(() => service.run(), /账号授权/);
});

test('settings: 默认值与校验', () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  assert.deepEqual(service.settings(), { autoEnabled: false, intervalMinutes: 360 });
  assert.throws(() => service.updateSettings({ autoEnabled: true, intervalMinutes: 5 }), /intervalMinutes/);
  const merged = service.updateSettings({ autoEnabled: true, intervalMinutes: 60 });
  assert.equal(merged.autoEnabled, true);
  service.stopTimer();
});

test('status: 汇总字段', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  await service.check();
  const status = service.status();
  assert.equal(status.current, '1.0.0');
  assert.equal(status.latest, '2.0.0');
  assert.equal(status.autoEnabled, false);
});

test('tick: autoEnabled=false 时不触发 run（规格 §4.3 门控）', async () => {
  const configDir = tempDir();
  const service = makeService({ configDir });
  let fetchCount = 0;
  const originalFetch = service.fetchImpl;
  service.fetchImpl = async (url, options) => { fetchCount += 1; return originalFetch(url, options); };
  // 默认 settings.autoEnabled=false：定时回调必须空转
  assert.equal(service.tick(), null);
  assert.equal(fetchCount, 0);
  const state = service.state();
  assert.notEqual(state.status, 'updating');
});

test('tick: autoEnabled=true 时执行 run，无新版本则不触发重启', async () => {
  const configDir = tempDir();
  // base 与 target 同版本 → run 走到 updated:false，避免 activateAndRestart 杀死测试进程
  const service = makeService({ configDir, baseVersion: '2.0.0' });
  fs.writeFileSync(service.settingsFile, JSON.stringify({ autoEnabled: true, intervalMinutes: 360 }));
  const result = await service.tick();
  assert.ok(result, '开关闭合时 tick 应返回 run 的结果');
  assert.equal(result.updated, false);
});
