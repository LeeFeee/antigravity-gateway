'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { AccountStore } = require('../src/account-store');
const { GeminiAccountStore } = require('../src/gemini-account-store');
const {
  AccountImporter,
  handleDashboardAccountImport
} = require('../src/account-importer');

const UI_SCRIPT_PATH = path.join(__dirname, '..', 'src', 'dashboard-account-import-ui.js');
const NOOP_PERMISSIONS = { directory() {}, file() {} };

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...headers
  });
  res.end(payload);
}

async function createImportServerHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-ui-test-'));
  const importsDir = path.join(dir, 'imports');
  fs.mkdirSync(path.join(importsDir, 'accounts'), { recursive: true });
  fs.writeFileSync(
    path.join(importsDir, 'accounts', 'sync-acc.json'),
    JSON.stringify({
      providerType: 'cloudcode',
      email: 'synced@example.com',
      subjectId: 'sub-synced-1',
      accessToken: 'ya29.synced_token_val',
      refreshToken: '1//0rt_synced_val',
      projectId: 'proj-synced-01'
    }),
    'utf8'
  );

  // Mock Google OAuth + Cloud Code upstream
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/token' && req.method === 'POST') {
      const params = new URLSearchParams(raw);
      const grantType = params.get('grant_type');
      const rt = params.get('refresh_token') || '';
      const code = params.get('code') || '';
      if (grantType === 'authorization_code' && code === 'oauth-code-ok') {
        return sendJson(res, 200, {
          access_token: 'at-oauth-ok',
          refresh_token: '1//0rt_oauth_ok',
          expires_in: 3600
        });
      }
      if (rt === '1//0rt_valid_one') {
        return sendJson(res, 200, { access_token: 'at-valid-one', expires_in: 3600 });
      }
      if (rt === '1//0rt_json_one') {
        return sendJson(res, 200, { access_token: 'at-json-one', expires_in: 3600 });
      }
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Token revoked' });
    }

    if (url.pathname === '/userinfo' && req.method === 'GET') {
      const auth = String(req.headers.authorization || '');
      const users = {
        'Bearer at-valid-one': { id: 'sub-rt-1', email: 'rt1@example.com', verified_email: true },
        'Bearer at-json-one': { id: 'sub-json-1', email: 'json1@example.com', verified_email: true },
        'Bearer at-oauth-ok': { id: 'sub-oauth-1', email: 'oauth1@example.com', verified_email: true }
      };
      if (users[auth]) return sendJson(res, 200, users[auth]);
      return sendJson(res, 401, { error: 'invalid_token' });
    }

    if (url.pathname === '/v1internal:loadCodeAssist' && req.method === 'POST') {
      return sendJson(res, 200, { cloudaicompanionProject: 'proj-auto-123' });
    }

    return sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

  const accountStore = new AccountStore({ configDir: dir, permissions: NOOP_PERMISSIONS });
  const geminiStore = new GeminiAccountStore({ configDir: dir, permissions: NOOP_PERMISSIONS });
  const importer = new AccountImporter({
    configDir: dir,
    accountStore,
    accountPool: { reload() {} },
    geminiStore,
    geminiPool: { reload() {} },
    importsDir,
    tokenEndpoint: `${upstreamBase}/token`,
    userinfoEndpoint: `${upstreamBase}/userinfo`,
    authEndpoint: `${upstreamBase}/oauth2/auth`,
    cloudCodeBaseUrls: [upstreamBase],
    fetchImpl: globalThis.fetch,
    defaultCloudCodeClients: [{ clientId: 'default-cc.apps.googleusercontent.com', clientSecret: 'GOCSPX-defaultcc1234' }],
    callbackPort: 0
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.replace(/\/$/, '') || '/';
    void Promise.resolve(handleDashboardAccountImport(req, res, route, { accountImporter: importer }, sendJson)).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: { type: 'internal_error', message: err.message } });
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  t.after(async () => {
    await importer.stop();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function httpRequest(method, reqPath, body) {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined && body !== null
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
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* script or plain */ }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json
          });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  return { dir, importsDir, accountStore, geminiStore, importer, httpRequest };
}

function createMinimalDomContext(fetchImpl) {
  const byId = new Map();
  const pendingFetches = new Set();
  const escHtml = (s) => String(s ?? '').replace(/[&<>'"]/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[ch]));

  function matchesSelector(el, selector) {
    const sel = String(selector || '').trim();
    if (!sel) return false;
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    const attrMatch = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i);
    if (attrMatch) {
      const [, tag, attrName, attrVal] = attrMatch;
      if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
      const actual = attrName.startsWith('data-')
        ? el.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : el.getAttribute(attrName);
      if (actual === null || actual === undefined) return false;
      return attrVal === undefined ? true : String(actual) === attrVal;
    }
    return el.tagName.toLowerCase() === sel.toLowerCase();
  }

  function makeElement(tagName, id = '') {
    const classes = new Set();
    const attrs = {};
    let rawInner = '';
    let rawText = '';
    const el = {
      tagName: String(tagName || 'div').toUpperCase(),
      _id: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      files: [],
      dataset: {},
      style: {},
      children: [],
      parentElement: null,
      listeners: {},
      get id() {
        return this._id;
      },
      set id(v) {
        if (this._id && byId.get(this._id) === this) byId.delete(this._id);
        this._id = String(v || '');
        if (this._id) byId.set(this._id, this);
      },
      get textContent() {
        if (rawText) return rawText;
        if (this.children.length) return this.children.map((c) => c.textContent).join('');
        return rawInner;
      },
      set textContent(v) {
        rawText = String(v ?? '');
        rawInner = '';
        this.children = [];
      },
      get className() {
        return [...classes].join(' ');
      },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
      },
      get innerHTML() {
        if (rawInner) return rawInner;
        if (this.children.length) return this.children.map((c) => c.outerHTML).join('');
        return escHtml(rawText);
      },
      set innerHTML(v) {
        rawInner = String(v ?? '');
        rawText = '';
        this.children = [];
      },
      get outerHTML() {
        const tag = this.tagName.toLowerCase();
        const idAttr = this._id ? ` id="${this._id}"` : '';
        const dataAttrs = Object.entries(this.dataset)
          .map(([k, val]) => ` data-${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}="${val}"`)
          .join('');
        const body = rawInner || (this.children.length ? this.children.map((c) => c.outerHTML).join('') : escHtml(rawText));
        return `<${tag}${idAttr}${dataAttrs}>${body}</${tag}>`;
      },
      classList: {
        add: (...list) => list.forEach((c) => c && classes.add(c)),
        remove: (...list) => list.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const next = force === undefined ? !classes.has(c) : Boolean(force);
          if (next) classes.add(c);
          else classes.delete(c);
          return next;
        },
        contains: (c) => classes.has(c)
      },
      setAttribute(name, val) {
        const str = String(val);
        attrs[name] = str;
        if (name === 'id') this.id = str;
        else if (name === 'class') this.className = str;
        else if (name.startsWith('data-')) {
          const prop = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[prop] = str;
        } else if (name === 'href') {
          this.href = str;
        }
      },
      getAttribute(name) {
        if (name === 'id') return this._id || null;
        if (name === 'href') return this.href ?? attrs.href ?? null;
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      removeAttribute(name) {
        delete attrs[name];
        if (name === 'href') delete this.href;
      },
      appendChild(child) {
        if (!child) return child;
        rawInner = '';
        child.parentElement = this;
        this.children.push(child);
        if (child._id) byId.set(child._id, child);
        return child;
      },
      append(...nodes) {
        for (const node of nodes) {
          if (typeof node === 'string') {
            const span = makeElement('span');
            span.textContent = node;
            this.appendChild(span);
          } else if (node) {
            this.appendChild(node);
          }
        }
      },
      remove() {
        if (this._id && byId.get(this._id) === this) byId.delete(this._id);
      },
      querySelectorAll(selector) {
        const out = [];
        const visit = (node) => {
          for (const child of node.children) {
            if (matchesSelector(child, selector)) out.push(child);
            visit(child);
          }
        };
        visit(this);
        return out;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (matchesSelector(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
      },
      dispatchEvent(event) {
        const evt = {
          target: event?.target || this,
          currentTarget: this,
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this._stopped = true; },
          ...event
        };
        let cur = this;
        while (cur) {
          evt.currentTarget = cur;
          for (const fn of cur.listeners[evt.type] || []) {
            fn(evt);
          }
          if (evt._stopped || evt.type === 'mouseenter' || evt.type === 'mouseleave') break;
          cur = cur.parentElement;
        }
        return !evt.defaultPrevented;
      },
      click() {
        if (this.disabled) return;
        this.dispatchEvent({ type: 'click', target: this });
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.dispatchEvent({ type: 'close', target: this });
      },
      focus() {},
      select() {}
    };
    if (id) el.id = id;
    return el;
  }

  const head = makeElement('head');
  const body = makeElement('body');
  const openBtn = makeElement('button', 'openAccountImport');
  const refreshBtn = makeElement('button', 'refresh');
  const toastEl = makeElement('div', 'toast');
  body.append(openBtn, refreshBtn, toastEl);

  let refreshClicks = 0;
  refreshBtn.addEventListener('click', () => { refreshClicks += 1; });

  const docListeners = {};
  const document = {
    readyState: 'complete',
    head,
    body,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeElement(tag),
    querySelector: (sel) => body.querySelector(sel) || head.querySelector(sel),
    querySelectorAll: (sel) => [...head.querySelectorAll(sel), ...body.querySelectorAll(sel)],
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); }
  };

  const context = {
    URL,
    URLSearchParams,
    AbortSignal,
    Intl,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    Date,
    Set,
    Map,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn) => { void fn; return 1; },
    clearTimeout: () => {},
    window: {
      location: { origin: 'http://127.0.0.1', pathname: '/dashboard' },
      confirm: () => true
    },
    document,
    fetch: async (url, opts) => {
      const task = Promise.resolve().then(() => fetchImpl(url, opts));
      pendingFetches.add(task);
      try {
        return await task;
      } finally {
        pendingFetches.delete(task);
      }
    }
  };
  context.window.document = document;
  context.globalThis = context;

  async function waitIdle() {
    for (let i = 0; i < 30; i += 1) {
      if (pendingFetches.size > 0) {
        await Promise.allSettled([...pendingFetches]);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (pendingFetches.size === 0) break;
    }
  }

  return {
    context,
    byId,
    openBtn,
    refreshBtn,
    toastEl,
    makeElement,
    waitIdle,
    getRefreshClicks: () => refreshClicks
  };
}

test('dashboard-account-import-ui.js 通过 node --check 语法检查且零内联 on*= 事件属性', () => {
  assert.equal(fs.existsSync(UI_SCRIPT_PATH), true, 'src/dashboard-account-import-ui.js must exist');
  execFileSync(process.execPath, ['--check', UI_SCRIPT_PATH], { stdio: 'pipe' });

  const source = fs.readFileSync(UI_SCRIPT_PATH, 'utf8');
  assert.ok(source.length > 500, 'UI script should not be empty');
  assert.equal(/\bon[a-z]+\s*=/i.test(source), false, 'UI script must contain zero inline on*= event attributes');
});

test('GET /dashboard/accounts/import/ui.js 返回 200 与 text/javascript 脚本内容', async (t) => {
  const h = await createImportServerHarness(t);
  const res = await h.httpRequest('GET', '/dashboard/accounts/import/ui.js');
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type'] || ''), /^text\/javascript;\s*charset=utf-8$/i);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.text, fs.readFileSync(UI_SCRIPT_PATH, 'utf8'));

  const postRes = await h.httpRequest('POST', '/dashboard/accounts/import/ui.js', {});
  assert.equal(postRes.status, 405);
});

test('dashboard-account-import-ui.js 在 node:vm 挂载五合一弹窗，完成 5 页签交互并触发 #refresh 刷新', async (t) => {
  const h = await createImportServerHarness(t);
  const scriptCode = fs.readFileSync(UI_SCRIPT_PATH, 'utf8');

  const dom = createMinimalDomContext(async (url, opts = {}) => {
    const res = await h.httpRequest(opts.method || 'GET', url, opts.body);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => res.json
    };
  });

  vm.runInNewContext(scriptCode, dom.context);

  // 1) 验证自动挂载样式与 <dialog id="accountImportDialog"> 及全部 5 个页签
  const dialog = dom.byId.get('accountImportDialog');
  assert.ok(dialog, 'accountImportDialog should be mounted in document.body');
  assert.equal(dialog.tagName, 'DIALOG');
  assert.ok(dom.byId.get('accountImportStyles'), 'accountImportStyles should be injected');
  assert.ok(dom.byId.get('accountImportStatus'), 'in-dialog status banner should exist');

  const tabButtons = dialog.querySelectorAll('button[data-tab]');
  const tabNames = tabButtons.map((btn) => btn.dataset.tab);
  assert.deepEqual(tabNames, ['refresh-token', 'json', 'oauth-client', 'sync-dir', 'manual']);

  // 点击 #openAccountImport 打开模态弹窗
  assert.equal(dialog.open, false);
  dom.openBtn.click();
  await dom.waitIdle();
  assert.equal(dialog.open, true);

  // 2) 页签 1：Refresh Token 批量导入 -> 成功入库并触发 #refresh.click()
  const rtTokens = dom.byId.get('importRtTokens');
  const rtForm = dom.byId.get('importRtForm');
  assert.ok(rtTokens && rtForm);
  rtTokens.value = '1//0rt_valid_one\n1//0rt_invalid_two';
  rtForm.dispatchEvent({ type: 'submit', target: rtForm });
  await dom.waitIdle();

  assert.equal(dom.getRefreshClicks(), 1, 'Refresh Token import with succeeded > 0 must click #refresh');
  const rtResultsHtml = dom.byId.get('importRtResults').innerHTML;
  assert.ok(rtResultsHtml.includes('rt***@example.com'));

  // 3) 页签 2：切换至 JSON 页签，多文件合并读取 + 提交导入 -> 触发 #refresh.click()
  tabButtons.find((b) => b.dataset.tab === 'json').click();
  assert.equal(dom.byId.get('importPanelJson').hidden, false);
  assert.equal(dom.byId.get('importPanelRefreshToken').hidden, true);

  const jsonFilesInput = dom.byId.get('importJsonFiles');
  jsonFilesInput.files = [
    {
      name: 'a.json',
      text: async () => JSON.stringify({ refreshToken: '1//0rt_json_one', providerType: 'cloudcode' })
    },
    {
      name: 'b.json',
      text: async () => JSON.stringify({
        accounts: [{
          providerType: 'cloudcode',
          email: 'offline-b@example.com',
          subjectId: 'sub-offline-b',
          accessToken: 'at-offline-b',
          refreshToken: 'rt-offline-b',
          projectId: 'proj-offline-b'
        }]
      })
    }
  ];
  jsonFilesInput.dispatchEvent({ type: 'change', target: jsonFilesInput });
  await dom.waitIdle();
  const mergedPreview = JSON.parse(dom.byId.get('importJsonContent').value);
  assert.equal(Array.isArray(mergedPreview), true);
  assert.equal(mergedPreview.length, 2);

  const jsonForm = dom.byId.get('importJsonForm');
  jsonForm.dispatchEvent({ type: 'submit', target: jsonForm });
  await dom.waitIdle();
  assert.equal(dom.getRefreshClicks(), 2, 'JSON import must click #refresh');

  // 4) 页签 3：切换至自定义 OAuth 凭证 -> 保存 Client、发起网页 OAuth 并提交回调 URL -> 触发 #refresh.click()
  tabButtons.find((b) => b.dataset.tab === 'oauth-client').click();
  await dom.waitIdle();
  assert.equal(dom.byId.get('importPanelOAuthClient').hidden, false);

  dom.byId.get('importOAuthLabel').value = 'Team Client';
  dom.byId.get('importOAuthSaveProvider').value = 'cloudcode';
  dom.byId.get('importOAuthSaveClientId').value = 'team-cid.apps.googleusercontent.com';
  dom.byId.get('importOAuthSaveClientSecret').value = 'GOCSPX-teamsecret9876';
  const saveClientForm = dom.byId.get('importOAuthSaveForm');
  saveClientForm.dispatchEvent({ type: 'submit', target: saveClientForm });
  await dom.waitIdle();

  const clientsListHtml = dom.byId.get('importOAuthClientsList').innerHTML;
  assert.ok(clientsListHtml.includes('Team Client'));
  assert.ok(clientsListHtml.includes('GOCSPX-***9876'));
  assert.equal(clientsListHtml.includes('GOCSPX-teamsecret9876'), false, 'Client secret must stay masked');

  // 使用刚保存的候选 Client 发起网页 OAuth
  dom.byId.get('importOAuthStartBtn').click();
  await dom.waitIdle();
  const authUrlStr = dom.byId.get('importOAuthUrl').value;
  assert.ok(authUrlStr.includes('state='));
  const parsedAuthUrl = new URL(authUrlStr);
  const stateParam = parsedAuthUrl.searchParams.get('state');
  const redirectUri = parsedAuthUrl.searchParams.get('redirect_uri');

  dom.byId.get('importOAuthCallbackInput').value = `${redirectUri}?code=oauth-code-ok&state=${encodeURIComponent(stateParam)}`;
  const cbForm = dom.byId.get('importOAuthCallbackForm');
  cbForm.dispatchEvent({ type: 'submit', target: cbForm });
  await dom.waitIdle();
  assert.equal(dom.getRefreshClicks(), 3, 'Custom OAuth completion must click #refresh');

  // 再次发起网页 OAuth 后直接关闭弹窗 -> 自动取消后端活跃授权并复位按钮状态
  dom.byId.get('importOAuthStartBtn').click();
  await dom.waitIdle();
  assert.equal(h.importer.job?.status, 'waiting');
  dom.byId.get('accountImportClose').click();
  await dom.waitIdle();
  assert.equal(dialog.open, false);
  assert.equal(h.importer.job, null, 'Closing dialog must cancel active custom OAuth job');
  assert.equal(dom.byId.get('importOAuthStartBtn').disabled, false);

  // 重新打开弹窗并删除已保存的候选 Client
  dom.openBtn.click();
  await dom.waitIdle();
  const savedId = h.importer.listOAuthClients().clients[0].id;
  const delFakeBtn = dom.makeElement('button');
  delFakeBtn.setAttribute('data-oauth-client-action', 'delete');
  delFakeBtn.setAttribute('data-client-id', savedId);
  dom.byId.get('importOAuthClientsList').appendChild(delFakeBtn);
  delFakeBtn.click();
  await dom.waitIdle();
  assert.equal(h.importer.listOAuthClients().clients.length, 0);

  // 5) 页签 4：切换至目录同步（/imports）-> 自动查询 sync-status + 点击立即扫描同步 -> 触发 #refresh.click()
  tabButtons.find((b) => b.dataset.tab === 'sync-dir').click();
  await dom.waitIdle();
  assert.equal(dom.byId.get('importPanelSyncDir').hidden, false);
  assert.ok(dom.byId.get('importSyncStatusBox').innerHTML.includes('accounts/sync-acc.json'));

  dom.byId.get('importSyncRunBtn').click();
  await dom.waitIdle();
  assert.equal(dom.getRefreshClicks(), 4, 'Sync /imports with imported > 0 must click #refresh');
  assert.ok(dom.byId.get('importSyncResultBox').innerHTML.includes('accounts/sync-acc.json'));

  // 6) 页签 5：切换至手动直填 -> 填写凭据入库 -> 触发 #refresh.click()
  tabButtons.find((b) => b.dataset.tab === 'manual').click();
  assert.equal(dom.byId.get('importPanelManual').hidden, false);

  dom.byId.get('importManualProvider').value = 'cloudcode';
  dom.byId.get('importManualProvider').dispatchEvent({ type: 'change', target: dom.byId.get('importManualProvider') });
  dom.byId.get('importManualEmail').value = 'manual-direct@example.com';
  dom.byId.get('importManualRefreshToken').value = '1//0rt_manual_direct';
  dom.byId.get('importManualProjectId').value = 'proj-manual-01';
  dom.byId.get('importManualWeight').value = '5';
  dom.byId.get('importManualEnabled').checked = true;

  const manualForm = dom.byId.get('importManualForm');
  manualForm.dispatchEvent({ type: 'submit', target: manualForm });
  await dom.waitIdle();
  assert.equal(dom.getRefreshClicks(), 5, 'Manual import must click #refresh');
  assert.equal(h.accountStore.list().some((a) => a.email === 'manual-direct@example.com'), true);
});

test('dashboard-account-import-ui.js 对恶意错误文本、明细与危险协议链接执行严格 XSS 防护', async () => {
  const scriptCode = fs.readFileSync(UI_SCRIPT_PATH, 'utf8');

  const dom = createMinimalDomContext(async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (url === '/dashboard/accounts/import/oauth-clients' && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          clients: [{
            id: 'c-xss',
            label: '<script>evilClient()</script>',
            providerType: 'cloudcode',
            clientId: '"><img src=x onerror=alert(9)>',
            secretMasked: 'GOCSPX-***0000'
          }],
          defaults: { cloudcode: { configured: true, source: 'env' }, gemini: { configured: true, source: 'builtin' } }
        })
      };
    }
    if (url === '/dashboard/accounts/import/refresh-tokens' && method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: 1,
          succeeded: 0,
          failed: 1,
          results: [{
            index: 0,
            ok: false,
            emailMasked: '<b onmouseover=alert(1)>bad@example.com</b>',
            accountId: '',
            providerType: 'cloudcode',
            message: '<img src=x onerror=alert(2)> invalid grant'
          }]
        })
      };
    }
    if (url === '/dashboard/accounts/import/manual' && method === 'POST') {
      return {
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            type: 'invalid_email',
            code: 'invalid_email',
            message: '<svg onload=alert(3)> 邮箱格式非法'
          }
        })
      };
    }
    if (url === '/dashboard/accounts/import/custom-oauth/start' && method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'a'.repeat(48),
          jobId: 'a'.repeat(48),
          status: 'waiting',
          providerType: 'cloudcode',
          url: 'javascript:alert(4)',
          expiresAt: '2026-11-24T12:05:00.000Z'
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });

  vm.runInNewContext(scriptCode, dom.context);
  dom.openBtn.click();
  await dom.waitIdle();

  // 1) Refresh Token 返回失败且含 XSS 载荷：不触发 #refresh，结果表 HTML 完整转义
  dom.byId.get('importRtTokens').value = 'bad-token';
  dom.byId.get('importRtForm').dispatchEvent({ type: 'submit', target: dom.byId.get('importRtForm') });
  await dom.waitIdle();
  assert.equal(dom.getRefreshClicks(), 0, 'Failed batch import must not click #refresh');

  const rtHtml = dom.byId.get('importRtResults').innerHTML;
  assert.ok(rtHtml.includes('&lt;img src=x onerror=alert(2)&gt;'));
  assert.ok(rtHtml.includes('&lt;b onmouseover=alert(1)&gt;'));
  assert.equal(rtHtml.includes('<img src=x'), false);
  assert.equal(rtHtml.includes('<b onmouseover='), false);

  // 2) 手动直填返回 400 错误含 <svg onload=...>：状态提示安全无未转义标签
  const tabButtons = dom.byId.get('accountImportDialog').querySelectorAll('button[data-tab]');
  tabButtons.find((b) => b.dataset.tab === 'manual').click();
  dom.byId.get('importManualEmail').value = 'bad@example.com';
  dom.byId.get('importManualRefreshToken').value = 'rt';
  dom.byId.get('importManualProjectId').value = 'p';
  dom.byId.get('importManualForm').dispatchEvent({ type: 'submit', target: dom.byId.get('importManualForm') });
  await dom.waitIdle();

  const statusNode = dom.byId.get('accountImportStatus');
  assert.equal(statusNode.innerHTML.includes('<svg onload='), false);
  assert.ok(statusNode.innerHTML.includes('&lt;svg onload=alert(3)&gt;'));

  // 3) 自定义 OAuth 列表转义恶意 label/clientId，且拒绝 javascript: 协议链接写入 href
  tabButtons.find((b) => b.dataset.tab === 'oauth-client').click();
  await dom.waitIdle();
  const listHtml = dom.byId.get('importOAuthClientsList').innerHTML;
  assert.ok(listHtml.includes('&lt;script&gt;evilClient()&lt;/script&gt;'));
  assert.equal(listHtml.includes('<script>evilClient()'), false);

  dom.byId.get('importOAuthStartBtn').click();
  await dom.waitIdle();
  assert.equal(dom.byId.get('importOAuthOpenLink').getAttribute('href'), null, 'javascript: URL must not be assigned to href');
});
