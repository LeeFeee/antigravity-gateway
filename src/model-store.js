'use strict';
// src/model-store.js — 模型配置持久化、两层别名/自定义模型解析、启停与生成参数覆盖。
// 本文件经 /app/local-src 覆盖层注入每个 release；数据落盘于 <configDir>/models-config.json。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

let BaseError = Error;
try {
  const { GatewayError } = require('./protocol');
  if (typeof GatewayError === 'function') BaseError = GatewayError;
} catch { /* fallback to Error in isolated unit environments */ }

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VALID_PROVIDER_TYPES = new Set(['cloudcode', 'gemini']);
const OVERRIDE_KEYS = [
  'enabled',
  'displayName',
  'contextWindow',
  'maxOutputTokens',
  'defaultTemperature',
  'defaultMaxTokens',
  'aliases',
  'note',
  'disabledAccounts'
];

class ModelConfigError extends BaseError {
  constructor(message, code = 'invalid_model_config', status = 400) {
    super(message, { code, status });
    this.name = 'ModelConfigError';
    this.code = code;
    this.status = status;
  }
}

function defaultOverride() {
  return {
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
}

function cloneOverride(entry) {
  return {
    enabled: entry.enabled !== false,
    displayName: entry.displayName || '',
    contextWindow: entry.contextWindow ?? null,
    maxOutputTokens: entry.maxOutputTokens ?? null,
    defaultTemperature: entry.defaultTemperature ?? null,
    defaultMaxTokens: entry.defaultMaxTokens ?? null,
    aliases: [...(entry.aliases || [])],
    note: entry.note || '',
    disabledAccounts: [...(entry.disabledAccounts || [])]
  };
}

function validateModelId(value, label = 'modelId') {
  if (typeof value !== 'string') {
    throw new ModelConfigError(`${label} 必须是非空字符串。`, 'invalid_model_config', 400);
  }
  const trimmed = value.trim();
  if (!MODEL_ID_RE.test(trimmed)) {
    throw new ModelConfigError(`${label} 格式不合法（仅允许字母、数字及 ._:-，长度 1-128）。`, 'invalid_model_config', 400);
  }
  return trimmed;
}

function validateNullableInt(value, min, max, label) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ModelConfigError(`${label} 必须为 null 或 [${min}, ${max}] 范围内的整数。`, 'invalid_model_config', 400);
  }
  return value;
}

function validateNullableFloat(value, min, max, label) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ModelConfigError(`${label} 必须为 null 或 [${min}, ${max}] 范围内的有限数值。`, 'invalid_model_config', 400);
  }
  return value;
}

function validateBoundedString(value, maxLen, label) {
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw new ModelConfigError(`${label} 必须是字符串。`, 'invalid_model_config', 400);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new ModelConfigError(`${label} 长度不能超过 ${maxLen} 个字符。`, 'invalid_model_config', 400);
  }
  return trimmed;
}

function sanitizeLoadedOverride(modelId, raw) {
  const base = defaultOverride();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  base.enabled = raw.enabled !== false;
  if (typeof raw.displayName === 'string') base.displayName = raw.displayName.trim().slice(0, 100);
  if (typeof raw.contextWindow === 'number' && Number.isInteger(raw.contextWindow)
    && raw.contextWindow >= 1024 && raw.contextWindow <= 10000000) {
    base.contextWindow = raw.contextWindow;
  }
  if (typeof raw.maxOutputTokens === 'number' && Number.isInteger(raw.maxOutputTokens)
    && raw.maxOutputTokens >= 1 && raw.maxOutputTokens <= 1000000) {
    base.maxOutputTokens = raw.maxOutputTokens;
  }
  if (typeof raw.defaultTemperature === 'number' && Number.isFinite(raw.defaultTemperature)
    && raw.defaultTemperature >= 0 && raw.defaultTemperature <= 2) {
    base.defaultTemperature = raw.defaultTemperature;
  }
  if (typeof raw.defaultMaxTokens === 'number' && Number.isInteger(raw.defaultMaxTokens)
    && raw.defaultMaxTokens >= 1 && raw.defaultMaxTokens <= 1000000) {
    base.defaultMaxTokens = raw.defaultMaxTokens;
  }
  if (Array.isArray(raw.aliases)) {
    const seen = new Set();
    for (const item of raw.aliases) {
      if (typeof item !== 'string') continue;
      const alias = item.trim();
      if (!alias || alias === modelId || !MODEL_ID_RE.test(alias) || seen.has(alias)) continue;
      seen.add(alias);
      if (seen.size >= 32) break;
    }
    base.aliases = [...seen];
  }
  if (typeof raw.note === 'string') base.note = raw.note.trim().slice(0, 200);
  if (Array.isArray(raw.disabledAccounts)) {
    base.disabledAccounts = [...new Set(
      raw.disabledAccounts
        .filter(item => typeof item === 'string')
        .map(item => item.trim())
        .filter(Boolean)
    )];
  }
  return base;
}

function sanitizeLoadedState(raw) {
  const state = { version: 1, updatedAt: '', overrides: {}, customModels: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
  if (typeof raw.updatedAt === 'string') state.updatedAt = raw.updatedAt;
  if (raw.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)) {
    for (const [key, value] of Object.entries(raw.overrides)) {
      const id = key.trim();
      if (!MODEL_ID_RE.test(id)) continue;
      state.overrides[id] = sanitizeLoadedOverride(id, value);
    }
  }
  if (raw.customModels && typeof raw.customModels === 'object' && !Array.isArray(raw.customModels)) {
    for (const [key, value] of Object.entries(raw.customModels)) {
      const id = key.trim();
      if (!MODEL_ID_RE.test(id) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      if (!VALID_PROVIDER_TYPES.has(value.providerType)) continue;
      const targetModel = typeof value.targetModel === 'string' && MODEL_ID_RE.test(value.targetModel.trim())
        && value.targetModel.trim() !== id ? value.targetModel.trim() : '';
      if (targetModel.endsWith('-g') && value.providerType !== 'gemini') continue;
      state.customModels[id] = {
        id,
        targetModel,
        providerType: value.providerType,
        createdAt: typeof value.createdAt === 'string' ? value.createdAt : ''
      };
    }
  }
  return state;
}

class ModelStore {
  constructor({ configDir, envAliases = () => ({}), fsImpl = fs, now = () => Date.now() } = {}) {
    if (!configDir) throw new Error('ModelStore requires configDir');
    this.configDir = configDir;
    this.file = path.join(configDir, 'models-config.json');
    this.fs = fsImpl;
    this.now = now;
    this.envAliasesFn = typeof envAliases === 'function'
      ? envAliases
      : () => (envAliases && typeof envAliases === 'object' ? envAliases : {});
    this.aliasMap = new Map();
    this.state = this.load();
    this.rebuildAliasIndex();
  }

  load() {
    try {
      const raw = JSON.parse(this.fs.readFileSync(this.file, 'utf8'));
      return sanitizeLoadedState(raw);
    } catch {
      return sanitizeLoadedState(null);
    }
  }

  rebuildAliasIndex() {
    this.aliasMap = new Map();
    for (const [modelId, ov] of Object.entries(this.state.overrides)) {
      for (const alias of ov.aliases || []) {
        if (!this.aliasMap.has(alias)) this.aliasMap.set(alias, modelId);
      }
    }
  }

  save() {
    this.fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    this.state.version = 1;
    this.state.updatedAt = new Date(this.now()).toISOString();
    const temporary = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      this.fs.writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
      if (process.platform !== 'win32') this.fs.chmodSync?.(temporary, 0o600);
      this.fs.renameSync(temporary, this.file);
    } catch (err) {
      try { this.fs.rmSync?.(temporary, { force: true }); } catch { /* ignore cleanup error */ }
      throw err;
    }
  }

  snapshot() {
    return structuredClone(this.state);
  }

  getOverride(modelId) {
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    if (!id || !Object.hasOwn(this.state.overrides, id)) return null;
    return cloneOverride(this.state.overrides[id]);
  }

  getEffectiveOverride(effectiveModel, upstreamModel = effectiveModel) {
    const effId = typeof effectiveModel === 'string' ? effectiveModel.trim() : '';
    const upId = typeof upstreamModel === 'string' ? upstreamModel.trim() : effId;
    const primary = effId && Object.hasOwn(this.state.overrides, effId) ? this.state.overrides[effId] : null;
    const fallback = upId && upId !== effId && Object.hasOwn(this.state.overrides, upId)
      ? this.state.overrides[upId] : null;
    return {
      enabled: (primary ? primary.enabled !== false : true) && (fallback ? fallback.enabled !== false : true),
      displayName: primary?.displayName || fallback?.displayName || '',
      contextWindow: primary?.contextWindow ?? fallback?.contextWindow ?? null,
      maxOutputTokens: primary?.maxOutputTokens ?? fallback?.maxOutputTokens ?? null,
      defaultTemperature: primary?.defaultTemperature ?? fallback?.defaultTemperature ?? null,
      defaultMaxTokens: primary?.defaultMaxTokens ?? fallback?.defaultMaxTokens ?? null,
      aliases: [...(primary?.aliases || [])],
      note: primary?.note || '',
      disabledAccounts: [...new Set([
        ...(primary?.disabledAccounts || []),
        ...(fallback?.disabledAccounts || [])
      ])]
    };
  }

  buildValidatedOverride(id, patch, knownModels = [], extraCustomIds = []) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ModelConfigError('模型覆盖配置必须是对象。', 'invalid_model_config', 400);
    }
    const next = Object.hasOwn(this.state.overrides, id)
      ? cloneOverride(this.state.overrides[id])
      : defaultOverride();

    if (Object.hasOwn(patch, 'enabled') && patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        throw new ModelConfigError('enabled 必须是布尔值。', 'invalid_model_config', 400);
      }
      next.enabled = patch.enabled;
    }
    if (Object.hasOwn(patch, 'displayName') && patch.displayName !== undefined) {
      next.displayName = validateBoundedString(patch.displayName, 100, 'displayName');
    }
    if (Object.hasOwn(patch, 'contextWindow') && patch.contextWindow !== undefined) {
      next.contextWindow = validateNullableInt(patch.contextWindow, 1024, 10000000, 'contextWindow');
    }
    if (Object.hasOwn(patch, 'maxOutputTokens') && patch.maxOutputTokens !== undefined) {
      next.maxOutputTokens = validateNullableInt(patch.maxOutputTokens, 1, 1000000, 'maxOutputTokens');
    }
    if (Object.hasOwn(patch, 'defaultTemperature') && patch.defaultTemperature !== undefined) {
      next.defaultTemperature = validateNullableFloat(patch.defaultTemperature, 0, 2, 'defaultTemperature');
    }
    if (Object.hasOwn(patch, 'defaultMaxTokens') && patch.defaultMaxTokens !== undefined) {
      next.defaultMaxTokens = validateNullableInt(patch.defaultMaxTokens, 1, 1000000, 'defaultMaxTokens');
    }
    if (Object.hasOwn(patch, 'note') && patch.note !== undefined) {
      next.note = validateBoundedString(patch.note, 200, 'note');
    }
    if (Object.hasOwn(patch, 'disabledAccounts') && patch.disabledAccounts !== undefined) {
      if (!Array.isArray(patch.disabledAccounts) || patch.disabledAccounts.some(item => typeof item !== 'string')) {
        throw new ModelConfigError('disabledAccounts 必须是字符串数组。', 'invalid_model_config', 400);
      }
      next.disabledAccounts = [...new Set(patch.disabledAccounts.map(item => item.trim()).filter(Boolean))];
    }
    if (Object.hasOwn(patch, 'aliases') && patch.aliases !== undefined) {
      if (!Array.isArray(patch.aliases) || patch.aliases.some(item => typeof item !== 'string')) {
        throw new ModelConfigError('aliases 必须是字符串数组。', 'invalid_model_config', 400);
      }
      const normalizedAliases = [];
      const seen = new Set();
      for (const rawAlias of patch.aliases) {
        const alias = rawAlias.trim();
        if (!alias || alias === id) continue; // 空串过滤、自指静默剔除
        if (!MODEL_ID_RE.test(alias)) {
          throw new ModelConfigError(`别名 ${alias} 格式不合法。`, 'invalid_model_config', 400);
        }
        if (!seen.has(alias)) {
          seen.add(alias);
          normalizedAliases.push(alias);
        }
      }
      if (normalizedAliases.length > 32) {
        throw new ModelConfigError('单个模型最多配置 32 个别名。', 'invalid_model_config', 400);
      }
      if (normalizedAliases.length > 0 && this.aliasMap.has(id) && this.aliasMap.get(id) !== id) {
        throw new ModelConfigError(`模型 ID ${id} 已被作为别名使用，不能再挂载下级别名。`, 'alias_conflict', 409);
      }

      const otherModelIds = new Set();
      for (const m of Array.isArray(knownModels) ? knownModels : []) {
        const trimmed = String(m || '').trim();
        if (trimmed && trimmed !== id) otherModelIds.add(trimmed);
      }
      for (const m of Object.keys(this.state.customModels)) {
        if (m !== id) otherModelIds.add(m);
      }
      for (const m of extraCustomIds) {
        if (m && m !== id) otherModelIds.add(m);
      }

      const otherAliases = new Map();
      for (const [otherId, ov] of Object.entries(this.state.overrides)) {
        if (otherId === id) continue;
        for (const a of ov.aliases || []) otherAliases.set(a, otherId);
      }

      for (const alias of normalizedAliases) {
        if (otherModelIds.has(alias)) {
          throw new ModelConfigError(`别名 ${alias} 与已有模型 ID 冲突。`, 'alias_conflict', 409);
        }
        if (otherAliases.has(alias)) {
          throw new ModelConfigError(`别名 ${alias} 已被模型 ${otherAliases.get(alias)} 占用。`, 'alias_conflict', 409);
        }
      }
      next.aliases = normalizedAliases;
    }

    return next;
  }

  patchOverride(modelId, patch, knownModels = []) {
    const id = validateModelId(modelId, 'modelId');
    const next = this.buildValidatedOverride(id, patch, knownModels);
    this.state.overrides[id] = next;
    this.rebuildAliasIndex();
    this.save();
    return cloneOverride(next);
  }

  setAccountEnabled(modelId, accountId, enabled) {
    const id = validateModelId(modelId, 'modelId');
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new ModelConfigError('accountId 不能为空。', 'invalid_model_config', 400);
    }
    if (typeof enabled !== 'boolean') {
      throw new ModelConfigError('enabled 必须是布尔值。', 'invalid_model_config', 400);
    }
    const accId = accountId.trim();
    const next = Object.hasOwn(this.state.overrides, id)
      ? cloneOverride(this.state.overrides[id])
      : defaultOverride();
    const set = new Set(next.disabledAccounts);
    if (enabled) set.delete(accId);
    else set.add(accId);
    next.disabledAccounts = [...set];
    this.state.overrides[id] = next;
    this.save();
    return {
      modelId: id,
      accountId: accId,
      enabled,
      disabledAccounts: [...next.disabledAccounts]
    };
  }

  createCustomModel(input, knownModels = []) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ModelConfigError('自定义模型参数必须是对象。', 'invalid_model_config', 400);
    }
    const id = validateModelId(input.id, 'id');
    const providerType = typeof input.providerType === 'string' ? input.providerType.trim() : '';
    if (!VALID_PROVIDER_TYPES.has(providerType)) {
      throw new ModelConfigError('providerType 仅支持 cloudcode 或 gemini。', 'invalid_model_config', 400);
    }

    let targetModel = '';
    if (input.targetModel !== undefined && input.targetModel !== null) {
      if (typeof input.targetModel !== 'string') {
        throw new ModelConfigError('targetModel 必须是字符串。', 'invalid_model_config', 400);
      }
      targetModel = input.targetModel.trim();
      if (targetModel) {
        validateModelId(targetModel, 'targetModel');
        if (targetModel === id) {
          throw new ModelConfigError('targetModel 不能指向自身。', 'invalid_model_config', 400);
        }
        if (this.aliasMap.has(targetModel)) {
          throw new ModelConfigError(`targetModel 不能指向别名 ${targetModel}。`, 'invalid_model_config', 400);
        }
        if (Object.hasOwn(this.state.customModels, targetModel) && this.state.customModels[targetModel].targetModel) {
          throw new ModelConfigError('targetModel 不能指向另一个映射自定义模型。', 'invalid_model_config', 400);
        }
        if (targetModel.endsWith('-g') && providerType !== 'gemini') {
          throw new ModelConfigError('targetModel 以 -g 结尾时 providerType 必须为 gemini。', 'invalid_model_config', 400);
        }
      }
    }

    const knownSet = new Set(
      (Array.isArray(knownModels) ? knownModels : [])
        .map(m => String(m || '').trim())
        .filter(Boolean)
    );
    if (Object.hasOwn(this.state.customModels, id) || knownSet.has(id)) {
      throw new ModelConfigError(`模型 ${id} 已存在。`, 'model_already_exists', 409);
    }
    if (this.aliasMap.has(id)) {
      throw new ModelConfigError(`模型 ID ${id} 已被模型 ${this.aliasMap.get(id)} 作为别名占用。`, 'alias_conflict', 409);
    }

    const overridePatch = {};
    let hasOverridePatch = false;
    for (const key of OVERRIDE_KEYS) {
      if (Object.hasOwn(input, key) && input[key] !== undefined) {
        overridePatch[key] = input[key];
        hasOverridePatch = true;
      }
    }

    const validatedOverride = hasOverridePatch
      ? this.buildValidatedOverride(id, overridePatch, knownModels, [id])
      : null;

    const record = {
      id,
      targetModel,
      providerType,
      createdAt: new Date(this.now()).toISOString()
    };
    this.state.customModels[id] = record;
    if (validatedOverride) {
      this.state.overrides[id] = validatedOverride;
      this.rebuildAliasIndex();
    }
    this.save();
    return { ...record };
  }

  getCustomModel(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key || !Object.hasOwn(this.state.customModels, key)) return null;
    return { ...this.state.customModels[key] };
  }

  listCustomModels() {
    return Object.values(this.state.customModels).map(item => ({ ...item }));
  }

  deleteCustomModel(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key || !Object.hasOwn(this.state.customModels, key)) {
      throw new ModelConfigError(`模型 ${key || String(id || '')} 不是自定义模型。`, 'not_custom_model', 400);
    }
    delete this.state.customModels[key];
    delete this.state.overrides[key];
    this.rebuildAliasIndex();
    this.save();
    return { deleted: true, id: key };
  }

  resolveModelId(requested, defaultModel = '') {
    const raw = String(requested || defaultModel || '').trim();
    if (!raw) {
      return { requested: '', effectiveModel: '', upstreamModel: '', custom: null };
    }
    let effectiveModel = raw;
    if (this.aliasMap.has(raw)) {
      effectiveModel = this.aliasMap.get(raw);
    } else {
      const env = this.envAliasesFn();
      if (env && typeof env === 'object' && Object.hasOwn(env, raw)
        && typeof env[raw] === 'string' && env[raw].trim()) {
        effectiveModel = env[raw].trim();
      }
    }
    const custom = Object.hasOwn(this.state.customModels, effectiveModel)
      ? this.state.customModels[effectiveModel]
      : null;
    const upstreamModel = custom?.targetModel || effectiveModel;
    return {
      requested: raw,
      effectiveModel,
      upstreamModel,
      custom: custom ? { ...custom } : null
    };
  }

  providerFor(model) {
    const { effectiveModel } = this.resolveModelId(model);
    if (!effectiveModel || !Object.hasOwn(this.state.customModels, effectiveModel)) return null;
    return this.state.customModels[effectiveModel].providerType;
  }

  isEnabled(modelId) {
    const { effectiveModel, upstreamModel } = this.resolveModelId(modelId);
    if (!effectiveModel) return true;
    if (Object.hasOwn(this.state.overrides, effectiveModel)
      && this.state.overrides[effectiveModel].enabled === false) {
      return false;
    }
    if (upstreamModel && upstreamModel !== effectiveModel
      && Object.hasOwn(this.state.overrides, upstreamModel)
      && this.state.overrides[upstreamModel].enabled === false) {
      return false;
    }
    return true;
  }

  assertEnabled(modelId) {
    const { effectiveModel, upstreamModel } = this.resolveModelId(modelId);
    if (!effectiveModel) return;
    if (Object.hasOwn(this.state.overrides, effectiveModel)
      && this.state.overrides[effectiveModel].enabled === false) {
      throw new ModelConfigError(`模型 ${effectiveModel} 已在看板停用。`, 'model_disabled', 403);
    }
    if (upstreamModel && upstreamModel !== effectiveModel
      && Object.hasOwn(this.state.overrides, upstreamModel)
      && this.state.overrides[upstreamModel].enabled === false) {
      throw new ModelConfigError(`模型 ${upstreamModel} 已在看板停用。`, 'model_disabled', 403);
    }
  }

  isAllowedOnAccount(accountId, effectiveModel, upstreamModel) {
    const acc = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acc) return true;
    const resolved = this.resolveModelId(effectiveModel);
    const effId = resolved.effectiveModel || String(effectiveModel || '').trim();
    const upId = upstreamModel !== undefined
      ? String(upstreamModel || '').trim()
      : (resolved.upstreamModel || effId);
    if (effId && Object.hasOwn(this.state.overrides, effId)
      && this.state.overrides[effId].disabledAccounts.includes(acc)) {
      return false;
    }
    if (upId && upId !== effId && Object.hasOwn(this.state.overrides, upId)
      && this.state.overrides[upId].disabledAccounts.includes(acc)) {
      return false;
    }
    return true;
  }

  isDirectCustomModel(modelId) {
    const key = typeof modelId === 'string' ? modelId.trim() : '';
    if (!key || !Object.hasOwn(this.state.customModels, key)) return false;
    return !this.state.customModels[key].targetModel;
  }

  applyCatalog(discoveredModels = []) {
    const base = Array.isArray(discoveredModels) ? discoveredModels : [];
    const merged = [...new Set([...base, ...Object.keys(this.state.customModels)])]
      .map(id => String(id || '').trim())
      .filter(Boolean);
    return merged.filter(id => this.isEnabled(id));
  }

  applyModelInfo(slug, info) {
    if (!info || typeof info !== 'object') return info;
    const key = typeof slug === 'string' ? slug.trim() : '';
    const ov = key && Object.hasOwn(this.state.overrides, key) ? this.state.overrides[key] : null;
    if (!ov) return { ...info };
    const next = { ...info };
    if (ov.displayName) next.display_name = ov.displayName;
    if (ov.contextWindow != null) {
      next.context_window = ov.contextWindow;
      next.max_context_window = ov.contextWindow;
    }
    if (ov.maxOutputTokens != null) {
      next.max_output_tokens = ov.maxOutputTokens;
    }
    return next;
  }

  prepareTurn(normalized, model, { bypassDisable = false } = {}) {
    const isInternal = Boolean(normalized?.autoMode || normalized?.serverAutoReview);
    if (!bypassDisable && !isInternal) {
      this.assertEnabled(model);
    }
    const { effectiveModel, upstreamModel } = this.resolveModelId(model);
    if (isInternal) {
      return { normalized, effectiveModel, upstreamModel };
    }

    const ov = this.getEffectiveOverride(effectiveModel, upstreamModel);
    const existingGen = normalized?.generationConfig && typeof normalized.generationConfig === 'object'
      && !Array.isArray(normalized.generationConfig) ? normalized.generationConfig : null;
    const generationConfig = { ...(existingGen || {}) };
    let mutated = false;

    if (generationConfig.temperature == null && ov.defaultTemperature != null) {
      generationConfig.temperature = ov.defaultTemperature;
      mutated = true;
    }
    if (generationConfig.maxOutputTokens == null && ov.defaultMaxTokens != null) {
      generationConfig.maxOutputTokens = ov.defaultMaxTokens;
      mutated = true;
    }
    if (ov.maxOutputTokens != null) {
      generationConfig.maxOutputTokens = Math.min(
        generationConfig.maxOutputTokens ?? ov.maxOutputTokens,
        ov.maxOutputTokens
      );
      mutated = true;
    }

    const nextNormalized = { ...(normalized || {}) };
    if (mutated || existingGen) {
      nextNormalized.generationConfig = generationConfig;
    }
    return { normalized: nextNormalized, effectiveModel, upstreamModel };
  }
}

module.exports = {
  MODEL_ID_RE,
  ModelConfigError,
  ModelStore
};
