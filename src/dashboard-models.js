'use strict';
// src/dashboard-models.js — 模型管理页面、跨池「模型 × 账号」视图聚合与模型测试执行器。
// 本文件经 /app/local-src 覆盖层注入每个 release。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ModelConfigError } = require('./model-store');

let resolveModelConfiguration = null;
try {
  ({ resolveModelConfiguration } = require('./antigravity-model-config'));
} catch { /* standalone unit fallback */ }

let FALLBACK_GEMINI_IDS = new Set();
try {
  const { VERIFIED_MODELS, VERIFIED_THINKING_LEVELS } = require('./gemini-model-catalog');
  FALLBACK_GEMINI_IDS = new Set(VERIFIED_MODELS.flatMap((m) => [
    `${m.name}-g`,
    ...Object.keys(VERIFIED_THINKING_LEVELS).map((lvl) => `${m.name}-${lvl}-g`)
  ]));
} catch { /* standalone unit fallback */ }

let CAPTURED_IMAGE_MODEL = 'gemini-3.1-flash-image';
try {
  ({ CAPTURED_IMAGE_MODEL } = require('./image-model-config'));
} catch { /* standalone unit fallback */ }

const MODELS_HTML_FILE = path.join(__dirname, 'dashboard-models.html');
const BODY_LIMIT_BYTES = 64 * 1024;
const TEST_TIMEOUT_MS = 45_000;
const DISCOVER_TIMEOUT_MS = 45_000;
const DEFAULT_TEST_PROMPT = '请仅回复 OK，不要附加任何解释。';
const MAX_TEST_PROMPT_CHARS = 8000;
const DASHBOARD_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:";
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

const MODEL_DISPLAY_PRIORITY = [
  'gemini-3.8-flash-high',
  'gemini-3.7-flash-high',
  'claude-opus-4-6-thinking',
  'claude-sonnet-4-6',
  'gemini-3.1-pro-high',
  'gemini-3.1-flash-image',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-tiered',
  'gemini-3.7-flash-medium',
  'gemini-3.7-flash-low',
  'gemini-3.7-flash',
  'gemini-3.7-flash-tiered',
  'gemini-3.5-flash-extra-low',
  'gemini-3.1-pro-low',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-agent',
  'gemini-3-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-thinking',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-pro-agent'
];
const MODEL_DISPLAY_RANK = new Map(MODEL_DISPLAY_PRIORITY.map((id, idx) => [id, idx]));

function compareModelIds(left, right) {
  const leftRank = MODEL_DISPLAY_RANK.get(left);
  const rightRank = MODEL_DISPLAY_RANK.get(right);
  if (leftRank !== undefined || rightRank !== undefined) {
    if (leftRank === undefined) return 1;
    if (rightRank === undefined) return -1;
    return leftRank - rightRank;
  }
  const leftKey = left.toLowerCase();
  const rightKey = right.toLowerCase();
  if (leftKey < rightKey) return -1;
  if (leftKey > rightKey) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function modelsPageHtml() {
  return fs.readFileSync(MODELS_HTML_FILE, 'utf8');
}

function defaultSendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    ...headers
  });
  res.end(data);
}

function normalizeEnvAliases(envAliases) {
  const raw = typeof envAliases === 'function' ? envAliases() : envAliases;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [alias, target] of Object.entries(raw)) {
    const k = String(alias || '').trim();
    const v = typeof target === 'string' ? target.trim() : '';
    if (k && v) out[k] = v;
  }
  return out;
}

function zeroUsage() {
  return {
    upstreamCalls: 0,
    successfulUpstreamCalls: 0,
    failedUpstreamCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cachedTokens: 0,
    totalTokens: 0
  };
}

function addUsage(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const key of Object.keys(target)) {
    target[key] += Math.max(0, Number(source[key]) || 0);
  }
  return target;
}

function normalizeTestUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cachedTokens: 0,
      totalTokens: 0
    };
  }
  const inputTokens = Math.max(0, Number(raw.inputTokens ?? raw.input_tokens ?? 0) || 0);
  const outputTokens = Math.max(0, Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0);
  const thinkingTokens = Math.max(0, Number(raw.thinkingTokens ?? raw.thinking_tokens ?? 0) || 0);
  const cachedTokens = Math.max(0, Number(raw.cachedTokens ?? raw.cache_read_tokens ?? 0) || 0);
  const totalTokens = Math.max(
    0,
    Number(raw.totalTokens ?? raw.total_tokens ?? 0) || (inputTokens + outputTokens + thinkingTokens)
  );
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedTokens,
    totalTokens
  };
}

function hasMimePrefix(mimeTypes, prefix) {
  if (!mimeTypes || typeof mimeTypes !== 'object' || Array.isArray(mimeTypes)) return false;
  const target = `${prefix.toLowerCase()}/`;
  return Object.entries(mimeTypes).some(([type, ok]) => ok === true && String(type).toLowerCase().startsWith(target));
}

function extractEntryModels(entry) {
  if (!entry) return [];
  let source = null;
  if (entry.supportedModels instanceof Set) {
    source = [...entry.supportedModels];
  } else if (Array.isArray(entry.supportedModels)) {
    source = entry.supportedModels;
  } else if (typeof entry.provider?.modelCatalog === 'function') {
    const cat = entry.provider.modelCatalog();
    if (Array.isArray(cat)) source = cat;
  }
  if (!source) return [];
  return [...new Set(source.map((m) => String(m || '').replace(/^models\//, '').trim()).filter(Boolean))];
}

function collectDiscoveredModelIds({ accountPool, geminiPool } = {}) {
  const ids = new Set();
  for (const pool of [accountPool, geminiPool]) {
    if (!pool || !(pool.entries instanceof Map)) continue;
    for (const entry of pool.entries.values()) {
      for (const id of extractEntryModels(entry)) ids.add(id);
    }
  }
  return [...ids];
}

function resolveAccountModelQuota(quota, accountId, upstreamId) {
  if (!quota || typeof quota.peek !== 'function') return null;
  const snapWithModel = quota.peek(accountId, upstreamId);
  const snapAccount = snapWithModel || quota.peek(accountId);
  if (!snapAccount || typeof snapAccount !== 'object') return null;

  const directEntry = snapAccount.models && typeof snapAccount.models === 'object'
    ? snapAccount.models[upstreamId]
    : null;
  if (directEntry && typeof directEntry === 'object' && Number.isFinite(Number(directEntry.remainingFraction))) {
    const rem = Math.max(0, Math.min(1, Number(directEntry.remainingFraction)));
    return {
      source: 'model',
      remainingFraction: rem,
      resetTime: String(directEntry.resetTime || ''),
      available: typeof directEntry.available === 'boolean' ? directEntry.available : rem > 0
    };
  }
  if (!snapAccount.models && typeof snapAccount.remainingFraction === 'number' && Number.isFinite(snapAccount.remainingFraction)) {
    const rem = Math.max(0, Math.min(1, snapAccount.remainingFraction));
    return {
      source: 'model',
      remainingFraction: rem,
      resetTime: String(snapAccount.resetTime || ''),
      available: typeof snapAccount.available === 'boolean' ? snapAccount.available : rem > 0
    };
  }

  const groups = Array.isArray(snapAccount.groups) ? snapAccount.groups : [];
  if (!groups.length) return null;

  const idLower = String(upstreamId || '').toLowerCase();
  let matchedGroup = null;
  if (idLower.includes('gemini')) {
    matchedGroup = groups.find((g) => /gemini/i.test(`${g?.id || ''} ${g?.displayName || ''} ${g?.description || ''}`));
  } else if (/claude|gpt/i.test(idLower)) {
    matchedGroup = groups.find((g) => /claude|gpt|\b3p\b|third[-_ ]?party/i.test(`${g?.id || ''} ${g?.displayName || ''} ${g?.description || ''}`));
  }
  if (!matchedGroup) return null;

  const buckets = Array.isArray(matchedGroup.buckets) ? matchedGroup.buckets : [];
  const fractions = [];
  let nearestResetMs = Infinity;
  let nearestResetTime = '';

  for (const bucket of buckets) {
    const rawRem = bucket?.remainingFraction;
    if (rawRem != null && typeof rawRem !== 'boolean' && String(rawRem).trim() !== '' && Number.isFinite(Number(rawRem))) {
      fractions.push(Math.max(0, Math.min(1, Number(rawRem))));
    }
    const resetStr = String(bucket?.resetTime || '').trim();
    if (resetStr) {
      const parsed = Date.parse(resetStr);
      if (Number.isFinite(parsed) && parsed < nearestResetMs) {
        nearestResetMs = parsed;
        nearestResetTime = resetStr;
      }
    }
  }

  const minFraction = fractions.length ? Math.min(...fractions) : null;
  const available = typeof matchedGroup.available === 'boolean'
    ? matchedGroup.available
    : (minFraction != null ? minFraction > 0 : null);

  return {
    source: 'group',
    groupId: String(matchedGroup.id || ''),
    groupName: String(matchedGroup.displayName || matchedGroup.id || ''),
    remainingFraction: minFraction,
    resetTime: nearestResetTime,
    available
  };
}

function deriveUpstreamMeta(upstreamId, providerType, info, imageGenSet, webSearchSet) {
  const upstreamDisplayName = String(info?.displayName || info?.name || upstreamId || '');
  const rawContext = Number(info?.contextWindow ?? info?.maxTokens ?? 0);
  const upstreamContextWindow = rawContext > 0
    ? rawContext
    : (providerType === 'cloudcode'
      ? (/^gemini-3\.[78]-flash(?:[.-]|$)/i.test(upstreamId) ? 1048576 : 200000)
      : null);

  const resolvedCfg = providerType === 'cloudcode' && typeof resolveModelConfiguration === 'function'
    ? resolveModelConfiguration(upstreamId, info)
    : null;
  const rawMaxOut = Number(info?.maxOutputTokens ?? resolvedCfg?.profile?.maxOutputTokens ?? 0);
  const upstreamMaxOutputTokens = rawMaxOut > 0 ? rawMaxOut : null;

  const images = typeof info?.supportsImages === 'boolean'
    ? info.supportsImages
    : hasMimePrefix(info?.supportedMimeTypes, 'image');
  const video = typeof info?.supportsVideo === 'boolean'
    ? info.supportsVideo
    : hasMimePrefix(info?.supportedMimeTypes, 'video');
  const audio = typeof info?.supportsAudio === 'boolean'
    ? info.supportsAudio
    : hasMimePrefix(info?.supportedMimeTypes, 'audio');
  const thinking = providerType === 'gemini'
    ? Boolean(info?.thinkingLevel || info?.thinking)
    : Boolean(info?.supportsThinking || resolvedCfg?.thinkingConfig);
  const imageGeneration = imageGenSet.has(upstreamId);
  const webSearch = webSearchSet.has(upstreamId);

  return {
    upstreamDisplayName,
    upstreamContextWindow,
    upstreamMaxOutputTokens,
    capabilities: {
      images,
      video,
      audio,
      thinking,
      imageGeneration,
      webSearch
    }
  };
}

function buildModelsView({
  modelStore,
  accountPool,
  geminiPool,
  quotaManager,
  geminiQuotaManager,
  usageStore,
  envAliases,
  defaultModel = ''
} = {}) {
  const envAliasesObj = normalizeEnvAliases(envAliases);
  const envAliasesByModel = new Map();
  for (const [alias, target] of Object.entries(envAliasesObj)) {
    const list = envAliasesByModel.get(target) || [];
    list.push(alias);
    envAliasesByModel.set(target, list);
  }

  const poolDefs = [
    { pool: accountPool, quota: quotaManager, providerType: 'cloudcode' },
    { pool: geminiPool, quota: geminiQuotaManager, providerType: 'gemini' }
  ].filter((item) => item.pool && item.pool.entries instanceof Map);

  const accountRecords = [];
  const accountRecordById = new Map();
  const discoveredModelsMap = new Map();
  const imageGenSet = new Set();
  const webSearchSet = new Set();
  let stale = false;

  for (const { pool, quota, providerType } of poolDefs) {
    const now = typeof pool.now === 'function' ? pool.now() : Date.now();
    const statusList = typeof pool.status === 'function' ? pool.status() : [];
    const statusById = new Map(statusList.map((s) => [String(s.id), s]));

    if (pool.modelCatalogsReady === false && pool.entries.size > 0) {
      stale = true;
    }

    for (const entry of pool.entries.values()) {
      const accountId = String(entry.account?.id || '');
      if (!accountId) continue;
      const st = statusById.get(accountId);
      const accountEnabled = entry.account?.enabled !== false;
      const isHealthy = typeof pool.isAccountHealthy === 'function'
        ? pool.isAccountHealthy(entry)
        : (entry.healthState || 'available') === 'available';
      const accountState = st?.state || (
        !accountEnabled
          ? 'disabled'
          : !isHealthy
            ? (entry.healthState || 'unavailable')
            : (Number(entry.cooldownUntil) > now
              ? 'cooldown'
              : (quota?.protection?.(accountId)?.protected ? 'quota_protected' : 'available'))
      );
      const catalogChecked = Boolean(
        entry.modelCatalogChecked
        || (entry.supportedModels instanceof Set)
        || Array.isArray(entry.supportedModels)
        || (typeof entry.provider?.modelCatalog === 'function' && Array.isArray(entry.provider.modelCatalog()))
      );
      if (accountEnabled && isHealthy && !catalogChecked) {
        stale = true;
      }

      const entryModelIds = extractEntryModels(entry);
      if (accountEnabled && isHealthy) {
        const imgCat = typeof entry.provider?.imageModelCatalog === 'function' ? entry.provider.imageModelCatalog() : null;
        if (Array.isArray(imgCat)) {
          for (const m of imgCat) imageGenSet.add(String(m || '').trim());
        } else if (entryModelIds.includes(CAPTURED_IMAGE_MODEL)) {
          imageGenSet.add(CAPTURED_IMAGE_MODEL);
        }
        const wsCat = typeof entry.provider?.webSearchModelCatalog === 'function' ? entry.provider.webSearchModelCatalog() : null;
        if (Array.isArray(wsCat)) {
          for (const m of wsCat) webSearchSet.add(String(m || '').trim());
        }
      }

      const snap = quota?.peek?.(accountId) || null;
      const quotaGroups = Array.isArray(snap?.groups) ? structuredClone(snap.groups) : [];

      const accRec = {
        id: accountId,
        email: String(entry.account?.email || st?.email || ''),
        providerType,
        state: accountState,
        enabled: accountEnabled,
        weight: Number.isFinite(entry.account?.weight) ? entry.account.weight : (st?.weight ?? 1),
        discoveredModelCount: entryModelIds.length,
        modelCount: 0,
        quotaGroups,
        catalogChecked,
        _entry: entry,
        _pool: pool,
        _quota: quota,
        _now: now,
        _isHealthy: isHealthy
      };
      accountRecords.push(accRec);
      accountRecordById.set(accountId, accRec);

      for (const modelId of entryModelIds) {
        let mRec = discoveredModelsMap.get(modelId);
        if (!mRec) {
          mRec = {
            id: modelId,
            providerType,
            info: null,
            supporterIds: new Set()
          };
          discoveredModelsMap.set(modelId, mRec);
        }
        mRec.supporterIds.add(accountId);
        if (!mRec.info && typeof entry.provider?.modelInfo === 'function') {
          const info = entry.provider.modelInfo(modelId);
          if (info) mRec.info = info;
        }
      }
    }
  }

  const activeAccountIds = new Set(accountRecords.map((a) => a.id));
  const usageSummary = usageStore && typeof usageStore.summary === 'function'
    ? usageStore.summary({ live: true, detailed: true })
    : null;

  function computeModelUsage(modelId) {
    const totals = zeroUsage();
    if (!usageSummary) return totals;
    const byAccModel = usageSummary.byAccountModel || {};
    let foundInAccModel = false;
    for (const accId of activeAccountIds) {
      const mStats = byAccModel[accId]?.[modelId];
      if (mStats) {
        addUsage(totals, mStats);
        foundInAccModel = true;
      }
    }
    if (!foundInAccModel && usageSummary.byModel?.[modelId]) {
      addUsage(totals, usageSummary.byModel[modelId]);
    }
    return totals;
  }

  function buildAccountDetail(accRec, modelId, upstreamId, modelEnabled, { isPassthroughCustom = false } = {}) {
    const { _entry: entry, _quota: quota, _now: now, _isHealthy: isHealthy } = accRec;
    const accountCooldownMs = Number(entry.cooldownUntil) || 0;
    const modelCooldownMs = entry.modelCooldowns instanceof Map
      ? (Number(entry.modelCooldowns.get(upstreamId)) || Number(entry.modelCooldowns.get(modelId)) || 0)
      : 0;
    const activeCooldownMs = Math.max(
      accountCooldownMs > now ? accountCooldownMs : 0,
      modelCooldownMs > now ? modelCooldownMs : 0
    );
    const cooldownUntil = activeCooldownMs > now ? new Date(activeCooldownMs).toISOString() : '';
    const modelEnabledOnAccount = modelStore
      ? modelStore.isAllowedOnAccount(accRec.id, modelId, upstreamId)
      : true;
    const quotaProtected = Boolean(quota?.isQuotaProtected?.(accRec.id, upstreamId));
    const catalogSupports = isPassthroughCustom
      || !(entry.supportedModels instanceof Set)
      || entry.supportedModels.has(upstreamId)
      || entry.supportedModels.has(`models/${upstreamId}`);
    const eligibleNow = Boolean(
      modelEnabled
      && accRec.enabled
      && isHealthy
      && modelEnabledOnAccount
      && catalogSupports
      && activeCooldownMs <= now
      && !quotaProtected
    );

    return {
      accountId: accRec.id,
      email: accRec.email,
      providerType: accRec.providerType,
      accountEnabled: accRec.enabled,
      accountState: accRec.state,
      modelEnabledOnAccount,
      eligibleNow,
      cooldownUntil,
      quota: resolveAccountModelQuota(quota, accRec.id, upstreamId)
    };
  }

  const customList = modelStore ? modelStore.listCustomModels() : [];
  const customById = new Map(customList.map((c) => [c.id, c]));
  const allModelIds = new Set([
    ...discoveredModelsMap.keys(),
    ...customById.keys()
  ]);

  const sortedModelIds = [...allModelIds].sort(compareModelIds);
  const models = [];

  for (const modelId of sortedModelIds) {
    const custom = customById.get(modelId) || null;
    const isCustom = Boolean(custom);
    const targetModel = custom?.targetModel || '';
    const upstreamId = targetModel || modelId;

    const discoveredSelf = discoveredModelsMap.get(modelId) || null;
    const discoveredTarget = targetModel ? (discoveredModelsMap.get(targetModel) || null) : discoveredSelf;
    const providerType = custom?.providerType
      || discoveredSelf?.providerType
      || discoveredTarget?.providerType
      || (FALLBACK_GEMINI_IDS.has(upstreamId) || upstreamId.endsWith('-g') ? 'gemini' : 'cloudcode');

    const upstreamInfo = discoveredTarget?.info || discoveredSelf?.info || null;
    const meta = deriveUpstreamMeta(upstreamId, providerType, upstreamInfo, imageGenSet, webSearchSet);

    const ownOverride = modelStore ? modelStore.getOverride(modelId) : null;
    const effOverride = modelStore
      ? modelStore.getEffectiveOverride(modelId, upstreamId)
      : {
          enabled: true,
          displayName: '',
          contextWindow: null,
          maxOutputTokens: null,
          defaultTemperature: null,
          defaultMaxTokens: null,
          aliases: [],
          note: '',
          disabledAccounts: []
        };

    const ownEnabled = ownOverride ? ownOverride.enabled !== false : true;
    const targetDisabled = Boolean(isCustom && targetModel && modelStore && !modelStore.isEnabled(targetModel));
    const enabled = modelStore ? modelStore.isEnabled(modelId) : true;

    const isPassthroughCustom = Boolean(isCustom && !targetModel);
    let candidateAccountIds = [];
    if (isCustom) {
      if (targetModel) {
        const samePoolSupporters = discoveredTarget?.supporterIds?.size
          ? [...discoveredTarget.supporterIds].filter((id) => accountRecordById.get(id)?.providerType === providerType)
          : [];
        if (samePoolSupporters.length) {
          candidateAccountIds = samePoolSupporters;
        } else {
          candidateAccountIds = accountRecords
            .filter((a) => a.providerType === providerType && !(a._entry?.supportedModels instanceof Set))
            .map((a) => a.id);
        }
      } else if (discoveredSelf?.supporterIds?.size) {
        candidateAccountIds = [...discoveredSelf.supporterIds];
      } else {
        candidateAccountIds = accountRecords
          .filter((a) => a.providerType === providerType)
          .map((a) => a.id);
      }
    } else if (discoveredSelf?.supporterIds?.size) {
      candidateAccountIds = [...discoveredSelf.supporterIds];
    }

    const modelAccounts = candidateAccountIds
      .map((accId) => accountRecordById.get(accId))
      .filter(Boolean)
      .map((accRec) => buildAccountDetail(accRec, modelId, upstreamId, enabled, { isPassthroughCustom }));

    const upstreamDisplayName = (!isCustom || targetModel || discoveredSelf)
      ? meta.upstreamDisplayName
      : modelId;

    models.push({
      id: modelId,
      displayName: ownOverride?.displayName || upstreamDisplayName || modelId,
      upstreamDisplayName,
      providerType,
      isCustom,
      targetModel,
      targetDisabled,
      capabilities: meta.capabilities,
      contextWindow: effOverride.contextWindow ?? meta.upstreamContextWindow,
      upstreamContextWindow: meta.upstreamContextWindow,
      maxOutputTokens: effOverride.maxOutputTokens ?? meta.upstreamMaxOutputTokens,
      upstreamMaxOutputTokens: meta.upstreamMaxOutputTokens,
      defaultTemperature: effOverride.defaultTemperature,
      defaultMaxTokens: effOverride.defaultMaxTokens,
      enabled,
      ownEnabled,
      aliases: ownOverride?.aliases ? [...ownOverride.aliases] : [],
      envAliases: [...(envAliasesByModel.get(modelId) || [])],
      note: ownOverride?.note || '',
      disabledAccounts: effOverride.disabledAccounts,
      usage: computeModelUsage(modelId),
      accounts: modelAccounts
    });
  }

  // 统计各账号在最终模型视图中的支持模型数量
  const modelCountByAcc = new Map();
  for (const m of models) {
    for (const acc of m.accounts) {
      modelCountByAcc.set(acc.accountId, (modelCountByAcc.get(acc.accountId) || 0) + 1);
    }
  }

  const accounts = accountRecords.map((rec) => ({
    id: rec.id,
    email: rec.email,
    providerType: rec.providerType,
    state: rec.state,
    enabled: rec.enabled,
    weight: rec.weight,
    modelCount: modelCountByAcc.get(rec.id) ?? rec.discoveredModelCount,
    discoveredModelCount: rec.discoveredModelCount,
    quotaGroups: rec.quotaGroups,
    catalogChecked: rec.catalogChecked
  }));

  return {
    generatedAt: new Date().toISOString(),
    stale,
    defaultModel: String(defaultModel || ''),
    envAliases: envAliasesObj,
    accounts,
    models
  };
}

function buildFallbackModelItem(modelId, ctx) {
  const { modelStore } = ctx || {};
  const resolved = modelStore ? modelStore.resolveModelId(modelId) : { effectiveModel: modelId, upstreamModel: modelId };
  const upstreamId = resolved.upstreamModel || modelId;
  const ov = modelStore ? modelStore.getOverride(modelId) : null;
  const eff = modelStore ? modelStore.getEffectiveOverride(modelId, upstreamId) : null;
  const providerType = modelStore?.providerFor?.(modelId)
    || (FALLBACK_GEMINI_IDS.has(upstreamId) || upstreamId.endsWith('-g') ? 'gemini' : 'cloudcode');
  const meta = deriveUpstreamMeta(upstreamId, providerType, null, new Set(), new Set());
  return {
    id: modelId,
    displayName: ov?.displayName || meta.upstreamDisplayName || modelId,
    upstreamDisplayName: meta.upstreamDisplayName || modelId,
    providerType,
    isCustom: Boolean(resolved.custom),
    targetModel: resolved.custom?.targetModel || '',
    targetDisabled: false,
    capabilities: meta.capabilities,
    contextWindow: eff?.contextWindow ?? meta.upstreamContextWindow,
    upstreamContextWindow: meta.upstreamContextWindow,
    maxOutputTokens: eff?.maxOutputTokens ?? meta.upstreamMaxOutputTokens,
    upstreamMaxOutputTokens: meta.upstreamMaxOutputTokens,
    defaultTemperature: eff?.defaultTemperature ?? null,
    defaultMaxTokens: eff?.defaultMaxTokens ?? null,
    enabled: modelStore ? modelStore.isEnabled(modelId) : true,
    ownEnabled: ov ? ov.enabled !== false : true,
    aliases: ov?.aliases ? [...ov.aliases] : [],
    envAliases: [],
    note: ov?.note || '',
    disabledAccounts: eff?.disabledAccounts || [],
    usage: zeroUsage(),
    accounts: []
  };
}

function resolveProviderType({ effectiveModel, upstreamModel, modelStore, upstreams, geminiPool }) {
  const customProvider = modelStore?.providerFor?.(effectiveModel);
  if (customProvider) return customProvider;
  if (upstreams && typeof upstreams.providerFor === 'function') {
    return upstreams.providerFor(upstreamModel || effectiveModel);
  }
  const target = String(upstreamModel || effectiveModel || '');
  if (FALLBACK_GEMINI_IDS.has(target)) return 'gemini';
  if (geminiPool && geminiPool.entries instanceof Map) {
    for (const entry of geminiPool.entries.values()) {
      if (extractEntryModels(entry).includes(target)) return 'gemini';
    }
  }
  if (target.endsWith('-g')) {
    throw new ModelConfigError('未注册的 Google Gemini API 模型。', 'unknown_gemini_model', 404);
  }
  return 'cloudcode';
}

async function executeModelTest({
  body,
  modelStore,
  upstreams,
  accountPool,
  geminiPool,
  usageStore,
  callLogStore
} = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ModelConfigError('测试请求体必须是 JSON 对象。', 'invalid_model_config', 400);
  }
  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw new ModelConfigError('model 必须是非空字符串。', 'invalid_model_config', 400);
  }

  let promptText = DEFAULT_TEST_PROMPT;
  if (body.prompt !== undefined && body.prompt !== null) {
    if (typeof body.prompt !== 'string') {
      throw new ModelConfigError('prompt 必须是字符串。', 'invalid_model_config', 400);
    }
    if (body.prompt.length > MAX_TEST_PROMPT_CHARS) {
      throw new ModelConfigError(`prompt 长度不能超过 ${MAX_TEST_PROMPT_CHARS} 个字符。`, 'invalid_model_config', 400);
    }
    if (body.prompt.trim()) promptText = body.prompt;
  }

  const hasTemp = body.temperature !== undefined && body.temperature !== null && body.temperature !== '';
  let explicitTemp;
  if (hasTemp) {
    explicitTemp = Number(body.temperature);
    if (!Number.isFinite(explicitTemp) || explicitTemp < 0 || explicitTemp > 2) {
      throw new ModelConfigError('temperature 必须为 [0, 2] 范围内的有限数值。', 'invalid_model_config', 400);
    }
  }

  const hasMaxTokens = body.maxTokens !== undefined && body.maxTokens !== null && body.maxTokens !== '';
  let explicitMaxTokens;
  if (hasMaxTokens) {
    explicitMaxTokens = Number(body.maxTokens);
    if (!Number.isInteger(explicitMaxTokens) || explicitMaxTokens < 1 || explicitMaxTokens > 1000000) {
      throw new ModelConfigError('maxTokens 必须为 [1, 1000000] 范围内的整数。', 'invalid_model_config', 400);
    }
  }

  const requestedModel = body.model.trim();
  const resolved = modelStore
    ? modelStore.resolveModelId(requestedModel)
    : { effectiveModel: requestedModel, upstreamModel: requestedModel };
  const effectiveModel = resolved.effectiveModel || requestedModel;
  const upstreamModel = resolved.upstreamModel || effectiveModel;
  const providerType = resolveProviderType({ effectiveModel, upstreamModel, modelStore, upstreams, geminiPool });

  const requestedAccountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
  const isSpecificAccount = Boolean(requestedAccountId && requestedAccountId !== 'auto');

  let targetEntry = null;
  if (isSpecificAccount) {
    const cloudEntry = accountPool?.entries instanceof Map ? accountPool.entries.get(requestedAccountId) : null;
    const gemEntry = geminiPool?.entries instanceof Map ? geminiPool.entries.get(requestedAccountId) : null;
    const foundEntry = cloudEntry || gemEntry;
    const foundType = cloudEntry ? 'cloudcode' : (gemEntry ? 'gemini' : '');
    if (!foundEntry) {
      throw new ModelConfigError(`账号 ${requestedAccountId} 不存在或已被删除。`, 'account_not_found', 404);
    }
    if (foundType !== providerType) {
      throw new ModelConfigError(
        `账号 ${requestedAccountId} 属于 ${foundType}，与模型所需的 ${providerType} 不匹配。`,
        'provider_mismatch',
        400
      );
    }
    targetEntry = foundEntry;
  }

  const globallyDisabled = modelStore ? !modelStore.isEnabled(effectiveModel) : false;
  const accountDisabled = isSpecificAccount && modelStore
    ? !modelStore.isAllowedOnAccount(requestedAccountId, effectiveModel, upstreamModel)
    : false;
  const bypassedDisable = Boolean(globallyDisabled || accountDisabled);

  const effOverride = modelStore ? modelStore.getEffectiveOverride(effectiveModel, upstreamModel) : null;
  const baseNormalized = {
    model: effectiveModel,
    stream: false,
    system: '',
    instructions: '',
    instructionMessages: [],
    tools: [],
    toolChoice: 'auto',
    includeThinking: true,
    messages: [{ role: 'user', text: promptText, parts: [{ type: 'text', text: promptText }] }],
    generationConfig: {
      ...(hasTemp ? { temperature: explicitTemp } : {}),
      ...(hasMaxTokens ? { maxOutputTokens: explicitMaxTokens } : {})
    }
  };

  const prepared = modelStore
    ? modelStore.prepareTurn(baseNormalized, effectiveModel, { bypassDisable: true })
    : { normalized: baseNormalized, effectiveModel, upstreamModel };

  if (prepared.normalized.generationConfig.maxOutputTokens == null) {
    prepared.normalized.generationConfig.maxOutputTokens = Math.min(effOverride?.maxOutputTokens || 2048, 2048);
  }

  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const sessionId = `dashboard-test-${crypto.randomUUID()}`;
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  let accountId = isSpecificAccount ? targetEntry.account.id : '';
  let accountEmail = isSpecificAccount ? String(targetEntry.account.email || '') : '';

  const runTestExecution = async () => {
    callLogStore?.setModels?.({
      requestedModel,
      effectiveModel,
      upstreamModel,
      providerType,
      stream: false
    });
    callLogStore?.recordRequest?.(prepared.normalized);

    try {
      let result;
      if (isSpecificAccount) {
        let responseSeen = false;
        const attemptStartedAt = Date.now();
        try {
          result = await targetEntry.provider.send(prepared.normalized, upstreamModel, {
            signal,
            sessionId,
            requestId,
            reuseConversation: false,
            onUpstreamAttempt: (event) => {
              if (event?.phase === 'response') {
                responseSeen = true;
                usageStore?.recordUpstream?.({
                  accountId,
                  model: upstreamModel,
                  success: Boolean(event.success),
                  count: event.count !== false
                });
              }
            }
          });
          callLogStore?.markFirstByte?.();
          callLogStore?.recordAttempt?.({
            attempt: 1,
            accountId,
            accountEmail,
            providerType,
            model: upstreamModel,
            durationMs: Math.max(0, Date.now() - attemptStartedAt),
            ok: true,
            status: 200
          });
          if (!responseSeen) {
            usageStore?.recordUpstream?.({
              accountId,
              model: upstreamModel,
              usage: result?.usage,
              success: true,
              count: true
            });
          } else {
            usageStore?.recordUpstream?.({
              accountId,
              model: upstreamModel,
              usage: result?.usage,
              success: true,
              count: false
            });
          }
        } catch (err) {
          callLogStore?.recordAttempt?.({
            attempt: 1,
            accountId,
            accountEmail,
            providerType,
            model: upstreamModel,
            durationMs: Math.max(0, Date.now() - attemptStartedAt),
            ok: false,
            status: Number(err?.status) || 502,
            category: err?.category || '',
            errorCode: err?.code || 'direct_upstream_error',
            errorMessage: err?.message || String(err),
            errorDetails: err?.details || ''
          });
          if (!responseSeen) {
            usageStore?.recordUpstream?.({
              accountId,
              model: upstreamModel,
              success: false,
              count: true
            });
          }
          throw err;
        }
      } else {
        const pool = providerType === 'gemini' ? geminiPool : accountPool;
        if (!pool || typeof pool.send !== 'function') {
          const err = new Error(`没有可用的 ${providerType} 账号池。`);
          err.code = 'account_pool_unavailable';
          err.status = 503;
          throw err;
        }
        let picked = null;
        try {
          result = await pool.send(prepared.normalized, upstreamModel, {
            signal,
            bindRouting: false,
            effectiveModel,
            sessionId,
            requestId,
            reuseConversation: false,
            onAccountSelected: (info) => { picked = info; }
          });
        } catch (err) {
          if (!accountId && picked?.accountId) {
            accountId = String(picked.accountId);
            const selectedEntry = pool.entries instanceof Map ? pool.entries.get(accountId) : null;
            accountEmail = String(picked.email || selectedEntry?.account?.email || '');
          }
          if (callLogStore && (callLogStore.currentContext?.()?.attempts?.length || 0) === 0 && accountId) {
            callLogStore.recordAttempt?.({
              attempt: 1,
              accountId,
              accountEmail,
              providerType,
              model: upstreamModel,
              durationMs: Math.max(0, Date.now() - startedAt),
              ok: false,
              status: Number(err?.status) || 502,
              category: err?.category || '',
              errorCode: err?.code || 'test_failed',
              errorMessage: err?.message || String(err),
              errorDetails: err?.details || ''
            });
          }
          throw err;
        }
        accountId = String(result?.accountId || picked?.accountId || '');
        const selectedEntry = accountId && pool.entries instanceof Map ? pool.entries.get(accountId) : null;
        accountEmail = String(picked?.email || selectedEntry?.account?.email || '');
      }

      callLogStore?.markFirstByte?.();
      callLogStore?.finishSuccess?.({
        status: 200,
        accountId,
        accountEmail,
        providerType,
        usage: result?.usage,
        result
      });

      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: true,
        latencyMs,
        bypassedDisable,
        model: effectiveModel,
        upstreamModel,
        accountId,
        accountEmail,
        text: String(result?.text || ''),
        thinking: String(result?.thinking || ''),
        usage: normalizeTestUsage(result?.usage)
      };
    } catch (err) {
      callLogStore?.finishError?.(err, {
        status: Number(err?.status) || 502,
        accountId,
        accountEmail,
        providerType
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: false,
        latencyMs,
        bypassedDisable,
        model: effectiveModel,
        upstreamModel,
        accountId,
        accountEmail,
        error: {
          code: String(err?.code || 'test_failed'),
          status: Number(err?.status) || 502,
          message: String(err?.message || err || '模型测试失败')
        }
      };
    }
  };

  if (callLogStore && typeof callLogStore.runWithContext === 'function') {
    return callLogStore.runWithContext({
      source: 'dashboard-test',
      route: '/dashboard/models/api/test',
      protocol: 'dashboard-test',
      stream: false,
      requestedModel: body.model.trim()
    }, runTestExecution);
  }
  return runTestExecution();
}

async function readJsonBody(req, { allowEmpty = false } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > BODY_LIMIT_BYTES) {
      throw new ModelConfigError('请求体过大（上限 64KB）。', 'request_too_large', 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {};
    throw new ModelConfigError('请求体不能为空。', 'invalid_request_body', 400);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ModelConfigError('请求体不是有效 JSON。', 'invalid_json', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ModelConfigError('请求体必须是 JSON 对象。', 'invalid_request_body', 400);
  }
  return parsed;
}

async function discoverModelsAndQuotas(ctx, { accountId = '', force = true } = {}) {
  const { accountPool, geminiPool, quotaManager, geminiQuotaManager } = ctx || {};
  const signal = AbortSignal.timeout(DISCOVER_TIMEOUT_MS);
  const poolDefs = [
    { pool: accountPool, quota: quotaManager },
    { pool: geminiPool, quota: geminiQuotaManager }
  ].filter((p) => p.pool && p.pool.entries instanceof Map);

  if (accountId) {
    const found = poolDefs.find(({ pool }) => pool.entries.has(accountId));
    if (!found) {
      throw new ModelConfigError(`账号 ${accountId} 不存在或已被删除。`, 'account_not_found', 404);
    }
    const entry = found.pool.entries.get(accountId);
    if (typeof found.pool.discoverEntryModels === 'function') {
      await found.pool.discoverEntryModels(entry, signal, { force }).catch(() => []);
    } else if (typeof entry.provider?.listModels === 'function') {
      await entry.provider.listModels(signal, { force }).catch(() => []);
    }
    await found.quota?.refreshAccount?.(accountId, { force: true, summaryOnly: false }).catch(() => null);
    return 1;
  }

  let refreshedCount = 0;
  await Promise.allSettled(poolDefs.map(async ({ pool, quota }) => {
    const usableEntries = [...pool.entries.values()].filter((entry) => (
      entry.account?.enabled !== false
      && (typeof pool.isAccountHealthy === 'function' ? pool.isAccountHealthy(entry) : (entry.healthState || 'available') === 'available')
    ));
    if (!usableEntries.length) return;
    refreshedCount += usableEntries.length;
    if (typeof pool.listModels === 'function') {
      await pool.listModels(signal, { force }).catch(() => []);
    } else {
      await Promise.allSettled(usableEntries.map((entry) => entry.provider?.listModels?.(signal, { force })));
    }
    if (quota && typeof quota.refreshAccount === 'function') {
      await Promise.allSettled(usableEntries.map((entry) => (
        quota.refreshAccount(entry.account.id, { force: true, summaryOnly: false })
      )));
    } else if (quota && typeof quota.refresh === 'function') {
      await quota.refresh().catch(() => null);
    }
  }));
  return refreshedCount;
}

async function handleDashboardModels(req, res, route, ctx = {}, sendJson = defaultSendJson) {
  const requestUrl = new URL(req.url || route || '/', 'http://localhost');
  const pathname = (route || requestUrl.pathname).replace(/\/$/, '') || '/';
  const method = String(req.method || 'GET').toUpperCase();

  try {
    if (pathname === '/dashboard/models') {
      if (method !== 'GET') {
        throw new ModelConfigError('模型管理页面仅支持 GET。', 'method_not_allowed', 405);
      }
      const html = modelsPageHtml();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'Content-Security-Policy': DASHBOARD_CSP
      });
      res.end(html);
      return true;
    }

    if (pathname === '/dashboard/models/api/list') {
      if (method !== 'GET') {
        throw new ModelConfigError('模型列表接口仅支持 GET。', 'method_not_allowed', 405);
      }
      const force = ['1', 'true'].includes(String(requestUrl.searchParams.get('force') || '').toLowerCase());
      if (force) {
        await discoverModelsAndQuotas(ctx, { force: true });
        ctx.onCacheInvalidate?.();
      } else {
        const signal = AbortSignal.timeout(DISCOVER_TIMEOUT_MS);
        await Promise.allSettled(
          [ctx.accountPool, ctx.geminiPool]
            .filter((p) => p && typeof p.ensureModelCatalogs === 'function' && !p.modelCatalogsReady)
            .map((p) => p.ensureModelCatalogs(signal))
        );
      }
      sendJson(res, 200, buildModelsView(ctx), NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/models/api/discover') {
      if (method !== 'POST') {
        throw new ModelConfigError('目录重发现接口仅支持 POST。', 'method_not_allowed', 405);
      }
      const body = await readJsonBody(req, { allowEmpty: true });
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
      const accountsRefreshed = await discoverModelsAndQuotas(ctx, { accountId, force: true });
      ctx.onCacheInvalidate?.();
      const view = buildModelsView(ctx);
      sendJson(res, 200, {
        discoveredAt: new Date().toISOString(),
        totalModels: view.models.length,
        accountsRefreshed
      }, NO_STORE_HEADERS);
      return true;
    }

    const accountEnabledMatch = pathname.match(/^\/dashboard\/models\/api\/item\/([^/]+)\/account-enabled$/);
    if (accountEnabledMatch) {
      if (method !== 'POST') {
        throw new ModelConfigError('单账号模型启停接口仅支持 POST。', 'method_not_allowed', 405);
      }
      const modelId = decodeURIComponent(accountEnabledMatch[1]);
      const body = await readJsonBody(req);
      const result = ctx.modelStore.setAccountEnabled(modelId, body.accountId, body.enabled);
      ctx.onCacheInvalidate?.();
      sendJson(res, 200, result, NO_STORE_HEADERS);
      return true;
    }

    const itemMatch = pathname.match(/^\/dashboard\/models\/api\/item\/([^/]+)$/);
    if (itemMatch) {
      if (method !== 'PATCH') {
        throw new ModelConfigError('模型覆盖编辑接口仅支持 PATCH。', 'method_not_allowed', 405);
      }
      const modelId = decodeURIComponent(itemMatch[1]);
      const body = await readJsonBody(req);
      const knownModels = collectDiscoveredModelIds(ctx);
      ctx.modelStore.patchOverride(modelId, body, knownModels);
      ctx.onCacheInvalidate?.();
      const view = buildModelsView(ctx);
      const model = view.models.find((m) => m.id === modelId) || buildFallbackModelItem(modelId, ctx);
      sendJson(res, 200, { model }, NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/models/api/custom') {
      if (method !== 'POST') {
        throw new ModelConfigError('自定义模型创建接口仅支持 POST。', 'method_not_allowed', 405);
      }
      const body = await readJsonBody(req);
      const knownModels = collectDiscoveredModelIds(ctx);
      const created = ctx.modelStore.createCustomModel(body, knownModels);
      ctx.onCacheInvalidate?.();
      const view = buildModelsView(ctx);
      const model = view.models.find((m) => m.id === created.id) || buildFallbackModelItem(created.id, ctx);
      sendJson(res, 201, { model }, NO_STORE_HEADERS);
      return true;
    }

    const customDeleteMatch = pathname.match(/^\/dashboard\/models\/api\/custom\/([^/]+)$/);
    if (customDeleteMatch) {
      if (method !== 'DELETE') {
        throw new ModelConfigError('自定义模型删除接口仅支持 DELETE。', 'method_not_allowed', 405);
      }
      const modelId = decodeURIComponent(customDeleteMatch[1]);
      const result = ctx.modelStore.deleteCustomModel(modelId);
      ctx.onCacheInvalidate?.();
      sendJson(res, 200, result, NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/models/api/test') {
      if (method !== 'POST') {
        throw new ModelConfigError('模型测试接口仅支持 POST。', 'method_not_allowed', 405);
      }
      const body = await readJsonBody(req);
      const result = await executeModelTest({ body, ...ctx, callLogStore: ctx.callLogStore });
      sendJson(res, 200, result, NO_STORE_HEADERS);
      return true;
    }

    throw new ModelConfigError(`模型管理接口不存在或方法不受支持: ${pathname}`, 'method_not_allowed', 405);
  } catch (error) {
    const rawStatus = Number(error?.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    const code = String(error?.code || (status === 405 ? 'method_not_allowed' : 'models_api_error'));
    sendJson(res, status, {
      error: {
        type: code,
        code,
        message: String(error?.message || '模型管理请求处理失败。')
      }
    }, NO_STORE_HEADERS);
    return true;
  }
}

module.exports = {
  handleDashboardModels,
  buildModelsView,
  executeModelTest,
  modelsPageHtml
};
