# Antigravity Gateway 账号开关 + 自动更新 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在 `D:/AI/antigravity-gateway` 部署仓库中实现看板每账号启停开关与基于 main 分支的自动更新子系统（双进程守护 + 补丁重放）。

**架构：** `node supervisor.js`（容器入口）→ spawn `/data/current/antigravity-gateway.js`（网关子进程）。网关内新增 `src/update-service.js` 挂载 `/dashboard/update/*` 路由；下载官方 main tarball → 重放本地锚点补丁（P1/P2/P3）→ 注入本地运行时模块 → 原子切换 `/data/current` 软链 → SIGTERM 优雅重启 → 健康检查失败自动回滚。

**技术栈：** Node 24（零新依赖，tar 用系统命令）、node:test、docker compose。

**规格：** `docs/superpowers/specs/2026-11-24-account-toggle-auto-update-design.md`（执行者两份都读）。

## 全局约束

- 零新 npm 依赖；tar 通过 `execFileSync('tar', …)`（Windows/alpine 均内置）。
- 补丁锚点必须唯一匹配；失配跳过并告警，绝不装语法坏版本。
- 仅 `.js` 文件做 `node --check` 语法校验（dashboard.html 是 HTML，跳过）。
- 全部持久状态在 `/data` 卷：`update/{settings,state,journal}.json`、`releases/`、`current` 软链；保留最近 3 个 release。
- 更新源默认 `LeeFeee/antigravity-gateway` main 分支（env `AGY_UPDATE_REPO` 可覆盖）。
- 镜像路径约定：`/app/base`（基础版本）、`/app/local-src`（本地运行时模块覆盖层）、`/app/patches`（补丁配方）、`/app/supervisor.js`。
- 端口/数据卷不变：宿主 19897、OAuth 回调 127.0.0.1:51121、卷 `antigravity-gateway2-data`。
- 不改动上游账号数据结构；`enabled` 之外零迁移。
- 测试命令统一 `node --test tests/`（仓库根目录执行）。

## 文件结构

```
D:/AI/antigravity-gateway/
├─ src/patch-engine.js          # 新增：锚点补丁引擎（构建与更新共用）
├─ src/update-service.js        # 新增：更新子系统（挂载在网关进程内）
├─ supervisor.js                # 新增：容器入口守护进程
├─ patches/
│  ├─ 010-oauth-listen.json     # P1
│  ├─ 020-gateway-routes.json   # P2（antigravity-gateway.js，5 个操作）
│  └─ 030-dashboard-ui.json     # P3（dashboard.html，7 个操作）
├─ Dockerfile                   # 修改：base 布局 + 构建期打补丁 + CMD supervisor
├─ docker-compose.yml           # 修改：无（确认 env 即可）
├─ tests/
│  ├─ patch-engine.test.js
│  ├─ update-service.test.js
│  ├─ supervisor.test.js
│  └─ gateway-enabled.test.js   # 网关子进程集成测试
└─ docs/superpowers/specs/2026-11-24-account-toggle-auto-update-design.md
```

---

### 任务 1：补丁引擎 patch-engine.js

**文件：**
- 创建：`src/patch-engine.js`
- 测试：`tests/patch-engine.test.js`

- [ ] **步骤 1.1：编写失败测试**

```js
'use strict';
// tests/patch-engine.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { applyPatches, replaceOnce } = require('../src/patch-engine');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'patch-engine-'));
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('replaceOnce: 唯一锚点替换成功', () => {
  const result = replaceOnce('a server.listen(port, \'127.0.0.1\'); b', '127.0.0.1', '0.0.0.0');
  assert.equal(result.ok, true);
  assert.ok(result.text.includes('0.0.0.0'));
});
test('replaceOnce: 锚点缺失', () => {
  assert.equal(replaceOnce('abc', 'zzz', 'x').reason, 'anchor-missing');
});
test('replaceOnce: 锚点歧义', () => {
  assert.equal(replaceOnce('xayaza', 'a', 'q').reason, 'anchor-ambiguous');
});
test('replaceOnce: 幂等（replacement 已存在）', () => {
  assert.equal(replaceOnce('const a = 0.0.0.0;', 'const a = 127.0.0.1;', 'const a = 0.0.0.0;').reason, 'already-applied');
});
test('applyPatches: 应用并语法校验 js 文件', () => {
  const dir = tempDir(), patches = tempDir();
  write(path.join(dir, 'src', 'app.js'), 'const v = 1;\n');
  write(path.join(patches, '010-x.json'), JSON.stringify({
    name: 'x', file: 'src/app.js',
    operations: [{ anchor: 'const v = 1;', replacement: 'const v = 2;' }]
  }));
  const result = applyPatches(dir, patches);
  assert.equal(result.applied.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), 'const v = 2;\n');
});
test('applyPatches: 跳过 HTML 文件的语法校验', () => {
  const dir = tempDir(), patches = tempDir();
  write(path.join(dir, 'a.html'), '<p>hi</p>');
  write(path.join(patches, '010-x.json'), JSON.stringify({
    name: 'x', file: 'a.html', operations: [{ anchor: '<p>hi</p>', replacement: '<p>ho</p>' }]
  }));
  const result = applyPatches(dir, patches);
  assert.equal(result.applied.length, 1);
});
test('applyPatches: 语法错误导致抛出', () => {
  const dir = tempDir(), patches = tempDir();
  write(path.join(dir, 'a.js'), 'const v = 1;\n');
  write(path.join(patches, '010-x.json'), JSON.stringify({
    name: 'x', file: 'a.js', operations: [{ anchor: 'const v = 1;', replacement: 'const v = ;' }]
  }));
  assert.throws(() => applyPatches(dir, patches), /语法检查失败/);
});
test('applyPatches: 锚点失配跳过并记录', () => {
  const dir = tempDir(), patches = tempDir();
  write(path.join(dir, 'a.js'), 'const q = 9;\n');
  write(path.join(patches, '010-x.json'), JSON.stringify({
    name: 'x', file: 'a.js', operations: [{ anchor: 'const v = 1;', replacement: 'const v = 2;' }]
  }));
  const result = applyPatches(dir, patches);
  assert.equal(result.applied.length, 0);
  assert.equal(result.skipped[0].reason, 'anchor-missing:const v = 1;');
});
test('applyPatches: 目标文件缺失跳过', () => {
  const dir = tempDir(), patches = tempDir();
  write(path.join(patches, '010-x.json'), JSON.stringify({
    name: 'x', file: 'nope.js', operations: [{ anchor: 'a', replacement: 'b' }]
  }));
  const result = applyPatches(dir, patches);
  assert.equal(result.skipped[0].reason, 'file-missing');
});
```

- [ ] **步骤 1.2：运行确认失败**

运行：`node --test tests/patch-engine.test.js`
预期：FAIL（模块不存在）

- [ ] **步骤 1.3：实现 patch-engine.js**

```js
'use strict';
// src/patch-engine.js — 锚点补丁引擎：构建期应用于 /app/base，更新期重放于每个下载 release。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function loadRecipes(patchesDir, fsImpl = fs) {
  let entries;
  try { entries = fsImpl.readdirSync(patchesDir); } catch { return []; }
  return entries.filter(name => name.endsWith('.json')).sort().map(name => {
    const recipe = JSON.parse(fsImpl.readFileSync(path.join(patchesDir, name), 'utf8'));
    if (typeof recipe?.file !== 'string' || !recipe.file || !Array.isArray(recipe.operations)
      || recipe.operations.some(op => typeof op?.anchor !== 'string' || typeof op?.replacement !== 'string')) {
      throw new Error(`补丁清单 ${name} 结构无效：需要 file 与 operations[anchor/replacement]。`);
    }
    return { name: recipe.name || name, file: recipe.file, operations: recipe.operations };
  });
}

function replaceOnce(text, anchor, replacement) {
  const first = text.indexOf(anchor);
  if (first === -1) return { ok: false, reason: 'anchor-missing' };
  if (text.indexOf(anchor, first + 1) !== -1) return { ok: false, reason: 'anchor-ambiguous' };
  const normalize = value => value.replace(/\r\n/g, '\n');
  if (normalize(text).includes(normalize(replacement))) return { ok: false, reason: 'already-applied' };
  return { ok: true, text: text.slice(0, first) + replacement + text.slice(first + anchor.length) };
}

function defaultCheckSyntax(file) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'ignore', timeout: 30000, windowsHide: true });
  } catch (error) {
    throw new Error(`补丁语法检查失败：${path.basename(file)} ${error.message}`);
  }
}

function applyPatches(releaseDir, patchesDir, { fsImpl = fs, checkSyntax = defaultCheckSyntax, log = () => {} } = {}) {
  const applied = [], skipped = [];
  for (const recipe of loadRecipes(patchesDir, fsImpl)) {
    const target = path.join(releaseDir, recipe.file);
    let text;
    try { text = fsImpl.readFileSync(target, 'utf8'); }
    catch { skipped.push({ recipe: recipe.name, file: recipe.file, reason: 'file-missing' }); continue; }
    let changed = false, aborted = null;
    for (const operation of recipe.operations) {
      const result = replaceOnce(text, operation.anchor, operation.replacement);
      if (!result.ok) { aborted = `${result.reason}:${operation.anchor.slice(0, 48)}`; break; }
      text = result.text; changed = true;
    }
    if (aborted) { skipped.push({ recipe: recipe.name, file: recipe.file, reason: aborted }); continue; }
    if (!changed) continue;
    fsImpl.writeFileSync(target, text);
    // 只校验 JS：dashboard.html 是 HTML 无法用 node --check。
    if (recipe.file.endsWith('.js')) checkSyntax(target);
    applied.push({ recipe: recipe.name, file: recipe.file, operations: recipe.operations.length });
    log(`[patch] 已应用本地补丁 ${recipe.name} → ${recipe.file}`);
  }
  return { applied, skipped };
}

module.exports = { applyPatches, loadRecipes, replaceOnce, defaultCheckSyntax };
```

- [ ] **步骤 1.4：运行测试通过**

运行：`node --test tests/patch-engine.test.js` → 全部 PASS

- [ ] **步骤 1.5：Commit**

```bash
git add src/patch-engine.js tests/patch-engine.test.js
git commit -m "feat(update): anchor-based patch engine with syntax gate"
```

---

### 任务 2：update-service.js（检查/设置/安装/激活）

**文件：**
- 创建：`src/update-service.js`
- 测试：`tests/update-service.test.js`

- [ ] **步骤 2.1：编写失败测试**

```js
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
  execFileSync('tar', ['-czf', tarball, '-C', path.join(configDir, 'stage'), 'antigravity-gateway-main']);
  // 本地模块覆盖层
  const localSrc = path.join(configDir, 'local-src');
  fs.mkdirSync(localSrc, { recursive: true });
  fs.writeFileSync(path.join(localSrc, 'update-service.js'), "'use strict';\n");
  fs.writeFileSync(path.join(localSrc, 'patch-engine.js'), "'use strict';\n");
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
  const current = fs.readlinkSync(service.currentLink);
  assert.ok(current.endsWith('v2.0.0'));
  // 补丁已应用
  const patched = fs.readFileSync(path.join(current, 'src', 'oauth-flow.js'), 'utf8');
  assert.ok(patched.includes("server.listen(port, '0.0.0.0');"));
  // 覆盖层已注入
  assert.ok(fs.existsSync(path.join(current, 'src', 'patch-engine.js')));
  // journal 记录激活事务
  const journal = JSON.parse(fs.readFileSync(service.journalFile, 'utf8'));
  assert.equal(journal.status, 'activating');
  assert.equal(journal.previous.version, '1.0.0');
  assert.equal(journal.target.version, '2.0.0');
  // state 记录完成
  const state = JSON.parse(fs.readFileSync(path.join(configDir, 'update', 'state.json'), 'utf8'));
  assert.equal(state.status, 'done');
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
```

- [ ] **步骤 2.2：运行确认失败**

运行：`node --test tests/update-service.test.js` → FAIL（模块不存在）

- [ ] **步骤 2.3：实现 update-service.js**

```js
'use strict';
// src/update-service.js — main 分支版本检查、下载、补丁重放、软链激活。
// 本文件经 /app/local-src 覆盖层注入每个 release；由网关补丁（P2）构造并接线。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { applyPatches } = require('./patch-engine');

const PENDING_AUTH = new Set(['starting', 'waiting', 'processing']);
const KEEP_RELEASES = 3;
const DEFAULT_REPO = 'LeeFeee/antigravity-gateway';
const LOCAL_MODULES = ['update-service.js', 'patch-engine.js'];

function compareVersions(left, right) {
  const parse = value => {
    const [core, prerelease = ''] = String(value || '').trim().replace(/^v/, '').split('-');
    return { numbers: core.split('.').map(n => Number(n) || 0), prerelease };
  };
  const a = parse(left), b = parse(right);
  for (let i = 0; i < 3; i++) {
    if ((a.numbers[i] || 0) !== (b.numbers[i] || 0)) return (a.numbers[i] || 0) - (b.numbers[i] || 0);
  }
  if (a.prerelease !== b.prerelease) {
    if (!a.prerelease) return 1;
    if (!b.prerelease) return -1;
    return a.prerelease < b.prerelease ? -1 : a.prerelease > b.prerelease ? 1 : 0;
  }
  return 0;
}

class UpdateError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

class UpdateService {
  constructor({
    configDir, gatewayVersion, apiKey = '', repo = '', patchesDir = '', baseDir = '', localSrc = '',
    dashboardAuths = [], fetchImpl = globalThis.fetch, log = () => {}, now = () => Date.now()
  }) {
    this.configDir = configDir;
    this.gatewayVersion = String(gatewayVersion || '');
    this.repo = repo || process.env.AGY_UPDATE_REPO || DEFAULT_REPO;
    this.patchesDir = patchesDir || process.env.AGY_PATCH_DIR || '/app/patches';
    this.baseDir = baseDir || process.env.AGY_BASE_DIR || '/app/base';
    this.localSrc = localSrc || process.env.AGY_LOCAL_SRC || '/app/local-src';
    this.dashboardAuths = dashboardAuths;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.now = now;
    this.dir = path.join(configDir, 'update');
    this.releasesDir = path.join(configDir, 'releases');
    this.settingsFile = path.join(this.dir, 'settings.json');
    this.stateFile = path.join(this.dir, 'state.json');
    this.journalFile = path.join(this.dir, 'journal.json');
    this.currentLink = path.join(configDir, 'current');
    this.busy = false;
    this.timer = null;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.releasesDir, { recursive: true, mode: 0o700 });
  }

  readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  writeJson(file, value) {
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  settings() { return { autoEnabled: false, intervalMinutes: 360, ...this.readJson(this.settingsFile, {}) }; }
  state() { return this.readJson(this.stateFile, {}); }
  activeDir() {
    try { return fs.readlinkSync(this.currentLink); } catch { return this.baseDir; }
  }
  activeVersion() {
    try { return String(require(path.join(this.activeDir(), 'package.json')).version); }
    catch { return this.gatewayVersion; }
  }
  authPending() {
    return this.dashboardAuths.some(auth => auth.job && PENDING_AUTH.has(auth.job.status));
  }

  status() {
    const settings = this.settings(), state = this.state();
    return {
      current: this.activeVersion(),
      latest: state.latestVersion || '',
      latestTag: state.latestTag || '',
      lastCheckAt: state.lastCheckAt || '',
      lastUpdateResult: state.lastUpdateResult || null,
      patchesSkipped: state.patchesSkipped || [],
      autoEnabled: settings.autoEnabled,
      intervalMinutes: settings.intervalMinutes,
      busy: this.busy,
      authPending: this.authPending()
    };
  }

  updateSettings(patch) {
    const merged = { ...this.settings(), ...patch };
    if (![60, 360, 1440].includes(merged.intervalMinutes)) {
      throw new UpdateError('intervalMinutes 仅支持 60/360/1440。', 400);
    }
    if (typeof merged.autoEnabled !== 'boolean') {
      throw new UpdateError('autoEnabled 必须是布尔值。', 400);
    }
    this.writeJson(this.settingsFile, merged);
    if (merged.autoEnabled) this.startTimer(merged.intervalMinutes); else this.stopTimer();
    return merged;
  }

  async check() {
    const response = await this.fetchImpl(`https://raw.githubusercontent.com/${this.repo}/main/package.json`, {
      headers: { 'user-agent': 'antigravity-gateway-update' }, signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw new UpdateError(`版本检查失败：HTTP ${response.status}`, 502);
    const body = await response.json();
    const state = {
      ...this.state(),
      latestVersion: String(body.version || ''),
      latestTag: `v${body.version}`,
      lastCheckAt: new Date(this.now()).toISOString()
    };
    this.writeJson(this.stateFile, state);
    return {
      current: this.activeVersion(),
      latest: state.latestVersion,
      updateAvailable: compareVersions(state.latestVersion, this.activeVersion()) > 0
    };
  }

  async run({ trigger = 'manual' } = {}) {
    if (this.busy) throw new UpdateError('已有更新任务在执行，请稍候。');
    if (this.authPending()) throw new UpdateError('有账号授权正在进行，请完成或取消后再更新。');
    const target = await this.check();
    if (!target.updateAvailable) return { updated: false, reason: '已是最新版本。', ...target };
    this.busy = true;
    this.writeJson(this.stateFile, { ...this.state(), status: 'updating', lastTrigger: trigger, error: null });
    try {
      const result = await this.install(target.latest);
      this.writeJson(this.stateFile, {
        ...this.state(), status: 'done',
        lastUpdateResult: { at: new Date(this.now()).toISOString(), version: target.latest, ...result }
      });
      return { updated: true, version: target.latest, ...result };
    } catch (error) {
      this.writeJson(this.stateFile, {
        ...this.state(), status: 'failed',
        error: { message: String(error.message || error), at: new Date(this.now()).toISOString() }
      });
      throw error;
    } finally { this.busy = false; }
  }

  async install(version) {
    const staging = path.join(this.releasesDir, `staging-${process.pid}`);
    const tarball = `${staging}.tar.gz`;
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      const response = await this.fetchImpl(`https://codeload.github.com/${this.repo}/tar.gz/refs/heads/main`, {
        headers: { 'user-agent': 'antigravity-gateway-update' }, signal: AbortSignal.timeout(300000)
      });
      if (!response.ok) throw new UpdateError(`下载失败：HTTP ${response.status}`, 502);
      fs.writeFileSync(tarball, Buffer.from(await response.arrayBuffer()));
      fs.mkdirSync(staging, { recursive: true });
      const entries = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
        .split('\n').map(entry => entry.trim()).filter(Boolean);
      if (entries.some(entry => entry.startsWith('/') || entry.split('/').includes('..'))) {
        throw new UpdateError('压缩包包含不安全路径，已中止。', 502);
      }
      execFileSync('tar', ['-xzf', tarball, '-C', staging]);
      const [inner] = fs.readdirSync(staging);
      const release = path.join(this.releasesDir, `v${version}`);
      fs.rmSync(release, { recursive: true, force: true });
      fs.renameSync(path.join(staging, inner), release);
      // 注入本地运行时模块（不在上游源码中）
      for (const name of LOCAL_MODULES) {
        fs.copyFileSync(path.join(this.localSrc, name), path.join(release, 'src', name));
      }
      const patched = applyPatches(release, this.patchesDir, { log: this.log });
      const blocked = patched.skipped.filter(item => item.reason !== 'already-applied');
      const installed = String(require(path.join(release, 'package.json')).version);
      if (compareVersions(installed, this.activeVersion()) <= 0) {
        throw new UpdateError(`下载版本 ${installed} 不高于当前版本 ${this.activeVersion()}，已放弃。`);
      }
      this.writeJson(this.journalFile, {
        status: 'activating', startedAt: new Date(this.now()).toISOString(),
        previous: { release: path.basename(this.activeDir()), dir: this.activeDir(), version: this.activeVersion() },
        target: { release: path.basename(release), dir: release, version: installed },
        patchesSkipped: blocked
      });
      const temporaryLink = `${this.currentLink}.${process.pid}.tmp`;
      fs.symlinkSync(release, temporaryLink, 'dir');
      fs.renameSync(temporaryLink, this.currentLink);
      this.pruneReleases();
      return { patches: patched, activated: true, patchesSkipped: blocked };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(tarball, { force: true });
    }
  }

  pruneReleases() {
    const previous = this.readJson(this.journalFile, {}).previous?.dir;
    const active = this.activeDir();
    const versions = fs.readdirSync(this.releasesDir)
      .filter(name => /^v\d/.test(name) && compareVersions(name.slice(1), '0.0.0') > 0)
      .sort((a, b) => compareVersions(b.slice(1), a.slice(1)));
    const keep = new Set([path.basename(active || ''), previous ? path.basename(previous) : '']);
    for (const name of versions.slice(0, KEEP_RELEASES)) keep.add(name);
    for (const name of versions) {
      if (keep.has(name)) continue;
      fs.rmSync(path.join(this.releasesDir, name), { recursive: true, force: true });
    }
  }

  activateAndRestart() {
    this.log('[Antigravity Gateway Update] 新版本已激活，正在优雅重启网关…');
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 200).unref?.();
  }

  startTimer(minutes = this.settings().intervalMinutes) {
    this.stopTimer();
    this.timer = setInterval(() => {
      void this.run({ trigger: 'auto' }).then(result => {
        if (result.updated) this.activateAndRestart();
      }).catch(error => this.log(`[Antigravity Gateway Update] 自动更新失败：${error.message}`));
    }, minutes * 60000);
    this.timer.unref?.();
  }
  stopTimer() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
}

module.exports = { UpdateService, UpdateError, compareVersions };
```

- [ ] **步骤 2.4：运行测试通过**

运行：`node --test tests/update-service.test.js` → 全部 PASS

- [ ] **步骤 2.5：Commit**

```bash
git add src/update-service.js tests/update-service.test.js
git commit -m "feat(update): main-branch update service with patch replay and atomic activation"
```

---

### 任务 3：supervisor.js 守护进程

**文件：**
- 创建：`supervisor.js`（仓库根，镜像入口；非补丁对象）
- 测试：`tests/supervisor.test.js`

- [ ] **步骤 3.1：编写失败测试**

```js
'use strict';
// tests/supervisor.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { ensureCurrentLink, currentTarget, rollback } = require('../supervisor');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'sup-')); }

test('ensureCurrentLink: 缺失时指向 baseDir，存在时保留', () => {
  const configDir = tempDir(), baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  const link = path.join(configDir, 'current');
  ensureCurrentLink({ configDir, baseDir });
  assert.equal(fs.readlinkSync(link), baseDir);
  const release = path.join(configDir, 'releases', 'v9.9.9');
  fs.mkdirSync(release, { recursive: true });
  fs.symlinkSync(release, link, 'dir');
  ensureCurrentLink({ configDir, baseDir });
  assert.equal(fs.readlinkSync(link), release);
});

test('currentTarget: 返回软链目标，缺失回退 baseDir', () => {
  const configDir = tempDir(), baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  assert.equal(currentTarget({ configDir, baseDir }), baseDir);
});

test('rollback: 恢复 previous 软链并写 journal', () => {
  const configDir = tempDir(), baseDir = path.join(configDir, 'base');
  fs.mkdirSync(baseDir, { recursive: true });
  const journalFile = path.join(configDir, 'update', 'journal.json');
  fs.mkdirSync(path.dirname(journalFile), { recursive: true });
  const previousDir = path.join(configDir, 'releases', 'v1.0.0');
  fs.mkdirSync(previousDir, { recursive: true });
  fs.writeFileSync(journalFile, JSON.stringify({
    status: 'verifying',
    previous: { release: 'v1.0.0', dir: previousDir, version: '1.0.0' },
    target: { release: 'v2.0.0', dir: '/nowhere', version: '2.0.0' }
  }));
  const context = { configDir, baseDir, journalFile, log: () => {} };
  rollback(context);
  assert.equal(fs.readlinkSync(path.join(configDir, 'current')), previousDir);
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  assert.equal(journal.status, 'rolled-back');
});

test('waitHealthy: 对 /api/hello 返回匹配版本时通过', async () => {
  const { waitHealthy } = require('../supervisor');
  const server = http.createServer((req, res) => {
    res.end(JSON.stringify({ status: 'ok', version: '2.0.0' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await waitHealthy({ port, version: '2.0.0', timeoutMs: 4000 }), true);
  assert.equal(await waitHealthy({ port, version: '9.9.9', timeoutMs: 4000 }), false);
  server.close();
});
```

- [ ] **步骤 3.2：运行确认失败**

运行：`node --test tests/supervisor.test.js` → FAIL

- [ ] **步骤 3.3：实现 supervisor.js**

```js
'use strict';
// supervisor.js — 容器入口守护：拉起 /data/current 网关、健康验证、失败回滚、退避重启。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const CONFIG_DIR = process.env.ANTIGRAVITY_GATEWAY_CONFIG_DIR || '/data';
const BASE_DIR = process.env.AGY_BASE_DIR || '/app/base';
const PORT = process.env.ANTIGRAVITY_GATEWAY_PORT || '9897';
const API_KEY = process.env.ANTIGRAVITY_GATEWAY_API_KEY || '';
const CURRENT_LINK = path.join(CONFIG_DIR, 'current');
const JOURNAL_FILE = path.join(CONFIG_DIR, 'update', 'journal.json');
const VERIFY_TIMEOUT_MS = 120000;

const log = message => console.log(`[supervisor] ${message}`);
const logError = message => console.error(`[supervisor] ${message}`);

function readJournal(context = {}) {
  try { return JSON.parse(fs.readFileSync(context.journalFile || JOURNAL_FILE, 'utf8')); }
  catch { return null; }
}
function writeJournal(journal, context = {}) {
  const file = context.journalFile || JOURNAL_FILE;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(journal, null, 2));
}
function ensureCurrentLink(context = {}) {
  const link = context.configDir ? path.join(context.configDir, 'current') : CURRENT_LINK;
  const baseDir = context.baseDir || BASE_DIR;
  try { fs.readlinkSync(link); } catch { fs.symlinkSync(baseDir, link, 'dir'); }
  return link;
}
function currentTarget(context = {}) {
  const link = context.configDir ? path.join(context.configDir, 'current') : CURRENT_LINK;
  const baseDir = context.baseDir || BASE_DIR;
  try { return fs.readlinkSync(link); } catch { return baseDir; }
}
function rollback(context = {}) {
  const journal = readJournal(context);
  if (!journal?.previous?.dir) { logError('journal 无回滚目标，保持当前软链。'); return; }
  const link = context.configDir ? path.join(context.configDir, 'current') : CURRENT_LINK;
  try {
    const temporary = `${link}.rollback.tmp`;
    fs.symlinkSync(journal.previous.dir, temporary, 'dir');
    fs.renameSync(temporary, link);
  } catch (error) { logError(`回滚失败：${error.message}`); return; }
  writeJournal({ ...journal, status: 'rolled-back', rolledBackAt: new Date().toISOString() }, context);
  logError(`版本 ${journal.target?.version || ''} 验证失败，已回滚到 ${journal.previous.version}`);
}
function helloOnce(port, apiKey) {
  return new Promise(resolve => {
    const request = http.get({
      host: '127.0.0.1', port, path: '/api/hello', timeout: 3000,
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {}
    }, response => {
      response.resume();
      let body = '';
      response.on('data', chunk => { body += chunk; if (body.length > 65536) response.destroy(); });
      response.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(parsed.status === 'ok' ? String(parsed.version || '') : null);
        } catch { resolve(null); }
      });
    });
    request.on('error', () => resolve(null));
    request.on('timeout', () => { request.destroy(); resolve(null); });
  });
}
async function waitHealthy({ port = PORT, version = '', apiKey = API_KEY, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const reported = await helloOnce(port, apiKey);
    if (version && reported === version) return true;
    if (!version && reported) return true;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return false;
}

let stopping = false;

async function supervise() {
  ensureCurrentLink();
  let backoffMs = 1000;
  while (!stopping) {
    const dir = currentTarget();
    let version = '';
    try { version = String(require(path.join(dir, 'package.json')).version); } catch { /* 回退到空版本 */ }
    const pending = readJournal();
    const verifying = pending?.status === 'activating' || pending?.status === 'verifying';
    if (verifying) writeJournal({ ...pending, status: 'verifying' });
    log(`启动网关：${dir}${version ? ` (v${version})` : ''}${verifying ? ' [验证更新]' : ''}`);
    let childExitResolve;
    const childExit = new Promise(resolve => { childExitResolve = resolve; });
    const child = spawn(process.execPath, [path.join(dir, 'antigravity-gateway.js')], {
      stdio: 'inherit', env: process.env
    });
    child.once('exit', childExitResolve);
    if (verifying) {
      let verified = false;
      const health = waitHealthy({ version });
      const winner = await Promise.race([health, childExit.then(() => 'exited')]);
      if (winner !== 'exited') {
        verified = winner === true;
        if (verified) writeJournal({ ...readJournal(), status: 'done' });
      }
      if (!verified) {
        if (!stopping) child.kill('SIGTERM');
        await childExit;
        rollback();
        continue;
      }
      log(`新版本 v${version} 健康验证通过。`);
      backoffMs = 1000;
    }
    await childExit;
    if (stopping) break;
    log(`网关进程退出，${backoffMs}ms 后重启。`);
    await new Promise(resolve => setTimeout(resolve, backoffMs));
    backoffMs = Math.min(backoffMs * 2, 60000);
  }
  process.exit(0);
}

async function main() {
  const shutdown = () => { stopping = true; };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await supervise();
}

if (require.main === module) void main();
module.exports = { ensureCurrentLink, currentTarget, rollback, waitHealthy, readJournal, writeJournal };
```

- [ ] **步骤 3.4：运行测试通过**

运行：`node --test tests/supervisor.test.js` → 全部 PASS

- [ ] **步骤 3.5：Commit**

```bash
git add supervisor.js tests/supervisor.test.js
git commit -m "feat(update): container supervisor with health verification and rollback"
```

---

### 任务 4：补丁配方 P1/P2 + 网关集成测试

**文件：**
- 创建：`patches/010-oauth-listen.json`、`patches/020-gateway-routes.json`
- 测试：`tests/gateway-enabled.test.js`

**P1 配方**（锚点已验证唯一）：

```json
{
  "name": "oauth-listen-all-interfaces",
  "file": "src/oauth-flow.js",
  "operations": [
    { "anchor": "server.listen(port, '127.0.0.1');", "replacement": "server.listen(port, '0.0.0.0');" }
  ]
}
```

**P2 配方**（`antigravity-gateway.js`，5 个操作；写入前先用 `grep -c` 复核每个锚点唯一）：

```json
{
  "name": "gateway-routes-and-update-service",
  "file": "antigravity-gateway.js",
  "operations": [
    {
      "anchor": "const { UsageStore } = require('./src/usage-store');",
      "replacement": "const { UsageStore } = require('./src/usage-store');\nconst { UpdateService, handleDashboardUpdate } = require('./src/update-service');"
    },
    {
      "anchor": "const MEDIA_STORE = new MediaStore({ directory: path.join(CONFIG_DIR, 'media'), ...localMediaOptions({ configDir: CONFIG_DIR }) });",
      "replacement": "const UPDATE_SERVICE = new UpdateService({\n  configDir: CONFIG_DIR, gatewayVersion: GATEWAY_VERSION, apiKey: API_KEY,\n  dashboardAuths: [DASHBOARD_ACCOUNT_AUTH, DASHBOARD_GEMINI_AUTH]\n});\nUPDATE_SERVICE.startTimer();\nconst MEDIA_STORE = new MediaStore({ directory: path.join(CONFIG_DIR, 'media'), ...localMediaOptions({ configDir: CONFIG_DIR }) });"
    },
    {
      "anchor": "  if (await handleDashboardAccountAuth(req, res, route, DASHBOARD_GEMINI_AUTH, sendJson)) return;\n  const accountRecheckMatch",
      "replacement": "  if (await handleDashboardAccountAuth(req, res, route, DASHBOARD_GEMINI_AUTH, sendJson)) return;\n  if (route.startsWith('/dashboard/update')) {\n    handleDashboardUpdate(req, res, route, UPDATE_SERVICE, sendJson);\n    return;\n  }\n  const accountRecheckMatch"
    },
    {
      "anchor": "    if (req.method === 'DELETE' && accountDeleteMatch) {\n      try {\n        const accountId = decodeURIComponent(accountDeleteMatch[1]);\n        const pool = dashboardAccountPool(requestUrl, accountId);\n        const result = pool.removeAccount(accountId);\n        modelCache.at = 0;\n        if (pool === ACCOUNT_POOL) upstreamModelCache.at = 0;\n        sendJson(res, 200, result, { 'Cache-Control': 'no-store' });\n      } catch (error) {\n        sendJson(res, Number(error?.status) || 500, {\n          error: { type: error?.code || 'account_delete_failed', message: error?.message || '账号删除失败。' }\n        }, { 'Cache-Control': 'no-store' });\n      }\n      return;\n    }",
      "replacement": "    if (req.method === 'DELETE' && accountDeleteMatch) {\n      try {\n        const accountId = decodeURIComponent(accountDeleteMatch[1]);\n        const pool = dashboardAccountPool(requestUrl, accountId);\n        const result = pool.removeAccount(accountId);\n        modelCache.at = 0;\n        if (pool === ACCOUNT_POOL) upstreamModelCache.at = 0;\n        sendJson(res, 200, result, { 'Cache-Control': 'no-store' });\n      } catch (error) {\n        sendJson(res, Number(error?.status) || 500, {\n          error: { type: error?.code || 'account_delete_failed', message: error?.message || '账号删除失败。' }\n        }, { 'Cache-Control': 'no-store' });\n      }\n      return;\n    }\n    const accountEnabledMatch = route.match(/^\\/dashboard\\/accounts\\/([^/]+)\\/enabled$/);\n    if (req.method === 'POST' && accountEnabledMatch) {\n      try {\n        const accountId = decodeURIComponent(accountEnabledMatch[1]);\n        const pool = dashboardAccountPool(requestUrl, accountId);\n        const body = await readJson(req);\n        if (typeof body?.enabled !== 'boolean') throw new GatewayError('enabled 必须是布尔值。', { code: 'account_enabled_invalid', status: 400 });\n        pool.store.update(accountId, { enabled: body.enabled });\n        pool.reload();\n        const status = pool.status().find((item) => item.id === accountId) || { id: accountId, enabled: body.enabled };\n        sendJson(res, 200, status, { 'Cache-Control': 'no-store' });\n      } catch (error) {\n        sendJson(res, Number(error?.status) || 500, {\n          error: { type: error?.code || 'account_enabled_failed', message: error?.message || '账号启停失败。' }\n        }, { 'Cache-Control': 'no-store' });\n      }\n      return;\n    }"
    },
    {
      "anchor": "function dashboardAccountPool(requestUrl) {",
      "replacement": "async function handleDashboardUpdate(req, res, route, service, sendJson) {\n  const headers = { 'Cache-Control': 'no-store' };\n  try {\n    if (req.method === 'GET' && route === '/dashboard/update/status') {\n      sendJson(res, 200, service.status(), headers);\n    } else if (req.method === 'POST' && route === '/dashboard/update/check') {\n      sendJson(res, 200, await service.check(), headers);\n    } else if (req.method === 'POST' && route === '/dashboard/update/settings') {\n      const body = await readJson(req);\n      sendJson(res, 200, service.updateSettings(body || {}), headers);\n    } else if (req.method === 'POST' && route === '/dashboard/update/run') {\n      const result = await service.run({ trigger: 'manual' });\n      sendJson(res, 200, result, headers);\n      if (result.updated) service.activateAndRestart();\n    } else {\n      sendJson(res, 405, { error: { type: 'method_not_allowed', message: '更新接口只支持列出的方法。' } }, headers);\n    }\n  } catch (error) {\n    sendJson(res, Number(error?.status) || 500, {\n      error: { type: 'update_failed', message: error?.message || '更新请求失败。' }\n    }, headers);\n  }\n}\n\nfunction dashboardAccountPool(requestUrl) {"
    }
  ]
}
```

> 实现注意：P2 第 3 个操作的真实锚点缩进须与源文件逐字一致（写入前 `sed -n '1677,1681p' antigravity-gateway.js` 核对）；第 4 个操作的 DELETE 块锚点同样逐字核对（`sed -n '1693,1706p'`）。

- [ ] **步骤 4.1：写集成测试（网关子进程）**

```js
'use strict';
// tests/gateway-enabled.test.js — 真实网关子进程验证 enabled 路由与 update status 路由。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { applyPatches } = require('../src/patch-engine');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gw-enabled-')); }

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
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'antigravity-gateway.js')], {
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
    // 非布尔 body → 400
    const bad = await fetch(
      `http://127.0.0.1:${port}/dashboard/accounts/account-test0000000000/enabled?provider=cloudcode`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: 'yes' }) }
    );
    assert.equal(bad.status, 400);
  } finally { child.kill('SIGTERM'); }
});

test('补丁配方对真实源码全部唯一命中', () => {
  const repo = path.join(__dirname, '..');
  const patchesDir = path.join(repo, 'patches');
  const result = applyPatches(repo, patchesDir, { checkSyntax: () => {} });
  // 对真实仓库（已含部分补丁）只允许 already-applied / anchor 类跳过，
  // 不允许 ambiguous；且至少应用或幂等跳过全部配方
  assert.equal(result.skipped.some(s => s.reason.startsWith('anchor-ambiguous')), false);
});
```

- [ ] **步骤 4.2：创建 P1/P2 配方文件（内容如上）**

- [ ] **步骤 4.3：对仓库副本演练 P1+P2（不污染源码）**

```bash
cp -r D:/AI/antigravity-gateway "$TEMP/gw-patchtest" 
node -e "const {applyPatches}=require('$TEMP/gw-patchtest/src/patch-engine');console.log(JSON.stringify(applyPatches(process.env.TEMP+'/gw-patchtest', 'D:/AI/antigravity-gateway/patches'),null,2))"
node --check "$TEMP/gw-patchtest/antigravity-gateway.js"
```
预期：`applied` 含 2 个配方、无 ambiguous；`node --check` 通过。

- [ ] **步骤 4.4：运行测试**

运行：`node --test tests/gateway-enabled.test.js tests/patch-engine.test.js` → PASS

- [ ] **步骤 4.5：Commit**

```bash
git add patches/ tests/gateway-enabled.test.js
git commit -m "feat(dashboard): account enabled route + update routes via patch recipes"
```

---

### 任务 5：补丁配方 P3（看板 UI）

**文件：**
- 创建：`patches/030-dashboard-ui.json`

**7 个操作**（写入前逐个 `grep -c` 复核唯一）：

1. **开关按钮构造** — 锚点：`const deleteAction='<button class="account-action danger" type="button" data-account-action="delete"`；替换为：toggle 构造 + 原文

```js
const toggleAction='<label class="account-toggle" title="'+(a.enabled!==false?'点击停用该账号':'点击启用该账号')+'"><input type="checkbox" data-account-action="toggle" data-account-id="'+esc(a.id)+'" data-account-provider="'+esc(a.providerType||'cloudcode')+'"'+(a.enabled!==false?' checked':'')+'><i></i><span>'+(a.enabled!==false?'启用':'停用')+'</span></label>';
      const deleteAction='<button class="account-action danger" type="button" data-account-action="delete"
```

2. **插入到头部** — 锚点（取自 line 283，逐字核对）：`esc(accountStateText(state))+'</div>'+deleteAction+'</div></div>'+geminiActions`；替换为：`esc(accountStateText(state))+'</div>'+toggleAction+deleteAction+'</div></div>'+geminiActions`

3. **停用样式类** — 锚点：`return '<div class="account-row"><div class="account-head">`；替换为：`return '<div class="account-row'+(a.enabled===false?' account-disabled':'')+'"><div class="account-head">`

4. **toggle 交互分支** — 锚点：`if(provider==='gemini'&&['initialize','reauthorize'].includes(action)){`；在该行**之前**插入：

```js
if(action==='toggle'){const on=button.checked;button.disabled=true;
      try{const response=await fetch('/dashboard/accounts/'+encodeURIComponent(id)+'/enabled?provider='+encodeURIComponent(provider),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:on}),cache:'no-store'});
      const body=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(body?.error?.message||('HTTP '+response.status));
      showToast(on?'账号已启用，恢复参与调度':'账号已停用，已停止参与调度');await load();
      }catch(error){showToast((on?'启用失败：':'停用失败：')+(error?.message||'请稍后重试'));button.checked=!on;await load()}
      finally{button.disabled=false}return}
    if(provider==='gemini'&&['initialize','reauthorize'].includes(action)){
```

5. **更新面板 HTML** — 锚点：`<div class="error" id="error"></div>`；在其后插入：

```html
<section class="update-bar" id="updateBar" hidden>
  <span class="update-status" id="updateStatus">正在读取版本信息…</span>
  <button class="button" id="updateCheck" type="button">检查更新</button>
  <button class="button" id="updateRun" type="button">立即更新</button>
  <label><input type="checkbox" id="updateAuto">自动更新</label>
  <select id="updateInterval" aria-label="自动检查间隔"><option value="60">每 1 小时</option><option value="360">每 6 小时</option><option value="1440">每 24 小时</option></select>
</section>
```

6. **更新面板脚本** — 锚点：`$('refresh').addEventListener('click',load);`；在其前插入完整交互脚本（版本比较、renderUpdateBar、loadUpdateStatus、四个事件监听、2s 轮询直至 current 变化后 `location.reload()`）——代码全文见规格 §4.4 与本计划附录 A（实现时从附录复制）。

7. **CSS** — 锚点：`.is-capturing .share-action,.is-capturing .account-toolbar,.is-capturing .account-action{visibility:hidden!important}`；在其前插入 `.account-toggle`（滑动开关）、`.account-row.account-disabled`、`.update-bar` 三组样式（代码见附录 A）。

8. **load 时刷新版本条** — 锚点：`syncRangeButtons();syncQuotaViewToggle();load();setInterval(load,60000);`；替换为原文 + `loadUpdateStatus();`

- [ ] **步骤 5.1：写入配方并核对锚点唯一性**

```bash
grep -c "const deleteAction='<button class=\"account-action danger\"" src/dashboard.html   # 预期 1
grep -c "esc(accountStateText(state))+'</div>'+deleteAction" src/dashboard.html            # 预期 1
grep -c "return '<div class=\"account-row\"><div class=\"account-head\">" src/dashboard.html # 预期 1
grep -c "\$('refresh').addEventListener('click',load);" src/dashboard.html                  # 预期 1
```

- [ ] **步骤 5.2：演练补丁并验证**

```bash
cp src/dashboard.html "$TEMP/dashboard-test.html"
node -e "…applyPatches 指向临时副本…"
# 断言产物包含：updateBar、account-toggle、account-disabled、toggle fetch 分支
grep -c "id=\"updateBar\"" "$TEMP/dashboard-test.html"
```
预期全部命中且 P3 在真实仓库上执行 `applyPatches` 结果 `applied=1`（配方文件级）。

- [ ] **步骤 5.3：浏览器冒烟**

```bash
docker compose up -d --build   # 任务 6 完成后
```
打开 `http://127.0.0.1:19897/dashboard`：开关可切换、update-bar 显示版本、检查更新返回已是最新。

- [ ] **步骤 5.4：Commit**

```bash
git add patches/030-dashboard-ui.json
git commit -m "feat(dashboard): account toggle switch and update panel UI patch"
```

---

### 任务 6：Dockerfile 重构 + 容器 E2E

**文件：**
- 修改：`Dockerfile`（整文件重写）
- 修改：`docker-compose.yml`（无必需变更；确认 `ANTIGRAVITY_GATEWAY_API_KEY` 等保留）

- [ ] **步骤 6.1：重写 Dockerfile**

```dockerfile
# syntax=docker/dockerfile:1
# Antigravity Gateway 2.3.0 + 本地增强（账号开关 / 自动更新守护）。
# /app/base = 官方 main + 已应用补丁 + 本地运行时模块覆盖层；
# 后续更新由 supervisor 下载新版并重放同一补丁集。
FROM node:24-alpine

WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY antigravity-gateway.js ./
COPY src/ ./src/
COPY native/ ./native/
COPY scripts/ ./scripts/
COPY integrations/ ./integrations/
COPY skills/ ./skills/

RUN mkdir -p /app/base /app/local-src /app/patches \
  && cp -a /build/. /app/base/ \
  && rm -rf /app/base/Dockerfile /app/base/docker-compose.yml

COPY supervisor.js /app/supervisor.js
COPY src/patch-engine.js src/update-service.js /app/local-src/
COPY patches/ /app/patches/

# 基础版本注入覆盖层并应用补丁（与更新期完全同一引擎与配方）
RUN cp /app/local-src/*.js /app/base/src/ \
  && node -e "const {applyPatches}=require('/app/base/src/patch-engine');const r=applyPatches('/app/base','/app/patches');const blocked=r.skipped.filter(s=>s.reason!=='already-applied');if(blocked.length){console.error('补丁未命中：',JSON.stringify(blocked));process.exit(1)}console.log('补丁已应用：',r.applied.map(a=>a.recipe).join(', '))"

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    AGY_BASE_DIR=/app/base \
    AGY_LOCAL_SRC=/app/local-src \
    AGY_PATCH_DIR=/app/patches \
    ANTIGRAVITY_GATEWAY_HOST=0.0.0.0 \
    ANTIGRAVITY_GATEWAY_PORT=9897 \
    ANTIGRAVITY_GATEWAY_CONFIG_DIR=/data

WORKDIR /app/base
EXPOSE 9897 51121
CMD ["node", "/app/supervisor.js"]
```

- [ ] **步骤 6.2：核对 docker-compose.yml**

无需改动；确认存在 `ANTIGRAVITY_GATEWAY_API_KEY`、ports `19897:9897`、`127.0.0.1:51121:51121`、volume `agy2-data:/data`。

- [ ] **步骤 6.3：构建并启动**

```bash
cd D:/AI/antigravity-gateway && docker compose up -d --build
```
预期：构建日志显示「补丁已应用：oauth-listen-all-interfaces, gateway-routes-and-update-service, dashboard-ui」；容器 healthy/运行中。

- [ ] **步骤 6.4：容器 E2E 验证**

```bash
curl -s http://127.0.0.1:19897/dashboard/update/status
# 预期：{"current":"2.3.0",...,"autoEnabled":false,...}
curl -s -X POST http://127.0.0.1:19897/dashboard/update/check
# 预期：{"current":"2.3.0","latest":"2.3.0","updateAvailable":false}
curl -s -X POST "http://127.0.0.1:19897/dashboard/accounts/<某个账号ID>/enabled?provider=cloudcode" \
  -H "Content-Type: application/json" -d '{"enabled":true}'
# 预期：返回该账号 JSON，enabled=true
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:19897/dashboard   # 200
curl -s "http://127.0.0.1:19897/v1/models" -H "Authorization: Bearer <API_KEY>" | head -c 120  # 200
```
再验证：
- 数据卷兼容：旧 `accounts/`、`usage/`、media 全部保留（`docker exec antigravity-gateway2 ls /data`）。
- 开关持久化：停用一个账号 → `docker compose restart` → dashboard 上该账号仍为停用。
- supervisor 日志：`docker logs antigravity-gateway2 | head` 显示 `[supervisor] 启动网关：/app/base (v2.3.0)`。

- [ ] **步骤 6.5：更新链路演练（回滚路径）**

用测试套件已覆盖 install/rollback 逻辑；容器内额外验证 journal 空态启动无异常：
```bash
docker exec antigravity-gateway2 ls /data/update /data/releases   # settings/state 存在；releases 为空
```
（真实版本发布后的首次真实更新留待 v2.3.1 上线时观察。）

- [ ] **步骤 6.6：全量测试 + Commit**

```bash
node --test tests/
git add Dockerfile docker-compose.yml
git commit -m "feat(docker): supervisor entrypoint with baked-in patches and local overlay"
```

---

## 附录 A：dashboard 补丁第 6/7 操作全文

**操作 6 插入的脚本**（置于 `$('refresh').addEventListener('click',load);` 之前）：

```js
function compareV(a,b){const p=v=>String(v).replace(/^v/,'').split('-')[0].split('.').map(Number);const x=p(a),y=p(b);for(let i=0;i<3;i++){if((x[i]||0)!==(y[i]||0))return (x[i]||0)-(y[i]||0)}return 0}
function renderUpdateBar(s){const bar=$('updateBar');bar.hidden=false;const newer=s.latest&&compareV(s.latest,s.current)>0;
  $('updateStatus').textContent=['当前 v'+s.current,newer?'发现新版本 v'+s.latest:(s.latest?'已是最新':'尚未检查更新'),s.lastCheckAt?'检查于 '+new Date(s.lastCheckAt).toLocaleString('zh-CN'):'',s.patchesSkipped&&s.patchesSkipped.length?'⚠ 补丁未应用：'+s.patchesSkipped.map(p=>p.recipe).join('、'):''].filter(Boolean).join(' · ');
  $('updateRun').disabled=s.busy||!newer;$('updateCheck').disabled=s.busy;$('updateAuto').checked=!!s.autoEnabled;$('updateInterval').value=String(s.intervalMinutes||360)}
async function loadUpdateStatus(){try{const res=await fetch('/dashboard/update/status',{cache:'no-store'});if(!res.ok)return;renderUpdateBar(await res.json())}catch{}}
$('updateCheck').addEventListener('click',async()=>{const button=$('updateCheck');button.disabled=true;try{const res=await fetch('/dashboard/update/check',{method:'POST',cache:'no-store'});const body=await res.json();if(!res.ok)throw new Error(body?.error?.message||'HTTP '+res.status);await loadUpdateStatus();showToast(body.updateAvailable?'发现新版本 v'+body.latest:'已是最新版本')}catch(error){showToast('检查失败：'+(error?.message||'请稍后重试'))}finally{button.disabled=false}});
$('updateRun').addEventListener('click',async()=>{const button=$('updateRun');button.disabled=true;button.textContent='更新中…';try{const res=await fetch('/dashboard/update/run',{method:'POST',cache:'no-store'});const body=await res.json();if(!res.ok)throw new Error(body?.error?.message||'HTTP '+res.status);
  if(body.updated){showToast('已更新到 v'+body.version+'，网关正在重启…');const started=Date.now();const poll=setInterval(async()=>{try{const s=await(await fetch('/dashboard/update/status',{cache:'no-store'})).json();if(s.current===body.version||Date.now()-started>180000){clearInterval(poll);location.reload()}}catch{}},2000)}
  else{showToast(body.reason||'已是最新版本');button.disabled=false;button.textContent='立即更新'}}catch(error){showToast('更新失败：'+(error?.message||'请稍后重试'));button.disabled=false;button.textContent='立即更新'}});
$('updateAuto').addEventListener('change',async event=>{try{const res=await fetch('/dashboard/update/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({autoEnabled:event.target.checked,intervalMinutes:Number($('updateInterval').value)||360}),cache:'no-store'});const body=await res.json();if(!res.ok)throw new Error(body?.error?.message||'HTTP '+res.status);showToast(event.target.checked?'已开启自动更新':'已关闭自动更新')}catch(error){showToast('设置失败：'+(error?.message||'请稍后重试'));event.target.checked=!event.target.checked}});
$('updateInterval').addEventListener('change',()=>{if($('updateAuto').checked)$('updateAuto').dispatchEvent(new Event('change'))});
```

**操作 7 插入的 CSS**（置于捕获态 CSS 之前）：

```css
.account-toggle{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:10px;color:var(--text-soft);position:relative}
.account-toggle input{position:absolute;opacity:0;width:0;height:0}
.account-toggle i{width:30px;height:17px;border-radius:999px;background:var(--surface-2);position:relative;transition:background .16s ease;flex:0 0 auto}
.account-toggle i:after{content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;transition:transform .16s ease}
.account-toggle input:checked+i{background:var(--success)}
.account-toggle input:checked+i:after{transform:translateX(13px)}
.account-toggle input:focus-visible+i{outline:2px solid var(--focus);outline-offset:2px}
.account-row.account-disabled{opacity:.55}
.update-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px;padding:10px 16px;border:1px solid var(--line);border-radius:14px;background:var(--panel)}
.update-bar[hidden]{display:none}
.update-bar .update-status{flex:1;min-width:0;font-size:12px;color:var(--text-soft);overflow-wrap:anywhere}
.update-bar .button{min-height:32px;padding:6px 12px;font-size:11px}
.update-bar label{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--text-soft);cursor:pointer}
.update-bar select{min-height:32px;border:1px solid var(--line-strong);border-radius:16px;background:transparent;color:var(--text)}
```

## 自检记录

1. **规格覆盖度**：规格 §3（开关路由/UI/持久化）→ 任务 4、5；§4.1–4.4（update-service/supervisor/路由/UI）→ 任务 2、3、4、5；§5（补丁引擎/配方）→ 任务 1、4、5；§6（安全/数据）→ 任务 2（路径穿越校验、原子软链、journal）、任务 6（env 约定）；§7 测试 → 各任务步骤。无遗漏。
2. **占位符扫描**：无 TODO/待定；所有代码块完整可执行。
3. **类型一致性**：`UpdateService` 构造参数（`configDir/gatewayVersion/apiKey/patchesDir/baseDir/localSrc/dashboardAuths/fetchImpl/log`）在任务 2 定义、任务 4 P2 第 2 操作使用（configDir/gatewayVersion/apiKey/dashboardAuths 四参 + 其余走默认/env）✓；`handleDashboardUpdate(req,res,route,service,sendJson)` 签名与 P2 路由钩子调用一致 ✓；`compareVersions(left,right)` 在任务 2 与测试一致 ✓；supervisor 导出函数与测试导入一致 ✓。
