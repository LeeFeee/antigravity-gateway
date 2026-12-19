'use strict';
// src/dashboard-logs.js — 真实模型调用与排障日志中心独立页面及后端 API 路由。
// 本文件经 /app/local-src 覆盖层注入每个 release。

const fs = require('node:fs');
const path = require('node:path');
const { CallLogError } = require('./call-log-store');

const LOGS_HTML_FILE = path.join(__dirname, 'dashboard-logs.html');
const BODY_LIMIT_BYTES = 64 * 1024;
const DASHBOARD_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:";
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

function logsPageHtml() {
  return fs.readFileSync(LOGS_HTML_FILE, 'utf8');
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

function requireCallLogStore(ctx) {
  if (!ctx || !ctx.callLogStore) {
    throw new CallLogError('调用日志存储尚未初始化。', 'call_log_store_unavailable', 503);
  }
  return ctx.callLogStore;
}

function extractQueryParams(searchParams) {
  const out = {};
  if (!searchParams) return out;
  for (const [key, value] of searchParams.entries()) {
    out[key] = value;
  }
  return out;
}

async function readJsonBody(req, { allowEmpty = false } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > BODY_LIMIT_BYTES) {
      throw new CallLogError('请求体过大（上限 64KB）。', 'request_too_large', 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {};
    throw new CallLogError('请求体不能为空。', 'invalid_request_body', 400);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CallLogError('请求体不是有效 JSON。', 'invalid_json', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CallLogError('请求体必须是 JSON 对象。', 'invalid_request_body', 400);
  }
  return parsed;
}

async function handleDashboardLogs(req, res, route, ctx = {}, sendJson = defaultSendJson) {
  const requestUrl = new URL(req.url || route || '/', 'http://localhost');
  const pathname = (route || requestUrl.pathname).replace(/\/$/, '') || '/';
  const method = String(req.method || 'GET').toUpperCase();

  try {
    if (pathname === '/dashboard/logs') {
      if (method !== 'GET') {
        throw new CallLogError('排障日志页面仅支持 GET。', 'method_not_allowed', 405);
      }
      const html = logsPageHtml();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'Content-Security-Policy': DASHBOARD_CSP
      });
      res.end(html);
      return true;
    }

    if (pathname === '/dashboard/logs/api/calls') {
      const store = requireCallLogStore(ctx);
      if (method === 'GET') {
        const params = extractQueryParams(requestUrl.searchParams);
        const result = store.queryCalls(params);
        sendJson(res, 200, result, NO_STORE_HEADERS);
        return true;
      }
      if (method === 'DELETE') {
        const body = await readJsonBody(req, { allowEmpty: true });
        const qpAll = String(requestUrl.searchParams.get('all') || '').toLowerCase();
        const clearOpts = {
          before: body.before !== undefined ? body.before : (requestUrl.searchParams.get('before') || undefined),
          all: body.all !== undefined ? body.all : (['1', 'true'].includes(qpAll) ? true : undefined)
        };
        const result = store.clearCalls(clearOpts);
        sendJson(res, 200, result, NO_STORE_HEADERS);
        return true;
      }
      throw new CallLogError('模型调用日志接口仅支持 GET 或 DELETE。', 'method_not_allowed', 405);
    }

    if (pathname === '/dashboard/logs/api/diagnostics') {
      if (method !== 'GET') {
        throw new CallLogError('账号诊断日志接口仅支持 GET。', 'method_not_allowed', 405);
      }
      const store = requireCallLogStore(ctx);
      const params = extractQueryParams(requestUrl.searchParams);
      const result = store.queryDiagnostics(params);
      sendJson(res, 200, result, NO_STORE_HEADERS);
      return true;
    }

    if (pathname === '/dashboard/logs/api/settings') {
      const store = requireCallLogStore(ctx);
      if (method === 'GET') {
        const s = store.settings();
        const d = store.diskStats();
        sendJson(res, 200, {
          ...s,
          diskBytes: d.diskBytes,
          fileCount: d.fileCount,
          diagnosticBytes: d.diagnosticBytes,
          diagnosticFileCount: d.diagnosticFileCount
        }, NO_STORE_HEADERS);
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const updated = store.updateSettings(body);
        const d = store.diskStats();
        sendJson(res, 200, {
          ...updated,
          diskBytes: d.diskBytes,
          fileCount: d.fileCount
        }, NO_STORE_HEADERS);
        return true;
      }
      throw new CallLogError('日志配置接口仅支持 GET 或 POST。', 'method_not_allowed', 405);
    }

    if (pathname === '/dashboard/logs/api/export') {
      if (method !== 'GET') {
        throw new CallLogError('日志导出接口仅支持 GET。', 'method_not_allowed', 405);
      }
      const store = requireCallLogStore(ctx);
      const params = extractQueryParams(requestUrl.searchParams);
      const exported = store.exportLogs(params);
      const safeName = String(exported.filename || 'antigravity-logs.jsonl').replace(/["\r\n]/g, '');
      const buf = Buffer.from(exported.content || '', 'utf8');
      res.writeHead(200, {
        'Content-Type': exported.contentType || 'application/octet-stream',
        'Content-Length': buf.length,
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'Cache-Control': 'no-store'
      });
      res.end(buf);
      return true;
    }

    throw new CallLogError(`排障日志接口不存在或方法不受支持: ${pathname}`, 'method_not_allowed', 405);
  } catch (error) {
    const rawStatus = Number(error?.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    const code = String(error?.code || (status === 405 ? 'method_not_allowed' : 'logs_api_error'));
    sendJson(res, status, {
      error: {
        type: code,
        code,
        message: String(error?.message || '排障日志请求处理失败。')
      }
    }, NO_STORE_HEADERS);
    return true;
  }
}

module.exports = {
  handleDashboardLogs,
  logsPageHtml
};
