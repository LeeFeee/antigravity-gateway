'use strict';
// src/account-importer.js — 多方式账号导入引擎（Refresh Token / JSON / 自定义 OAuth / /imports 同步 / 手动直填）与后端路由。
// 本文件经 /app/local-src 覆盖层注入每个 release。

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { AGY_OAUTH_PROFILE, cliUserAgent } = require('./agy-request-profile');
const { nativeCloudCodeFetch } = require('./agy-native-transport');
const { discoverClientCredentials, normalizeRecord } = require('./local-agy-auth');
const { callbackInput, defaultTierId, extractProject } = require('./oauth-flow');
const { GEMINI_OAUTH_SCOPES, geminiOAuthClient } = require('./gemini-oauth-profile');
const { geminiAccountId } = require('./gemini-account-store');

const PREFERRED_OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const DEFAULT_CLOUDCODE_BASE = 'https://daily-cloudcode-pa.googleapis.com';
const LOAD_CODE_ASSIST_PATH = '/v1internal:loadCodeAssist';
const ONBOARD_USER_PATH = '/v1internal:onboardUser';
const PENDING_AUTH = new Set(['starting', 'waiting', 'processing']);

const UI_SCRIPT_FILE = path.join(__dirname, 'dashboard-account-import-ui.js');
const MAX_REFRESH_TOKENS_BATCH = 50;
const MAX_JSON_ACCOUNTS_BATCH = 100;
const MAX_SAVED_OAUTH_CLIENTS = 32;
const SMALL_BODY_LIMIT = 64 * 1024;
const JSON_IMPORT_LIMIT = 2 * 1024 * 1024;
const IMPORTS_SCAN_LIMIT = 2 * 1024 * 1024;
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

class AccountImportError extends Error {
  constructor(message, code = 'account_import_error', status = 400) {
    super(message);
    this.name = 'AccountImportError';
    this.code = code;
    this.status = status;
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function isValidEmail(value) {
  const email = firstString(value);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function maskSecret(secret) {
  const value = typeof secret === 'string' ? secret.trim() : '';
  if (!value) return '';
  if (value.startsWith('GOCSPX-')) {
    return value.length > 11 ? `GOCSPX-***${value.slice(-4)}` : 'GOCSPX-***';
  }
  if (value.length <= 4) return '***';
  if (value.length <= 8) return `***${value.slice(-2)}`;
  return `***${value.slice(-4)}`;
}

function maskEmail(email) {
  const value = firstString(email);
  const at = value.indexOf('@');
  if (at <= 0) return value ? '***' : '';
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const prefix = local.length <= 2 ? `${local[0] || '*'}***` : `${local.slice(0, 2)}***`;
  return `${prefix}@${domain}`;
}

function sanitizeSecrets(message, secrets = []) {
  let text = String(message || '');
  for (const item of secrets) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (s && s.length >= 4) text = text.split(s).join('[REDACTED]');
  }
  return text
    .replace(/(bearer\s+)[a-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|client[_-]?secret|id[_-]?token)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?)[^\s,;&}\\"']+/gi, '$1[REDACTED]')
    .replace(/\bya29\.[a-z0-9._-]+\b/gi, '[REDACTED]')
    .replace(/\bGOCSPX-[a-z0-9_-]+\b/gi, '[REDACTED]')
    .replace(/\b1\/\/0[a-z0-9_-]{4,}\b/gi, '[REDACTED]')
    .replace(/\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/gi, '[REDACTED]');
}

function normalizeProviderType(value, fallback = 'cloudcode') {
  const v = firstString(value).toLowerCase();
  if (!v) return fallback;
  if (v === 'cloudcode' || v === 'antigravity') return 'cloudcode';
  if (v === 'gemini' || v === 'gemini-app') return 'gemini';
  throw new AccountImportError(`不支持的账号类型: ${v}`, 'invalid_provider_type', 400);
}

function atomicWriteJson(fsImpl, filePath, data) {
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fsImpl.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fsImpl.renameSync(tmp, filePath);
    try { fsImpl.chmodSync(filePath, 0o600); } catch { /* Windows noop */ }
  } finally {
    try { fsImpl.unlinkSync(tmp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

function waitMs(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new Error('操作已取消'));
    }
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

class AccountImporter {
  constructor({
    configDir,
    fsImpl = fs,
    accountStore,
    accountPool = null,
    quotaManager = null,
    geminiStore = null,
    geminiPool = null,
    geminiQuotaManager = null,
    dashboardAccountAuth = null,
    dashboardGeminiAuth = null,
    agyPath = '',
    importsDir = process.env.AGY_IMPORTS_DIR || '/imports',
    fetchImpl = null,
    tokenEndpoint = process.env.ANTIGRAVITY_OAUTH_TOKEN_URL || AGY_OAUTH_PROFILE.tokenEndpoint,
    userinfoEndpoint = process.env.ANTIGRAVITY_OAUTH_USERINFO_URL || AGY_OAUTH_PROFILE.userinfoEndpoint,
    authEndpoint = process.env.ANTIGRAVITY_OAUTH_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    cloudCodeBaseUrls = process.env.ANTIGRAVITY_DIRECT_BASE_URL
      ? [process.env.ANTIGRAVITY_DIRECT_BASE_URL]
      : [DEFAULT_CLOUDCODE_BASE],
    defaultCloudCodeClients = null,
    defaultGeminiClients = null,
    onboardAttempts = 5,
    onboardPollMs = 1500,
    oauthTimeoutMs = 5 * 60_000,
    callbackPort = 51121,
    onChanged = () => {},
    now = () => Date.now()
  } = {}) {
    if (!configDir) throw new Error('AccountImporter requires configDir');
    this.configDir = configDir;
    this.fs = fsImpl;
    this.accountStore = accountStore;
    this.accountPool = accountPool;
    this.quotaManager = quotaManager;
    this.geminiStore = geminiStore;
    this.geminiPool = geminiPool;
    this.geminiQuotaManager = geminiQuotaManager;
    this.dashboardAccountAuth = dashboardAccountAuth;
    this.dashboardGeminiAuth = dashboardGeminiAuth;
    this.agyPath = agyPath;
    this.importsDir = importsDir;
    this.fetchImpl = fetchImpl;
    this.tokenEndpoint = tokenEndpoint;
    this.userinfoEndpoint = userinfoEndpoint;
    this.authEndpoint = authEndpoint;
    this.cloudCodeBaseUrls = Array.isArray(cloudCodeBaseUrls) && cloudCodeBaseUrls.length
      ? cloudCodeBaseUrls.map((u) => String(u).replace(/\/$/, ''))
      : [DEFAULT_CLOUDCODE_BASE];
    this.defaultCloudCodeClients = defaultCloudCodeClients;
    this.defaultGeminiClients = defaultGeminiClients;
    this.onboardAttempts = onboardAttempts;
    this.onboardPollMs = onboardPollMs;
    this.oauthTimeoutMs = oauthTimeoutMs;
    this.callbackPort = callbackPort;
    this.onChanged = onChanged;
    this.now = now;

    this.oauthClientsFile = path.join(configDir, 'oauth-clients.json');
    this.ledgerFile = path.join(configDir, 'import-ledger.json');
    this.activeImports = 0;
    this._mutex = Promise.resolve();
    this.customOAuthJob = null;
    this.closed = false;
  }

  get job() {
    if (this.customOAuthJob && PENDING_AUTH.has(this.customOAuthJob.status)) {
      return { id: this.customOAuthJob.id, status: this.customOAuthJob.status };
    }
    if (this.activeImports > 0) {
      return { status: 'processing' };
    }
    return null;
  }

  _withImportLock(fn) {
    this.activeImports += 1;
    const run = this._mutex.then(() => fn());
    this._mutex = run.catch(() => {});
    return run.finally(() => {
      this.activeImports = Math.max(0, this.activeImports - 1);
    });
  }

  _fetchFor(providerType) {
    if (typeof this.fetchImpl === 'function') return this.fetchImpl;
    return providerType === 'gemini' ? globalThis.fetch : nativeCloudCodeFetch;
  }

  _readOAuthClientsRaw() {
    try {
      const parsed = JSON.parse(this.fs.readFileSync(this.oauthClientsFile, 'utf8'));
      if (!Array.isArray(parsed?.clients)) return [];
      return parsed.clients.filter((c) => c && typeof c.clientId === 'string' && typeof c.clientSecret === 'string');
    } catch {
      return [];
    }
  }

  _maskClientRecord(item) {
    return {
      id: item.id,
      label: item.label || item.clientId.slice(0, 24),
      providerType: item.providerType === 'gemini' ? 'gemini' : 'cloudcode',
      clientId: item.clientId,
      secretMasked: maskSecret(item.clientSecret),
      createdAt: item.createdAt || '',
      updatedAt: item.updatedAt || ''
    };
  }

  _systemDefaultClients(providerType) {
    if (providerType === 'gemini') {
      if (Array.isArray(this.defaultGeminiClients) && this.defaultGeminiClients.length) {
        return this.defaultGeminiClients;
      }
      const gem = geminiOAuthClient();
      return gem?.clientId && gem?.clientSecret ? [gem] : [];
    }
    if (Array.isArray(this.defaultCloudCodeClients) && this.defaultCloudCodeClients.length) {
      return this.defaultCloudCodeClients;
    }
    if (process.env.ANTIGRAVITY_GOOGLE_CLIENT_ID && process.env.ANTIGRAVITY_GOOGLE_CLIENT_SECRET) {
      return [{
        clientId: process.env.ANTIGRAVITY_GOOGLE_CLIENT_ID.trim(),
        clientSecret: process.env.ANTIGRAVITY_GOOGLE_CLIENT_SECRET.trim()
      }];
    }
    const discovered = discoverClientCredentials({ agyPath: this.agyPath }) || [];
    return [...discovered].sort((a, b) => (
      (a.clientId === PREFERRED_OAUTH_CLIENT_ID ? -1 : 0) - (b.clientId === PREFERRED_OAUTH_CLIENT_ID ? -1 : 0)
    ));
  }

  listOAuthClients() {
    const saved = this._readOAuthClientsRaw();
    const ccDefaults = this._systemDefaultClients('cloudcode');
    const gemDefaults = this._systemDefaultClients('gemini');
    return {
      clients: saved.map((c) => this._maskClientRecord(c)),
      defaults: {
        cloudcode: {
          configured: ccDefaults.length > 0,
          source: (process.env.ANTIGRAVITY_GOOGLE_CLIENT_ID && process.env.ANTIGRAVITY_GOOGLE_CLIENT_SECRET)
            ? 'env'
            : (ccDefaults.length > 0 ? 'discovered' : 'none')
        },
        gemini: {
          configured: gemDefaults.length > 0,
          source: gemDefaults.length > 0 ? 'builtin' : 'none'
        }
      }
    };
  }

  _saveOAuthClientUnlocked(input = {}) {
    const providerType = normalizeProviderType(input.providerType, 'cloudcode');
    const clientId = firstString(input.clientId, input.client_id);
    const clientSecret = firstString(input.clientSecret, input.client_secret);
    const label = firstString(input.label, input.name) || `${providerType}-${clientId.slice(0, 12)}`;
    if (!clientId || !clientSecret) {
      throw new AccountImportError('clientId 和 clientSecret 不能为空。', 'invalid_oauth_client', 400);
    }
    const clients = this._readOAuthClientsRaw();
    const nowIso = new Date(this.now()).toISOString();
    const matchIdx = clients.findIndex((c) => (
      (input.id && c.id === input.id)
      || (c.providerType === providerType && c.clientId === clientId)
    ));
    let record;
    if (matchIdx >= 0) {
      record = {
        ...clients[matchIdx],
        label,
        providerType,
        clientId,
        clientSecret,
        updatedAt: nowIso
      };
      clients[matchIdx] = record;
    } else {
      if (clients.length >= MAX_SAVED_OAUTH_CLIENTS) {
        throw new AccountImportError(`最多只能保存 ${MAX_SAVED_OAUTH_CLIENTS} 组自定义 OAuth Client。`, 'oauth_clients_limit', 400);
      }
      record = {
        id: `oauth-client-${crypto.randomUUID().slice(0, 12)}`,
        label,
        providerType,
        clientId,
        clientSecret,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      clients.push(record);
    }
    atomicWriteJson(this.fs, this.oauthClientsFile, { clients });
    return {
      client: this._maskClientRecord(record),
      clients: clients.map((c) => this._maskClientRecord(c))
    };
  }

  async saveOAuthClient(input = {}) {
    return this._withImportLock(async () => this._saveOAuthClientUnlocked(input));
  }

  _deleteOAuthClientUnlocked(id) {
    const targetId = firstString(id);
    const clients = this._readOAuthClientsRaw();
    const next = clients.filter((c) => c.id !== targetId);
    if (next.length === clients.length) {
      throw new AccountImportError('未找到指定的 OAuth Client 记录。', 'oauth_client_not_found', 404);
    }
    atomicWriteJson(this.fs, this.oauthClientsFile, { clients: next });
    return {
      deleted: true,
      id: targetId,
      clients: next.map((c) => this._maskClientRecord(c))
    };
  }

  async deleteOAuthClient(id) {
    return this._withImportLock(async () => this._deleteOAuthClientUnlocked(id));
  }

  _resolveCandidates(providerType, {
    oauthClientRecordId,
    clientId,
    clientSecret,
    recordClientId,
    recordClientSecret
  } = {}) {
    const out = [];
    const saved = this._readOAuthClientsRaw();
    if (firstString(clientId) && firstString(clientSecret)) {
      out.push({ clientId: firstString(clientId), clientSecret: firstString(clientSecret) });
    }
    if (oauthClientRecordId) {
      const found = saved.find((c) => c.id === oauthClientRecordId);
      if (!found) {
        throw new AccountImportError('指定的已保存 OAuth Client 不存在。', 'oauth_client_not_found', 404);
      }
      out.push({ clientId: found.clientId, clientSecret: found.clientSecret });
    }
    if (firstString(recordClientId) && firstString(recordClientSecret)) {
      out.push({ clientId: firstString(recordClientId), clientSecret: firstString(recordClientSecret) });
    }
    for (const item of saved) {
      if ((item.providerType || 'cloudcode') === providerType) {
        out.push({ clientId: item.clientId, clientSecret: item.clientSecret });
      }
    }
    for (const sys of this._systemDefaultClients(providerType)) {
      if (sys?.clientId && sys?.clientSecret) {
        out.push({ clientId: sys.clientId, clientSecret: sys.clientSecret });
      }
    }
    const seen = new Set();
    return out.filter((c) => {
      const key = `${c.clientId}\0${c.clientSecret}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async _exchangeRefreshToken(providerType, refreshToken, candidates, signal) {
    if (!candidates.length) {
      throw new AccountImportError(
        '缺少可用的 OAuth Client 凭证，请先在「自定义 OAuth 凭证」中添加或配置环境变量。',
        'oauth_client_missing',
        400
      );
    }
    const fetchFn = this._fetchFor(providerType);
    let lastMsg = 'Refresh Token 换票失败';
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      const form = new URLSearchParams({
        client_id: candidate.clientId,
        client_secret: candidate.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      });
      const res = await fetchFn(this.tokenEndpoint, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(providerType === 'cloudcode' ? { 'user-agent': AGY_OAUTH_PROFILE.userAgent } : {})
        },
        body: form
      });
      const text = await res.text();
      let body = {};
      try { body = JSON.parse(text || '{}'); } catch { body = {}; }
      const accessToken = firstString(body.access_token, body.accessToken);
      if (res.ok && accessToken) {
        const expiresIn = Number(body.expires_in);
        return {
          accessToken,
          refreshToken: firstString(body.refresh_token, body.refreshToken) || refreshToken,
          expiresAt: Number.isFinite(expiresIn) && expiresIn > 0
            ? new Date(this.now() + expiresIn * 1000).toISOString()
            : '',
          scope: typeof body.scope === 'string' ? body.scope : '',
          clientId: candidate.clientId,
          clientSecret: candidate.clientSecret
        };
      }
      const desc = firstString(body.error_description, body.error?.message, body.error) || `HTTP ${res.status}`;
      lastMsg = sanitizeSecrets(desc, [refreshToken, candidate.clientSecret]);
      if (res.status >= 500) break;
    }
    throw new AccountImportError(`Refresh Token 校验失败：${lastMsg}`, 'refresh_token_invalid', 400);
  }

  async _fetchUserInfo(providerType, accessToken, signal) {
    const fetchFn = this._fetchFor(providerType);
    const url = providerType === 'gemini' && !this.userinfoEndpoint.includes('?')
      ? `${this.userinfoEndpoint}?alt=json`
      : this.userinfoEndpoint;
    const res = await fetchFn(url, {
      method: 'GET',
      signal,
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(providerType === 'cloudcode' ? { 'user-agent': AGY_OAUTH_PROFILE.userAgent } : {})
      }
    });
    const text = await res.text();
    let body = {};
    try { body = JSON.parse(text || '{}'); } catch { body = {}; }
    if (!res.ok) {
      throw new AccountImportError('Google 账号身份信息读取失败。', 'userinfo_failed', 400);
    }
    const email = firstString(body.email);
    const subjectId = firstString(body.id, body.sub);
    if (!isValidEmail(email)) {
      throw new AccountImportError('Google 账号未返回有效邮箱。', 'userinfo_missing_email', 400);
    }
    if (providerType === 'gemini' && (!subjectId || body.verified_email !== true)) {
      throw new AccountImportError('Gemini 账号缺少经验证的 Google 身份信息。', 'gemini_identity_unverified', 400);
    }
    return { email, subjectId };
  }

  async _discoverOrOnboardProject(accessToken, signal) {
    const fetchFn = this._fetchFor('cloudcode');
    let loadBody = null;
    let loadBase = this.cloudCodeBaseUrls[0];
    let lastErr = null;

    for (const base of this.cloudCodeBaseUrls) {
      try {
        const res = await fetchFn(`${base}${LOAD_CODE_ASSIST_PATH}`, {
          method: 'POST',
          signal,
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
            'user-agent': cliUserAgent()
          },
          body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } })
        });
        const text = await res.text();
        const body = JSON.parse(text || '{}');
        if (!res.ok) throw new Error(firstString(body.error?.message, body.message) || `HTTP ${res.status}`);
        loadBody = body;
        loadBase = base;
        const projectId = extractProject(body);
        if (projectId) return projectId;
        if (Array.isArray(body?.allowedTiers) || body?.currentTier) break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (loadBody) {
      const tierId = defaultTierId(loadBody);
      let projectId = await this._runOnboardOperation(loadBase, accessToken, tierId, signal);
      if (!projectId) projectId = await this._pollCodeAssistProject(accessToken, signal);
      if (projectId) return projectId;
    }

    throw new AccountImportError(
      sanitizeSecrets(lastErr?.message || '未能为该 Google 账号发现或分配 Antigravity 项目 ID。', [accessToken]),
      'project_discovery_failed',
      400
    );
  }

  async _runOnboardOperation(base, accessToken, tierId, signal) {
    const fetchFn = this._fetchFor('cloudcode');
    const headers = {
      authorization: `Bearer ${accessToken}`,
      'user-agent': cliUserAgent()
    };
    const res = await fetchFn(`${base}${ONBOARD_USER_PATH}`, {
      method: 'POST',
      signal,
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ tierId, metadata: { ideType: 'ANTIGRAVITY' } })
    });
    let body = JSON.parse((await res.text()) || '{}');
    if (!res.ok) {
      throw new AccountImportError('Antigravity 首次项目分配请求失败。', 'onboard_failed', 400);
    }
    let opName = firstString(body?.name);
    const maxAttempts = Math.max(1, Math.trunc(this.onboardAttempts) || 1);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      signal?.throwIfAborted();
      if (body?.error) {
        throw new AccountImportError('Antigravity 项目初始化返回错误。', 'onboard_error', 400);
      }
      if (body?.done === true) {
        return extractProject(body?.response);
      }
      if (!/^operations\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/.test(opName)) {
        throw new AccountImportError('Antigravity 初始化未返回合法的 operation 名称。', 'onboard_invalid_op', 400);
      }
      if (attempt === maxAttempts) break;
      await waitMs(this.onboardPollMs, signal);
      const pollRes = await fetchFn(`${base}/v1internal/${opName}`, { method: 'GET', headers, signal });
      body = JSON.parse((await pollRes.text()) || '{}');
      opName = firstString(body?.name, opName);
    }
    return '';
  }

  async _pollCodeAssistProject(accessToken, signal) {
    const fetchFn = this._fetchFor('cloudcode');
    const maxAttempts = Math.max(1, Math.trunc(this.onboardAttempts) || 1);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      for (const base of this.cloudCodeBaseUrls) {
        try {
          const res = await fetchFn(`${base}${LOAD_CODE_ASSIST_PATH}`, {
            method: 'POST',
            signal,
            headers: {
              authorization: `Bearer ${accessToken}`,
              'content-type': 'application/json',
              'user-agent': cliUserAgent()
            },
            body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } })
          });
          if (res.ok) {
            const body = JSON.parse((await res.text()) || '{}');
            const projectId = extractProject(body);
            if (projectId) return projectId;
          }
        } catch { /* retry */ }
      }
      if (attempt < maxAttempts) await waitMs(this.onboardPollMs, signal);
    }
    return '';
  }

  async _persistAccount(providerType, record, { autoInitializeGemini = true, allowGeminiAutoStart = true } = {}) {
    if (providerType === 'gemini') {
      if (!this.geminiStore) {
        throw new AccountImportError('当前网关未启用 Gemini 账号存储。', 'gemini_store_unavailable', 503);
      }
      const markInit = Boolean(record.markInitialized || record.providerMetadata?.initialization?.complete === true);
      const desiredEnabled = record.enabled !== false;
      const nowIso = new Date(this.now()).toISOString();
      const explicitClientId = firstString(record.clientId);
      const explicitClientSecret = firstString(record.clientSecret);
      const defaultGeminiClient = this._systemDefaultClients('gemini')[0] || null;
      const useExplicitPair = Boolean(explicitClientId && explicitClientSecret);
      const resolvedClientId = useExplicitPair
        ? explicitClientId
        : firstString(defaultGeminiClient?.clientId, explicitClientId);
      const resolvedClientSecret = useExplicitPair
        ? explicitClientSecret
        : firstString(defaultGeminiClient?.clientSecret, explicitClientSecret);
      const saved = this.geminiStore.save({
        providerType: 'gemini',
        accountType: 'gemini-app',
        authMethod: 'gemini-oauth',
        source: firstString(record.source) || 'dashboard-import',
        subjectId: record.subjectId,
        email: record.email,
        clientId: resolvedClientId,
        clientSecret: resolvedClientSecret,
        accessToken: firstString(record.accessToken),
        refreshToken: firstString(record.refreshToken),
        expiresAt: firstString(record.expiresAt),
        enabled: markInit ? desiredEnabled : false,
        weight: Math.max(1, Number(record.weight) || 1),
        providerMetadata: {
          ...(record.providerMetadata && typeof record.providerMetadata === 'object' ? record.providerMetadata : {}),
          oauthRequestedScopes: [...GEMINI_OAUTH_SCOPES],
          authorizationCompletedAt: nowIso,
          initialization: markInit
            ? { stage: 'completed', complete: true, running: false, desiredEnabled, updatedAt: nowIso }
            : { stage: 'authorized', complete: false, running: false, desiredEnabled, updatedAt: nowIso }
        }
      }, { newGrant: true });
      this.geminiPool?.reload?.();
      this.onChanged?.();

      let resumed = false;
      if (!markInit && autoInitializeGemini !== false && allowGeminiAutoStart && this.dashboardGeminiAuth?.start) {
        const busy = this.dashboardGeminiAuth.job && PENDING_AUTH.has(this.dashboardGeminiAuth.job.status);
        if (!busy) {
          try {
            await this.dashboardGeminiAuth.start(crypto.randomBytes(24).toString('hex'), {
              accountId: saved.id,
              action: 'resume'
            });
            resumed = true;
          } catch { /* non-fatal: user can click resume in dashboard */ }
        }
      }
      return { saved, resumed };
    }

    if (!this.accountStore) {
      throw new AccountImportError('当前网关未初始化 Antigravity 账号存储。', 'account_store_unavailable', 503);
    }
    const saved = this.accountStore.save({
      ...(record.id ? { id: record.id } : {}),
      providerType: 'cloudcode',
      accountType: 'antigravity',
      authMethod: firstString(record.authMethod) || 'consumer',
      source: firstString(record.source) || 'dashboard-import',
      subjectId: firstString(record.subjectId),
      email: firstString(record.email),
      accessToken: firstString(record.accessToken),
      refreshToken: firstString(record.refreshToken),
      expiresAt: firstString(record.expiresAt),
      projectId: firstString(record.projectId),
      clientId: firstString(record.clientId),
      clientSecret: firstString(record.clientSecret),
      enabled: record.enabled !== false,
      weight: Math.max(1, Number(record.weight) || 1),
      ...(record.planName ? { planName: record.planName } : {}),
      ...(Array.isArray(record.capabilities) ? { capabilities: record.capabilities } : {}),
      ...(record.providerMetadata ? { providerMetadata: record.providerMetadata } : {})
    }, { newGrant: true });
    this.accountPool?.reload?.();
    this.onChanged?.();
    void Promise.resolve()
      .then(() => this.quotaManager?.refreshAccount?.(saved.id, { force: true, summaryOnly: false }))
      .catch(() => {});
    return { saved, resumed: false };
  }

  async importRefreshTokens({
    providerType: rawProvider = 'cloudcode',
    tokensText = '',
    tokens = null,
    oauthClientRecordId = '',
    clientId = '',
    clientSecret = '',
    autoInitializeGemini = true
  } = {}) {
    return this._withImportLock(async () => {
      const providerType = normalizeProviderType(rawProvider, 'cloudcode');
      const list = Array.isArray(tokens)
        ? tokens.map((t) => String(t || '').trim()).filter(Boolean)
        : String(tokensText || '')
          .split(/[\r\n,\s]+/)
          .map((t) => t.trim())
          .filter(Boolean);
      if (!list.length) {
        throw new AccountImportError('请至少输入一条 Refresh Token。', 'empty_refresh_tokens', 400);
      }
      if (list.length > MAX_REFRESH_TOKENS_BATCH) {
        throw new AccountImportError(`单批最多支持导入 ${MAX_REFRESH_TOKENS_BATCH} 条 Refresh Token。`, 'batch_limit_exceeded', 400);
      }
      const candidates = this._resolveCandidates(providerType, { oauthClientRecordId, clientId, clientSecret });
      const results = [];
      let succeeded = 0;
      let failed = 0;
      let geminiAutoStarted = false;
      const seenTokens = new Set();

      for (let i = 0; i < list.length; i += 1) {
        const rt = list[i];
        if (seenTokens.has(rt)) {
          failed += 1;
          results.push({ index: i, ok: false, emailMasked: '', accountId: '', providerType, message: '批内重复的 Refresh Token 已跳过。' });
          continue;
        }
        seenTokens.add(rt);
        try {
          const signal = AbortSignal.timeout(45_000);
          const exchanged = await this._exchangeRefreshToken(providerType, rt, candidates, signal);
          const user = await this._fetchUserInfo(providerType, exchanged.accessToken, signal);
          const projectId = providerType === 'cloudcode'
            ? await this._discoverOrOnboardProject(exchanged.accessToken, signal)
            : '';
          const { saved, resumed } = await this._persistAccount(providerType, {
            email: user.email,
            subjectId: user.subjectId,
            accessToken: exchanged.accessToken,
            refreshToken: exchanged.refreshToken,
            expiresAt: exchanged.expiresAt,
            projectId,
            clientId: exchanged.clientId,
            clientSecret: exchanged.clientSecret,
            source: 'refresh-token-import',
            providerMetadata: exchanged.scope
              ? { oauthGrantedScopes: exchanged.scope.split(/\s+/).filter(Boolean) }
              : {}
          }, {
            autoInitializeGemini,
            allowGeminiAutoStart: !geminiAutoStarted
          });
          if (resumed) geminiAutoStarted = true;
          succeeded += 1;
          results.push({
            index: i,
            ok: true,
            emailMasked: maskEmail(saved.email),
            accountId: saved.id,
            providerType,
            message: providerType === 'gemini'
              ? (resumed ? '账号已保存并已启动初始化验证。' : '账号已保存，待在看板点击继续初始化。')
              : '账号换票核验成功并已加入账号池。'
          });
        } catch (err) {
          failed += 1;
          results.push({
            index: i,
            ok: false,
            emailMasked: '',
            accountId: '',
            providerType,
            message: sanitizeSecrets(err?.message || '导入失败', [rt, clientSecret])
          });
        }
      }

      return { total: list.length, succeeded, failed, results };
    });
  }

  _extractJsonRecords(content) {
    let parsed = content;
    if (typeof content === 'string') {
      const trimmed = content.trim();
      if (!trimmed) throw new AccountImportError('JSON 内容不能为空。', 'empty_json', 400);
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new AccountImportError('内容不是有效的 JSON 格式。', 'invalid_json', 400);
      }
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new AccountImportError('JSON 内容必须是对象或数组。', 'invalid_json', 400);
    }
    let rawItems;
    if (Array.isArray(parsed)) {
      rawItems = parsed;
    } else if (Array.isArray(parsed.accounts)) {
      rawItems = parsed.accounts;
    } else if (parsed.token && typeof parsed.token === 'object') {
      const norm = normalizeRecord(parsed, 'json-import');
      if (!norm) throw new AccountImportError('agy 会话 JSON 中未找到有效令牌。', 'invalid_json_account', 400);
      rawItems = [{
        ...parsed,
        accessToken: norm.accessToken,
        refreshToken: norm.refreshToken,
        expiresAt: norm.expiry ? norm.expiry.toISOString() : '',
        projectId: norm.projectId,
        authMethod: norm.authMethod
      }];
    } else {
      rawItems = [parsed];
    }
    if (!rawItems.length) {
      throw new AccountImportError('JSON 中未包含任何账号记录。', 'empty_json_accounts', 400);
    }
    if (rawItems.length > MAX_JSON_ACCOUNTS_BATCH) {
      throw new AccountImportError(`单批最多支持导入 ${MAX_JSON_ACCOUNTS_BATCH} 个账号。`, 'batch_limit_exceeded', 400);
    }
    return rawItems.map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AccountImportError('账号条目必须是 JSON 对象。', 'invalid_json_account', 400);
      }
      if (raw.token && typeof raw.token === 'object') {
        const norm = normalizeRecord(raw, 'json-import');
        if (norm) {
          return {
            ...raw,
            accessToken: norm.accessToken,
            refreshToken: norm.refreshToken,
            expiresAt: norm.expiry ? norm.expiry.toISOString() : '',
            projectId: norm.projectId || firstString(raw.projectId, raw.project_id),
            authMethod: norm.authMethod
          };
        }
      }
      return raw;
    });
  }

  _inferRecordProvider(raw, defaultProviderType = 'cloudcode') {
    const explicit = firstString(raw.providerType, raw.provider_type).toLowerCase();
    const authMethod = firstString(raw.authMethod, raw.auth_method).toLowerCase();
    const accType = firstString(raw.accountType, raw.account_type).toLowerCase();
    if (explicit === 'gemini' || authMethod === 'gemini-oauth' || accType === 'gemini-app') return 'gemini';
    if (explicit === 'cloudcode' || accType === 'antigravity') return 'cloudcode';
    return normalizeProviderType(defaultProviderType, 'cloudcode');
  }

  _normalizeRawFields(raw) {
    const expirySource = raw.expiresAt ?? raw.expiry ?? raw.expires_at;
    const expiryDate = expirySource ? new Date(expirySource) : null;
    const rawId = firstString(raw.id);
    return {
      id: /^[A-Za-z0-9._-]{1,128}$/.test(rawId) ? rawId : '',
      email: firstString(raw.email),
      subjectId: firstString(raw.subjectId, raw.subject_id),
      accessToken: firstString(raw.accessToken, raw.access_token),
      refreshToken: firstString(raw.refreshToken, raw.refresh_token),
      expiresAt: expiryDate && !Number.isNaN(expiryDate.valueOf()) ? expiryDate.toISOString() : '',
      projectId: firstString(raw.projectId, raw.project_id),
      clientId: firstString(raw.clientId, raw.client_id),
      clientSecret: firstString(raw.clientSecret, raw.client_secret),
      authMethod: firstString(raw.authMethod, raw.auth_method),
      source: firstString(raw.source) || 'json-import',
      enabled: raw.enabled,
      weight: raw.weight,
      planName: firstString(raw.planName, raw.plan_name),
      capabilities: Array.isArray(raw.capabilities) ? raw.capabilities : undefined,
      providerMetadata: raw.providerMetadata
    };
  }

  _hasCompleteOfflineFields(providerType, fields) {
    if (!fields.refreshToken && !fields.accessToken) return false;
    if (providerType === 'gemini') {
      return isValidEmail(fields.email) && Boolean(fields.subjectId);
    }
    return Boolean(fields.projectId) && (isValidEmail(fields.email) || Boolean(fields.subjectId));
  }

  async importJson({
    content,
    defaultProviderType = 'cloudcode',
    verifyOnline = true,
    oauthClientRecordId = '',
    clientId = '',
    clientSecret = '',
    autoInitializeGemini = true,
    strictOffline = true,
    autoDetectMode = false
  } = {}) {
    return this._withImportLock(async () => {
      return this._importJsonUnlocked({
        content,
        defaultProviderType,
        verifyOnline,
        oauthClientRecordId,
        clientId,
        clientSecret,
        autoInitializeGemini,
        strictOffline,
        autoDetectMode
      });
    });
  }

  async _importJsonUnlocked({
    content,
    defaultProviderType = 'cloudcode',
    verifyOnline = true,
    oauthClientRecordId = '',
    clientId = '',
    clientSecret = '',
    autoInitializeGemini = true,
    strictOffline = true,
    autoDetectMode = false
  }) {
    const rawItems = this._extractJsonRecords(content);
    const fallbackProvider = normalizeProviderType(defaultProviderType, 'cloudcode');

    if (verifyOnline === false && strictOffline) {
      for (const raw of rawItems) {
        const pt = this._inferRecordProvider(raw, fallbackProvider);
        const fields = this._normalizeRawFields(raw);
        if (!this._hasCompleteOfflineFields(pt, fields)) {
          throw new AccountImportError(
            pt === 'gemini'
              ? '离线导入 Gemini 账号缺少必填字段（需同时提供 email、subjectId 与令牌）。'
              : '离线导入 Antigravity 账号缺少必填字段（需提供 projectId、email/subjectId 与令牌）。',
            'incomplete_offline_account',
            400
          );
        }
      }
    }

    const seenKeys = new Set();
    const results = [];
    const importedAccounts = [];
    let succeeded = 0;
    let failed = 0;
    let geminiAutoStarted = false;

    for (let i = 0; i < rawItems.length; i += 1) {
      const raw = rawItems[i];
      const providerType = this._inferRecordProvider(raw, fallbackProvider);
      const fields = this._normalizeRawFields(raw);
      const idKeys = [
        fields.email && `${providerType}:email:${fields.email.toLowerCase()}`,
        fields.subjectId && `${providerType}:sub:${fields.subjectId}`,
        fields.refreshToken && `${providerType}:rt:${fields.refreshToken}`
      ].filter(Boolean);

      if (idKeys.some((k) => seenKeys.has(k))) {
        failed += 1;
        results.push({
          index: i,
          ok: false,
          emailMasked: maskEmail(fields.email),
          accountId: '',
          providerType,
          message: '批内重复账号已跳过。'
        });
        continue;
      }
      for (const k of idKeys) seenKeys.add(k);

      const useOnline = autoDetectMode
        ? !this._hasCompleteOfflineFields(providerType, fields)
        : verifyOnline !== false;

      try {
        let finalRecord = { ...fields };
        if (useOnline) {
          const signal = AbortSignal.timeout(45_000);
          if (fields.refreshToken) {
            const candidates = this._resolveCandidates(providerType, {
              oauthClientRecordId,
              clientId,
              clientSecret,
              recordClientId: fields.clientId,
              recordClientSecret: fields.clientSecret
            });
            const exchanged = await this._exchangeRefreshToken(providerType, fields.refreshToken, candidates, signal);
            const user = await this._fetchUserInfo(providerType, exchanged.accessToken, signal);
            const projectId = providerType === 'cloudcode'
              ? (fields.projectId || await this._discoverOrOnboardProject(exchanged.accessToken, signal))
              : '';
            finalRecord = {
              ...fields,
              email: user.email,
              subjectId: user.subjectId,
              accessToken: exchanged.accessToken,
              refreshToken: exchanged.refreshToken,
              expiresAt: exchanged.expiresAt,
              projectId,
              clientId: exchanged.clientId,
              clientSecret: exchanged.clientSecret
            };
          } else if (fields.accessToken) {
            const user = await this._fetchUserInfo(providerType, fields.accessToken, signal);
            const projectId = providerType === 'cloudcode'
              ? (fields.projectId || await this._discoverOrOnboardProject(fields.accessToken, signal))
              : '';
            finalRecord = { ...fields, email: user.email, subjectId: user.subjectId, projectId };
          } else {
            throw new AccountImportError('记录缺少 refreshToken 和 accessToken。', 'missing_tokens', 400);
          }
          if (finalRecord.email) seenKeys.add(`${providerType}:email:${finalRecord.email.toLowerCase()}`);
          if (finalRecord.subjectId) seenKeys.add(`${providerType}:sub:${finalRecord.subjectId}`);
        } else if (!this._hasCompleteOfflineFields(providerType, fields)) {
          throw new AccountImportError('离线导入记录字段不完整。', 'incomplete_offline_account', 400);
        }

        const { saved, resumed } = await this._persistAccount(providerType, finalRecord, {
          autoInitializeGemini,
          allowGeminiAutoStart: !geminiAutoStarted
        });
        if (resumed) geminiAutoStarted = true;
        succeeded += 1;
        importedAccounts.push({ id: saved.id, providerType });
        results.push({
          index: i,
          ok: true,
          emailMasked: maskEmail(saved.email),
          accountId: saved.id,
          providerType,
          message: useOnline ? '在线核验并导入成功。' : '离线快速导入成功。'
        });
      } catch (err) {
        failed += 1;
        results.push({
          index: i,
          ok: false,
          emailMasked: maskEmail(fields.email),
          accountId: '',
          providerType,
          message: sanitizeSecrets(err?.message || 'JSON 记录导入失败', [fields.refreshToken, fields.accessToken, fields.clientSecret])
        });
      }
    }

    return { total: rawItems.length, succeeded, failed, results, _importedAccounts: importedAccounts };
  }

  _isAnyOAuthBusy() {
    if (this.dashboardAccountAuth?.job && PENDING_AUTH.has(this.dashboardAccountAuth.job.status)) return true;
    if (this.dashboardGeminiAuth?.job && PENDING_AUTH.has(this.dashboardGeminiAuth.job.status)) return true;
    if (this.customOAuthJob && PENDING_AUTH.has(this.customOAuthJob.status)) return true;
    return false;
  }

  _customOAuthSnapshot(job) {
    return {
      id: job.id,
      jobId: job.id,
      status: job.status,
      providerType: job.providerType,
      expiresAt: job.expiresAt,
      ...(job.status === 'waiting' && job.url ? { url: job.url } : {}),
      ...(job.account ? { account: job.account } : {}),
      ...(job.message ? { message: job.message } : {})
    };
  }

  _startCallbackServer(expectedState) {
    return new Promise((resolve, reject) => {
      let settle;
      const result = new Promise((done) => { settle = done; });
      const server = http.createServer((req, res) => {
        let url;
        try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); res.end('Invalid URL'); return; }
        if (url.pathname !== '/oauth-callback' || req.method !== 'GET') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const parsed = callbackInput(`http://localhost${url.pathname}${url.search}`);
        if (!parsed || parsed.state !== expectedState) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>Authorization failed</h1><p>State mismatch.</p>');
          return;
        }
        const ok = Boolean(parsed.code && !parsed.error);
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(ok
          ? '<h1>Authorization complete</h1><p>You can close this window and return to Antigravity Gateway.</p>'
          : '<h1>Authorization failed</h1>');
        settle(parsed);
      });

      const tryListen = (port, allowFallback) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          if (allowFallback && err.code === 'EADDRINUSE') tryListen(0, false);
          else reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          resolve({
            host: addr.address,
            port: addr.port,
            result,
            close: () => {
              server.closeAllConnections?.();
              server.close(() => {});
            }
          });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '0.0.0.0');
      };
      tryListen(this.callbackPort, this.callbackPort !== 0);
    });
  }

  async startCustomOAuth({
    oauthClientRecordId = '',
    providerType: rawProvider = '',
    clientId = '',
    clientSecret = '',
    autoInitializeGemini = true
  } = {}) {
    if (this.closed) {
      throw new AccountImportError('网关正在退出，请稍后重试。', 'gateway_stopping', 503);
    }
    if (this._isAnyOAuthBusy()) {
      throw new AccountImportError('已有网页 OAuth 授权或初始化正在进行，请先完成或取消。', 'account_authorization_busy', 409);
    }

    let resolvedClient = null;
    let providerType = rawProvider ? normalizeProviderType(rawProvider, 'cloudcode') : '';
    if (firstString(clientId) && firstString(clientSecret)) {
      resolvedClient = { clientId: firstString(clientId), clientSecret: firstString(clientSecret) };
      providerType = providerType || 'cloudcode';
    } else if (oauthClientRecordId) {
      const found = this._readOAuthClientsRaw().find((c) => c.id === oauthClientRecordId);
      if (!found) {
        throw new AccountImportError('指定的已保存 OAuth Client 不存在。', 'oauth_client_not_found', 404);
      }
      resolvedClient = { clientId: found.clientId, clientSecret: found.clientSecret };
      providerType = providerType || normalizeProviderType(found.providerType, 'cloudcode');
    } else {
      throw new AccountImportError('请先选择已保存的 OAuth Client 或填写 clientId 与 clientSecret。', 'oauth_client_missing', 400);
    }

    const id = crypto.randomBytes(24).toString('hex');
    const state = crypto.randomBytes(24).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const controller = new AbortController();

    let manualResolve;
    const manualPromise = new Promise((r) => { manualResolve = r; });
    let resolveLifecycle;
    const lifecyclePromise = new Promise((r) => { resolveLifecycle = r; });

    const job = {
      id,
      providerType,
      status: 'starting',
      url: '',
      redirectUri: '',
      state,
      controller,
      promise: lifecyclePromise,
      submitManual: (val) => manualResolve(callbackInput(val)),
      expiresAt: new Date(this.now() + this.oauthTimeoutMs).toISOString(),
      finishedAt: 0,
      account: null,
      message: ''
    };
    this.customOAuthJob = job;

    let callback = null;
    try {
      callback = await this._startCallbackServer(state);
      controller.signal.throwIfAborted();
    } catch (err) {
      callback?.close();
      job.status = controller.signal.aborted ? 'cancelled' : 'failed';
      job.message = controller.signal.aborted
        ? '本次自定义网页授权已取消。'
        : sanitizeSecrets(err?.message || '启动本地 OAuth 回调监听失败。', [resolvedClient.clientSecret]);
      job.finishedAt = this.now();
      resolveLifecycle();
      if (controller.signal.aborted) {
        throw new AccountImportError(job.message, 'oauth_cancelled', 409);
      }
      throw err;
    }

    const redirectHost = providerType === 'gemini' ? '127.0.0.1' : 'localhost';
    const redirectUri = `http://${redirectHost}:${callback.port}/oauth-callback`;
    const scopes = providerType === 'gemini' ? GEMINI_OAUTH_SCOPES : AGY_OAUTH_PROFILE.scopes;

    const authUrl = new URL(this.authEndpoint);
    authUrl.search = new URLSearchParams({
      access_type: 'offline',
      client_id: resolvedClient.clientId,
      prompt: providerType === 'gemini' ? 'consent select_account' : 'consent',
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256'
    }).toString();

    const timer = setTimeout(() => {
      controller.abort(new AccountImportError('自定义网页 OAuth 已超时。', 'oauth_timeout', 408));
    }, this.oauthTimeoutMs);
    timer.unref?.();

    job.redirectUri = redirectUri;
    job.url = authUrl.href;
    job.status = 'waiting';

    job.promise = (async () => {
      try {
        const selected = await Promise.race([
          callback.result,
          manualPromise,
          new Promise((_, reject) => {
            if (controller.signal.aborted) reject(controller.signal.reason);
            else controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
          })
        ]);
        if (!selected || selected.state !== state) {
          throw new AccountImportError('OAuth 回调 state 不匹配。', 'oauth_state_mismatch', 400);
        }
        if (selected.error || !selected.code) {
          throw new AccountImportError('未获取到有效的 Google 授权码。', 'oauth_code_missing', 400);
        }
        job.status = 'processing';
        job.url = '';

        const fetchFn = this._fetchFor(providerType);
        const tokenRes = await fetchFn(this.tokenEndpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            ...(providerType === 'cloudcode' ? { 'user-agent': AGY_OAUTH_PROFILE.userAgent } : {})
          },
          body: new URLSearchParams({
            code: selected.code,
            code_verifier: codeVerifier,
            client_id: resolvedClient.clientId,
            client_secret: resolvedClient.clientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code'
          })
        });
        const tokenBody = JSON.parse((await tokenRes.text()) || '{}');
        const accessToken = firstString(tokenBody.access_token, tokenBody.accessToken);
        const refreshToken = firstString(tokenBody.refresh_token, tokenBody.refreshToken);
        if (!tokenRes.ok || !accessToken || !refreshToken) {
          throw new AccountImportError('OAuth 授权码换取令牌失败。', 'oauth_exchange_failed', 400);
        }
        const expiresIn = Number(tokenBody.expires_in);
        const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
          ? new Date(this.now() + expiresIn * 1000).toISOString()
          : '';
        const user = await this._fetchUserInfo(providerType, accessToken, controller.signal);
        const projectId = providerType === 'cloudcode'
          ? await this._discoverOrOnboardProject(accessToken, controller.signal)
          : '';

        const { saved, resumed } = await this._withImportLock(async () => {
          controller.signal.throwIfAborted();
          return this._persistAccount(providerType, {
            email: user.email,
            subjectId: user.subjectId,
            accessToken,
            refreshToken,
            expiresAt,
            projectId,
            clientId: resolvedClient.clientId,
            clientSecret: resolvedClient.clientSecret,
            source: 'custom-oauth'
          }, { autoInitializeGemini, allowGeminiAutoStart: true });
        });

        job.account = { id: saved.id, email: saved.email, emailMasked: maskEmail(saved.email), providerType };
        job.status = 'completed';
        job.message = providerType === 'gemini'
          ? (resumed ? '自定义 OAuth 授权完成，已自动启动 Gemini 初始化。' : '自定义 OAuth 授权完成，待继续初始化。')
          : '自定义 OAuth 授权完成，账号已加入账号池。';
      } catch (err) {
        job.status = controller.signal.aborted ? 'cancelled' : 'failed';
        job.message = controller.signal.aborted
          ? '本次自定义网页授权已取消。'
          : sanitizeSecrets(err?.message || '自定义网页授权未完成。', [resolvedClient.clientSecret]);
      } finally {
        clearTimeout(timer);
        callback.close();
        job.finishedAt = this.now();
        job.url = '';
      }
    })().finally(resolveLifecycle);

    return this._customOAuthSnapshot(job);
  }

  getCustomOAuth(jobId) {
    const job = this.customOAuthJob;
    if (!job || job.id !== jobId || (!PENDING_AUTH.has(job.status) && this.now() - job.finishedAt > 10 * 60_000)) {
      throw new AccountImportError('指定的自定义网页授权不存在或已过期。', 'custom_oauth_not_found', 404);
    }
    return this._customOAuthSnapshot(job);
  }

  async submitCustomOAuth(jobId, callbackUrl) {
    const job = this.customOAuthJob;
    if (!job || job.id !== jobId) {
      throw new AccountImportError('指定的自定义网页授权不存在或已过期。', 'custom_oauth_not_found', 404);
    }
    if (job.status !== 'waiting') {
      throw new AccountImportError('当前授权不在等待回调状态。', 'custom_oauth_invalid_state', 409);
    }
    let parsedUrl;
    try { parsedUrl = new URL(String(callbackUrl || '').trim()); } catch {
      throw new AccountImportError('请粘贴完整的 http://localhost 回调地址栏 URL。', 'invalid_callback_url', 400);
    }
    const expectedRedirect = new URL(job.redirectUri);
    if (
      parsedUrl.protocol !== 'http:'
      || !['localhost', '127.0.0.1'].includes(parsedUrl.hostname)
      || parsedUrl.port !== expectedRedirect.port
      || parsedUrl.pathname !== expectedRedirect.pathname
      || parsedUrl.searchParams.get('state') !== job.state
      || !parsedUrl.searchParams.get('code')
      || parsedUrl.searchParams.has('error')
    ) {
      throw new AccountImportError('回调 URL 与当前自定义授权会话不匹配。', 'callback_url_mismatch', 400);
    }
    job.submitManual(parsedUrl.href);
    await job.promise;
    return this._customOAuthSnapshot(job);
  }

  async cancelCustomOAuth(jobId) {
    const job = this.customOAuthJob;
    if (!job || job.id !== jobId) {
      throw new AccountImportError('指定的自定义网页授权不存在。', 'custom_oauth_not_found', 404);
    }
    if (PENDING_AUTH.has(job.status)) {
      job.controller.abort(new Error('cancelled'));
      await job.promise;
    }
    return this._customOAuthSnapshot(job);
  }

  _readLedger() {
    try {
      const parsed = JSON.parse(this.fs.readFileSync(this.ledgerFile, 'utf8'));
      if (parsed && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
        return { entries: parsed.entries };
      }
    } catch { /* ignore */ }
    return { entries: {} };
  }

  _writeLedger(ledger) {
    atomicWriteJson(this.fs, this.ledgerFile, ledger);
  }

  _allAccountsPresent(accountRefs = []) {
    if (!Array.isArray(accountRefs) || !accountRefs.length) return false;
    const cloudIds = new Set((this.accountStore?.list?.() || []).map((a) => a.id));
    const geminiIds = new Set((this.geminiStore?.list?.() || []).map((a) => a.id));
    return accountRefs.every((ref) => {
      if (!ref?.id) return false;
      return ref.providerType === 'gemini' ? geminiIds.has(ref.id) : cloudIds.has(ref.id);
    });
  }

  _inspectImportsDirectory() {
    const dir = this.importsDir;
    const result = {
      directory: dir,
      exists: false,
      readable: false,
      symlinkRejected: 0,
      hasOAuthClientFile: false,
      oauthClientEntries: [],
      accountEntries: [],
      rejectedDetails: []
    };
    if (!dir) return result;
    let rootStat;
    try {
      rootStat = this.fs.lstatSync(dir);
    } catch {
      return result;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return result;
    }
    result.exists = true;
    try {
      this.fs.readdirSync(dir);
      result.readable = true;
    } catch {
      return result;
    }

    let totalBytes = 0;
    const collectDir = (absDir, relPrefix) => {
      let names = [];
      try { names = this.fs.readdirSync(absDir).sort(); } catch { return; }
      for (const name of names) {
        if (name.startsWith('.')) continue;
        const absPath = path.join(absDir, name);
        const relKey = relPrefix ? `${relPrefix}/${name}` : name;
        let st;
        try { st = this.fs.lstatSync(absPath); } catch { continue; }
        if (st.isSymbolicLink()) {
          result.symlinkRejected += 1;
          result.rejectedDetails.push({ file: relKey, status: 'symlink_rejected', message: '拒绝读取符号链接文件或目录。' });
          continue;
        }
        if (st.isDirectory()) {
          if (!relPrefix && name === 'accounts') {
            collectDir(absPath, 'accounts');
          }
          continue;
        }
        if (!st.isFile() || !name.toLowerCase().endsWith('.json')) continue;
        if (totalBytes + st.size > IMPORTS_SCAN_LIMIT) {
          result.rejectedDetails.push({ file: relKey, status: 'too_large', message: '超出 /imports 总扫描体积上限（2 MiB）。' });
          continue;
        }
        let rawBuf;
        try { rawBuf = this.fs.readFileSync(absPath); } catch {
          result.rejectedDetails.push({ file: relKey, status: 'read_error', message: '读取文件失败。' });
          continue;
        }
        totalBytes += rawBuf.length;
        const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
        if (!relPrefix && (name === 'oauth-client.json' || name === 'oauth-clients.json')) {
          result.hasOAuthClientFile = true;
          result.oauthClientEntries.push({ file: relKey, bytes: rawBuf.length, sha256, rawBuf });
        } else {
          result.accountEntries.push({ file: relKey, bytes: rawBuf.length, sha256, rawBuf });
        }
      }
    };

    collectDir(dir, '');
    return result;
  }

  getSyncStatus() {
    const scan = this._inspectImportsDirectory();
    const ledger = this._readLedger();
    let pendingFiles = 0;
    let unchangedFiles = 0;
    const files = [];

    for (const item of scan.accountEntries) {
      const entry = ledger.entries[item.file];
      const unchanged = Boolean(entry && entry.sha256 === item.sha256 && this._allAccountsPresent(entry.accounts));
      if (unchanged) unchangedFiles += 1;
      else pendingFiles += 1;
      files.push({
        file: item.file,
        bytes: item.bytes,
        status: unchanged ? 'synced' : 'pending'
      });
    }
    for (const rej of scan.rejectedDetails) {
      files.push({ file: rej.file, bytes: 0, status: rej.status });
    }

    return {
      directory: scan.directory,
      exists: scan.exists,
      readable: scan.readable,
      totalFiles: scan.accountEntries.length,
      pendingFiles,
      unchangedFiles,
      symlinkRejected: scan.symlinkRejected,
      hasOAuthClientFile: scan.hasOAuthClientFile,
      files
    };
  }

  async syncImportsDir({
    defaultProviderType = 'cloudcode',
    verifyOnline = undefined,
    autoInitializeGemini = true
  } = {}) {
    return this._withImportLock(async () => {
      const scan = this._inspectImportsDirectory();
      if (!scan.exists || !scan.readable) {
        throw new AccountImportError(`挂载目录 ${scan.directory} 不存在或不可读。`, 'imports_dir_unavailable', 400);
      }

      const ledger = this._readLedger();
      let oauthClientsMerged = 0;
      const details = [...scan.rejectedDetails];
      let failed = scan.rejectedDetails.filter((d) => d.status !== 'symlink_rejected').length;

      for (const oc of scan.oauthClientEntries) {
        try {
          const parsed = JSON.parse(oc.rawBuf.toString('utf8'));
          const list = Array.isArray(parsed)
            ? parsed
            : (Array.isArray(parsed?.clients) ? parsed.clients : [parsed]);
          for (const item of list) {
            if (item && firstString(item.clientId, item.client_id) && firstString(item.clientSecret, item.client_secret)) {
              this._saveOAuthClientUnlocked(item);
              oauthClientsMerged += 1;
            }
          }
          details.push({ file: oc.file, status: 'oauth_client_merged', message: '已合并自定义 OAuth Client 凭证。' });
        } catch (err) {
          failed += 1;
          details.push({ file: oc.file, status: 'failed', message: sanitizeSecrets(err?.message || '解析 oauth-client.json 失败') });
        }
      }

      let imported = 0;
      let skippedUnchanged = 0;

      for (const item of scan.accountEntries) {
        const prev = ledger.entries[item.file];
        if (prev && prev.sha256 === item.sha256 && this._allAccountsPresent(prev.accounts)) {
          skippedUnchanged += 1;
          details.push({ file: item.file, status: 'skipped_unchanged', imported: 0, message: '文件 SHA-256 未变且账号在库，已跳过。' });
          continue;
        }
        try {
          const batch = await this._importJsonUnlocked({
            content: item.rawBuf.toString('utf8'),
            defaultProviderType,
            verifyOnline: verifyOnline === undefined ? true : Boolean(verifyOnline),
            autoDetectMode: verifyOnline === undefined,
            strictOffline: false,
            autoInitializeGemini
          });
          if (batch.succeeded > 0 && batch.failed === 0) {
            imported += batch.succeeded;
            ledger.entries[item.file] = {
              sha256: item.sha256,
              accounts: batch._importedAccounts,
              updatedAt: new Date(this.now()).toISOString()
            };
            details.push({ file: item.file, status: 'imported', imported: batch.succeeded, message: `成功导入 ${batch.succeeded} 个账号。` });
          } else if (batch.succeeded > 0) {
            imported += batch.succeeded;
            failed += batch.failed;
            ledger.entries[item.file] = {
              sha256: item.sha256,
              accounts: batch._importedAccounts,
              updatedAt: new Date(this.now()).toISOString()
            };
            details.push({ file: item.file, status: 'partial', imported: batch.succeeded, message: `成功 ${batch.succeeded} 个，失败 ${batch.failed} 个。` });
          } else {
            failed += Math.max(1, batch.failed);
            details.push({
              file: item.file,
              status: 'failed',
              imported: 0,
              message: batch.results[0]?.message || '文件内无有效可导入账号。'
            });
          }
        } catch (err) {
          failed += 1;
          details.push({
            file: item.file,
            status: 'failed',
            imported: 0,
            message: sanitizeSecrets(err?.message || '同步导入文件失败')
          });
        }
      }

      this._writeLedger(ledger);
      return {
        directory: scan.directory,
        scannedFiles: scan.accountEntries.length,
        imported,
        skippedUnchanged,
        symlinkRejected: scan.symlinkRejected,
        oauthClientsMerged,
        failed,
        details
      };
    });
  }

  async importManual(input = {}) {
    return this._withImportLock(async () => {
      const providerType = normalizeProviderType(input.providerType, 'cloudcode');
      const email = firstString(input.email);
      if (!isValidEmail(email)) {
        throw new AccountImportError('请输入合法的账号邮箱地址。', 'invalid_email', 400);
      }
      let refreshToken = firstString(input.refreshToken, input.refresh_token);
      let accessToken = firstString(input.accessToken, input.access_token);
      if (!refreshToken && !accessToken) {
        throw new AccountImportError('refreshToken 和 accessToken 至少需要填写一项。', 'missing_tokens', 400);
      }
      let subjectId = firstString(input.subjectId, input.subject_id);
      let projectId = firstString(input.projectId, input.project_id);
      let clientId = firstString(input.clientId, input.client_id);
      let clientSecret = firstString(input.clientSecret, input.client_secret);
      let expiresAt = '';
      if (input.expiresAt) {
        const dt = new Date(input.expiresAt);
        if (Number.isNaN(dt.valueOf())) {
          throw new AccountImportError('expiresAt 不是有效的时间格式。', 'invalid_expires_at', 400);
        }
        expiresAt = dt.toISOString();
      }

      const signal = AbortSignal.timeout(45_000);
      if (providerType === 'cloudcode' && !projectId) {
        if (!input.autoResolveProject) {
          throw new AccountImportError('Antigravity 账号必须填写 projectId（或勾选联网自动补全项目）。', 'missing_project_id', 400);
        }
        if (!accessToken && refreshToken) {
          const candidates = this._resolveCandidates('cloudcode', { clientId, clientSecret });
          const ex = await this._exchangeRefreshToken('cloudcode', refreshToken, candidates, signal);
          accessToken = ex.accessToken;
          refreshToken = ex.refreshToken;
          expiresAt = expiresAt || ex.expiresAt;
          clientId = clientId || ex.clientId;
          clientSecret = clientSecret || ex.clientSecret;
        }
        projectId = await this._discoverOrOnboardProject(accessToken, signal);
      }

      if (providerType === 'gemini' && !subjectId) {
        if (accessToken || refreshToken) {
          if (!accessToken && refreshToken) {
            const candidates = this._resolveCandidates('gemini', { clientId, clientSecret });
            const ex = await this._exchangeRefreshToken('gemini', refreshToken, candidates, signal);
            accessToken = ex.accessToken;
            refreshToken = ex.refreshToken;
            expiresAt = expiresAt || ex.expiresAt;
            clientId = clientId || ex.clientId;
            clientSecret = clientSecret || ex.clientSecret;
          }
          const user = await this._fetchUserInfo('gemini', accessToken, signal);
          subjectId = user.subjectId;
        }
        if (!subjectId) {
          throw new AccountImportError('Gemini 账号必须提供 subjectId（或有效的可联网校验令牌）。', 'missing_subject_id', 400);
        }
      }

      const weight = input.weight !== undefined && input.weight !== null && input.weight !== ''
        ? Number(input.weight)
        : 1;
      if (!Number.isFinite(weight) || weight < 1 || weight > 100) {
        throw new AccountImportError('账号权重必须是 1–100 之间的数值。', 'invalid_weight', 400);
      }

      const { saved, resumed } = await this._persistAccount(providerType, {
        email,
        subjectId,
        accessToken,
        refreshToken,
        expiresAt,
        projectId,
        clientId,
        clientSecret,
        weight: Math.round(weight),
        enabled: input.enabled !== false,
        markInitialized: Boolean(input.markInitialized),
        source: 'manual-form'
      }, {
        autoInitializeGemini: input.autoInitializeGemini !== false,
        allowGeminiAutoStart: true
      });

      return {
        ok: true,
        resumed,
        account: {
          id: saved.id,
          email: saved.email,
          emailMasked: maskEmail(saved.email),
          providerType,
          accountType: saved.accountType,
          projectId: saved.projectId || '',
          enabled: saved.enabled,
          weight: saved.weight,
          initializationComplete: providerType === 'gemini'
            ? Boolean(saved.providerMetadata?.initialization?.complete)
            : true
        }
      };
    });
  }

  async stop() {
    this.closed = true;
    if (this.customOAuthJob && PENDING_AUTH.has(this.customOAuthJob.status)) {
      await this.cancelCustomOAuth(this.customOAuthJob.id).catch(() => {});
    }
  }
}

function defaultSendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...headers
  });
  res.end(payload);
}

function resolveImporter(importerOrCtx) {
  if (importerOrCtx instanceof AccountImporter) return importerOrCtx;
  if (importerOrCtx?.accountImporter instanceof AccountImporter) return importerOrCtx.accountImporter;
  if (importerOrCtx && typeof importerOrCtx.importRefreshTokens === 'function') return importerOrCtx;
  throw new AccountImportError('账号导入服务尚未初始化。', 'importer_unavailable', 503);
}

async function readJsonBody(req, limitBytes, { allowEmpty = false } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limitBytes) {
      throw new AccountImportError('请求体超过允许的大小上限。', 'request_too_large', 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {};
    throw new AccountImportError('请求体不能为空。', 'empty_body', 400);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AccountImportError('请求体不是有效的 JSON。', 'invalid_json', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AccountImportError('请求体必须是 JSON 对象。', 'invalid_body_object', 400);
  }
  return parsed;
}

async function handleDashboardAccountImport(req, res, route, importerOrCtx, sendJson = defaultSendJson) {
  const requestUrl = new URL(req.url || route || '/', 'http://localhost');
  const pathname = (route || requestUrl.pathname).replace(/\/$/, '') || '/';
  if (pathname !== '/dashboard/accounts/import' && !pathname.startsWith('/dashboard/accounts/import/')) {
    return false;
  }

  const method = String(req.method || 'GET').toUpperCase();

  try {
    if (pathname === '/dashboard/accounts/import/ui.js') {
      if (method !== 'GET') {
        throw new AccountImportError('导入界面脚本仅支持 GET。', 'method_not_allowed', 405);
      }
      let jsContent;
      try {
        jsContent = fs.readFileSync(UI_SCRIPT_FILE, 'utf8');
      } catch {
        throw new AccountImportError('导入界面脚本文件不存在。', 'ui_script_missing', 404);
      }
      const buf = Buffer.from(jsContent, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store'
      });
      res.end(buf);
      return true;
    }

    const importer = resolveImporter(importerOrCtx);

    if (pathname === '/dashboard/accounts/import/refresh-tokens') {
      if (method !== 'POST') throw new AccountImportError('Refresh Token 导入仅支持 POST。', 'method_not_allowed', 405);
      const body = await readJsonBody(req, SMALL_BODY_LIMIT);
      const result = await importer.importRefreshTokens(body);
      sendJson(res, 200, result, NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/accounts/import/json') {
      if (method !== 'POST') throw new AccountImportError('JSON 批量导入仅支持 POST。', 'method_not_allowed', 405);
      const {
        content,
        defaultProviderType,
        verifyOnline,
        clientId,
        clientSecret,
        oauthClientRecordId,
        autoInitializeGemini
      } = await readJsonBody(req, JSON_IMPORT_LIMIT);
      const { _importedAccounts, ...publicResult } = await importer.importJson({
        content,
        defaultProviderType,
        verifyOnline,
        clientId,
        clientSecret,
        oauthClientRecordId,
        autoInitializeGemini
      });
      sendJson(res, 200, publicResult, NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/accounts/import/oauth-clients') {
      if (method === 'GET') {
        sendJson(res, 200, importer.listOAuthClients(), NO_STORE_HEADERS);
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, SMALL_BODY_LIMIT);
        sendJson(res, 200, await importer.saveOAuthClient(body), NO_STORE_HEADERS);
        return true;
      }
      throw new AccountImportError('OAuth Client 管理接口仅支持 GET 或 POST。', 'method_not_allowed', 405);
    }

    const clientDeleteMatch = pathname.match(/^\/dashboard\/accounts\/import\/oauth-clients\/([^/]+)$/);
    if (clientDeleteMatch) {
      if (method !== 'DELETE') throw new AccountImportError('删除 OAuth Client 仅支持 DELETE。', 'method_not_allowed', 405);
      const clientRecordId = decodeURIComponent(clientDeleteMatch[1]);
      sendJson(res, 200, await importer.deleteOAuthClient(clientRecordId), NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/accounts/import/custom-oauth/start') {
      if (method !== 'POST') throw new AccountImportError('启动自定义网页授权仅支持 POST。', 'method_not_allowed', 405);
      const body = await readJsonBody(req, SMALL_BODY_LIMIT, { allowEmpty: true });
      const snap = await importer.startCustomOAuth(body);
      sendJson(res, 200, snap, NO_STORE_HEADERS);
      return true;
    }

    const oauthCallbackMatch = pathname.match(/^\/dashboard\/accounts\/import\/custom-oauth\/([a-f0-9]{48})\/callback$/);
    if (oauthCallbackMatch) {
      if (method !== 'POST') throw new AccountImportError('提交自定义授权回调仅支持 POST。', 'method_not_allowed', 405);
      const body = await readJsonBody(req, SMALL_BODY_LIMIT);
      const snap = await importer.submitCustomOAuth(oauthCallbackMatch[1], body.callbackUrl);
      sendJson(res, 200, snap, NO_STORE_HEADERS);
      return true;
    }

    const oauthStatusAliasMatch = pathname.match(/^\/dashboard\/accounts\/import\/custom-oauth\/status\/([a-f0-9]{48})$/);
    if (oauthStatusAliasMatch) {
      if (method !== 'GET') throw new AccountImportError('查询自定义授权状态仅支持 GET。', 'method_not_allowed', 405);
      sendJson(res, 200, importer.getCustomOAuth(oauthStatusAliasMatch[1]), NO_STORE_HEADERS);
      return true;
    }

    const oauthJobMatch = pathname.match(/^\/dashboard\/accounts\/import\/custom-oauth\/([a-f0-9]{48})$/);
    if (oauthJobMatch) {
      if (method === 'GET') {
        sendJson(res, 200, importer.getCustomOAuth(oauthJobMatch[1]), NO_STORE_HEADERS);
        return true;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await importer.cancelCustomOAuth(oauthJobMatch[1]), NO_STORE_HEADERS);
        return true;
      }
      throw new AccountImportError('自定义网页授权任务接口仅支持 GET 或 DELETE。', 'method_not_allowed', 405);
    }

    if (pathname === '/dashboard/accounts/import/sync-status') {
      if (method !== 'GET') throw new AccountImportError('查看同步目录状态仅支持 GET。', 'method_not_allowed', 405);
      sendJson(res, 200, importer.getSyncStatus(), NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/accounts/import/sync-dir') {
      if (method !== 'POST') throw new AccountImportError('触发目录扫描同步仅支持 POST。', 'method_not_allowed', 405);
      const body = await readJsonBody(req, SMALL_BODY_LIMIT, { allowEmpty: true });
      sendJson(res, 200, await importer.syncImportsDir(body), NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/accounts/import/manual') {
      if (method !== 'POST') throw new AccountImportError('手动直填凭据导入仅支持 POST。', 'method_not_allowed', 405);
      const body = await readJsonBody(req, SMALL_BODY_LIMIT);
      sendJson(res, 200, await importer.importManual(body), NO_STORE_HEADERS);
      return true;
    }

    throw new AccountImportError(`未知或不支持的账号导入接口: ${pathname}`, 'method_not_allowed', 405);
  } catch (error) {
    const rawStatus = Number(error?.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    const code = String(error?.code || (status === 405 ? 'method_not_allowed' : 'account_import_error'));
    sendJson(res, status, {
      error: {
        type: code,
        code,
        message: sanitizeSecrets(error?.message || '账号导入请求处理失败。')
      }
    }, NO_STORE_HEADERS);
    return true;
  }
}

module.exports = {
  AccountImporter,
  AccountImportError,
  handleDashboardAccountImport,
  maskSecret,
  maskEmail
};
