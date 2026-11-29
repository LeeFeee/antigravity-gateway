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
test('replaceOnce: CRLF 文件与 \n 锚点容错匹配，写回保持 CRLF', () => {
  const text = 'a\r\nserver.listen(port, \'127.0.0.1\');\r\nb\r\n';
  const result = replaceOnce(text, "server.listen(port, '127.0.0.1');", "server.listen(port, '0.0.0.0');");
  assert.equal(result.ok, true);
  assert.ok(result.text.includes("server.listen(port, '0.0.0.0');\r\nb"));
  assert.ok(!result.text.includes('\r\r'));
  assert.equal(result.text.split('\r\n').length, text.split('\r\n').length);
});
test('applyPatches: 幂等重放时 skipped.reason 以 already-applied 为前缀（消费方按前缀过滤）', () => {
  const dir = tempDir(), patches = tempDir();
  write(path.join(dir, 'a.js'), 'const v = 1;\n');
  write(path.join(patches, '010-x.json'), JSON.stringify({
    name: 'x', file: 'a.js', operations: [{ anchor: 'const v = 1;', replacement: 'const v = 2;' }]
  }));
  const first = applyPatches(dir, patches);
  assert.equal(first.applied.length, 1);
  const second = applyPatches(dir, patches);
  assert.equal(second.applied.length, 0);
  assert.equal(second.skipped.length, 1);
  assert.ok(second.skipped[0].reason.startsWith('already-applied'),
    '幂等跳过的 reason 必须以 already-applied 前缀暴露，消费方（Dockerfile 守卫 / update-service.install）依赖前缀匹配');
});
