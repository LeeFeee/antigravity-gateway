'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { CallLogStore } = require('../src/call-log-store');
const { ModelStore } = require('../src/model-store');
const { UsageStore } = require('../src/usage-store');
const {
  handleDashboardModels,
  executeModelTest,
  modelsPageHtml
} = require('../src/dashboard-models');
const {
  handleDashboardLogs,
  logsPageHtml
} = require('../src/dashboard-logs');

function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    ...headers
  });
  res.end(data);
}

async function createLogsHarness(t, setupFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-logs-test-'));
  let clockMs = Date.parse('2026-11-24T10:00:00.000Z');
  const now = () => clockMs;
  const advanceMs = (ms) => { clockMs += ms; return clockMs; };

  const callLogStore = new CallLogStore({ configDir: dir, now });
  const ctx = { callLogStore };

  if (setupFn) {
    await setupFn({ dir, callLogStore, ctx, now, advanceMs });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.replace(/\/$/, '') || '/';
    void Promise.resolve(handleDashboardLogs(req, res, route, ctx, sendJson)).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: { type: 'internal_error', message: err.message } });
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function request(method, reqPath, body) {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined
        ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
        : null;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: payload ? {
          'Content-Type': 'application/json',
          'Content-Length': payload.length
        } : {}
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* attachment or html */ }
          resolve({
            status: res.statusCode,
            headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
            json,
            text
          });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  return { dir, callLogStore, ctx, now, advanceMs, request };
}

function recordSampleCalls(callLogStore, advanceMs) {
  // Call 1: simple 200 OK on /v1/chat/completions
  callLogStore.runWithContext({
    source: 'client',
    route: '/v1/chat/completions',
    protocol: 'openai-chat',
    stream: false,
    clientLabel: 'cursor/0.45',
    requestedModel: 'claude-sonnet-4-6',
    effectiveModel: 'claude-sonnet-4-6',
    upstreamModel: 'claude-sonnet-4-6',
    providerType: 'cloudcode'
  }, () => {
    advanceMs(120);
    callLogStore.markFirstByte();
    advanceMs(180);
    callLogStore.recordAttempt({
      attempt: 1,
      accountId: 'acc-1',
      accountEmail: 'alpha@example.com',
      providerType: 'cloudcode',
      model: 'claude-sonnet-4-6',
      durationMs: 300,
      ok: true,
      status: 200
    });
    callLogStore.finishSuccess({
      status: 200,
      accountId: 'acc-1',
      accountEmail: 'alpha@example.com',
      providerType: 'cloudcode',
      usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      result: { text: 'Hello world' }
    });
  });

  advanceMs(5000);

  // Call 2: retry failover (attempt 1 -> 429 on acc-1, attempt 2 -> 200 on acc-2) on /v1/messages
  callLogStore.runWithContext({
    source: 'client',
    route: '/v1/messages',
    protocol: 'anthropic-messages',
    stream: true,
    clientLabel: 'claude-code/1.0',
    requestedModel: 'my-opus',
    effectiveModel: 'claude-opus-4-6-thinking',
    upstreamModel: 'claude-opus-4-6-thinking',
    providerType: 'cloudcode'
  }, () => {
    advanceMs(250);
    callLogStore.recordAttempt({
      attempt: 1,
      accountId: 'acc-1',
      accountEmail: 'alpha@example.com',
      providerType: 'cloudcode',
      model: 'claude-opus-4-6-thinking',
      durationMs: 250,
      ok: false,
      status: 429,
      category: 'quota',
      errorCode: 'rate_limit_error',
      errorMessage: 'Upstream HTTP 429: Resource exhausted',
      errorDetails: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'
    });
    advanceMs(200);
    callLogStore.markFirstByte();
    advanceMs(350);
    callLogStore.recordAttempt({
      attempt: 2,
      accountId: 'acc-2',
      accountEmail: 'beta@example.com',
      providerType: 'cloudcode',
      model: 'claude-opus-4-6-thinking',
      durationMs: 550,
      ok: true,
      status: 200
    });
    callLogStore.finishSuccess({
      status: 200,
      accountId: 'acc-2',
      accountEmail: 'beta@example.com',
      providerType: 'cloudcode',
      usage: { inputTokens: 500, outputTokens: 200, thinkingTokens: 100, totalTokens: 800 },
      result: { text: 'Fixed race condition', thinking: 'Checking mutex' }
    });
  });

  advanceMs(5000);

  // Call 3: failed 500 with formula-like error message on /v1/responses
  callLogStore.runWithContext({
    source: 'client',
    route: '/v1/responses',
    protocol: 'openai-responses',
    stream: false,
    requestedModel: 'gemini-3.8-flash-high',
    effectiveModel: 'gemini-3.8-flash-high',
    upstreamModel: 'gemini-3.8-flash-high',
    providerType: 'cloudcode'
  }, () => {
    advanceMs(400);
    callLogStore.recordAttempt({
      attempt: 1,
      accountId: 'acc-3',
      accountEmail: 'gamma@example.com',
      providerType: 'cloudcode',
      model: 'gemini-3.8-flash-high',
      durationMs: 400,
      ok: false,
      status: 500,
      category: 'server',
      errorCode: 'upstream_internal',
      errorMessage: '=CMD("calc") internal failure',
      errorDetails: '{"error":"backend crash"}'
    });
    const err = new Error('=CMD("calc") internal failure');
    err.code = 'upstream_internal';
    err.status = 500;
    callLogStore.finishError(err, {
      status: 500,
      accountId: 'acc-3',
      accountEmail: 'gamma@example.com',
      providerType: 'cloudcode'
    });
  });
}

test('GET /dashboard/logs 返回严格 CSP 页面且 dashboard-logs.html 通过必需 DOM ID、零内联事件与 node --check 校验', async (t) => {
  const html = logsPageHtml();
  for (const requiredId of [
    'captureToggle',
    'liveTailBtn',
    'logsTabs',
    'callsFilterBar',
    'callsTableBody',
    'callDetailDialog',
    'clearLogsDialog'
  ]) {
    assert.ok(html.includes(`id="${requiredId}"`), `missing required DOM ID: ${requiredId}`);
  }
  assert.ok(html.includes('href="/dashboard"'), 'missing link to /dashboard');
  assert.ok(html.includes('href="/dashboard/models"'), 'missing link to /dashboard/models');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'HTML must not contain inline on*= event attributes');

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1, 'expected exactly one inline <script> block');
  const tmp = path.join(os.tmpdir(), `dashboard-logs-script-${process.pid}.js`);
  fs.writeFileSync(tmp, scripts[0], 'utf8');
  try {
    execFileSync(process.execPath, ['--check', tmp]);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  const h = await createLogsHarness(t);
  const res = await h.request('GET', '/dashboard/logs');
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /^text\/html/i);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const csp = String(res.headers.get('content-security-policy'));
  assert.ok(csp.includes("default-src 'self'"));
  assert.equal(res.text, html);

  const postRes = await h.request('POST', '/dashboard/logs', {});
  assert.equal(postRes.status, 405);
  assert.equal(postRes.json.error.code, 'method_not_allowed');
});

test('GET /dashboard/logs/api/calls 支持分页、多维过滤（含 retry）与 sinceSeq 增量尾随', async (t) => {
  const h = await createLogsHarness(t, ({ callLogStore, advanceMs }) => {
    recordSampleCalls(callLogStore, advanceMs);
  });

  // 1) 分页读取（size=2）
  const page1 = await h.request('GET', '/dashboard/logs/api/calls?page=1&size=2');
  assert.equal(page1.status, 200);
  assert.equal(page1.headers.get('cache-control'), 'no-store');
  assert.equal(page1.json.total, 3);
  assert.equal(page1.json.items.length, 2);
  assert.equal(page1.json.hasMore, true);
  assert.equal(page1.json.latestSeq, 3);
  assert.equal(page1.json.stats.totalCalls, 3);
  assert.equal(page1.json.stats.retryCount, 1);
  assert.equal(page1.json.stats.successCount, 2);
  assert.equal(typeof page1.json.settings.capturePayloads, 'boolean');

  // 2) status=retry 仅筛选发生重试的调用
  const retryOnly = await h.request('GET', '/dashboard/logs/api/calls?status=retry');
  assert.equal(retryOnly.status, 200);
  assert.equal(retryOnly.json.total, 1);
  assert.equal(retryOnly.json.items[0].seq, 2);
  assert.equal(retryOnly.json.items[0].attemptCount, 2);

  // 3) model + account + q 多维筛选
  const searchRes = await h.request('GET', '/dashboard/logs/api/calls?q=RESOURCE_EXHAUSTED&account=alpha');
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.json.total, 1);
  assert.equal(searchRes.json.items[0].requestedModel, 'my-opus');

  // 4) sinceSeq 增量拉取
  const incRes = await h.request('GET', '/dashboard/logs/api/calls?sinceSeq=2');
  assert.equal(incRes.status, 200);
  assert.equal(incRes.json.items.length, 1);
  assert.equal(incRes.json.items[0].seq, 3);

  // 5) 未知方法返回 405
  const putRes = await h.request('PUT', '/dashboard/logs/api/calls', {});
  assert.equal(putRes.status, 405);
});

test('GET /dashboard/logs/api/diagnostics、GET/POST settings、DELETE calls 与 GET export 全端点验证', async (t) => {
  const h = await createLogsHarness(t, ({ dir, callLogStore, advanceMs }) => {
    recordSampleCalls(callLogStore, advanceMs);
    const logsDir = path.join(dir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'auth-diagnostics.jsonl'), [
      JSON.stringify({
        at: '2026-11-24T09:50:00.000Z',
        event: 'oauth_refresh_failed',
        accountId: 'acc-1',
        accountEmail: 'alpha@example.com',
        message: 'Token refresh rejected Bearer ya29.secret-token-xyz'
      }),
      JSON.stringify({
        at: '2026-11-24T10:02:00.000Z',
        event: 'quota_recovered',
        accountId: 'acc-2',
        accountEmail: 'beta@example.com',
        message: 'Quota bucket restored'
      })
    ].join('\n') + '\n', 'utf8');
  });

  // 1) Diagnostics 查询与脱敏
  const diagRes = await h.request('GET', '/dashboard/logs/api/diagnostics?event=oauth&account=alpha');
  assert.equal(diagRes.status, 200);
  assert.equal(diagRes.json.total, 1);
  assert.equal(diagRes.json.items[0].event, 'oauth_refresh_failed');
  assert.equal(diagRes.json.items[0].message.includes('ya29.secret-token-xyz'), false);
  assert.ok(diagRes.json.items[0].message.includes('[REDACTED]'));

  const diagPost = await h.request('POST', '/dashboard/logs/api/diagnostics', {});
  assert.equal(diagPost.status, 405);

  // 2) Settings 读取与更新
  const getSet = await h.request('GET', '/dashboard/logs/api/settings');
  assert.equal(getSet.status, 200);
  assert.equal(getSet.json.capturePayloads, false);
  assert.equal(getSet.json.maxPreviewChars, 4000);
  assert.ok(getSet.json.diskBytes > 0);
  assert.ok(getSet.json.fileCount >= 1);

  const postSet = await h.request('POST', '/dashboard/logs/api/settings', {
    capturePayloads: true,
    maxPreviewChars: 2048
  });
  assert.equal(postSet.status, 200);
  assert.equal(postSet.json.capturePayloads, true);
  assert.equal(postSet.json.maxPreviewChars, 2048);
  assert.ok(postSet.json.updatedAt);

  const badSet = await h.request('POST', '/dashboard/logs/api/settings', { maxPreviewChars: 100 });
  assert.equal(badSet.status, 400);

  const hugeSet = await h.request('POST', '/dashboard/logs/api/settings', 'x'.repeat(70 * 1024));
  assert.equal(hugeSet.status, 413);

  const putSet = await h.request('PUT', '/dashboard/logs/api/settings', {});
  assert.equal(putSet.status, 405);

  // 3) Export JSONL 与 CSV（含公式注入防护）
  const expJsonl = await h.request('GET', '/dashboard/logs/api/export?tab=calls&format=jsonl');
  assert.equal(expJsonl.status, 200);
  assert.match(String(expJsonl.headers.get('content-type')), /^application\/x-ndjson/i);
  assert.match(String(expJsonl.headers.get('content-disposition')), /attachment;\s*filename="antigravity-calls-.*\.jsonl"/i);
  const jsonlLines = expJsonl.text.trim().split('\n');
  assert.equal(jsonlLines.length, 3);

  const expCsv = await h.request('GET', '/dashboard/logs/api/export?tab=calls&format=csv');
  assert.equal(expCsv.status, 200);
  assert.match(String(expCsv.headers.get('content-type')), /^text\/csv/i);
  assert.match(String(expCsv.headers.get('content-disposition')), /attachment;\s*filename="antigravity-calls-.*\.csv"/i);
  assert.ok(expCsv.text.includes("'=CMD"), 'CSV formula cell must be prefixed with single quote');

  const expDiagCsv = await h.request('GET', '/dashboard/logs/api/export?tab=diagnostics&format=csv');
  assert.equal(expDiagCsv.status, 200);
  assert.ok(expDiagCsv.text.includes('oauth_refresh_failed'));

  const badExp = await h.request('GET', '/dashboard/logs/api/export?tab=calls&format=xml');
  assert.equal(badExp.status, 400);

  const postExp = await h.request('POST', '/dashboard/logs/api/export', {});
  assert.equal(postExp.status, 405);

  // 4) DELETE /dashboard/logs/api/calls 按截止时间清理与全量清空
  const badClear = await h.request('DELETE', '/dashboard/logs/api/calls', {});
  assert.equal(badClear.status, 400);

  // 删除前 2 条（第 1 条 10:00:00.300，第 2 条 10:00:06.100，第 3 条 10:00:11.500）
  const partialClear = await h.request('DELETE', '/dashboard/logs/api/calls', {
    before: '2026-11-24T10:00:08.000Z'
  });
  assert.equal(partialClear.status, 200);
  assert.equal(partialClear.json.deletedCount, 2);
  assert.equal(partialClear.json.remainingCount, 1);

  const clearAll = await h.request('DELETE', '/dashboard/logs/api/calls', { all: true });
  assert.equal(clearAll.status, 200);
  assert.equal(clearAll.json.deletedCount, 1);
  assert.equal(clearAll.json.remainingCount, 0);

  // 未知子路径返回 405
  const unknownRoute = await h.request('GET', '/dashboard/logs/api/unknown');
  assert.equal(unknownRoute.status, 405);
});

test('dashboard-logs.html 在 node:vm 中安全转义恶意错误文本并支持详情弹窗、开关切换与标签切换', async (t) => {
  const h = await createLogsHarness(t, ({ dir, callLogStore }) => {
    callLogStore.updateSettings({ capturePayloads: true });
    callLogStore.runWithContext({
      source: 'client',
      route: '/v1/messages',
      protocol: 'anthropic-messages',
      stream: true,
      clientLabel: '<b onmouseover=alert(1)>bad-client</b>',
      requestedModel: 'claude-sonnet-4-6'
    }, () => {
      callLogStore.recordRequest({
        system: '<script>steal()</script>',
        messages: [{ role: 'user', text: '<img src=x onerror=alert(2)>' }],
        tools: [{ name: 'bash' }],
        generationConfig: { temperature: 0.5 }
      });
      callLogStore.recordAttempt({
        attempt: 1,
        accountId: 'acc-xss',
        accountEmail: 'xss@example.com',
        providerType: 'cloudcode',
        model: 'claude-sonnet-4-6',
        durationMs: 123,
        ok: false,
        status: 400,
        category: 'invalid_request',
        errorCode: 'bad_payload',
        errorMessage: '<img src=x onerror=alert(1)> upstream error',
        errorDetails: '{"detail":"<svg onload=evil()>"}'
      });
      const err = new Error('<img src=x onerror=alert(1)> upstream error');
      err.code = 'bad_payload';
      err.status = 400;
      err.details = '{"detail":"<svg onload=evil()>"}';
      callLogStore.finishError(err, { status: 400, accountId: 'acc-xss', accountEmail: 'xss@example.com' });
    });

    const logsDir = path.join(dir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'auth-diagnostics.jsonl'),
      `${JSON.stringify({ at: '2026-11-24T10:00:00.000Z', event: 'probe_fail', accountEmail: 'xss@example.com', message: '<iframe src=evil>' })}\n`,
      'utf8'
    );
  });

  const html = logsPageHtml();
  const [markup, rest] = html.split('<script>');
  const scriptCode = rest.split('</script>')[0];
  const allIds = [...new Set([...markup.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))];

  const nodes = new Map();
  const makeEl = (id = '') => {
    const classes = new Set();
    const attrs = {};
    const el = {
      id,
      value: ['daysFilter', 'routeFilter', 'statusFilter', 'diagDaysFilter'].includes(id) ? 'all' : '',
      checked: false,
      disabled: false,
      hidden: id === 'diagnosticsSection',
      open: false,
      textContent: '',
      innerHTML: '',
      dataset: {},
      listeners: {},
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c)
      },
      setAttribute(k, v) { attrs[k] = String(v); this[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      removeAttribute(k) { delete attrs[k]; delete this[k]; },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      querySelectorAll(sel) {
        if (id === 'logsTabs' && sel === 'button[data-tab]') return tabButtons;
        return [];
      },
      closest(sel) {
        if (this._closestMap && this._closestMap[sel]) return this._closestMap[sel];
        return null;
      },
      showModal() { this.open = true; },
      close() { this.open = false; },
      focus() {},
      select() {},
      click() { (this.listeners.click || []).forEach((fn) => fn({ target: this, preventDefault() {} })); },
      dispatch(type, eventInit = {}) {
        (this.listeners[type] || []).forEach((fn) => fn({ target: this, preventDefault() {}, ...eventInit }));
      },
      remove() {}
    };
    return el;
  };

  const tabCallsBtn = makeEl();
  tabCallsBtn.dataset = { tab: 'calls' };
  tabCallsBtn.classList.add('active');
  const tabDiagBtn = makeEl();
  tabDiagBtn.dataset = { tab: 'diagnostics' };
  const tabButtons = [tabCallsBtn, tabDiagBtn];

  for (const id of allIds) nodes.set(id, makeEl(id));

  const context = {
    URL,
    URLSearchParams,
    Intl,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    window: {
      location: { search: '', href: 'http://127.0.0.1/dashboard/logs', pathname: '/dashboard/logs', hash: '' },
      confirm: () => true
    },
    document: {
      getElementById: (id) => nodes.get(id) || null,
      createElement: (tag) => makeEl(tag),
      body: { append() {}, appendChild() {} }
    },
    fetch: async (url, opts = {}) => {
      const res = await h.request(opts.method || 'GET', url, opts.body);
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        json: async () => res.json
      };
    }
  };

  vm.runInNewContext(scriptCode, context);
  await new Promise((r) => setTimeout(r, 50));

  // 1) 调用行渲染对恶意 HTML 完整转义
  const tableHtml = nodes.get('callsTableBody').innerHTML;
  assert.ok(tableHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.equal(tableHtml.includes('<img src=x'), false);
  assert.equal(nodes.get('captureToggle').checked, true);

  // 2) 点击调用行打开详情弹窗，验证重试轨迹、请求预览中的恶意标签同样全部转义
  const fakeRowTarget = makeEl();
  const rowStub = { dataset: { seq: '1' } };
  fakeRowTarget._closestMap = { '[data-seq]': rowStub, 'tr[data-seq]': rowStub };
  nodes.get('callsTableBody').dispatch('click', { target: fakeRowTarget });
  assert.equal(nodes.get('callDetailDialog').open, true);
  const detailHtml = [...nodes.values()]
    .map((n) => n.innerHTML)
    .join('\n');
  assert.ok(detailHtml.includes('&lt;script&gt;steal()&lt;/script&gt;'));
  assert.ok(detailHtml.includes('&lt;svg onload=evil()&gt;'));
  assert.equal(detailHtml.includes('<script>steal()'), false);
  assert.equal(detailHtml.includes('<svg onload='), false);

  // 3) 切换 captureToggle 写回后端 settings
  nodes.get('captureToggle').checked = false;
  nodes.get('captureToggle').dispatch('change');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.callLogStore.settings().capturePayloads, false);

  // 4) 切换到诊断标签页加载并转义恶意诊断文本
  tabDiagBtn._closestMap = { 'button[data-tab]': tabDiagBtn, '[data-tab]': tabDiagBtn };
  nodes.get('logsTabs').dispatch('click', { target: tabDiagBtn });
  await new Promise((r) => setTimeout(r, 40));
  const allRenderedHtml = [...nodes.values()].map((n) => n.innerHTML).join('\n');
  assert.ok(allRenderedHtml.includes('&lt;iframe src=evil&gt;'));
  assert.equal(allRenderedHtml.includes('<iframe src=evil>'), false);
});

test('Ruling L-1: executeModelTest 与 /dashboard/models/api/test 写入 dashboard-test 调用日志且遵守直连/池调度 attempt 去重契约', async (t) => {
  // 0) 验证模型管理页顶部已有「调用日志」跳转入口
  assert.ok(modelsPageHtml().includes('href="/dashboard/logs"'), 'dashboard-models.html must link to /dashboard/logs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-calllog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const modelStore = new ModelStore({ configDir: dir });
  const usageStore = new UsageStore({ configDir: dir });
  t.after(() => usageStore.stop());
  const callLogStore = new CallLogStore({ configDir: dir });
  callLogStore.updateSettings({ capturePayloads: true });

  let directFail = false;
  const accA = {
    account: { id: 'acc-a', email: 'alice@example.com', providerType: 'cloudcode', enabled: true, weight: 1 },
    healthState: 'available',
    cooldownUntil: 0,
    modelCooldowns: new Map(),
    supportedModels: new Set(['claude-sonnet-4-6']),
    modelCatalogChecked: true,
    provider: {
      modelCatalog: () => ['claude-sonnet-4-6'],
      send: async () => {
        if (directFail) {
          const err = new Error('Direct quota exhausted');
          err.code = 'direct_upstream_error';
          err.status = 429;
          err.details = '{"error":{"code":429}}';
          throw err;
        }
        return {
          text: 'DIRECT-OK',
          thinking: 'direct-thought',
          usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, total_tokens: 17 }
        };
      }
    }
  };
  const accB = {
    account: { id: 'acc-b', email: 'bob@example.com', providerType: 'cloudcode', enabled: true, weight: 1 },
    healthState: 'available',
    cooldownUntil: 0,
    modelCooldowns: new Map(),
    supportedModels: new Set(['claude-sonnet-4-6']),
    modelCatalogChecked: true,
    provider: {
      modelCatalog: () => ['claude-sonnet-4-6'],
      send: async () => ({
        text: 'POOL-OK',
        thinking: '',
        usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 }
      })
    }
  };

  let poolMode = 'unhooked-ok';
  const accountPool = {
    providerType: 'cloudcode',
    entries: new Map([['acc-a', accA], ['acc-b', accB]]),
    modelCatalogsReady: true,
    isAccountHealthy: () => true,
    status: () => [],
    async send(_normalized, model, options = {}) {
      if (poolMode === 'unhooked-ok') {
        options.onAccountSelected?.({ accountId: 'acc-b', email: 'bob@example.com', attempt: 1 });
        const res = await accB.provider.send();
        return { ...res, accountId: 'acc-b' };
      }
      if (poolMode === 'hooked-retry-ok') {
        // 模拟任务 5 AccountPool.send 自身已记录 2 次尝试（429 -> 200）
        callLogStore.recordAttempt({
          attempt: 1,
          accountId: 'acc-a',
          accountEmail: 'alice@example.com',
          providerType: 'cloudcode',
          model,
          durationMs: 90,
          ok: false,
          status: 429,
          category: 'quota',
          errorCode: 'rate_limit',
          errorMessage: '429 on acc-a'
        });
        options.onAccountSelected?.({ accountId: 'acc-b', email: 'bob@example.com', attempt: 2 });
        callLogStore.recordAttempt({
          attempt: 2,
          accountId: 'acc-b',
          accountEmail: 'bob@example.com',
          providerType: 'cloudcode',
          model,
          durationMs: 140,
          ok: true,
          status: 200
        });
        const res = await accB.provider.send();
        return { ...res, accountId: 'acc-b' };
      }
      // poolMode === 'unhooked-fail'
      options.onAccountSelected?.({ accountId: 'acc-a', email: 'alice@example.com', attempt: 1 });
      const err = new Error('Pool upstream 503');
      err.code = 'upstream_unavailable';
      err.status = 503;
      throw err;
    }
  };

  const ctx = { modelStore, accountPool, usageStore, callLogStore };

  // 1) 通过 HTTP POST /dashboard/models/api/test 指定账号直连成功
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    void handleDashboardModels(req, res, url.pathname, ctx, sendJson);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const postTest = (payload) => new Promise((resolve, reject) => {
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/dashboard/models/api/test',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': buf.length }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.write(buf);
    req.end();
  });

  const r1 = await postTest({ model: 'claude-sonnet-4-6', accountId: 'acc-a', prompt: 'Ping direct' });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.ok, true);

  // 2) 指定账号直连失败（429）
  directFail = true;
  const r2 = await postTest({ model: 'claude-sonnet-4-6', accountId: 'acc-a', prompt: 'Ping fail' });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.ok, false);

  // 3) auto 池调度成功（单测未挂池钩子 -> finishSuccess 兜底补 1 条 attempt）
  poolMode = 'unhooked-ok';
  const r3 = await executeModelTest({
    body: { model: 'claude-sonnet-4-6', accountId: 'auto', prompt: 'Pool unhooked' },
    ...ctx
  });
  assert.equal(r3.ok, true);

  // 4) auto 池调度成功（池自身已记录 2 条 attempt -> 绝不重复追加第 3 条）
  poolMode = 'hooked-retry-ok';
  const r4 = await executeModelTest({
    body: { model: 'claude-sonnet-4-6', accountId: 'auto', prompt: 'Pool hooked retry' },
    ...ctx
  });
  assert.equal(r4.ok, true);

  // 5) auto 池调度失败（池未挂钩子但已选中 acc-a -> catch 兜底补 1 条失败 attempt）
  poolMode = 'unhooked-fail';
  const r5 = await executeModelTest({
    body: { model: 'claude-sonnet-4-6', accountId: 'auto', prompt: 'Pool fail' },
    ...ctx
  });
  assert.equal(r5.ok, false);

  const queried = callLogStore.queryCalls({ size: 20 });
  assert.equal(queried.total, 5);
  const bySeq = new Map(queried.items.map((item) => [item.seq, item]));

  // Seq 1: direct ok
  const e1 = bySeq.get(1);
  assert.equal(e1.source, 'dashboard-test');
  assert.equal(e1.route, '/dashboard/models/api/test');
  assert.equal(e1.protocol, 'dashboard-test');
  assert.equal(e1.ok, true);
  assert.equal(e1.attemptCount, 1);
  assert.equal(e1.attempts.length, 1);
  assert.equal(e1.attempts[0].accountId, 'acc-a');
  assert.equal(e1.requestPreview.messages[0].text, 'Ping direct');
  assert.equal(e1.responsePreview.text, 'DIRECT-OK');

  // Seq 2: direct 429 fail
  const e2 = bySeq.get(2);
  assert.equal(e2.ok, false);
  assert.equal(e2.status, 429);
  assert.equal(e2.attemptCount, 1);
  assert.equal(e2.attempts[0].ok, false);
  assert.equal(e2.attempts[0].status, 429);
  assert.equal(e2.error.code, 'direct_upstream_error');

  // Seq 3: auto unhooked ok -> exactly 1 synthesized attempt
  const e3 = bySeq.get(3);
  assert.equal(e3.ok, true);
  assert.equal(e3.accountId, 'acc-b');
  assert.equal(e3.attemptCount, 1);
  assert.equal(e3.attempts.length, 1);

  // Seq 4: auto hooked retry ok -> keeps exact 2 attempts without duplicate
  const e4 = bySeq.get(4);
  assert.equal(e4.ok, true);
  assert.equal(e4.accountId, 'acc-b');
  assert.equal(e4.attemptCount, 2);
  assert.equal(e4.attempts.length, 2);
  assert.equal(e4.attempts[0].status, 429);
  assert.equal(e4.attempts[1].status, 200);

  // Seq 5: auto unhooked fail -> 1 fallback failed attempt on acc-a
  const e5 = bySeq.get(5);
  assert.equal(e5.ok, false);
  assert.equal(e5.status, 503);
  assert.equal(e5.accountId, 'acc-a');
  assert.equal(e5.attemptCount, 1);
  assert.equal(e5.attempts[0].ok, false);
  assert.equal(e5.attempts[0].accountId, 'acc-a');
});
