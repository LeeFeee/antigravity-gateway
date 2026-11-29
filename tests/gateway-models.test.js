'use strict';
// tests/gateway-models.test.js — 真实网关子进程 + Mock Cloud Code 上游端到端集成测试
// 覆盖：/dashboard 导航、/dashboard/models 页面与 API、覆盖与别名路由、全局停用拦截、
// 单账号屏蔽与指定账号直连测试、自定义模型增删、P-1 零账号/上游故障自定义目录回退、
// 以及 patches/010–043 共 7 个配方全量 already-applied 幂等校验。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { applyPatches } = require('../src/patch-engine');

const API_KEY = 'gw-models-e2e-key';

const TMP_ROOT = path.join(__dirname, '..', '.superpowers', `tmp-gw-models-${process.pid}`);
process.once('exit', () => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

function tempConfigDir() {
  // Windows NTFS MFT 槽位复用序列号 >= 32 时 stat.ino 会超出 MAX_SAFE_INTEGER；
  // 循环分配直至命中安全整数 Inode，并统一延后至进程退出清理，避免测试中途释放槽位导致并行测试撞上高序列号。
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  for (let i = 0; i < 64; i += 1) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'gw-'));
    const st = fs.statSync(dir);
    if (Number.isSafeInteger(st.dev) && Number.isSafeInteger(st.ino) && st.dev !== 0 && st.ino !== 0) {
      return dir;
    }
  }
  return fs.mkdtempSync(path.join(TMP_ROOT, 'gw-'));
}

async function cleanupDir(_dir) {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

function writeCloudCodeAccount(configDir, { id, email, token, subjectId }) {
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
    projectId: 'proj-e2e-test',
    authMethod: 'consumer',
    enabled: true,
    weight: 1,
    createdAt: new Date(now - 60_000).toISOString(),
    updatedAt: new Date(now - 60_000).toISOString()
  }, null, 2)}\n`, { mode: 0o600 });
}

async function startMockUpstream({ failDiscovery = false } = {}) {
  const state = {
    failDiscovery,
    generationRequests: [],
    discoveryCount: 0
  };

  const tokenToAccount = new Map([
    ['Bearer tok-acc-a', 'acc-a'],
    ['Bearer tok-acc-b', 'acc-b'],
    ['Bearer tok-acc-bad', 'acc-bad']
  ]);

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsed = {};
    try { parsed = JSON.parse(rawBody || '{}'); } catch { parsed = {}; }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const authHeader = String(req.headers.authorization || '');
    const accountTag = tokenToAccount.get(authHeader) || authHeader;

    if (url.pathname === '/v1internal:loadCodeAssist') {
      const body = JSON.stringify({
        cloudaicompanionProject: 'proj-e2e-test',
        paidTier: {
          id: 'pro',
          availableCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: 100, minimumCreditAmountForUsage: 1 }]
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    if (url.pathname === '/v1internal:retrieveUserQuotaSummary') {
      const body = JSON.stringify({
        groups: [
          {
            groupId: 'gemini',
            displayName: 'Gemini',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: '2026-11-25T00:00:00.000Z' },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.95, resetTime: '2026-11-30T00:00:00.000Z' }
            ]
          },
          {
            groupId: 'claude',
            displayName: 'Claude',
            buckets: [
              { bucketId: 'claude-5h', window: '5h', remainingFraction: 0.85, resetTime: '2026-11-25T00:00:00.000Z' }
            ]
          }
        ]
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    if (url.pathname === '/v1internal:fetchAvailableModels') {
      state.discoveryCount += 1;
      if (state.failDiscovery) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 503, message: 'Simulated upstream discovery outage' } }));
        return;
      }
      const body = JSON.stringify({
        models: {
          'gemini-3.8-flash-low': {
            displayName: 'Gemini 3.8 Flash Low',
            maxTokens: 1048576,
            maxOutputTokens: 65536,
            supportsImages: true,
            supportsThinking: true,
            quotaInfo: { remainingFraction: 0.92, resetTime: '2026-11-25T00:00:00.000Z' }
          },
          'claude-sonnet-4-6': {
            displayName: 'Claude Sonnet 4.6',
            maxTokens: 200000,
            maxOutputTokens: 16384,
            supportsImages: true,
            supportsThinking: true,
            quotaInfo: { remainingFraction: 0.84, resetTime: '2026-11-25T00:00:00.000Z' }
          }
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    if (url.pathname === '/v1internal:streamGenerateContent' || url.pathname === '/v1internal:generateContent') {
      const genCfg = parsed?.request?.generationConfig || {};
      state.generationRequests.push({
        accountTag,
        path: url.pathname,
        model: parsed.model || '',
        temperature: genCfg.temperature ?? null,
        maxOutputTokens: genCfg.maxOutputTokens ?? null
      });
      const payload = {
        response: {
          candidates: [{
            content: {
              role: 'model',
              parts: [{ text: 'OK', thoughtSignature: 'sig-e2e-ok' }]
            },
            finishReason: 'STOP'
          }],
          usageMetadata: {
            promptTokenCount: 12,
            candidatesTokenCount: 2,
            totalTokenCount: 14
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
    res.end(JSON.stringify({ error: { message: `Unhandled mock upstream path: ${url.pathname}` } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    state,
    baseUrl: `http://127.0.0.1:${address.port}`,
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

async function startGateway(configDir, upstreamBaseUrl) {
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
      ANTIGRAVITY_DIRECT_MAX_RETRIES: '0'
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
    await new Promise((resolve) => setTimeout(resolve, 250));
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

test('真实网关端到端：模型管理页面、覆盖与别名路由、全局停用、单账号屏蔽、指定账号测试与自定义模型增删', async () => {
  const configDir = tempConfigDir();
  writeCloudCodeAccount(configDir, {
    id: 'acc-a',
    email: 'acc-a@example.com',
    token: 'tok-acc-a',
    subjectId: 'subj-acc-a'
  });
  writeCloudCodeAccount(configDir, {
    id: 'acc-b',
    email: 'acc-b@example.com',
    token: 'tok-acc-b',
    subjectId: 'subj-acc-b'
  });

  const mock = await startMockUpstream();
  let gw = null;
  try {
    gw = await startGateway(configDir, mock.baseUrl);
    const authHeaders = {
      authorization: `Bearer ${API_KEY}`,
      'content-type': 'application/json'
    };

    // 1. 页面与列表聚合
    const dashRes = await fetch(`${gw.baseUrl}/dashboard`);
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes('href="/dashboard/models"'), '/dashboard 应包含 /dashboard/models 顶部导航入口');
    assert.ok(dashHtml.includes('/dashboard/models?account='), '/dashboard 账号卡片应包含按账号跳转模型入口');
    assert.ok(dashHtml.includes('models-nav'), '/dashboard 应包含 models-nav 截图隐藏类');

    const modelsPageRes = await fetch(`${gw.baseUrl}/dashboard/models`);
    assert.equal(modelsPageRes.status, 200);
    assert.match(String(modelsPageRes.headers.get('content-type') || ''), /text\/html/i);
    const modelsPageHtml = await modelsPageRes.text();
    assert.ok(modelsPageHtml.includes('/dashboard/models/api/list'));

    const listRes = await fetch(`${gw.baseUrl}/dashboard/models/api/list?force=1`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.accounts.length, 2);
    assert.deepEqual(listBody.accounts.map((a) => a.id).sort(), ['acc-a', 'acc-b']);
    const flashItem = listBody.models.find((m) => m.id === 'gemini-3.8-flash-low');
    const sonnetItem = listBody.models.find((m) => m.id === 'claude-sonnet-4-6');
    assert.ok(flashItem, '应发现 gemini-3.8-flash-low');
    assert.ok(sonnetItem, '应发现 claude-sonnet-4-6');
    assert.equal(flashItem.accounts.length, 2);
    assert.equal(flashItem.accounts[0].quota?.remainingFraction, 0.92);

    // 2. 编辑覆盖与别名路由
    const patchRes = await fetch(`${gw.baseUrl}/dashboard/models/api/item/gemini-3.8-flash-low`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Custom Flash',
        contextWindow: 524288,
        defaultTemperature: 0.35,
        aliases: ['my-fast']
      })
    });
    assert.equal(patchRes.status, 200);
    const patchedModel = (await patchRes.json()).model;
    assert.equal(patchedModel.displayName, 'Custom Flash');
    assert.equal(patchedModel.contextWindow, 524288);
    assert.deepEqual(patchedModel.aliases, ['my-fast']);

    const v1ModelsRes = await fetch(`${gw.baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${API_KEY}` }
    });
    assert.equal(v1ModelsRes.status, 200);
    const v1ModelsBody = await v1ModelsRes.json();
    const codexFlash = v1ModelsBody.models.find((m) => m.slug === 'gemini-3.8-flash-low');
    const dataFlash = v1ModelsBody.data.find((m) => m.id === 'gemini-3.8-flash-low');
    assert.equal(codexFlash?.display_name, 'Custom Flash');
    assert.equal(codexFlash?.context_window, 524288);
    assert.equal(dataFlash?.display_name, 'Custom Flash');
    assert.equal(dataFlash?.context_window, 524288);

    const beforeAliasCalls = mock.state.generationRequests.length;
    const chatAliasRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'my-fast',
        messages: [{ role: 'user', content: 'ping via alias' }]
      })
    });
    assert.equal(chatAliasRes.status, 200);
    const chatAliasBody = await chatAliasRes.json();
    assert.equal(chatAliasBody.choices?.[0]?.message?.content, 'OK');
    assert.equal(mock.state.generationRequests.length, beforeAliasCalls + 1);
    const aliasUpstreamReq = mock.state.generationRequests.at(-1);
    assert.equal(aliasUpstreamReq.model, 'gemini-3.8-flash-low');
    assert.equal(aliasUpstreamReq.temperature, 0.35);

    // 3. 全局停用拦截
    const disableSonnetRes = await fetch(`${gw.baseUrl}/dashboard/models/api/item/claude-sonnet-4-6`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(disableSonnetRes.status, 200);

    const v1AfterDisable = await (await fetch(`${gw.baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${API_KEY}` }
    })).json();
    assert.equal(v1AfterDisable.data.some((m) => m.id === 'claude-sonnet-4-6'), false);
    assert.equal(v1AfterDisable.models.some((m) => m.slug === 'claude-sonnet-4-6'), false);

    const disabledChatRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'should be blocked' }]
      })
    });
    assert.equal(disabledChatRes.status, 403);
    const disabledChatBody = await disabledChatRes.json();
    assert.equal(disabledChatBody.error?.code, 'model_disabled');

    // 4. 单账号屏蔽与指定账号测试
    const blockAccARes = await fetch(`${gw.baseUrl}/dashboard/models/api/item/gemini-3.8-flash-low/account-enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc-a', enabled: false })
    });
    assert.equal(blockAccARes.status, 200);
    const blockAccABody = await blockAccARes.json();
    assert.ok(blockAccABody.disabledAccounts.includes('acc-a'));

    const routedAccounts = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...authHeaders, 'x-session-id': `sess-route-${i}` },
        body: JSON.stringify({
          model: 'gemini-3.8-flash-low',
          messages: [{ role: 'user', content: `turn ${i}` }]
        })
      });
      assert.equal(r.status, 200);
      routedAccounts.push(mock.state.generationRequests.at(-1).accountTag);
    }
    assert.deepEqual(routedAccounts, ['acc-b', 'acc-b', 'acc-b']);

    // 指定账号测试：即使 acc-a 已屏蔽该模型，管理员测试指定 acc-a 仍可直连
    const directTestRes = await fetch(`${gw.baseUrl}/dashboard/models/api/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-3.8-flash-low',
        accountId: 'acc-a',
        prompt: 'direct probe'
      })
    });
    assert.equal(directTestRes.status, 200);
    const directTestBody = await directTestRes.json();
    assert.equal(directTestBody.ok, true);
    assert.equal(directTestBody.accountId, 'acc-a');
    assert.equal(directTestBody.bypassedDisable, true);
    assert.equal(directTestBody.text, 'OK');
    assert.equal(mock.state.generationRequests.at(-1).accountTag, 'acc-a');

    // 若两个账号均屏蔽该模型，普通客户端调用应返回 429 并提示手动屏蔽
    await fetch(`${gw.baseUrl}/dashboard/models/api/item/gemini-3.8-flash-low/account-enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc-b', enabled: false })
    });
    const allBlockedRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-session-id': 'sess-all-blocked' },
      body: JSON.stringify({
        model: 'gemini-3.8-flash-low',
        messages: [{ role: 'user', content: 'blocked everywhere' }]
      })
    });
    assert.equal(allBlockedRes.status, 429);
    const allBlockedBody = await allBlockedRes.json();
    assert.match(String(allBlockedBody.error?.message || ''), /手动屏蔽/);

    // 恢复 acc-b 以供后续自定义模型场景使用
    await fetch(`${gw.baseUrl}/dashboard/models/api/item/gemini-3.8-flash-low/account-enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc-b', enabled: true })
    });

    // 5. 自定义模型增删（含预设映射与直通自定义模型）
    const createCustomRes = await fetch(`${gw.baseUrl}/dashboard/models/api/custom`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'flash-preset',
        providerType: 'cloudcode',
        targetModel: 'gemini-3.8-flash-low',
        defaultTemperature: 0.8
      })
    });
    assert.equal(createCustomRes.status, 201);

    const v1WithCustom = await (await fetch(`${gw.baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${API_KEY}` }
    })).json();
    assert.equal(v1WithCustom.data.some((m) => m.id === 'flash-preset'), true);

    const presetChatRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-session-id': 'sess-preset' },
      body: JSON.stringify({
        model: 'flash-preset',
        messages: [{ role: 'user', content: 'hello preset' }]
      })
    });
    assert.equal(presetChatRes.status, 200);
    const presetUpstream = mock.state.generationRequests.at(-1);
    assert.equal(presetUpstream.model, 'gemini-3.8-flash-low');
    assert.equal(presetUpstream.temperature, 0.8);
    assert.equal(presetUpstream.accountTag, 'acc-b'); // 继承 targetModel 在 acc-a 上的屏蔽

    // 直通自定义模型（targetModel 为空，上游目录未声明该 ID，但 AccountPool 应直通放行）
    const createDirectRes = await fetch(`${gw.baseUrl}/dashboard/models/api/custom`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'exp-direct-v1',
        providerType: 'cloudcode',
        targetModel: ''
      })
    });
    assert.equal(createDirectRes.status, 201);
    const directCustomChat = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-session-id': 'sess-direct-custom' },
      body: JSON.stringify({
        model: 'exp-direct-v1',
        messages: [{ role: 'user', content: 'hello passthrough' }]
      })
    });
    assert.equal(directCustomChat.status, 200);
    assert.equal(mock.state.generationRequests.at(-1).model, 'exp-direct-v1');

    const delDirectRes = await fetch(`${gw.baseUrl}/dashboard/models/api/custom/exp-direct-v1`, {
      method: 'DELETE'
    });
    assert.equal(delDirectRes.status, 200);

    const delPresetRes = await fetch(`${gw.baseUrl}/dashboard/models/api/custom/flash-preset`, {
      method: 'DELETE'
    });
    assert.equal(delPresetRes.status, 200);

    const v1AfterDelete = await (await fetch(`${gw.baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${API_KEY}` }
    })).json();
    assert.equal(v1AfterDelete.data.some((m) => m.id === 'flash-preset'), false);
  } finally {
    await stopGateway(gw?.child);
    await mock.close();
    await cleanupDir(configDir);
  }
});

test('预检裁决 P-1：零账号及上游目录异常时，自定义模型仍可通过 GET /v1/models 正常列出', async () => {
  const mock = await startMockUpstream({ failDiscovery: true });
  try {
    // 子场景 A：零账号配置目录
    const emptyConfigDir = tempConfigDir();
    let gwEmpty = null;
    try {
      gwEmpty = await startGateway(emptyConfigDir, mock.baseUrl);
      const createRes = await fetch(`${gwEmpty.baseUrl}/dashboard/models/api/custom`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'zero-account-custom',
          providerType: 'cloudcode',
          displayName: 'Zero Account Custom'
        })
      });
      assert.equal(createRes.status, 201);

      const modelsRes = await fetch(`${gwEmpty.baseUrl}/v1/models`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      assert.equal(modelsRes.status, 200);
      const modelsBody = await modelsRes.json();
      const item = modelsBody.data.find((m) => m.id === 'zero-account-custom');
      assert.ok(item, '零账号时 GET /v1/models 应列出已启用的自定义模型');
      assert.equal(item.display_name, 'Zero Account Custom');
    } finally {
      await stopGateway(gwEmpty?.child);
      await cleanupDir(emptyConfigDir);
    }

    // 子场景 B：存在账号但上游 listModels 抛错且缓存为空时，catch 分支回退返回自定义模型
    const failConfigDir = tempConfigDir();
    writeCloudCodeAccount(failConfigDir, {
      id: 'acc-bad',
      email: 'acc-bad@example.com',
      token: 'tok-acc-bad',
      subjectId: 'subj-acc-bad'
    });
    let gwFail = null;
    try {
      gwFail = await startGateway(failConfigDir, mock.baseUrl);
      const createRes = await fetch(`${gwFail.baseUrl}/dashboard/models/api/custom`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'fallback-custom-only',
          providerType: 'cloudcode',
          displayName: 'Fallback Custom'
        })
      });
      assert.equal(createRes.status, 201);

      const modelsRes = await fetch(`${gwFail.baseUrl}/v1/models`, {
        headers: { authorization: `Bearer ${API_KEY}` }
      });
      assert.equal(modelsRes.status, 200);
      const modelsBody = await modelsRes.json();
      assert.deepEqual(modelsBody.data.map((m) => m.id), ['fallback-custom-only']);
    } finally {
      await stopGateway(gwFail?.child);
      await cleanupDir(failConfigDir);
    }
  } finally {
    await mock.close();
  }
});

test('AccountPool.registerResponsesProjection 在挂载 modelStore 时将映射自定义模型解析为 upstreamModel', async () => {
  const { AccountPool } = require('../src/account-pool');
  const { ModelStore } = require('../src/model-store');

  const configDir = tempConfigDir();
  try {
    const modelStore = new ModelStore({ configDir });
    modelStore.createCustomModel({
      id: 'flash-preset',
      providerType: 'cloudcode',
      targetModel: 'gemini-3.8-flash-low'
    });

    const receivedCalls = [];
    const mockAccount = {
      id: 'acc-proj-1',
      providerType: 'cloudcode',
      accountType: 'antigravity',
      email: 'proj@example.com',
      enabled: true
    };
    const pool = new AccountPool({
      store: {
        directory: path.join(configDir, 'accounts'),
        list: () => [mockAccount]
      },
      providerFactory: () => ({
        async registerResponsesProjection(proj, modelArg, opts) {
          receivedCalls.push({ proj, modelArg, opts });
          return modelArg === 'gemini-3.8-flash-low';
        }
      })
    });
    pool.modelStore = modelStore;

    const proj = { nativeProjection: 'proj-tok-1' };
    await pool.registerResponsesProjection(proj, 'flash-preset', {
      accountId: 'acc-proj-1',
      sessionId: 'sess-proj-1'
    });

    assert.equal(receivedCalls.length, 1);
    assert.equal(receivedCalls[0].proj, proj);
    assert.equal(receivedCalls[0].modelArg, 'gemini-3.8-flash-low');
    assert.deepEqual(receivedCalls[0].opts, { sessionId: 'sess-proj-1' });
  } finally {
    await cleanupDir(configDir);
  }
});

test('全量补丁配方幂等校验：patches 目录下全部配方 already-applied，零缺失零歧义', () => {
  const repoRoot = path.join(__dirname, '..');
  const patchesDir = path.join(repoRoot, 'patches');
  const files = fs.readdirSync(patchesDir).filter((name) => name.endsWith('.json')).sort();
  for (const required of [
    '010-oauth-listen.json',
    '020-gateway-routes.json',
    '030-dashboard-ui.json',
    '040-gateway-models.json',
    '041-upstreams-models.json',
    '042-account-pool-models.json',
    '043-dashboard-models-nav.json'
  ]) {
    assert.ok(files.includes(required), `缺少补丁配方 ${required}`);
  }

  const result = applyPatches(repoRoot, patchesDir, { checkSyntax: () => {} });
  assert.equal(result.applied.length, 0);
  assert.equal(result.skipped.length, files.length);
  for (const item of result.skipped) {
    assert.ok(
      item.reason.startsWith('already-applied:'),
      `配方 ${item.recipe} (${item.file}) 应为 already-applied，实际为: ${item.reason}`
    );
  }

  // 同时验证从零重放（模拟 UpdateService 对未打补丁上游 release 顺序执行全部配方）：全部 applied
  const { loadRecipes } = require('../src/patch-engine');
  const recipes = loadRecipes(patchesDir);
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
      assert.ok(content.includes(rep), `反演校验失败: ${r.name}`);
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
  const freshRun = applyPatches(repoRoot, patchesDir, { fsImpl: memFs, checkSyntax: () => {} });
  assert.equal(freshRun.applied.length, files.length);
  assert.equal(freshRun.skipped.length, 0);
});
