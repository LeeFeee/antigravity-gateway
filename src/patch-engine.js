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
  // 幂等优先：replacement 已在文中（含锚点已随替换消失的场景）→ 视为已应用。
  const normalize = value => value.replace(/\r\n/g, '\n');
  if (normalize(text).includes(normalize(replacement))) return { ok: false, reason: 'already-applied' };
  // EOL 容错：锚点/替换统一用 \n 书写；CRLF 文件先归一化再匹配，
  // 替换后按文件原行尾写回，避免整文件行尾翻转。
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const flat = normalize(text);
  const anchorN = normalize(anchor);
  const replacementN = normalize(replacement);
  const first = flat.indexOf(anchorN);
  if (first === -1) return { ok: false, reason: 'anchor-missing' };
  if (flat.indexOf(anchorN, first + 1) !== -1) return { ok: false, reason: 'anchor-ambiguous' };
  const spliced = flat.slice(0, first) + replacementN + flat.slice(first + anchorN.length);
  return { ok: true, text: eol === '\r\n' ? spliced.replace(/\n/g, '\r\n') : spliced };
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
