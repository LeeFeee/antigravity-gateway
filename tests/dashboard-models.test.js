'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { ModelStore } = require('../src/model-store');
const { UsageStore } = require('../src/usage-store');
const {
  handleDashboardModels,
  buildModelsView,
  executeModelTest,
  modelsPageHtml
} = require('../src/dashboard-models');

function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    ...headers
  });
  res.end(data);
}

function makeStubEntry({
  id,
  email,
  providerType = 'cloudcode',
  enabled = true,
  weight = 1,
  healthState = 'available',
  cooldownUntil = 0,
  modelCooldowns = new Map(),
  models = [],
  modelInfos = {},
  imageModels = [],
  webSearchModels = [],
  onSend
}) {
  const supported = new Set(models);
  const entry = {
    account: { id, email, providerType, enabled, weight },
    healthState,
    healthReason: '',
    healthSince: '',
    healthMessage: '',
    cooldownUntil,
    modelCooldowns,
    supportedModels: supported,
    modelCatalogChecked: true,
    sendCalls: [],
    listCalls: 0,
    provider: {
      modelCatalog: () => [...supported],
      modelInfo: (modelId) => (modelInfos[modelId] ? structuredClone(modelInfos[modelId]) : null),
      imageModelCatalog: () => [...imageModels],
      webSearchModelCatalog: () => [...webSearchModels],
      listModels: async (_signal, _opts) => {
        entry.listCalls += 1;
        return [...supported];
      },
      send: async (normalized, model, options) => {
        entry.sendCalls.push({ normalized, model, options });
        if (onSend) return onSend(normalized, model, options);
        return {
          text: 'OK',
          thinking: '',
          usage: {
            input_tokens: 16,
            output_tokens: 3,
            thinking_tokens: 0,
            cache_read_tokens: 0,
            total_tokens: 19
          }
        };
      }
    }
  };
  return entry;
}

function makeStubPool({ providerType = 'cloudcode', entries = [], now = () => Date.now(), quotaManager = null, onPoolSend } = {}) {
  const map = new Map(entries.map((entry) => [entry.account.id, entry]));
  const pool = {
    providerType,
    entries: map,
    now,
    quotaManager,
    modelCatalogsReady: true,
    poolSendCalls: [],
    listModelsCalls: [],
    hasManagedAccounts: () => map.size > 0,
    isAccountHealthy: (entry) => (entry?.healthState || 'available') === 'available',
    status() {
      const ts = now();
      return [...map.values()].map((entry) => ({
        id: entry.account.id,
        email: entry.account.email,
        providerType,
        enabled: entry.account.enabled !== false,
        weight: entry.account.weight ?? 1,
        state: entry.account.enabled === false
          ? 'disabled'
          : entry.healthState !== 'available'
            ? entry.healthState
            : entry.cooldownUntil > ts
              ? 'cooldown'
              : pool.quotaManager?.protection?.(entry.account.id)?.protected
                ? 'quota_protected'
                : 'available',
        cooldownUntil: entry.cooldownUntil > ts ? new Date(entry.cooldownUntil).toISOString() : '',
        modelCooldowns: [...entry.modelCooldowns.entries()]
          .filter(([, until]) => until > ts)
          .map(([model, until]) => ({ model, until: new Date(until).toISOString() }))
      }));
    },
    async listModels(signal, options = {}) {
      pool.listModelsCalls.push(options);
      const out = new Set();
      for (const entry of map.values()) {
        if (entry.account.enabled === false || !pool.isAccountHealthy(entry)) continue;
        const ids = await entry.provider.listModels(signal, options);
        for (const id of ids) out.add(id);
      }
      return [...out];
    },
    async send(normalized, model, options = {}) {
      pool.poolSendCalls.push({ normalized, model, options });
      if (onPoolSend) return onPoolSend(normalized, model, options, pool);
      const first = [...map.values()].find((e) => e.account.enabled !== false && pool.isAccountHealthy(e));
      if (!first) {
        const err = new Error('暂无可用账号');
        err.code = 'account_pool_unavailable';
        err.status = 429;
        throw err;
      }
      options.onAccountSelected?.({
        accountId: first.account.id,
        email: first.account.email,
        source: 'managed-account',
        attempt: 1
      });
      const res = await first.provider.send(normalized, model, options);
      return { ...res, accountId: first.account.id };
    }
  };
  return pool;
}

function makeStubQuota(snapshotsByAccount = {}) {
  const refreshed = [];
  return {
    snapshots: snapshotsByAccount,
    refreshed,
    protection: (accountId) => snapshotsByAccount[accountId]?.geminiQuotaProtection || null,
    isQuotaProtected: (accountId, model) => (
      /^gemini/i.test(String(model || '')) && snapshotsByAccount[accountId]?.geminiQuotaProtection?.protected === true
    ),
    peek(accountId, model = '') {
      const snap = snapshotsByAccount[accountId];
      if (!snap) return null;
      const m = model && snap.models ? snap.models[model] : null;
      return m ? { ...snap, ...m } : { ...snap };
    },
    async refreshAccount(accountId, opts) {
      refreshed.push({ accountId, opts });
      return snapshotsByAccount[accountId] || null;
    },
    async refresh() {
      for (const accountId of Object.keys(snapshotsByAccount)) {
        refreshed.push({ accountId, opts: { full: true } });
      }
      return snapshotsByAccount;
    }
  };
}

async function createTestHarness(t, customSetup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-models-test-'));
  const envAliases = { 'env-sonnet': 'claude-sonnet-4-6', 'env-flash': 'gemini-3.8-flash-high' };
  const modelStore = new ModelStore({ configDir: dir, envAliases: () => envAliases });
  const usageStore = new UsageStore({ configDir: dir });

  const accA = makeStubEntry({
    id: 'acc-a',
    email: 'alice@example.com',
    providerType: 'cloudcode',
    models: ['gemini-3.8-flash-high', 'claude-sonnet-4-6'],
    modelInfos: {
      'gemini-3.8-flash-high': {
        displayName: 'Gemini 3.8 Flash (High)',
        maxTokens: 1048576,
        maxOutputTokens: 65536,
        supportsImages: true,
        supportsThinking: true
      },
      'claude-sonnet-4-6': {
        displayName: 'Claude Sonnet 4.6',
        maxTokens: 200000,
        maxOutputTokens: 64000,
        supportsImages: true,
        supportsThinking: true
      }
    }
  });

  const accB = makeStubEntry({
    id: 'acc-b',
    email: 'bob@example.com',
    providerType: 'cloudcode',
    models: ['gemini-3.8-flash-high'],
    modelInfos: {
      'gemini-3.8-flash-high': {
        displayName: 'Gemini 3.8 Flash (High)',
        maxTokens: 1048576,
        maxOutputTokens: 65536,
        supportsImages: true,
        supportsThinking: true
      }
    }
  });

  const gemAcc = makeStubEntry({
    id: 'gem-1',
    email: 'gem@example.com',
    providerType: 'gemini',
    models: ['gemini-4-hydrogen-low-g'],
    modelInfos: {
      'gemini-4-hydrogen-low-g': {
        name: '4 Hydrogen low',
        thinkingLevel: 1,
        thinking: 'low'
      }
    }
  });

  const quotaManager = makeStubQuota({
    'acc-a': {
      models: {
        'gemini-3.8-flash-high': {
          remainingFraction: 0.85,
          resetTime: '2026-11-24T18:00:00.000Z',
          available: true
        }
      },
      groups: [
        {
          id: 'claude-gpt',
          displayName: 'Claude & GPT',
          available: true,
          buckets: [
            { id: '3p-5h', window: '5h', remainingFraction: 0.6, resetTime: '2026-11-24T16:00:00.000Z', available: true },
            { id: '3p-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: '2026-11-28T00:00:00.000Z', available: true }
          ]
        }
      ]
    },
    'acc-b': {
      models: {},
      groups: [
        {
          id: 'gemini',
          displayName: 'Gemini Group',
          available: true,
          buckets: [
            { id: 'gemini-5h', window: '5h', remainingFraction: 0.75, resetTime: '2026-11-24T15:00:00.000Z', available: true },
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: '2026-11-29T00:00:00.000Z', available: true }
          ]
        }
      ]
    }
  });

  const geminiQuotaManager = makeStubQuota({
    'gem-1': {
      models: {},
      groups: [
        {
          id: 'gemini-gxu',
          displayName: 'Gemini GXU',
          available: true,
          buckets: [
            { id: 'gemini-gxu-5h', window: '5h', remainingFraction: 0.9, resetTime: '2026-11-24T17:00:00.000Z', available: true },
            { id: 'gemini-gxu-weekly', window: 'weekly', remainingFraction: 0.7, resetTime: '2026-11-30T00:00:00.000Z', available: true }
          ]
        }
      ]
    }
  });

  const accountPool = makeStubPool({ providerType: 'cloudcode', entries: [accA, accB], quotaManager });
  const geminiPool = makeStubPool({ providerType: 'gemini', entries: [gemAcc], quotaManager: geminiQuotaManager });

  usageStore.recordUpstream({
    accountId: 'acc-a',
    model: 'claude-sonnet-4-6',
    usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 10, total_tokens: 160 },
    success: true,
    count: true
  });

  let cacheInvalidations = 0;
  const ctx = {
    modelStore,
    accountPool,
    geminiPool,
    quotaManager,
    geminiQuotaManager,
    usageStore,
    envAliases: () => envAliases,
    defaultModel: 'gemini-3.8-flash-high',
    onCacheInvalidate: () => { cacheInvalidations += 1; }
  };

  if (customSetup) await customSetup({ ctx, accA, accB, gemAcc, quotaManager, geminiQuotaManager, modelStore, usageStore });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.replace(/\/$/, '') || '/';
    void Promise.resolve(handleDashboardModels(req, res, route, ctx, sendJson)).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: { type: 'internal_error', message: err.message } });
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  t.after(async () => {
    usageStore.stop();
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
          try { json = JSON.parse(text); } catch { /* raw text */ }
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

  return {
    ctx,
    accA,
    accB,
    gemAcc,
    accountPool,
    geminiPool,
    quotaManager,
    geminiQuotaManager,
    modelStore,
    usageStore,
    getCacheInvalidations: () => cacheInvalidations,
    request
  };
}

test('GET /dashboard/models/api/list 聚合跨池账号、单模型额度、模型组回退、别名、自定义模型与用量', async (t) => {
  const h = await createTestHarness(t, ({ modelStore }) => {
    modelStore.patchOverride('claude-sonnet-4-6', { aliases: ['sonnet'] }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);
    modelStore.createCustomModel({
      id: 'sonnet-writer',
      providerType: 'cloudcode',
      targetModel: 'claude-sonnet-4-6',
      displayName: 'Sonnet Writer'
    }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);
    modelStore.createCustomModel({
      id: 'gemini-3.9-exp-direct',
      providerType: 'cloudcode',
      targetModel: ''
    }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);
  });

  const res = await h.request('GET', '/dashboard/models/api/list');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const data = res.json;
  assert.equal(data.stale, false);
  assert.equal(data.accounts.length, 3);

  const accASummary = data.accounts.find((a) => a.id === 'acc-a');
  const gemSummary = data.accounts.find((a) => a.id === 'gem-1');
  assert.equal(accASummary.email, 'alice@example.com');
  assert.equal(accASummary.providerType, 'cloudcode');
  assert.ok(accASummary.modelCount >= 2);
  assert.equal(gemSummary.providerType, 'gemini');
  assert.equal(gemSummary.modelCount, 1);

  // 排序检查：MODEL_DISPLAY_PRIORITY 中的 gemini-3.8-flash-high 排在 claude-sonnet-4-6 前
  const ids = data.models.map((m) => m.id);
  assert.ok(ids.indexOf('gemini-3.8-flash-high') < ids.indexOf('claude-sonnet-4-6'));

  // 单模型额度 + 模型组额度回退（Gemini 组）
  const flash = data.models.find((m) => m.id === 'gemini-3.8-flash-high');
  assert.equal(flash.isCustom, false);
  assert.deepEqual(flash.envAliases, ['env-flash']);
  assert.equal(flash.accounts.length, 2);
  const flashAccA = flash.accounts.find((a) => a.accountId === 'acc-a');
  const flashAccB = flash.accounts.find((a) => a.accountId === 'acc-b');
  assert.equal(flashAccA.quota.remainingFraction, 0.85);
  assert.equal(flashAccA.quota.resetTime, '2026-11-24T18:00:00.000Z');
  // acc-b 无单模型条目，回退匹配 Gemini 组：最低 0.5 + 最近 resetTime 15:00
  assert.equal(flashAccB.quota.remainingFraction, 0.5);
  assert.equal(flashAccB.quota.resetTime, '2026-11-24T15:00:00.000Z');

  // 3P 组额度回退（claude 匹配 Claude & GPT 组：最低 0.4 + 最近 resetTime 16:00）+ usage 聚合
  const sonnet = data.models.find((m) => m.id === 'claude-sonnet-4-6');
  assert.deepEqual(sonnet.aliases, ['sonnet']);
  assert.deepEqual(sonnet.envAliases, ['env-sonnet']);
  assert.equal(sonnet.usage.upstreamCalls, 1);
  assert.equal(sonnet.usage.totalTokens, 160);
  assert.equal(sonnet.accounts.length, 1);
  assert.equal(sonnet.accounts[0].quota.remainingFraction, 0.4);
  assert.equal(sonnet.accounts[0].quota.resetTime, '2026-11-24T16:00:00.000Z');

  // 映射型自定义模型继承 targetModel 支持账号与上游元数据
  const writer = data.models.find((m) => m.id === 'sonnet-writer');
  assert.equal(writer.isCustom, true);
  assert.equal(writer.targetModel, 'claude-sonnet-4-6');
  assert.equal(writer.displayName, 'Sonnet Writer');
  assert.equal(writer.upstreamContextWindow, 200000);
  assert.deepEqual(writer.accounts.map((a) => a.accountId), ['acc-a']);

  // 直通自定义模型归入同源池候选账号
  const direct = data.models.find((m) => m.id === 'gemini-3.9-exp-direct');
  assert.equal(direct.isCustom, true);
  assert.equal(direct.targetModel, '');
  assert.deepEqual(direct.accounts.map((a) => a.accountId).sort(), ['acc-a', 'acc-b']);
  assert.ok(direct.accounts.every((a) => a.eligibleNow === true));

  // Gemini 池模型聚合
  const hydro = data.models.find((m) => m.id === 'gemini-4-hydrogen-low-g');
  assert.equal(hydro.providerType, 'gemini');
  assert.equal(hydro.displayName, '4 Hydrogen low');
  assert.equal(hydro.accounts[0].quota.remainingFraction, 0.7);
});

test('buildModelsView 映射型自定义模型在 targetModel 无已发现支持者时排除已完成目录探测的账号，仅保留未检账号，且不影响直通自定义模型', async (t) => {
  const h = await createTestHarness(t, ({ modelStore }) => {
    modelStore.createCustomModel({
      id: 'opus-mapped-unsupported',
      providerType: 'cloudcode',
      targetModel: 'claude-opus-4-6',
      displayName: 'Opus Mapped Unsupported'
    }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);
    modelStore.createCustomModel({
      id: 'direct-passthrough-all',
      providerType: 'cloudcode',
      targetModel: ''
    }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);
  });

  // 全池账号均已完成权威目录探测（supportedModels instanceof Set）且均不含 claude-opus-4-6
  let view = buildModelsView(h.ctx);
  let mapped = view.models.find((m) => m.id === 'opus-mapped-unsupported');
  let passthrough = view.models.find((m) => m.id === 'direct-passthrough-all');
  assert.equal(mapped.isCustom, true);
  assert.equal(mapped.targetModel, 'claude-opus-4-6');
  assert.deepEqual(mapped.accounts, []);
  assert.equal(passthrough.isCustom, true);
  assert.equal(passthrough.targetModel, '');
  assert.deepEqual(passthrough.accounts.map((a) => a.accountId).sort(), ['acc-a', 'acc-b']);
  assert.ok(passthrough.accounts.every((a) => a.eligibleNow === true));

  // 若池中新增尚未完成权威目录探测的账号（supportedModels = null），仅该未检账号可作为候选
  const uncheckedAcc = makeStubEntry({
    id: 'acc-unchecked',
    email: 'newbie@example.com',
    providerType: 'cloudcode',
    models: []
  });
  uncheckedAcc.supportedModels = null;
  uncheckedAcc.modelCatalogChecked = false;
  uncheckedAcc.provider.modelCatalog = () => null;
  h.accountPool.entries.set('acc-unchecked', uncheckedAcc);

  view = buildModelsView(h.ctx);
  mapped = view.models.find((m) => m.id === 'opus-mapped-unsupported');
  passthrough = view.models.find((m) => m.id === 'direct-passthrough-all');
  assert.deepEqual(mapped.accounts.map((a) => a.accountId), ['acc-unchecked']);
  assert.equal(mapped.accounts[0].eligibleNow, true);
  assert.deepEqual(passthrough.accounts.map((a) => a.accountId).sort(), ['acc-a', 'acc-b', 'acc-unchecked']);
});

test('PATCH /dashboard/models/api/item/:id 更新显示名、别名、全局启停并触发缓存失效回调', async (t) => {
  const h = await createTestHarness(t);

  const patchRes = await h.request('PATCH', '/dashboard/models/api/item/claude-sonnet-4-6', {
    displayName: 'Sonnet 4.6 Enterprise',
    contextWindow: 500000,
    aliases: ['sonnet-ent'],
    enabled: false,
    note: '停用维护中'
  });

  assert.equal(patchRes.status, 200);
  assert.equal(h.getCacheInvalidations(), 1);
  assert.equal(patchRes.json.model.id, 'claude-sonnet-4-6');
  assert.equal(patchRes.json.model.displayName, 'Sonnet 4.6 Enterprise');
  assert.equal(patchRes.json.model.upstreamDisplayName, 'Claude Sonnet 4.6');
  assert.equal(patchRes.json.model.contextWindow, 500000);
  assert.equal(patchRes.json.model.upstreamContextWindow, 200000);
  assert.deepEqual(patchRes.json.model.aliases, ['sonnet-ent']);
  assert.equal(patchRes.json.model.enabled, false);
  assert.equal(patchRes.json.model.note, '停用维护中');

  // 别名与已发现上游模型冲突返回 409
  const conflictRes = await h.request('PATCH', '/dashboard/models/api/item/claude-sonnet-4-6', {
    aliases: ['gemini-3.8-flash-high']
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.json.error.code, 'alias_conflict');
});

test('POST /dashboard/models/api/item/:id/account-enabled 同步更新 modelEnabledOnAccount 与 eligibleNow', async (t) => {
  const h = await createTestHarness(t);

  const disableRes = await h.request('POST', '/dashboard/models/api/item/gemini-3.8-flash-high/account-enabled', {
    accountId: 'acc-a',
    enabled: false
  });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.json.modelId, 'gemini-3.8-flash-high');
  assert.equal(disableRes.json.accountId, 'acc-a');
  assert.equal(disableRes.json.enabled, false);
  assert.deepEqual(disableRes.json.disabledAccounts, ['acc-a']);

  let view = buildModelsView(h.ctx);
  let flash = view.models.find((m) => m.id === 'gemini-3.8-flash-high');
  let onA = flash.accounts.find((a) => a.accountId === 'acc-a');
  let onB = flash.accounts.find((a) => a.accountId === 'acc-b');
  assert.equal(onA.modelEnabledOnAccount, false);
  assert.equal(onA.eligibleNow, false);
  assert.equal(onB.modelEnabledOnAccount, true);
  assert.equal(onB.eligibleNow, true);

  const enableRes = await h.request('POST', '/dashboard/models/api/item/gemini-3.8-flash-high/account-enabled', {
    accountId: 'acc-a',
    enabled: true
  });
  assert.equal(enableRes.status, 200);
  assert.deepEqual(enableRes.json.disabledAccounts, []);

  view = buildModelsView(h.ctx);
  flash = view.models.find((m) => m.id === 'gemini-3.8-flash-high');
  onA = flash.accounts.find((a) => a.accountId === 'acc-a');
  assert.equal(onA.modelEnabledOnAccount, true);
  assert.equal(onA.eligibleNow, true);
});

test('POST /dashboard/models/api/custom 与 DELETE /dashboard/models/api/custom/:id 增删及状态码校验', async (t) => {
  const h = await createTestHarness(t);

  const createRes = await h.request('POST', '/dashboard/models/api/custom', {
    id: 'flash-creative',
    providerType: 'cloudcode',
    targetModel: 'gemini-3.8-flash-high',
    displayName: 'Flash Creative',
    defaultTemperature: 0.85,
    aliases: ['fc']
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.json.model.id, 'flash-creative');
  assert.equal(createRes.json.model.isCustom, true);
  assert.equal(createRes.json.model.defaultTemperature, 0.85);
  assert.deepEqual(createRes.json.model.aliases, ['fc']);
  assert.equal(h.getCacheInvalidations(), 1);

  // 删除非自定义（内置发现）模型返回 400 not_custom_model
  const badDel = await h.request('DELETE', '/dashboard/models/api/custom/gemini-3.8-flash-high');
  assert.equal(badDel.status, 400);
  assert.equal(badDel.json.error.code, 'not_custom_model');

  // 删除自定义模型返回 200
  const okDel = await h.request('DELETE', '/dashboard/models/api/custom/flash-creative');
  assert.equal(okDel.status, 200);
  assert.deepEqual(okDel.json, { deleted: true, id: 'flash-creative' });
  assert.equal(h.getCacheInvalidations(), 2);
});

test('POST /dashboard/models/api/discover 支持全池与单账号刷新', async (t) => {
  const h = await createTestHarness(t);

  const allRes = await h.request('POST', '/dashboard/models/api/discover', {});
  assert.equal(allRes.status, 200);
  assert.equal(allRes.json.totalModels, 3);
  assert.equal(allRes.json.accountsRefreshed, 3);
  assert.ok(h.accountPool.listModelsCalls.length >= 1);

  const oneRes = await h.request('POST', '/dashboard/models/api/discover', { accountId: 'acc-b' });
  assert.equal(oneRes.status, 200);
  assert.equal(oneRes.json.accountsRefreshed, 1);

  const missingRes = await h.request('POST', '/dashboard/models/api/discover', { accountId: 'no-such-acc' });
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.json.error.code, 'account_not_found');
});

test('POST /dashboard/models/api/test 自动池调度（bindRouting: false）且允许测试已停用模型（bypassedDisable: true）', async (t) => {
  const h = await createTestHarness(t, ({ modelStore }) => {
    modelStore.patchOverride('claude-sonnet-4-6', {
      enabled: false,
      defaultTemperature: 0.4
    }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);
  });

  const res = await h.request('POST', '/dashboard/models/api/test', {
    model: 'claude-sonnet-4-6'
  });

  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.bypassedDisable, true);
  assert.equal(res.json.model, 'claude-sonnet-4-6');
  assert.equal(res.json.upstreamModel, 'claude-sonnet-4-6');
  assert.equal(res.json.accountId, 'acc-a');
  assert.equal(res.json.accountEmail, 'alice@example.com');
  assert.equal(res.json.text, 'OK');
  assert.equal(typeof res.json.latencyMs, 'number');
  assert.equal(res.json.usage.inputTokens, 16);
  assert.equal(res.json.usage.outputTokens, 3);
  assert.equal(res.json.usage.totalTokens, 19);

  assert.equal(h.accountPool.poolSendCalls.length, 1);
  const call = h.accountPool.poolSendCalls[0];
  assert.equal(call.options.bindRouting, false);
  assert.equal(call.options.reuseConversation, false);
  assert.equal(call.options.effectiveModel, 'claude-sonnet-4-6');
  assert.equal(call.normalized.generationConfig.temperature, 0.4);
  assert.equal(call.normalized.messages[0].text, '请仅回复 OK，不要附加任何解释。');
});

test('POST /dashboard/models/api/test 指定 accountId 精准直连 provider.send、跨池 400、缺失账号 404 与上游错误 200 诊断', async (t) => {
  let failMode = false;
  const h = await createTestHarness(t, ({ accB }) => {
    accB.provider.send = async (normalized, model, options) => {
      accB.sendCalls.push({ normalized, model, options });
      if (failMode) {
        const err = new Error('Resource has been exhausted');
        err.code = 'direct_upstream_error';
        err.status = 429;
        throw err;
      }
      return {
        text: 'PONG-FROM-B',
        thinking: 'checked',
        usage: { input_tokens: 12, output_tokens: 4, thinking_tokens: 2, total_tokens: 18 }
      };
    };
  });

  // 1) 指定 acc-b 精准直连 entry.provider.send，不走 pool.send
  const okRes = await h.request('POST', '/dashboard/models/api/test', {
    model: 'gemini-3.8-flash-high',
    accountId: 'acc-b',
    prompt: '回复 PONG',
    temperature: 0.2,
    maxTokens: 512
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.ok, true);
  assert.equal(okRes.json.bypassedDisable, false);
  assert.equal(okRes.json.accountId, 'acc-b');
  assert.equal(okRes.json.accountEmail, 'bob@example.com');
  assert.equal(okRes.json.text, 'PONG-FROM-B');
  assert.equal(okRes.json.thinking, 'checked');
  assert.equal(h.accountPool.poolSendCalls.length, 0);
  assert.equal(h.accB.sendCalls.length, 1);
  assert.equal(h.accA.sendCalls.length, 0);
  assert.equal(h.accB.sendCalls[0].normalized.generationConfig.temperature, 0.2);
  assert.equal(h.accB.sendCalls[0].normalized.generationConfig.maxOutputTokens, 512);

  // 验证 usageStore 记录了指定账号测试消耗
  const summary = h.usageStore.summary({ live: true, detailed: true });
  assert.equal(summary.byAccountModel['acc-b']['gemini-3.8-flash-high'].upstreamCalls, 1);
  assert.equal(summary.byAccountModel['acc-b']['gemini-3.8-flash-high'].totalTokens, 18);

  // 2) 跨池 provider_mismatch 返回 400
  const mismatchRes = await h.request('POST', '/dashboard/models/api/test', {
    model: 'gemini-3.8-flash-high',
    accountId: 'gem-1'
  });
  assert.equal(mismatchRes.status, 400);
  assert.equal(mismatchRes.json.error.code, 'provider_mismatch');

  // 3) 不存在账号返回 404
  const notFoundRes = await h.request('POST', '/dashboard/models/api/test', {
    model: 'gemini-3.8-flash-high',
    accountId: 'acc-missing'
  });
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.json.error.code, 'account_not_found');

  // 4) 缺失 model 返回 400
  const emptyModelRes = await h.request('POST', '/dashboard/models/api/test', { prompt: 'hi' });
  assert.equal(emptyModelRes.status, 400);

  // 5) 上游抛错时返回 HTTP 200 + { ok: false, error: { code, status, message } }
  failMode = true;
  const upstreamErrRes = await h.request('POST', '/dashboard/models/api/test', {
    model: 'gemini-3.8-flash-high',
    accountId: 'acc-b'
  });
  assert.equal(upstreamErrRes.status, 200);
  assert.equal(upstreamErrRes.json.ok, false);
  assert.equal(upstreamErrRes.json.accountId, 'acc-b');
  assert.equal(upstreamErrRes.json.accountEmail, 'bob@example.com');
  assert.deepEqual(upstreamErrRes.json.error, {
    code: 'direct_upstream_error',
    status: 429,
    message: 'Resource has been exhausted'
  });
});

test('executeModelTest 可直接编程调用且未支持方法/超大请求体返回 405/413', async (t) => {
  const h = await createTestHarness(t);

  const direct = await executeModelTest({
    body: { model: 'env-flash', accountId: 'auto' },
    ...h.ctx
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.model, 'gemini-3.8-flash-high');

  const methodRes = await h.request('DELETE', '/dashboard/models/api/list');
  assert.equal(methodRes.status, 405);

  const badJsonRes = await h.request('POST', '/dashboard/models/api/test', '{bad-json');
  assert.equal(badJsonRes.status, 400);
  assert.equal(badJsonRes.json.error.code, 'invalid_json');

  const arrayBodyRes = await h.request('POST', '/dashboard/models/api/test', '[]');
  assert.equal(arrayBodyRes.status, 400);
  assert.equal(arrayBodyRes.json.error.code, 'invalid_request_body');

  const forceListRes = await h.request('GET', '/dashboard/models/api/list?force=1');
  assert.equal(forceListRes.status, 200);
  assert.ok(h.accountPool.listModelsCalls.length >= 1);

  const hugeRes = await h.request('POST', '/dashboard/models/api/test', 'x'.repeat(70 * 1024));
  assert.equal(hugeRes.status, 413);
});

test('GET /dashboard/models 返回完整页面且内嵌脚本通过 node --check', async (t) => {
  const html = modelsPageHtml();
  for (const marker of [
    'id="viewSwitch"',
    'id="modelsTable"',
    'id="accountModelsView"',
    'id="editModelDialog"',
    'id="testModelDialog"',
    'id="addCustomModel"',
    'id="discoverBtn"',
    'id="searchInput"',
    'id="sourceFilter"',
    'id="stateFilter"',
    'href="/dashboard"'
  ]) {
    assert.ok(html.includes(marker), `missing marker: ${marker}`);
  }
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'HTML must not contain inline event attributes');

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  const tmp = path.join(os.tmpdir(), `dashboard-models-script-${process.pid}.js`);
  fs.writeFileSync(tmp, scripts[0]);
  try {
    execFileSync(process.execPath, ['--check', tmp]);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  const h = await createTestHarness(t);
  const res = await h.request('GET', '/dashboard/models');
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /^text\/html/i);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(String(res.headers.get('content-security-policy')).includes("default-src 'self'"));
  assert.equal(res.text, html);

  const methodNotAllowed = await h.request('POST', '/dashboard/models', {});
  assert.equal(methodNotAllowed.status, 405);
});

test('dashboard-models.html 内嵌脚本支持默认按模型汇总、?account= 自动切账号视角及动态文本 XSS 转义', async (t) => {
  const html = modelsPageHtml();
  const [markup, rest] = html.split('<script>');
  const scriptCode = rest.split('</script>')[0];
  const allIds = [...new Set([...markup.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))];

  const h = await createTestHarness(t, ({ modelStore }) => {
    modelStore.patchOverride('claude-sonnet-4-6', {
      displayName: '<img src=x onerror=alert(1)>',
      note: '<script>evil()</script>'
    }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);
  });

  function mountPage(search = '') {
    const nodes = new Map();
    const makeEl = (id = '') => {
      const classes = new Set();
      const el = {
        id,
        value: id === 'sourceFilter' || id === 'stateFilter' ? 'all' : '',
        checked: true,
        disabled: false,
        hidden: id === 'accountModelsView',
        open: false,
        textContent: '',
        innerHTML: '',
        placeholder: '',
        dataset: {},
        options: [],
        listeners: {},
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
          contains: (c) => classes.has(c)
        },
        setAttribute(k, v) { this[k] = String(v); },
        removeAttribute(k) { delete this[k]; },
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
        querySelectorAll(sel) {
          if (id === 'viewSwitch' && sel === 'button[data-view]') return viewButtons;
          return [];
        },
        showModal() { this.open = true; },
        close() { this.open = false; },
        focus() {},
        click() { (this.listeners.click || []).forEach((fn) => fn({ target: this, preventDefault() {} })); },
        remove() {}
      };
      return el;
    };

    const btnModels = makeEl();
    btnModels.dataset = { view: 'models' };
    btnModels.classList.add('active');
    const btnAccounts = makeEl();
    btnAccounts.dataset = { view: 'accounts' };
    const viewButtons = [btnModels, btnAccounts];

    for (const id of allIds) nodes.set(id, makeEl(id));

    const downloads = [];
    const context = {
      URL,
      URLSearchParams,
      Intl,
      Blob: class Blob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; } },
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      window: null,
      document: {
        getElementById: (id) => nodes.get(id) || null,
        createElement: (tag) => {
          const el = makeEl(tag);
          if (tag === 'a') {
            el.click = () => downloads.push({ download: el.download, href: el.href });
          }
          return el;
        },
        body: { append() {} }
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
    context.URL.createObjectURL = (blob) => {
      downloads.lastBlobText = blob.parts.join('');
      return 'blob:mock';
    };
    context.URL.revokeObjectURL = () => {};
    context.window = {
      location: { search, href: `http://127.0.0.1/dashboard/models${search}`, pathname: '/dashboard/models', hash: '' },
      history: { replaceState() {} },
      confirm: () => true
    };

    vm.runInNewContext(scriptCode, context);
    return { nodes, viewButtons, downloads };
  }

  // 1) 默认访问渲染「按模型汇总」，且动态文本严格 HTML 转义
  const m1 = mountPage('');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(m1.nodes.get('modelsTable').hidden, false);
  assert.equal(m1.nodes.get('accountModelsView').hidden, true);
  const listHtml = m1.nodes.get('modelsListBody').innerHTML;
  assert.ok(listHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(listHtml.includes('&lt;script&gt;evil()&lt;/script&gt;'));
  assert.equal(listHtml.includes('<img src=x'), false);
  assert.ok(listHtml.includes('data-action="toggle-model"'));
  assert.ok(listHtml.includes('data-action="quick-test"'));
  assert.ok(listHtml.includes('data-action="open-test"'));
  assert.ok(listHtml.includes('data-action="open-edit"'));

  // 验证 Codex / Claude 目录 JSON 导出
  m1.nodes.get('exportCodexBtn').click();
  assert.equal(m1.downloads.at(-1).download, 'codex-models.json');
  const codexJson = JSON.parse(m1.downloads.lastBlobText);
  assert.equal(codexJson.object, 'list');
  assert.ok(Array.isArray(codexJson.data) && codexJson.data.length >= 3);

  m1.nodes.get('exportClaudeBtn').click();
  assert.equal(m1.downloads.at(-1).download, 'claude-models.json');
  const claudeJson = JSON.parse(m1.downloads.lastBlobText);
  assert.equal(claudeJson.modelPicker.replaceBuiltInOptions, true);
  assert.ok(claudeJson.modelPicker.options.some((o) => o.model === 'claude-sonnet-4-6'));

  // 2) URL ?account=acc-b 自动切到「按账号查看」并选中 acc-b
  const m2 = mountPage('?account=acc-b');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(m2.nodes.get('modelsTable').hidden, true);
  assert.equal(m2.nodes.get('accountModelsView').hidden, false);
  assert.ok(m2.viewButtons[1].classList.contains('active'));
  assert.match(m2.nodes.get('selectedAccountTitle').textContent, /bob@example\.com/);
  assert.ok(m2.nodes.get('selectedAccountModelsBody').innerHTML.includes('data-action="toggle-account-model"'));
});


