'use strict';
// tests/gateway-logs-imports.test.js — 真实网关子进程 + Mock 上游端到端集成测试
// 覆盖：三页导航互跳与静态脚本可达、多账号 429→200 重试轨迹采集、正文捕获开关热切换、
// 流式 SSE / 异常 403 日志落盘、网关内多模式账号导入立即可调度、以及 010–052 共 10 个配方双向重放校验。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { applyPatches, loadRecipes } = require('../src/patch-engine');

const API_KEY = 'e2e-logs-imports-key';
const OAUTH_CLIENT_ID = 'e2e-oauth-client.apps.googleusercontent.com';
const OAUTH_CLIENT_SECRET = 'GOCSPX-e2e-oauth-secret-9999';

const TMP_ROOT = path.join(__dirname, '..', '.superpowers', `tmp-gw-logs-imports-${process.pid}`);
process.once('exit', () => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

function tempConfigDir(prefix = 'gw-') {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  for (let i = 0; i < 64; i += 1) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, prefix));
    const st = fs.statSync(dir);
    if (Number.isSafeInteger(st.dev) && Number.isSafeInteger(st.ino) && st.dev !== 0 && st.ino !== 0) {
      return dir;
    }
  }
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

function writeCloudCodeAccount(configDir, { id, email, token, subjectId, weight = 1 }) {
  const accountsDir = path.join(configDir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const safeFile = `${email.replace(/[^a-z0-9._-]+/gi, '-')}.json`;
  fs.writeFileSync(path.join(accountsDir, safeFile), `${JSON.stringify({
    id,
    providerType: 'cloudcode',
    accountType: 'antigravity',
    subjectId,
    email,
    accessToken: token,
    refreshToken: `rt-${id}`,
    expiresAt: new Date(now + 2 * 3600_000).toISOString(),
    projectId: 'proj-logs-e2e',
    authMethod: 'consumer',
    enabled: true,
    weight,
    createdAt: new Date(now - 60_000).toISOString(),
    updatedAt: new Date(now - 60_000).toISOString()
  }, null, 2)}\n`, { mode: 0o600 });
}

async function startMockUpstream() {
  const state = {
    failAccounts429: new Set(['acc-a']),
    generationRequests: []
  };

  const tokenToTag = new Map([
    ['Bearer tok-acc-a', 'acc-a'],
    ['Bearer tok-acc-b', 'acc-b'],
    ['Bearer ya29.imported-rt-token', 'acc-rt'],
    ['Bearer ya29.imported-manual-token', 'acc-manual']
  ]);

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const authHeader = String(req.headers.authorization || '');
    const accountTag = tokenToTag.get(authHeader) || authHeader;

    if (url.pathname === '/oauth2/token' && req.method === 'POST') {
      const form = new URLSearchParams(rawBody);
      const rt = form.get('refresh_token') || '';
      if (rt === '1//0e2e-valid-refresh-token') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          access_token: 'ya29.imported-rt-token',
          expires_in: 3600,
          token_type: 'Bearer'
        }));
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Bad refresh token' }));
      return;
    }

    if (url.pathname === '/oauth2/v2/userinfo' && req.method === 'GET') {
      if (authHeader === 'Bearer ya29.imported-rt-token') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          id: 'subj-rt-imported',
          email: 'rt-imported@example.com',
          verified_email: true
        }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'Invalid token' } }));
      return;
    }

    if (url.pathname === '/v1internal:loadCodeAssist') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        cloudaicompanionProject: 'proj-logs-e2e',
        paidTier: {
          id: 'pro',
          availableCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: 100, minimumCreditAmountForUsage: 1 }]
        }
      }));
      return;
    }

    if (url.pathname === '/v1internal:retrieveUserQuotaSummary') {
      const rem = accountTag === 'acc-a' ? 0.99 : 0.75;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        groups: [{
          groupId: 'gemini',
          displayName: 'Gemini',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: rem, resetTime: '2026-11-25T00:00:00.000Z' },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: rem, resetTime: '2026-11-30T00:00:00.000Z' }
          ]
        }]
      }));
      return;
    }

    if (url.pathname === '/v1internal:fetchAvailableModels') {
      const rem = accountTag === 'acc-a' ? 0.99 : 0.75;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        models: {
          'gemini-3.8-flash-low': {
            displayName: 'Gemini 3.8 Flash Low',
            maxTokens: 1048576,
            maxOutputTokens: 65536,
            supportsImages: true,
            supportsThinking: true,
            quotaInfo: { remainingFraction: rem, resetTime: '2026-11-25T00:00:00.000Z' }
          },
          'claude-sonnet-4-6': {
            displayName: 'Claude Sonnet 4.6',
            maxTokens: 200000,
            maxOutputTokens: 16384,
            supportsImages: true,
            supportsThinking: true,
            quotaInfo: { remainingFraction: rem, resetTime: '2026-11-25T00:00:00.000Z' }
          }
        }
      }));
      return;
    }

    if (url.pathname === '/v1internal:streamGenerateContent' || url.pathname === '/v1internal:generateContent') {
      let parsed = {};
      try { parsed = JSON.parse(rawBody || '{}'); } catch { parsed = {}; }
      state.generationRequests.push({
        accountTag,
        path: url.pathname,
        model: parsed.model || ''
      });

      if (state.failAccounts429.has(accountTag)) {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          error: {
            code: 429,
            message: 'Resource has been exhausted (e.g. check quota).',
            status: 'RESOURCE_EXHAUSTED'
          }
        }));
        return;
      }

      const replyText = `REPLY_FROM_${accountTag}`;
      const payload = {
        response: {
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { text: 'chain-of-thought-sample', thought: true, thoughtSignature: 'sig-thought-1' },
                { text: replyText, thoughtSignature: 'sig-text-1' }
              ]
            },
            finishReason: 'STOP'
          }],
          usageMetadata: {
            promptTokenCount: 20,
            candidatesTokenCount: 8,
            thoughtsTokenCount: 5,
            totalTokenCount: 33
          }
        }
      };
      if (url.pathname === '/v1internal:streamGenerateContent') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: `Unhandled mock path: ${url.pathname}` } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    state,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}

async function allocateFreePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startGateway(configDir, upstreamBaseUrl, importsDir) {
  const port = await allocateFreePort();
  const args = [
    ...(process.platform === 'win32' ? ['-r', path.join(__dirname, 'helpers', 'win32-acl-stub.cjs')] : []),
    path.join(__dirname, '..', 'antigravity-gateway.js')
  ];
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      ANTIGRAVITY_GATEWAY_CONFIG_DIR: configDir,
      ANTIGRAVITY_GATEWAY_PORT: String(port),
      ANTIGRAVITY_GATEWAY_HOST: '127.0.0.1',
      ANTIGRAVITY_GATEWAY_API_KEY: API_KEY,
      ANTIGRAVITY_DIRECT_BASE_URL: upstreamBaseUrl,
      ANTIGRAVITY_DIRECT_MAX_RETRIES: '0',
      ANTIGRAVITY_OAUTH_TOKEN_URL: `${upstreamBaseUrl}/oauth2/token`,
      ANTIGRAVITY_OAUTH_USERINFO_URL: `${upstreamBaseUrl}/oauth2/v2/userinfo`,
      ANTIGRAVITY_GOOGLE_CLIENT_ID: OAUTH_CLIENT_ID,
      ANTIGRAVITY_GOOGLE_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
      AGY_IMPORTS_DIR: importsDir
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) {
      throw new Error(`网关子进程提前退出，exitCode=${child.exitCode} stderr=${stderr.trim()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/hello`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      if (response.ok) return { child, port, baseUrl };
    } catch { /* wait until listening */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill('SIGKILL');
  throw new Error('网关 30s 内未就绪');
}

async function stopGateway(child) {
  if (!child || child.exitCode != null) return;
  child.kill('SIGTERM');
  let killTimer;
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => {
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 5000);
      killTimer.unref?.();
    })
  ]);
  clearTimeout(killTimer);
}

test('真实网关端到端：三页导航、429→200 多账号重试日志、正文捕获开关、流式与失败日志、以及多方式账号导入', async () => {
  const configDir = tempConfigDir('gw-main-');
  const importsDir = tempConfigDir('gw-imports-');
  writeCloudCodeAccount(configDir, {
    id: 'acc-a',
    email: 'acc-a@example.com',
    token: 'tok-acc-a',
    subjectId: 'subj-acc-a',
    weight: 10
  });
  writeCloudCodeAccount(configDir, {
    id: 'acc-b',
    email: 'acc-b@example.com',
    token: 'tok-acc-b',
    subjectId: 'subj-acc-b',
    weight: 1
  });

  const mock = await startMockUpstream();
  let gw = null;
  try {
    gw = await startGateway(configDir, mock.baseUrl, importsDir);
    const authHeaders = {
      authorization: `Bearer ${API_KEY}`,
      'content-type': 'application/json'
    };

    // 1. 三页导航与导入 UI 静态资源可达性校验
    const dashRes = await fetch(`${gw.baseUrl}/dashboard`);
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes('href="/dashboard/logs"'), '/dashboard 应包含 /dashboard/logs 导航链接');
    assert.ok(dashHtml.includes('id="openAccountImport"'), '/dashboard 应包含 id="openAccountImport" 导入触发按钮');
    assert.ok(dashHtml.includes('/dashboard/accounts/import/ui.js'), '/dashboard 应挂载导入弹窗脚本');

    const uiJsRes = await fetch(`${gw.baseUrl}/dashboard/accounts/import/ui.js`);
    assert.equal(uiJsRes.status, 200);
    assert.match(String(uiJsRes.headers.get('content-type') || ''), /javascript/i);
    const uiJsText = await uiJsRes.text();
    assert.ok(uiJsText.includes('accountImportDialog'));

    const logsPageRes = await fetch(`${gw.baseUrl}/dashboard/logs`);
    assert.equal(logsPageRes.status, 200);
    assert.match(String(logsPageRes.headers.get('content-type') || ''), /text\/html/i);
    const logsPageHtml = await logsPageRes.text();
    assert.ok(logsPageHtml.includes('/dashboard/logs/api/calls'));

    const modelsPageRes = await fetch(`${gw.baseUrl}/dashboard/models`);
    assert.equal(modelsPageRes.status, 200);
    const modelsPageHtml = await modelsPageRes.text();
    assert.ok(modelsPageHtml.includes('href="/dashboard/logs"'), '/dashboard/models 应包含 /dashboard/logs 链接');

    // 验证 /dashboard/accounts/import DELETE 不会被 accountDeleteMatch 误拦截
    const wrongMethodImportRes = await fetch(`${gw.baseUrl}/dashboard/accounts/import`, { method: 'DELETE' });
    assert.equal(wrongMethodImportRes.status, 405);

    // 2. 默认模式（capturePayloads: false）下多账号重试（acc-a 429 → acc-b 200）日志采集
    const retryChatRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-session-id': 'sess-retry-1', 'user-agent': 'e2e-test-client/1.0' },
      body: JSON.stringify({
        model: 'gemini-3.8-flash-low',
        messages: [{ role: 'user', content: 'hello retry trace' }]
      })
    });
    assert.equal(retryChatRes.status, 200);
    const retryChatBody = await retryChatRes.json();
    assert.equal(retryChatBody.choices?.[0]?.message?.content, 'REPLY_FROM_acc-b');

    const callsRes1 = await fetch(`${gw.baseUrl}/dashboard/logs/api/calls`);
    assert.equal(callsRes1.status, 200);
    const callsBody1 = await callsRes1.json();
    assert.equal(callsBody1.items.length, 1);
    const entry1 = callsBody1.items[0];
    assert.equal(entry1.status, 200);
    assert.equal(entry1.ok, true);
    assert.equal(entry1.route, '/v1/chat/completions');
    assert.equal(entry1.protocol, 'openai-chat');
    assert.equal(entry1.accountId, 'acc-b');
    assert.equal(entry1.attemptCount, 2);
    assert.equal(entry1.attempts.length, 2);
    assert.equal(entry1.attempts[0].accountId, 'acc-a');
    assert.equal(entry1.attempts[0].ok, false);
    assert.equal(entry1.attempts[0].status, 429);
    assert.match(entry1.attempts[0].errorDetails, /RESOURCE_EXHAUSTED/);
    assert.equal(entry1.attempts[1].accountId, 'acc-b');
    assert.equal(entry1.attempts[1].ok, true);
    assert.equal(entry1.attempts[1].status, 200);
    assert.equal(entry1.payloadCaptured, false);
    assert.equal(entry1.requestPreview, null);
    assert.equal(entry1.responsePreview, null);
    assert.equal(entry1.usage.totalTokens, 33);

    // 3. 开启正文捕获（capturePayloads: true）后验证流式 SSE 调用日志包含完整请求/回复预览与 TTFB
    const enableCaptureRes = await fetch(`${gw.baseUrl}/dashboard/logs/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capturePayloads: true })
    });
    assert.equal(enableCaptureRes.status, 200);
    assert.equal((await enableCaptureRes.json()).capturePayloads, true);

    const streamRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-session-id': 'sess-stream-2' },
      body: JSON.stringify({
        model: 'gemini-3.8-flash-low',
        stream: true,
        messages: [{ role: 'user', content: 'capture my streaming prompt' }]
      })
    });
    assert.equal(streamRes.status, 200);
    const streamText = await streamRes.text();
    assert.match(streamText, /REPLY_FROM_acc-b/);

    const callsRes2 = await fetch(`${gw.baseUrl}/dashboard/logs/api/calls`);
    const callsBody2 = await callsRes2.json();
    const entry2 = callsBody2.items[0];
    assert.equal(entry2.status, 200);
    assert.equal(entry2.stream, true);
    assert.equal(entry2.payloadCaptured, true);
    assert.equal(typeof entry2.ttfbMs, 'number');
    assert.ok(entry2.requestPreview?.messages?.some((m) => m.text.includes('capture my streaming prompt')));
    assert.match(entry2.responsePreview?.text || '', /REPLY_FROM_acc-b/);

    // 4. 失败请求（停用模型 403 model_disabled）同样被准确记录到调用日志
    const disableRes = await fetch(`${gw.baseUrl}/dashboard/models/api/item/claude-sonnet-4-6`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(disableRes.status, 200);

    const failChatRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-session-id': 'sess-disabled-3' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'should fail with 403' }]
      })
    });
    assert.equal(failChatRes.status, 403);

    const callsRes3 = await fetch(`${gw.baseUrl}/dashboard/logs/api/calls`);
    const entry3 = (await callsRes3.json()).items[0];
    assert.equal(entry3.ok, false);
    assert.equal(entry3.status, 403);
    assert.equal(entry3.requestedModel, 'claude-sonnet-4-6');
    assert.equal(entry3.error?.code, 'model_disabled');
    assert.equal(entry3.error?.status, 403);

    // 5. 网关内多方式账号导入（manual + refresh-tokens）立即可见且可参与推理调度
    const manualImportRes = await fetch(`${gw.baseUrl}/dashboard/accounts/import/manual`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerType: 'cloudcode',
        email: 'manual-imported@example.com',
        subjectId: 'subj-manual-imported',
        accessToken: 'ya29.imported-manual-token',
        refreshToken: '1//0manual-refresh-token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        projectId: 'proj-logs-e2e',
        enabled: true
      })
    });
    assert.equal(manualImportRes.status, 200);
    const manualImportBody = await manualImportRes.json();
    assert.equal(manualImportBody.ok, true);
    const manualAccId = manualImportBody.account.id;

    const rtImportRes = await fetch(`${gw.baseUrl}/dashboard/accounts/import/refresh-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerType: 'cloudcode',
        tokensText: '1//0e2e-valid-refresh-token'
      })
    });
    assert.equal(rtImportRes.status, 200);
    const rtImportBody = await rtImportRes.json();
    assert.equal(rtImportBody.succeeded, 1);
    assert.equal(rtImportBody.failed, 0);
    const rtAccId = rtImportBody.results[0].accountId;

    const dashDataRes = await fetch(`${gw.baseUrl}/dashboard/data`);
    assert.equal(dashDataRes.status, 200);
    const dashData = await dashDataRes.json();
    const accountEmails = dashData.accounts.map((a) => a.email);
    assert.ok(accountEmails.includes('manual-imported@example.com'), '/dashboard/data 应包含手动导入账号');
    assert.ok(accountEmails.includes('rt-imported@example.com'), '/dashboard/data 应包含 Refresh Token 导入账号');

    // 停用旧账号 acc-a、acc-b 与 manualAccId，验证新导入的 rtAccId 可直接参与 /v1/chat/completions 推理调度
    for (const oldId of ['acc-a', 'acc-b', manualAccId]) {
      const offRes = await fetch(`${gw.baseUrl}/dashboard/accounts/${encodeURIComponent(oldId)}/enabled?provider=cloudcode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false })
      });
      assert.equal(offRes.status, 200);
    }

    const importedChatRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-session-id': 'sess-imported-rt' },
      body: JSON.stringify({
        model: 'gemini-3.8-flash-low',
        messages: [{ role: 'user', content: 'hello from newly imported account' }]
      })
    });
    assert.equal(importedChatRes.status, 200);
    const importedChatBody = await importedChatRes.json();
    assert.equal(importedChatBody.choices?.[0]?.message?.content, 'REPLY_FROM_acc-rt');

    const latestCall = (await (await fetch(`${gw.baseUrl}/dashboard/logs/api/calls`)).json()).items[0];
    assert.equal(latestCall.accountId, rtAccId);
    assert.equal(latestCall.status, 200);
  } finally {
    await stopGateway(gw?.child);
    await mock.close();
  }
});

test('010–052+ 补丁配方双向验证：当前仓库全部 already-applied，逆序反演后正向重放全部 applied / 0 skipped', () => {
  const repoRoot = path.join(__dirname, '..');
  const patchesDir = path.join(repoRoot, 'patches');
  const files = fs.readdirSync(patchesDir).filter((name) => name.endsWith('.json')).sort();
  for (const expected of [
    '010-oauth-listen.json',
    '020-gateway-routes.json',
    '030-dashboard-ui.json',
    '040-gateway-models.json',
    '041-upstreams-models.json',
    '042-account-pool-models.json',
    '043-dashboard-models-nav.json',
    '050-gateway-logs-and-imports.json',
    '051-account-pool-call-logs.json',
    '052-dashboard-nav-and-import.json'
  ]) {
    assert.ok(files.includes(expected), `缺少预期配方 ${expected}`);
  }

  const idempotentRun = applyPatches(repoRoot, patchesDir, { checkSyntax: () => {} });
  assert.equal(idempotentRun.applied.length, 0);
  assert.equal(idempotentRun.skipped.length, files.length);
  for (const item of idempotentRun.skipped) {
    assert.ok(
      item.reason.startsWith('already-applied:'),
      `配方 ${item.recipe} (${item.file}) 应为 already-applied，实际为: ${item.reason}`
    );
  }

  // 逆序反演还原干净源码，再正向重放
  const recipes = loadRecipes(patchesDir);
  assert.equal(recipes.length, files.length);
  const memFiles = new Map();
  for (const r of recipes) {
    const abs = path.resolve(repoRoot, r.file);
    if (!memFiles.has(abs)) {
      memFiles.set(abs, fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'));
    }
  }
  for (const r of [...recipes].reverse()) {
    const abs = path.resolve(repoRoot, r.file);
    let content = memFiles.get(abs);
    for (const op of [...r.operations].reverse()) {
      const rep = op.replacement.replace(/\r\n/g, '\n');
      const anc = op.anchor.replace(/\r\n/g, '\n');
      assert.ok(content.includes(rep), `反演校验失败: ${r.name} 缺少预期 replacement`);
      content = content.replace(rep, anc);
    }
    memFiles.set(abs, content);
  }

  const memFs = {
    readdirSync: (d) => fs.readdirSync(d),
    readFileSync: (p, enc) => {
      const abs = path.resolve(p);
      if (memFiles.has(abs)) return memFiles.get(abs);
      return fs.readFileSync(p, enc);
    },
    writeFileSync: (p, data) => {
      memFiles.set(path.resolve(p), String(data));
    }
  };
  const replayRun = applyPatches(repoRoot, patchesDir, { fsImpl: memFs, checkSyntax: () => {} });
  assert.equal(replayRun.applied.length, files.length);
  assert.equal(replayRun.skipped.length, 0);
});
