'use strict';
// src/call-log-store.js — 真实模型调用链路追踪（AsyncLocalStorage）、深度脱敏、JSONL 三分片轮转、多维检索与导出。
// 本文件经 /app/local-src 覆盖层注入每个 release；数据落盘于 <configDir>/logs/。

const { AsyncLocalStorage } = require('node:async_hooks');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

let BaseError = Error;
try {
  const { GatewayError } = require('./protocol');
  if (typeof GatewayError === 'function') BaseError = GatewayError;
} catch { /* fallback to Error in isolated unit environments */ }

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_RING_SIZE = 500;
const DEFAULT_MAX_PREVIEW_CHARS = 4000;
const MIN_PREVIEW_CHARS = 500;
const MAX_PREVIEW_CHARS = 16000;
const MAX_ATTEMPTS = 16;
const MAX_SCAN_LINES = 20000;
const ERROR_MESSAGE_MAX_CHARS = 2000;
const ERROR_DETAILS_MAX_CHARS = 16000;
const RAW_REDACT_CAP = 262144;
const TRUNCATED_SUFFIX = '...[已截断]';

const SENSITIVE_KEY_RE = /^(?:authorization|proxy-authorization|cookies?|set-cookie|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?key|x-api-key|x-goog-api-key|(?:robin[_-]?)?server[_-]?token|x-server-token|sapisid|geminiwindows|password|secret|private[_-]?key)$/i;

class CallLogError extends BaseError {
  constructor(message, code = 'invalid_call_log_request', status = 400) {
    super(message, { code, status });
    this.name = 'CallLogError';
    this.code = code;
    this.status = status;
  }
}

function redactText(value) {
  if (value == null) return '';
  let text = String(value);
  if (!text) return '';
  if (text.length > RAW_REDACT_CAP) text = text.slice(0, RAW_REDACT_CAP);
  return text
    .replace(/(SAPISID(?:1P|3P)?HASH\s+)[a-z0-9_.-]+/gi, '$1[REDACTED]')
    .replace(/((?:__Secure-(?:[13]P(?:SID(?:TS|CC)?|APISID)|STRP)|SAPISID|APISID|HSID|SSID|SIDCC|SID)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?)[^\s,;&}\\"']+/g, '$1[REDACTED]')
    .replace(/(bearer\s+)[a-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/((?:\\?["'])(?:cookies?|set-cookie)(?:\\?["'])\s*:\s*(?:\\?["']))([^"\\]*(?:\\.[^"\\]*)*)((?:\\?["']))/gi, '$1[REDACTED]$3')
    .replace(/((?:^|[\r\n])\s*(?:cookie|set-cookie)\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?key|x-api-key|x-goog-api-key|authorization|proxy-authorization|(?:robin[_-]?)?server[_-]?token|x-server-token)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?)[^\s,;&}\\"']+/gi, '$1[REDACTED]')
    .replace(/\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/gi, '[REDACTED]')
    .replace(/\bya29\.[a-z0-9._-]+\b/gi, '[REDACTED]')
    .replace(/\bGOCSPX-[a-z0-9_-]+\b/gi, '[REDACTED]')
    .replace(/\b1\/\/0[a-z0-9_-]{6,}\b/gi, '[REDACTED]');
}

function redactDeep(value, { maxDepth = 8, maxStringLen = 0 } = {}, depth = 0, seen = new WeakSet()) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const cleaned = redactText(value);
    if (maxStringLen > 0 && cleaned.length > maxStringLen) {
      return `${cleaned.slice(0, maxStringLen)}${TRUNCATED_SUFFIX}`;
    }
    return cleaned;
  }
  if (depth > maxDepth) return '[TRUNCATED]';
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (value instanceof Error) {
      return {
        name: redactText(value.name || 'Error'),
        code: redactText(value.code || ''),
        status: Number(value.status) || 0,
        message: redactText(value.message || String(value)),
        details: redactText(value.details || '')
      };
    }
    if (Array.isArray(value)) {
      return value.slice(0, 200).map((item) => redactDeep(item, { maxDepth, maxStringLen }, depth + 1, seen));
    }
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 200)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactDeep(item, { maxDepth, maxStringLen }, depth + 1, seen);
      }
    }
    return out;
  }
  return redactText(value);
}

function truncatePreview(value, maxChars = DEFAULT_MAX_PREVIEW_CHARS) {
  const clean = redactText(value == null ? '' : String(value));
  const limit = Math.max(1, Number(maxChars) || DEFAULT_MAX_PREVIEW_CHARS);
  return clean.length > limit ? `${clean.slice(0, limit)}${TRUNCATED_SUFFIX}` : clean;
}

function formatRedactedDetails(raw, maxChars = ERROR_DETAILS_MAX_CHARS) {
  if (raw == null || raw === '') return '';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          return truncatePreview(JSON.stringify(redactDeep(parsed)), maxChars);
        }
      } catch { /* fall through to text redaction */ }
    }
    return truncatePreview(raw, maxChars);
  }
  if (typeof raw === 'object') {
    try {
      return truncatePreview(JSON.stringify(redactDeep(raw)), maxChars);
    } catch {
      return truncatePreview(String(raw), maxChars);
    }
  }
  return truncatePreview(String(raw), maxChars);
}

function extractSystemText(normalized) {
  if (!normalized || typeof normalized !== 'object') return '';
  const src = normalized.system ?? normalized.instructions ?? '';
  if (typeof src === 'string') return src;
  if (Array.isArray(src)) {
    return src.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') return String(part.text ?? part.content ?? '');
      return '';
    }).filter(Boolean).join('\n');
  }
  if (src && typeof src === 'object') return JSON.stringify(src);
  return '';
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return String(message ?? '');
  if (typeof message.text === 'string' && message.text) return message.text;
  if (typeof message.content === 'string' && message.content) return message.content;
  const blocks = Array.isArray(message.parts) ? message.parts
    : Array.isArray(message.content) ? message.content : null;
  if (!blocks) return '';
  return blocks.map((part) => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    if (typeof part.text === 'string') return part.text;
    if (part.type === 'tool_call' || part.type === 'tool_use' || part.type === 'function_call') {
      return `[tool_call:${part.name || ''}]`;
    }
    if (part.type === 'tool_result' || part.type === 'function_call_output') {
      return `[tool_result:${part.name || part.id || ''}] ${typeof part.content === 'string' ? part.content : ''}`.trim();
    }
    if (part.mediaType || part.mimeType) {
      return `[media:${part.mediaType || part.mimeType}]`;
    }
    return '';
  }).filter(Boolean).join('\n');
}

function buildRequestPreview(normalized, maxPreviewChars) {
  if (!normalized || typeof normalized !== 'object') return null;
  const system = truncatePreview(extractSystemText(normalized), maxPreviewChars);
  const rawMessages = Array.isArray(normalized.messages) ? normalized.messages.slice(0, 60) : [];
  const messages = rawMessages.map((msg) => ({
    role: redactText(msg?.role || 'user').slice(0, 32),
    text: truncatePreview(extractMessageText(msg), maxPreviewChars)
  }));
  const rawTools = Array.isArray(normalized.tools) ? normalized.tools.slice(0, 64) : [];
  const toolNames = rawTools
    .map((tool) => redactText(tool?.name || tool?.function?.name || tool?.type || '').trim())
    .filter(Boolean);
  const generationConfig = normalized.generationConfig && typeof normalized.generationConfig === 'object'
    ? redactDeep(normalized.generationConfig, { maxDepth: 4, maxStringLen: maxPreviewChars })
    : {};
  return {
    system,
    messages,
    toolNames,
    generationConfig
  };
}

function buildResponsePreview(result, maxPreviewChars) {
  if (!result || typeof result !== 'object') {
    return { text: '', thinking: '', toolCalls: [], finishReason: '' };
  }
  const rawText = typeof result.text === 'string'
    ? result.text
    : (result.mimeType ? `[image:${result.mimeType}]` : '');
  const rawThinking = typeof result.thinking === 'string' ? result.thinking : '';
  const rawToolCalls = Array.isArray(result.toolCalls) ? result.toolCalls.slice(0, 32) : [];
  const toolCalls = rawToolCalls.map((tc) => ({
    ...(tc?.id ? { id: redactText(tc.id) } : {}),
    name: redactText(tc?.name || tc?.function?.name || ''),
    arguments: truncatePreview(
      typeof tc?.arguments === 'string'
        ? tc.arguments
        : JSON.stringify(redactDeep(tc?.arguments ?? tc?.input ?? {})),
      maxPreviewChars
    )
  }));
  const finishReason = redactText(result.finishReason || result.stop_reason || '');
  return {
    text: truncatePreview(rawText, maxPreviewChars),
    thinking: truncatePreview(rawThinking, maxPreviewChars),
    toolCalls,
    finishReason
  };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 };
  }
  const inputTokens = Math.max(0, Math.round(Number(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens) || 0));
  const outputTokens = Math.max(0, Math.round(Number(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens) || 0));
  const thinkingTokens = Math.max(0, Math.round(Number(raw.thinkingTokens ?? raw.thinking_tokens ?? raw.reasoning_tokens) || 0));
  const cachedTokens = Math.max(0, Math.round(Number(raw.cachedTokens ?? raw.cache_read_tokens ?? raw.cache_read_input_tokens) || 0));
  const explicitTotal = Math.max(0, Math.round(Number(raw.totalTokens ?? raw.total_tokens) || 0));
  const totalTokens = explicitTotal || (inputTokens + outputTokens + thinkingTokens);
  return { inputTokens, outputTokens, thinkingTokens, cachedTokens, totalTokens };
}

function sanitizeCsvCell(value) {
  if (value == null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const clean = redactText(typeof value === 'string' ? value : JSON.stringify(redactDeep(value)));
  if (!clean) return '';
  if (/^[=+\-@\t\r]/.test(clean) || /^\s+[=+\-@]/.test(clean)) {
    return `'${clean}`;
  }
  return clean;
}

function encodeCsvCell(value) {
  const safe = sanitizeCsvCell(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function encodeCsvRow(cells) {
  return cells.map(encodeCsvCell).join(',');
}

function sanitizeLoadedSettings(raw) {
  const base = {
    capturePayloads: false,
    maxPreviewChars: DEFAULT_MAX_PREVIEW_CHARS,
    updatedAt: ''
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  if (typeof raw.capturePayloads === 'boolean') base.capturePayloads = raw.capturePayloads;
  if (typeof raw.maxPreviewChars === 'number' && Number.isInteger(raw.maxPreviewChars)
    && raw.maxPreviewChars >= MIN_PREVIEW_CHARS && raw.maxPreviewChars <= MAX_PREVIEW_CHARS) {
    base.maxPreviewChars = raw.maxPreviewChars;
  }
  if (typeof raw.updatedAt === 'string') base.updatedAt = raw.updatedAt;
  return base;
}

function matchesStatusFilter(entry, rawFilter) {
  const filter = String(rawFilter || '').trim().toLowerCase();
  if (!filter || filter === 'all') return true;
  if (filter === 'retry') {
    return (Number(entry.attemptCount) || 0) > 1 || (Array.isArray(entry.attempts) && entry.attempts.length > 1);
  }
  if (filter === 'ok' || filter === 'success') return entry.ok === true;
  if (filter === 'error' || filter === 'failed') return entry.ok === false;
  const code = Number(entry.status) || 0;
  if (/^[2345]xx$/.test(filter)) {
    const hundreds = Number(filter[0]) * 100;
    return code >= hundreds && code < hundreds + 100;
  }
  const exact = Number(filter);
  if (Number.isInteger(exact) && exact > 0) return code === exact;
  return false;
}

function matchesCallQuery(entry, needle) {
  if (!needle) return true;
  const haystacks = [
    entry.id,
    entry.source,
    entry.route,
    entry.protocol,
    entry.ip,
    entry.clientLabel,
    entry.requestedModel,
    entry.effectiveModel,
    entry.upstreamModel,
    entry.providerType,
    entry.accountId,
    entry.accountEmail,
    String(entry.status || '')
  ];
  if (entry.error) {
    haystacks.push(entry.error.code, entry.error.message, entry.error.details, String(entry.error.status || ''));
  }
  if (Array.isArray(entry.attempts)) {
    for (const att of entry.attempts) {
      haystacks.push(
        att.accountId,
        att.accountEmail,
        att.model,
        att.category,
        att.errorCode,
        att.errorMessage,
        att.errorDetails,
        String(att.status || '')
      );
    }
  }
  if (entry.requestPreview) {
    haystacks.push(entry.requestPreview.system);
    if (Array.isArray(entry.requestPreview.toolNames)) haystacks.push(...entry.requestPreview.toolNames);
    if (Array.isArray(entry.requestPreview.messages)) {
      for (const msg of entry.requestPreview.messages) haystacks.push(msg.text);
    }
  }
  if (entry.responsePreview) {
    haystacks.push(entry.responsePreview.text, entry.responsePreview.thinking, entry.responsePreview.finishReason);
    if (Array.isArray(entry.responsePreview.toolCalls)) {
      for (const tc of entry.responsePreview.toolCalls) haystacks.push(tc.name, tc.arguments);
    }
  }
  return haystacks.some((val) => typeof val === 'string' && val.toLowerCase().includes(needle));
}

function computeCallStats(items) {
  const totalCalls = items.length;
  if (totalCalls === 0) {
    return {
      totalCalls: 0,
      successCount: 0,
      errorCount: 0,
      successRate: 0,
      retryCount: 0,
      avgLatencyMs: 0,
      avgTtfbMs: 0
    };
  }
  let successCount = 0;
  let retryCount = 0;
  let latencySum = 0;
  let ttfbSum = 0;
  let ttfbCount = 0;

  for (const item of items) {
    if (item.ok) successCount += 1;
    if ((Number(item.attemptCount) || 0) > 1 || (Array.isArray(item.attempts) && item.attempts.length > 1)) {
      retryCount += 1;
    }
    latencySum += Math.max(0, Number(item.latencyMs) || 0);
    if (typeof item.ttfbMs === 'number' && Number.isFinite(item.ttfbMs) && item.ttfbMs >= 0) {
      ttfbSum += item.ttfbMs;
      ttfbCount += 1;
    }
  }
  const errorCount = totalCalls - successCount;
  const successRate = Math.round((successCount / totalCalls) * 1000) / 10;
  const avgLatencyMs = Math.round(latencySum / totalCalls);
  const avgTtfbMs = ttfbCount > 0 ? Math.round(ttfbSum / ttfbCount) : 0;

  return {
    totalCalls,
    successCount,
    errorCount,
    successRate,
    retryCount,
    avgLatencyMs,
    avgTtfbMs
  };
}

class CallLogStore {
  constructor({
    configDir,
    fsImpl = fs,
    now = () => Date.now(),
    maxBytes = DEFAULT_MAX_BYTES,
    maxRingSize = DEFAULT_MAX_RING_SIZE
  } = {}) {
    if (!configDir) throw new Error('CallLogStore requires configDir');
    this.configDir = configDir;
    this.logsDir = path.join(configDir, 'logs');
    this.file = path.join(this.logsDir, 'model-calls.jsonl');
    this.rotatedFile1 = `${this.file}.1`;
    this.rotatedFile2 = `${this.file}.2`;
    this.settingsFile = path.join(this.logsDir, 'settings.json');
    this.diagnosticsFile = path.join(this.logsDir, 'auth-diagnostics.jsonl');
    this.diagnosticsRotatedFile1 = `${this.diagnosticsFile}.1`;

    this.fs = fsImpl;
    this.now = now;
    const parsedMaxBytes = Number(maxBytes);
    this.maxBytes = Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0 ? Math.floor(parsedMaxBytes) : DEFAULT_MAX_BYTES;
    const parsedRing = Number(maxRingSize);
    this.maxRingSize = Number.isFinite(parsedRing) && parsedRing > 0 ? Math.floor(parsedRing) : DEFAULT_MAX_RING_SIZE;

    this.als = new AsyncLocalStorage();
    this.seq = 0;
    this.ring = [];
    this._settings = this._loadSettings();
    this._bootstrapFromDisk();
  }

  _loadSettings() {
    try {
      const raw = JSON.parse(this.fs.readFileSync(this.settingsFile, 'utf8'));
      return sanitizeLoadedSettings(raw);
    } catch {
      return sanitizeLoadedSettings(null);
    }
  }

  _bootstrapFromDisk() {
    try {
      const recent = this._scanJsonlFiles([this.file, this.rotatedFile1, this.rotatedFile2], Math.max(this.maxRingSize, 1000));
      let maxSeq = 0;
      for (const item of recent) {
        const s = Number(item?.seq) || 0;
        if (s > maxSeq) maxSeq = s;
      }
      this.seq = maxSeq;
      const chronological = recent
        .slice(0, this.maxRingSize)
        .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
      this.ring = chronological;
    } catch {
      this.seq = 0;
      this.ring = [];
    }
  }

  _scanJsonlFiles(files, maxLines = MAX_SCAN_LINES) {
    const results = [];
    let scanned = 0;
    for (const filePath of files) {
      if (scanned >= maxLines) break;
      let content = '';
      try {
        content = this.fs.readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      if (!content) continue;
      const lines = content.split('\n');
      for (let i = lines.length - 1; i >= 0 && scanned < maxLines; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        scanned += 1;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            results.push(redactDeep(parsed));
          }
        } catch { /* skip malformed line */ }
      }
    }
    return results;
  }

  settings() {
    return {
      capturePayloads: Boolean(this._settings.capturePayloads),
      maxPreviewChars: this._settings.maxPreviewChars,
      updatedAt: this._settings.updatedAt || ''
    };
  }

  updateSettings(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new CallLogError('日志设置请求体必须是对象。', 'invalid_log_settings', 400);
    }
    const next = { ...this.settings() };
    if (patch.capturePayloads !== undefined) {
      if (typeof patch.capturePayloads !== 'boolean') {
        throw new CallLogError('capturePayloads 必须是布尔值。', 'invalid_log_settings', 400);
      }
      next.capturePayloads = patch.capturePayloads;
    }
    if (patch.maxPreviewChars !== undefined) {
      if (typeof patch.maxPreviewChars !== 'number' || !Number.isInteger(patch.maxPreviewChars)
        || patch.maxPreviewChars < MIN_PREVIEW_CHARS || patch.maxPreviewChars > MAX_PREVIEW_CHARS) {
        throw new CallLogError(
          `maxPreviewChars 必须是 [${MIN_PREVIEW_CHARS}, ${MAX_PREVIEW_CHARS}] 范围内的整数。`,
          'invalid_log_settings',
          400
        );
      }
      next.maxPreviewChars = patch.maxPreviewChars;
    }
    next.updatedAt = new Date(this.now()).toISOString();

    this.fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
    const temporary = `${this.settingsFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      this.fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') this.fs.chmodSync?.(temporary, 0o600);
      this.fs.renameSync(temporary, this.settingsFile);
    } catch (err) {
      try { this.fs.rmSync?.(temporary, { force: true }); } catch { /* ignore cleanup error */ }
      throw err;
    }

    this._settings = next;
    return { ...next };
  }

  diskStats() {
    const callFiles = [this.file, this.rotatedFile1, this.rotatedFile2];
    let diskBytes = 0;
    let fileCount = 0;
    for (const f of callFiles) {
      try {
        const st = this.fs.statSync(f);
        if (st.isFile()) {
          diskBytes += st.size;
          fileCount += 1;
        }
      } catch { /* file absent */ }
    }
    let diagnosticBytes = 0;
    let diagnosticFileCount = 0;
    for (const f of [this.diagnosticsFile, this.diagnosticsRotatedFile1]) {
      try {
        const st = this.fs.statSync(f);
        if (st.isFile()) {
          diagnosticBytes += st.size;
          diagnosticFileCount += 1;
        }
      } catch { /* file absent */ }
    }
    return {
      diskBytes,
      fileCount,
      diagnosticBytes,
      diagnosticFileCount
    };
  }

  currentContext() {
    return this.als.getStore() || null;
  }

  runWithContext(initialFields, fn) {
    if (typeof initialFields === 'function') {
      fn = initialFields;
      initialFields = {};
    }
    const fields = initialFields && typeof initialFields === 'object' ? initialFields : {};
    let ctx;
    try {
      const startedAt = Number(fields.startedAt) || this.now();
      ctx = {
        id: String(fields.id || crypto.randomUUID()),
        startedAt,
        seq: 0,
        source: redactText(fields.source || 'client'),
        route: redactText(fields.route || ''),
        protocol: redactText(fields.protocol || ''),
        stream: Boolean(fields.stream),
        ip: redactText(fields.ip || ''),
        clientLabel: redactText(fields.clientLabel || ''),
        requestedModel: redactText(fields.requestedModel || ''),
        effectiveModel: redactText(fields.effectiveModel || ''),
        upstreamModel: redactText(fields.upstreamModel || ''),
        providerType: redactText(fields.providerType || ''),
        accountId: redactText(fields.accountId || ''),
        accountEmail: redactText(fields.accountEmail || ''),
        attempts: [],
        totalAttempts: 0,
        firstByteAt: 0,
        ttfbMs: null,
        payloadCaptured: false,
        requestPreview: null,
        finalized: false,
        autoFinalize: fields.autoFinalize ?? false
      };
    } catch {
      return fn(null);
    }

    const onSuccess = (returnValue) => {
      try {
        if (!ctx.finalized && ctx.autoFinalize) {
          const extra = typeof ctx.autoFinalize === 'function'
            ? ctx.autoFinalize(returnValue, ctx)
            : {};
          if (extra !== false && !ctx.finalized) {
            this._finalizeSuccess(ctx, extra && typeof extra === 'object' ? extra : {});
          }
        }
      } catch { /* logging must never affect business return */ }
      return returnValue;
    };

    const onError = (err) => {
      try {
        if (!ctx.finalized) {
          this._finalizeError(ctx, err);
        }
      } catch { /* logging must never mask original error */ }
      throw err;
    };

    return this.als.run(ctx, () => {
      try {
        const out = fn(ctx);
        if (out && typeof out.then === 'function') {
          return out.then(onSuccess, onError);
        }
        return onSuccess(out);
      } catch (err) {
        return onError(err);
      }
    });
  }

  setModels(fields = {}) {
    try {
      const ctx = this.currentContext();
      if (!ctx || ctx.finalized || !fields || typeof fields !== 'object') return;
      if (fields.requestedModel !== undefined) ctx.requestedModel = redactText(fields.requestedModel);
      if (fields.effectiveModel !== undefined) ctx.effectiveModel = redactText(fields.effectiveModel);
      if (fields.upstreamModel !== undefined) ctx.upstreamModel = redactText(fields.upstreamModel);
      if (fields.providerType !== undefined) ctx.providerType = redactText(fields.providerType);
      if (fields.stream !== undefined) ctx.stream = Boolean(fields.stream);
      if (fields.clientLabel !== undefined) ctx.clientLabel = redactText(fields.clientLabel);
      if (fields.route !== undefined) ctx.route = redactText(fields.route);
      if (fields.protocol !== undefined) ctx.protocol = redactText(fields.protocol);
      if (fields.source !== undefined) ctx.source = redactText(fields.source);
    } catch { /* silent */ }
  }

  recordRequest(normalized) {
    try {
      const ctx = this.currentContext();
      if (!ctx || ctx.finalized || !normalized || typeof normalized !== 'object') return;
      if (normalized.stream === true) ctx.stream = true;
      if (!ctx.requestedModel && normalized.model) ctx.requestedModel = redactText(normalized.model);

      const { capturePayloads, maxPreviewChars } = this.settings();
      if (!capturePayloads) {
        ctx.payloadCaptured = false;
        ctx.requestPreview = null;
        return;
      }
      ctx.payloadCaptured = true;
      ctx.requestPreview = buildRequestPreview(normalized, maxPreviewChars);
    } catch { /* silent */ }
  }

  markFirstByte() {
    try {
      const ctx = this.currentContext();
      if (!ctx || ctx.finalized) return;
      if (ctx.ttfbMs !== null) return;
      const at = this.now();
      ctx.firstByteAt = at;
      ctx.ttfbMs = Math.max(0, Math.round(at - ctx.startedAt));
    } catch { /* silent */ }
  }

  recordAttempt(attemptInfo = {}) {
    try {
      const ctx = this.currentContext();
      if (!ctx || ctx.finalized || !attemptInfo || typeof attemptInfo !== 'object') return;
      ctx.totalAttempts += 1;
      if (ctx.attempts.length >= MAX_ATTEMPTS) return;

      const ok = Boolean(attemptInfo.ok);
      const attempt = {
        attempt: Number(attemptInfo.attempt) > 0 ? Math.round(Number(attemptInfo.attempt)) : ctx.totalAttempts,
        accountId: redactText(attemptInfo.accountId || ''),
        accountEmail: redactText(attemptInfo.accountEmail || attemptInfo.email || ''),
        providerType: redactText(attemptInfo.providerType || ctx.providerType || ''),
        model: redactText(attemptInfo.model || ctx.upstreamModel || ctx.effectiveModel || ctx.requestedModel || ''),
        durationMs: Math.max(0, Math.round(Number(attemptInfo.durationMs) || 0)),
        ok,
        status: Number(attemptInfo.status) || (ok ? 200 : 0)
      };

      if (!ok) {
        attempt.category = redactText(attemptInfo.category || '');
        attempt.errorCode = redactText(attemptInfo.errorCode || attemptInfo.code || '');
        attempt.errorMessage = truncatePreview(attemptInfo.errorMessage || attemptInfo.message || '', ERROR_MESSAGE_MAX_CHARS);
        attempt.errorDetails = formatRedactedDetails(attemptInfo.errorDetails ?? attemptInfo.details ?? '');
      }

      ctx.attempts.push(attempt);
    } catch { /* silent */ }
  }

  finishSuccess(options = {}) {
    try {
      return this._finalizeSuccess(this.currentContext(), options);
    } catch {
      return null;
    }
  }

  finishError(error, options = {}) {
    try {
      return this._finalizeError(this.currentContext(), error, options);
    } catch {
      return null;
    }
  }

  _finalizeSuccess(ctx, {
    status = 200,
    accountId,
    accountEmail,
    providerType,
    usage,
    result,
    responsePreview
  } = {}) {
    if (!ctx || ctx.finalized) return null;
    ctx.finalized = true;

    const finishedAt = this.now();
    const latencyMs = Math.max(0, Math.round(finishedAt - ctx.startedAt));
    const resolvedStatus = Number(status) || 200;

    // Ruling L-1: 未经过池循环但显式传入非空 accountId 时，自动补入 1 条成功 attempt
    const explicitAccountId = accountId != null ? String(accountId).trim() : '';
    if (ctx.attempts.length === 0 && explicitAccountId) {
      ctx.attempts.push({
        attempt: 1,
        accountId: redactText(explicitAccountId),
        accountEmail: redactText(accountEmail || ctx.accountEmail || ''),
        providerType: redactText(providerType || ctx.providerType || ''),
        model: redactText(ctx.upstreamModel || ctx.effectiveModel || ctx.requestedModel || ''),
        durationMs: latencyMs,
        ok: true,
        status: resolvedStatus
      });
      ctx.totalAttempts = Math.max(ctx.totalAttempts, 1);
    }

    const winningAttempt = [...ctx.attempts].reverse().find((a) => a.ok) || ctx.attempts.at(-1) || null;
    const finalAccountId = redactText(explicitAccountId || result?.accountId || winningAttempt?.accountId || ctx.accountId || '');
    const finalAccountEmail = redactText(accountEmail || result?.accountEmail || winningAttempt?.accountEmail || ctx.accountEmail || '');
    const finalProviderType = redactText(providerType || result?.providerType || winningAttempt?.providerType || ctx.providerType || '');

    const { capturePayloads, maxPreviewChars } = this.settings();
    const payloadCaptured = Boolean(capturePayloads);

    const entry = {
      seq: ++this.seq,
      id: ctx.id,
      ts: new Date(finishedAt).toISOString(),
      source: ctx.source || 'client',
      route: ctx.route || '',
      protocol: ctx.protocol || '',
      stream: Boolean(ctx.stream),
      ip: ctx.ip || '',
      clientLabel: ctx.clientLabel || '',
      requestedModel: ctx.requestedModel || '',
      effectiveModel: ctx.effectiveModel || ctx.requestedModel || '',
      upstreamModel: ctx.upstreamModel || ctx.effectiveModel || ctx.requestedModel || '',
      providerType: finalProviderType,
      accountId: finalAccountId,
      accountEmail: finalAccountEmail,
      attemptCount: Math.max(ctx.totalAttempts, ctx.attempts.length),
      attempts: ctx.attempts,
      status: resolvedStatus,
      ok: resolvedStatus >= 200 && resolvedStatus < 400,
      ttfbMs: ctx.ttfbMs,
      latencyMs,
      usage: normalizeUsage(usage || result?.usage),
      error: null,
      payloadCaptured,
      requestPreview: payloadCaptured ? ctx.requestPreview : null,
      responsePreview: payloadCaptured
        ? (responsePreview
          ? redactDeep(responsePreview, { maxDepth: 5, maxStringLen: maxPreviewChars })
          : buildResponsePreview(result, maxPreviewChars))
        : null
    };

    this._appendEntry(entry);
    return entry;
  }

  _finalizeError(ctx, error, {
    status,
    accountId,
    accountEmail,
    providerType,
    usage,
    responsePreview
  } = {}) {
    if (!ctx || ctx.finalized) return null;
    ctx.finalized = true;

    const finishedAt = this.now();
    const latencyMs = Math.max(0, Math.round(finishedAt - ctx.startedAt));
    const lastAttempt = ctx.attempts.at(-1) || null;
    const resolvedStatus = Number(status) || Number(error?.status) || Number(lastAttempt?.status) || 500;

    const finalAccountId = redactText(accountId || lastAttempt?.accountId || ctx.accountId || '');
    const finalAccountEmail = redactText(accountEmail || lastAttempt?.accountEmail || ctx.accountEmail || '');
    const finalProviderType = redactText(providerType || lastAttempt?.providerType || ctx.providerType || '');

    const { capturePayloads, maxPreviewChars } = this.settings();
    const payloadCaptured = Boolean(capturePayloads);

    const errObj = {
      code: redactText(error?.code || error?.cause?.code || lastAttempt?.errorCode || error?.name || 'gateway_error'),
      status: resolvedStatus,
      message: truncatePreview(error?.message || String(error || 'Unknown error'), ERROR_MESSAGE_MAX_CHARS),
      details: formatRedactedDetails(error?.details ?? error?.cause?.message ?? lastAttempt?.errorDetails ?? '')
    };

    const entry = {
      seq: ++this.seq,
      id: ctx.id,
      ts: new Date(finishedAt).toISOString(),
      source: ctx.source || 'client',
      route: ctx.route || '',
      protocol: ctx.protocol || '',
      stream: Boolean(ctx.stream),
      ip: ctx.ip || '',
      clientLabel: ctx.clientLabel || '',
      requestedModel: ctx.requestedModel || '',
      effectiveModel: ctx.effectiveModel || ctx.requestedModel || '',
      upstreamModel: ctx.upstreamModel || ctx.effectiveModel || ctx.requestedModel || '',
      providerType: finalProviderType,
      accountId: finalAccountId,
      accountEmail: finalAccountEmail,
      attemptCount: Math.max(ctx.totalAttempts, ctx.attempts.length),
      attempts: ctx.attempts,
      status: resolvedStatus,
      ok: false,
      ttfbMs: ctx.ttfbMs,
      latencyMs,
      usage: normalizeUsage(usage),
      error: errObj,
      payloadCaptured,
      requestPreview: payloadCaptured ? ctx.requestPreview : null,
      responsePreview: payloadCaptured && responsePreview
        ? redactDeep(responsePreview, { maxDepth: 5, maxStringLen: maxPreviewChars })
        : null
    };

    this._appendEntry(entry);
    return entry;
  }

  rotateIfNeeded(extraBytes) {
    let size = 0;
    try {
      size = this.fs.statSync(this.file).size;
    } catch { /* file does not exist yet */ }
    if (size === 0 || size + extraBytes <= this.maxBytes) return;
    try { this.fs.rmSync(this.rotatedFile2, { force: true }); } catch { /* best effort */ }
    try {
      if (this.fs.existsSync(this.rotatedFile1)) {
        this.fs.renameSync(this.rotatedFile1, this.rotatedFile2);
      }
    } catch { /* best effort */ }
    try { this.fs.renameSync(this.file, this.rotatedFile1); } catch { /* best effort */ }
  }

  _appendEntry(entry) {
    this.ring.push(entry);
    while (this.ring.length > this.maxRingSize) this.ring.shift();

    try {
      this.fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
      const line = `${JSON.stringify(entry)}\n`;
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
      this.fs.appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Logging failures must never impact gateway inference traffic.
    }
  }

  _collectCalls(params = {}) {
    const hasSinceSeq = params.sinceSeq !== undefined && params.sinceSeq !== null && params.sinceSeq !== '';
    const sinceSeq = hasSinceSeq ? Math.max(0, Number(params.sinceSeq) || 0) : null;

    let candidates;
    if (sinceSeq !== null && this.ring.length > 0 && sinceSeq >= (Number(this.ring[0].seq) || 0)) {
      candidates = [...this.ring].reverse();
    } else {
      const diskItems = this._scanJsonlFiles([this.file, this.rotatedFile1, this.rotatedFile2], MAX_SCAN_LINES);
      const seenSeq = new Set();
      candidates = [];
      // 合并内存最新项（防止磁盘只读时丢失刚产生的环形缓冲记录）与跨分片磁盘项
      for (const item of [...[...this.ring].reverse(), ...diskItems]) {
        const key = item.seq || item.id;
        if (key && seenSeq.has(key)) continue;
        if (key) seenSeq.add(key);
        candidates.push(item);
      }
    }

    const daysNum = params.days && params.days !== 'all' ? Number(params.days) : 0;
    const cutoffMs = Number.isFinite(daysNum) && daysNum > 0 ? this.now() - daysNum * 86_400_000 : null;
    const modelNeedle = String(params.model || '').trim().toLowerCase();
    const accountNeedle = String(params.account || '').trim().toLowerCase();
    const routeNeedle = String(params.route || '').trim().toLowerCase();
    const sourceNeedle = String(params.source || '').trim().toLowerCase();
    const queryNeedle = String(params.q || '').trim().toLowerCase();

    const filtered = candidates.filter((entry) => {
      if (sinceSeq !== null && (Number(entry.seq) || 0) <= sinceSeq) return false;
      if (cutoffMs !== null) {
        const tsMs = Date.parse(entry.ts);
        if (!Number.isFinite(tsMs) || tsMs < cutoffMs) return false;
      }
      if (modelNeedle && modelNeedle !== 'all') {
        const models = [
          entry.requestedModel,
          entry.effectiveModel,
          entry.upstreamModel,
          ...(Array.isArray(entry.attempts) ? entry.attempts.map((a) => a.model) : [])
        ];
        if (!models.some((m) => typeof m === 'string' && m.toLowerCase().includes(modelNeedle))) return false;
      }
      if (accountNeedle && accountNeedle !== 'all') {
        const accounts = [
          entry.accountId,
          entry.accountEmail,
          ...(Array.isArray(entry.attempts) ? entry.attempts.flatMap((a) => [a.accountId, a.accountEmail]) : [])
        ];
        if (!accounts.some((a) => typeof a === 'string' && a.toLowerCase().includes(accountNeedle))) return false;
      }
      if (routeNeedle && routeNeedle !== 'all') {
        const r = String(entry.route || '').toLowerCase();
        const p = String(entry.protocol || '').toLowerCase();
        if (!r.includes(routeNeedle) && !p.includes(routeNeedle)) return false;
      }
      if (sourceNeedle && sourceNeedle !== 'all') {
        if (String(entry.source || '').toLowerCase() !== sourceNeedle) return false;
      }
      if (!matchesStatusFilter(entry, params.status)) return false;
      if (queryNeedle && !matchesCallQuery(entry, queryNeedle)) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const ta = Date.parse(a.ts) || 0;
      const tb = Date.parse(b.ts) || 0;
      if (tb !== ta) return tb - ta;
      return (Number(b.seq) || 0) - (Number(a.seq) || 0);
    });

    return filtered;
  }

  queryCalls(params = {}) {
    const hasSinceSeq = params.sinceSeq !== undefined && params.sinceSeq !== null && params.sinceSeq !== '';
    const page = Math.max(1, parseInt(params.page, 10) || 1);
    const defaultSize = hasSinceSeq ? 100 : 30;
    const size = Math.min(100, Math.max(1, parseInt(params.size, 10) || defaultSize));

    const filtered = this._collectCalls(params);
    const total = filtered.length;
    const start = (page - 1) * size;
    const items = filtered.slice(start, start + size);
    const stats = computeCallStats(filtered);
    const disk = this.diskStats();

    return {
      items,
      total,
      page,
      size,
      hasMore: start + items.length < total,
      latestSeq: this.seq,
      stats,
      settings: {
        ...this.settings(),
        diskBytes: disk.diskBytes,
        fileCount: disk.fileCount
      }
    };
  }

  _collectDiagnostics(params = {}) {
    const rawItems = this._scanJsonlFiles([this.diagnosticsFile, this.diagnosticsRotatedFile1], MAX_SCAN_LINES);
    const daysNum = params.days && params.days !== 'all' ? Number(params.days) : 0;
    const cutoffMs = Number.isFinite(daysNum) && daysNum > 0 ? this.now() - daysNum * 86_400_000 : null;
    const eventNeedle = String(params.event || '').trim().toLowerCase();
    const accountNeedle = String(params.account || '').trim().toLowerCase();
    const queryNeedle = String(params.q || '').trim().toLowerCase();

    const filtered = rawItems.filter((item) => {
      const tsStr = item.at || item.ts || '';
      if (cutoffMs !== null) {
        const tsMs = Date.parse(tsStr);
        if (!Number.isFinite(tsMs) || tsMs < cutoffMs) return false;
      }
      if (eventNeedle && eventNeedle !== 'all') {
        if (!String(item.event || '').toLowerCase().includes(eventNeedle)) return false;
      }
      if (accountNeedle && accountNeedle !== 'all') {
        const accounts = [item.accountId, item.account, item.accountEmail, item.email];
        if (!accounts.some((a) => typeof a === 'string' && a.toLowerCase().includes(accountNeedle))) return false;
      }
      if (queryNeedle) {
        const serialized = JSON.stringify(item).toLowerCase();
        if (!serialized.includes(queryNeedle)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const ta = Date.parse(a.at || a.ts) || 0;
      const tb = Date.parse(b.at || b.ts) || 0;
      return tb - ta;
    });

    return filtered;
  }

  queryDiagnostics(params = {}) {
    const page = Math.max(1, parseInt(params.page, 10) || 1);
    const size = Math.min(100, Math.max(1, parseInt(params.size, 10) || 30));

    const filtered = this._collectDiagnostics(params);
    const total = filtered.length;
    const start = (page - 1) * size;
    const items = filtered.slice(start, start + size);

    return {
      items,
      total,
      page,
      size,
      hasMore: start + items.length < total
    };
  }

  clearCalls({ before, all } = {}) {
    const diskItems = this._scanJsonlFiles([this.file, this.rotatedFile1, this.rotatedFile2], Number.MAX_SAFE_INTEGER);
    const seen = new Set();
    const allEntries = [];
    for (const item of [...[...this.ring].reverse(), ...diskItems]) {
      const key = item.seq || item.id;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      allEntries.push(item);
    }

    if (all === true) {
      const deletedCount = allEntries.length;
      for (const f of [this.file, this.rotatedFile1, this.rotatedFile2]) {
        try { this.fs.rmSync(f, { force: true }); } catch { /* best effort */ }
      }
      this.ring = [];
      return { deletedCount, remainingCount: 0 };
    }

    const cutoffMs = typeof before === 'number' ? before : Date.parse(String(before || ''));
    if (!Number.isFinite(cutoffMs)) {
      throw new CallLogError('清理调用日志必须提供合法的 before 时间或 all: true。', 'invalid_clear_params', 400);
    }

    // 按时间/序号正序重放保留下来的记录，确保分片轮转与环形缓冲顺序一致
    const chronological = [...allEntries].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    const surviving = [];
    let deletedCount = 0;
    for (const entry of chronological) {
      const tsMs = Date.parse(entry.ts);
      if (Number.isFinite(tsMs) && tsMs < cutoffMs) {
        deletedCount += 1;
      } else {
        surviving.push(entry);
      }
    }

    for (const f of [this.file, this.rotatedFile1, this.rotatedFile2]) {
      try { this.fs.rmSync(f, { force: true }); } catch { /* best effort */ }
    }
    this.ring = [];

    for (const entry of surviving) {
      this._appendEntry(entry);
    }

    return {
      deletedCount,
      remainingCount: surviving.length
    };
  }

  exportLogs(params = {}) {
    const tab = String(params.tab || 'calls').trim().toLowerCase();
    const format = String(params.format || 'jsonl').trim().toLowerCase();
    if (!['calls', 'diagnostics'].includes(tab)) {
      throw new CallLogError('tab 仅支持 calls 或 diagnostics。', 'invalid_export_params', 400);
    }
    if (!['jsonl', 'csv'].includes(format)) {
      throw new CallLogError('format 仅支持 jsonl 或 csv。', 'invalid_export_params', 400);
    }

    const dateTag = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const items = tab === 'calls' ? this._collectCalls(params) : this._collectDiagnostics(params);

    if (format === 'jsonl') {
      const content = items.length > 0 ? `${items.map((item) => JSON.stringify(redactDeep(item))).join('\n')}\n` : '';
      return {
        filename: `antigravity-${tab}-${dateTag}.jsonl`,
        contentType: 'application/x-ndjson; charset=utf-8',
        count: items.length,
        content
      };
    }

    if (tab === 'calls') {
      const headers = [
        'seq', 'id', 'ts', 'source', 'route', 'protocol', 'stream', 'clientLabel',
        'requestedModel', 'effectiveModel', 'upstreamModel', 'providerType',
        'accountId', 'accountEmail', 'attemptCount', 'status', 'ok', 'ttfbMs', 'latencyMs',
        'inputTokens', 'outputTokens', 'thinkingTokens', 'cachedTokens', 'totalTokens',
        'errorCode', 'errorMessage', 'errorDetails', 'requestSystem', 'requestText', 'responseText'
      ];
      const rows = [encodeCsvRow(headers)];
      for (const item of items) {
        const lastFailedAttempt = Array.isArray(item.attempts)
          ? [...item.attempts].reverse().find((a) => !a.ok)
          : null;
        const errCode = item.error?.code || lastFailedAttempt?.errorCode || '';
        const errMsg = item.error?.message || lastFailedAttempt?.errorMessage || '';
        const errDetails = item.error?.details || lastFailedAttempt?.errorDetails || '';
        const reqSystem = item.requestPreview?.system || '';
        const reqText = Array.isArray(item.requestPreview?.messages)
          ? item.requestPreview.messages.map((m) => m.text).filter(Boolean).join('\n')
          : '';
        const resText = item.responsePreview?.text || '';

        rows.push(encodeCsvRow([
          item.seq,
          item.id,
          item.ts,
          item.source,
          item.route,
          item.protocol,
          item.stream,
          item.clientLabel,
          item.requestedModel,
          item.effectiveModel,
          item.upstreamModel,
          item.providerType,
          item.accountId,
          item.accountEmail,
          item.attemptCount,
          item.status,
          item.ok,
          item.ttfbMs ?? '',
          item.latencyMs,
          item.usage?.inputTokens ?? 0,
          item.usage?.outputTokens ?? 0,
          item.usage?.thinkingTokens ?? 0,
          item.usage?.cachedTokens ?? 0,
          item.usage?.totalTokens ?? 0,
          errCode,
          errMsg,
          errDetails,
          reqSystem,
          reqText,
          resText
        ]));
      }
      return {
        filename: `antigravity-calls-${dateTag}.csv`,
        contentType: 'text/csv; charset=utf-8',
        count: items.length,
        content: `${rows.join('\n')}\n`
      };
    }

    // tab === 'diagnostics' && format === 'csv'
    const diagHeaders = ['at', 'event', 'accountId', 'account', 'status', 'errorCode', 'message', 'details'];
    const diagRows = [encodeCsvRow(diagHeaders)];
    for (const item of items) {
      diagRows.push(encodeCsvRow([
        item.at || item.ts || '',
        item.event || '',
        item.accountId || '',
        item.account || item.accountEmail || '',
        item.status ?? '',
        item.errorCode || item.code || '',
        item.message || '',
        item.details ? (typeof item.details === 'string' ? item.details : JSON.stringify(item.details)) : ''
      ]));
    }
    return {
      filename: `antigravity-diagnostics-${dateTag}.csv`,
      contentType: 'text/csv; charset=utf-8',
      count: items.length,
      content: `${diagRows.join('\n')}\n`
    };
  }
}

module.exports = {
  CallLogStore,
  CallLogError,
  redactDeep,
  redactText,
  truncatePreview,
  sanitizeCsvCell
};
