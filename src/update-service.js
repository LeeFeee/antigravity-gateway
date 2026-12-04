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
const LOCAL_MODULES = [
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
];
// Windows 的 tar（MSYS/bsdtar）对反斜杠盘符路径敏感；统一用正斜杠传参。
const tarPath = value => String(value).replaceAll('\\', '/');
// Windows 主机的 GNU tar 需要 --force-local 才接受盘符路径；
// Linux 容器（busybox tar）不认识该选项，直接报错退出。
// 仅当参数中出现盘符绝对路径时才传入，两端行为一致。
const TAR_DRIVE = /^[A-Za-z]:[\\/]/;
const tarOptions = args => (args.some(value => TAR_DRIVE.test(String(value)))
  ? ['--force-local', ...args] : args);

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
    // 当前版本指针：单行文本文件存目标目录绝对路径。
    // 不用软链：Windows 主机可能整体禁用 reparse point（mklink /J 也被拒），
    // 指针文件在 Windows/Linux 行为完全一致，supervisor 与本服务共用。
    this.currentFile = path.join(configDir, 'current.txt');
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
    try {
      const value = fs.readFileSync(this.currentFile, 'utf8').trim();
      return value || this.baseDir;
    } catch { return this.baseDir; }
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

  runTar(args) {
    try {
      return execFileSync('tar', tarOptions(args), { encoding: 'utf8' });
    } catch (error) {
      // execFileSync 的 error.status 是进程退出码（如 1），直接逸出会被
      // handleDashboardUpdate 当作 HTTP 状态码写入 writeHead 导致崩溃。
      throw new UpdateError(`tar 操作失败：${String(error.message || error).slice(0, 300)}`, 502);
    }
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
    // 检查通过后同步置位：check() 期间的并发触发必须立即被拦住。
    this.busy = true;
    try {
      if (this.authPending()) throw new UpdateError('有账号授权正在进行，请完成或取消后再更新。');
      const target = await this.check();
      if (!target.updateAvailable) return { updated: false, reason: '已是最新版本。', ...target };
      this.writeJson(this.stateFile, { ...this.state(), status: 'updating', lastTrigger: trigger, error: null });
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
      const entries = this.runTar(['-tzf', tarPath(tarball)])
        .split('\n').map(entry => entry.trim()).filter(Boolean);
      if (entries.some(entry => entry.startsWith('/') || entry.split('/').includes('..'))) {
        throw new UpdateError('压缩包包含不安全路径，已中止。', 502);
      }
      this.runTar(['-xzf', tarPath(tarball), '-C', tarPath(staging)]);
      const [inner] = fs.readdirSync(staging);
      const release = path.join(this.releasesDir, `v${version}`);
      fs.rmSync(release, { recursive: true, force: true });
      fs.renameSync(path.join(staging, inner), release);
      // 上游源码包不含 node_modules；release 必须自带可解析的依赖，
      // 否则新版本一旦 require 基线未暴露的包就会启动崩溃并回滚。
      this.syncDependencies(release);
      // 注入本地运行时模块（不在上游源码中）
      for (const name of LOCAL_MODULES) {
        fs.copyFileSync(path.join(this.localSrc, name), path.join(release, 'src', name));
      }
      const patched = applyPatches(release, this.patchesDir, { log: this.log });
      // reason 格式为 "<reason>:<锚点摘录>"，幂等跳过须前缀匹配而非全等
      const blocked = patched.skipped.filter(item => !String(item.reason).startsWith('already-applied'));
      // 失配即中止：任何补丁未命中都意味着本地增强会在该版本上丢失，
      // 绝不能带着缺口激活新版本。保留已下载的 release 供排查，但不切换 current。
      if (blocked.length) {
        throw new UpdateError(
          `补丁未命中，已中止更新以免丢失本地增强：${blocked.map(b => `${b.recipe}(${b.reason.split(':')[0]})`).join('、')}。请先把失配配方重新锚定到上游新版本，再重试更新。`,
          409
        );
      }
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
      const temporaryLink = `${this.currentFile}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryLink, `${release}\n`, { mode: 0o600 });
      fs.renameSync(temporaryLink, this.currentFile);
      this.pruneReleases();
      return { patches: patched, activated: true, patchesSkipped: blocked };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(tarball, { force: true });
    }
  }

  // 依赖对齐：先从基线镜像复制现有 node_modules（离线可用），
  // 再在 package.json 声明了依赖时尽力 npm install 补齐基线没有的
  // 新增包或版本升级；npm 失败不阻断更新（保留复制结果），
  // 若依赖仍缺失，supervisor 健康验证会自动回滚到旧版本。
  syncDependencies(release) {
    const target = path.join(release, 'node_modules');
    const baseModules = path.join(this.baseDir, 'node_modules');
    if (fs.existsSync(baseModules) && !fs.existsSync(target)) {
      fs.cpSync(baseModules, target, { recursive: true });
      this.log('[Antigravity Gateway Update] 已从基线同步 node_modules。');
    }
    let dependencies = {};
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(release, 'package.json'), 'utf8'));
      dependencies = manifest.dependencies || {};
    } catch { /* 无法读取清单时跳过 npm 对齐 */ }
    if (!Object.keys(dependencies).length) return;
    try {
      execFileSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: release, timeout: 300000, stdio: 'pipe'
      });
      this.log('[Antigravity Gateway Update] npm install 依赖对齐完成。');
    } catch (error) {
      this.log(`[Antigravity Gateway Update] npm install 失败，保留基线依赖继续：${error.message}`);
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
    this.timer = setInterval(() => this.tick(), minutes * 60000);
    this.timer.unref?.();
  }
  // 规格 §4.3：发现新版本且 autoEnabled=true 才自动 run。tick 时读 settings，
  // 看板热更开关立即生效；抽成独立方法便于门控测试（导出兼容不变）。
  tick() {
    if (!this.settings().autoEnabled) return null;
    return this.run({ trigger: 'auto' }).then(result => {
      if (result.updated) this.activateAndRestart();
      return result;
    }).catch(error => this.log(`[Antigravity Gateway Update] 自动更新失败：${error.message}`));
  }
  stopTimer() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
}

module.exports = { UpdateService, UpdateError, compareVersions };
