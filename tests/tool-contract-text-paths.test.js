'use strict';
// tests/tool-contract-text-paths.test.js
// 回归：原生紧凑 read 视图（read_file）的文本扩展名白名单必须覆盖
// 常见前端/多语言源码文件。v2.4.4 上模型读取 .vue 文件时，
// fromNative 把整个请求以 invalid_tool_arguments 拒绝（真实事故：
// D:/projects_2026/aigc-agent-frontend/src/components/canvas/CanvasBoard.vue）。
const test = require('node:test');
const assert = require('node:assert');
const { prepareAntigravityTools, ToolContractError } = require('../src/antigravity-tool-contract');

function readTool() {
  return {
    name: 'read',
    kind: 'function',
    description: 'Read the contents of a file from the filesystem.',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Path to the file to read.' },
        offset: { type: 'integer', description: 'Line number to start reading from (1-indexed).' },
        limit: { type: 'integer', description: 'Maximum number of lines to read.' }
      },
      required: ['path']
    }
  };
}

function adapterFor(tools) {
  return prepareAntigravityTools({ tools, messages: [] });
}

function nativeRead(name, Path, StartLine, EndLine) {
  return { id: 'call_test_1', name, arguments: { Path, StartLine, EndLine } };
}

test('read 视图接受 .vue 等前端源码文件', () => {
  const adapter = adapterFor([readTool()]);
  const native = adapter.declarations.find(item => item.name === 'read_file');
  assert.ok(native, '应注册原生 read_file 视图');
  const out = adapter.toClient(nativeRead('read_file',
    'D:/projects_2026/aigc-agent-frontend/src/components/canvas/CanvasBoard.vue', 10, 35));
  assert.equal(out.name, 'read');
  assert.deepEqual(out.arguments, {
    path: 'D:/projects_2026/aigc-agent-frontend/src/components/canvas/CanvasBoard.vue',
    offset: 10,
    limit: 26
  });
});

test('read 视图接受其它常见文本源码扩展名', () => {
  const adapter = adapterFor([readTool()]);
  for (const file of [
    'src/App.svelte',
    'src/page.astro',
    'server/index.php',
    'lib/task.rb',
    'Sources/App.swift',
    'lib/main.dart',
    'build.gradle',
    'conf/app.properties',
    'api/schema.graphql',
    'infra/main.tf',
    'script.ps1'
  ]) {
    const out = adapter.toClient(nativeRead('read_file', `D:/proj/${file}`, 1, 20));
    assert.equal(out.name, 'read', `${file} 应被文本视图接受`);
  }
});

test('read 视图仍拒绝二进制与未知扩展名', () => {
  const adapter = adapterFor([readTool()]);
  for (const file of ['assets/logo.png', 'dist/app.exe', 'docs/report.pdf', 'data/blob.bin']) {
    assert.throws(
      () => adapter.toClient(nativeRead('read_file', `D:/proj/${file}`, 1, 20)),
      error => error instanceof ToolContractError && error.code === 'invalid_tool_arguments',
      `${file} 应被拒绝`
    );
  }
});

test('read 视图拒绝超出 800 行的范围', () => {
  const adapter = adapterFor([readTool()]);
  assert.throws(
    () => adapter.toClient(nativeRead('read_file', 'D:/proj/src/App.vue', 1, 801)),
    error => error instanceof ToolContractError && error.code === 'invalid_tool_arguments'
  );
});
