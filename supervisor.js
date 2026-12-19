'use strict';
// supervisor.js — 容器入口守护：拉起 /data/current 网关、健康验证、失败回滚、退避重启。
// 当前版本指针：/data/current.txt 单行文本（任务 2 裁决，Windows 禁建 reparse point）。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const CONFIG_DIR = process.env.ANTIGRAVITY_GATEWAY_CONFIG_DIR || '/data';
const BASE_DIR = process.env.AGY_BASE_DIR || '/app/base';
const PORT = process.env.ANTIGRAVITY_GATEWAY_PORT || '9897';
const API_KEY = process.env.ANTIGRAVITY_GATEWAY_API_KEY || '';
const CURRENT_POINTER = path.join(CONFIG_DIR, 'current.txt');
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
// 指针文件原子写：临时文件 + renameSync 覆盖（与 update-service install() 同一格式）。
function writePointer(pointerFile, dir) {
  const temporary = `${pointerFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${dir}\n`, { mode: 0o600 });
  fs.renameSync(temporary, pointerFile);
}
function readPointer(pointerFile, baseDir) {
  try {
    const value = fs.readFileSync(pointerFile, 'utf8').trim();
    return value || baseDir;
  } catch { return baseDir; }
}
// 首次启动初始化：仅当指针缺失/为空时写入 baseDir，绝不覆盖已有指针。
function ensureCurrentPointer(context = {}) {
  const pointerFile = context.configDir ? path.join(context.configDir, 'current.txt') : CURRENT_POINTER;
  const baseDir = context.baseDir || BASE_DIR;
  try {
    if (fs.readFileSync(pointerFile, 'utf8').trim()) return pointerFile;
  } catch { /* 首次启动 */ }
  writePointer(pointerFile, baseDir);
  return pointerFile;
}
function currentTarget(context = {}) {
  const pointerFile = context.configDir ? path.join(context.configDir, 'current.txt') : CURRENT_POINTER;
  const baseDir = context.baseDir || BASE_DIR;
  return readPointer(pointerFile, baseDir);
}
function rollback(context = {}) {
  const journal = readJournal(context);
  if (!journal?.previous?.dir) { logError('journal 无回滚目标，保持当前指针。'); return; }
  const pointerFile = context.configDir ? path.join(context.configDir, 'current.txt') : CURRENT_POINTER;
  try {
    writePointer(pointerFile, journal.previous.dir);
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
let activeChild = null;

// SIGTERM/SIGINT 时把信号转发给当前网关子进程；docker stop 场景下
// 网关才能走优雅排空（server.close + drainTransactions），而不是被 SIGKILL。
function forwardSignalToChild(child, signal = 'SIGTERM') {
  if (child && child.exitCode === null && child.signalCode === null) {
    try { return child.kill(signal); } catch { return false; }
  }
  return false;
}

async function supervise() {
  ensureCurrentPointer();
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
    activeChild = child;
    child.once('exit', () => { activeChild = null; childExitResolve(); });
    if (verifying) {
      const health = waitHealthy({ version });
      const winner = await Promise.race([health, childExit.then(() => 'exited')]);
      const verified = winner !== 'exited' && winner === true;
      if (verified) writeJournal({ ...readJournal(), status: 'done' });
      if (!verified) {
        if (!stopping) child.kill('SIGTERM');
        await childExit;
        // 停机期不回滚：未完成验证的版本由下次启动的验证路径接管。
        if (stopping) break;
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
  const shutdown = () => {
    stopping = true;
    forwardSignalToChild(activeChild);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await supervise();
}

if (require.main === module) void main();
module.exports = { ensureCurrentPointer, currentTarget, rollback, waitHealthy, readJournal, writeJournal, forwardSignalToChild };
