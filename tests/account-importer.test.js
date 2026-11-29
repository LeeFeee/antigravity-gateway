'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { AccountStore } = require('../src/account-store');
const { GeminiAccountStore } = require('../src/gemini-account-store');
const { geminiOAuthClient } = require('../src/gemini-oauth-profile');
const { UpdateService } = require('../src/update-service');
const {
  AccountImporter,
  handleDashboardAccountImport,
  maskSecret
} = require('../src/account-importer');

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

async function startMockGoogleAndHttpHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-importer-test-'));
  const importsDir = path.join(dir, 'imports');
  fs.mkdirSync(importsDir, { recursive: true });

  const state = {
    tokenCalls: [],
    onboardPolls: 0,
    cloudReloads: 0,
    geminiReloads: 0,
    geminiResumes: [],
    holdTokenPromise: null
  };

  // Mock Google OAuth2 + Cloud Code server
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/token' && req.method === 'POST') {
      if (state.holdTokenPromise) await state.holdTokenPromise;
      const params = new URLSearchParams(raw);
      const grantType = params.get('grant_type');
      const clientId = params.get('client_id') || '';
      const clientSecret = params.get('client_secret') || '';
      const refreshToken = params.get('refresh_token') || '';
      const code = params.get('code') || '';
      state.tokenCalls.push({ grantType, clientId, clientSecret, refreshToken, code });

      if (grantType === 'authorization_code') {
        if (code === 'valid-oauth-code' && clientSecret === 'GOCSPX-customSecretValue1234567890AB') {
          return sendJson(res, 200, {
            access_token: 'ya29.at_custom_oauth',
            refresh_token: '1//0rt_custom_oauth_saved',
            expires_in: 3600
          });
        }
        if (code === 'valid-gemini-code' && clientSecret === 'gem-custom-secret-val') {
          return sendJson(res, 200, {
            access_token: 'ya29.at_gemini_one',
            refresh_token: 'rt-gem-custom-oauth',
            expires_in: 3600
          });
        }
        return sendJson(res, 400, { error: 'invalid_grant', error_description: `bad code or client ${clientSecret}` });
      }

      if (refreshToken === '1//0rt_valid_direct') {
        return sendJson(res, 200, { access_token: 'ya29.at_direct', expires_in: 3600 });
      }
      if (refreshToken === 'rt-explicit-priority-check') {
        if (clientId === 'explicit-first.apps.googleusercontent.com' && clientSecret === 'explicit-secret-first') {
          return sendJson(res, 200, { access_token: 'ya29.at_direct', expires_in: 3600 });
        }
        return sendJson(res, 401, { error: 'unauthorized_client', error_description: 'wrong client order' });
      }
      if (refreshToken === 'rt-gem-unverified-email') {
        return sendJson(res, 200, { access_token: 'at-gem-unverified', expires_in: 3600 });
      }
      if (refreshToken === '1//0rt_needs_onboard') {
        return sendJson(res, 200, { access_token: 'ya29.at_onboard', expires_in: 3600 });
      }
      if (refreshToken === '1//0rt_gemini_one') {
        return sendJson(res, 200, {
          access_token: 'ya29.at_gemini_one',
          expires_in: 3600,
          scope: 'openid email profile https://www.googleapis.com/auth/flexible-api'
        });
      }
      if (refreshToken === '1//0rt_custom_client_only') {
        if (clientId === 'custom-cid.apps.googleusercontent.com' && clientSecret === 'GOCSPX-customSecretValue1234567890AB') {
          return sendJson(res, 200, { access_token: 'ya29.at_custom_hit', expires_in: 3600 });
        }
        return sendJson(res, 401, { error: 'unauthorized_client', error_description: 'wrong client' });
      }
      if (refreshToken === '1//0rt_agy_session') {
        return sendJson(res, 200, { access_token: 'ya29.at_agy_session', expires_in: 3600 });
      }
      return sendJson(res, 400, { error: 'invalid_grant', error_description: `revoked token ${refreshToken}` });
    }

    if (url.pathname === '/userinfo' && req.method === 'GET') {
      const auth = String(req.headers.authorization || '');
      const map = {
        'Bearer ya29.at_direct': { id: 'sub-direct-1', email: 'direct@example.com', verified_email: true },
        'Bearer ya29.at_onboard': { id: 'sub-onboard-2', email: 'onboard@example.com', verified_email: true },
        'Bearer ya29.at_gemini_one': { id: 'sub-gem-1', email: 'gem1@example.com', verified_email: true },
        'Bearer ya29.at_custom_hit': { id: 'sub-custom-1', email: 'customhit@example.com', verified_email: true },
        'Bearer ya29.at_custom_oauth': { id: 'sub-oauth-web', email: 'oauthweb@example.com', verified_email: true },
        'Bearer ya29.at_agy_session': { id: 'sub-agy-sess', email: 'agysess@example.com', verified_email: true },
        'Bearer at-gem-unverified': { id: 'sub-gem-unverified', email: 'unverified@example.com' }
      };
      const user = map[auth];
      if (!user) return sendJson(res, 401, { error: { message: 'invalid access token' } });
      return sendJson(res, 200, user);
    }

    if (url.pathname === '/v1internal:loadCodeAssist' && req.method === 'POST') {
      const auth = String(req.headers.authorization || '');
      if (auth === 'Bearer ya29.at_onboard') {
        if (state.onboardPolls === 0) {
          return sendJson(res, 200, {
            allowedTiers: [{ id: 'free-tier', isDefault: true }]
          });
        }
        return sendJson(res, 200, { cloudaicompanionProject: 'proj-onboarded-99' });
      }
      return sendJson(res, 200, { cloudaicompanionProject: 'proj-direct-01' });
    }

    if (url.pathname === '/v1internal:onboardUser' && req.method === 'POST') {
      return sendJson(res, 200, { name: 'operations/op-test-1', done: false });
    }

    if (url.pathname === '/v1internal/operations/op-test-1' && req.method === 'GET') {
      state.onboardPolls += 1;
      return sendJson(res, 200, {
        name: 'operations/op-test-1',
        done: true,
        response: { cloudaicompanionProject: 'proj-onboarded-99' }
      });
    }

    return sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

  const accountStore = new AccountStore({ configDir: dir, permissions: NOOP_PERMISSIONS });
  const geminiStore = new GeminiAccountStore({ configDir: dir, permissions: NOOP_PERMISSIONS });
  const accountPool = { reload() { state.cloudReloads += 1; } };
  const geminiPool = { reload() { state.geminiReloads += 1; } };
  const dashboardAccountAuth = { job: null };
  const dashboardGeminiAuth = {
    job: null,
    async start(id, opts) {
      state.geminiResumes.push({ id, opts });
      return { id, status: 'processing' };
    }
  };

  const fakeSymlinks = new Set();
  const fsProxy = Object.create(fs);
  fsProxy.lstatSync = (targetPath, ...rest) => {
    const resolved = path.resolve(targetPath);
    if (fakeSymlinks.has(resolved)) {
      return {
        isSymbolicLink: () => true,
        isDirectory: () => false,
        isFile: () => false,
        size: 0
      };
    }
    return fs.lstatSync(targetPath, ...rest);
  };

  const importer = new AccountImporter({
    configDir: dir,
    fsImpl: fsProxy,
    importsDir,
    accountStore,
    accountPool,
    geminiStore,
    geminiPool,
    dashboardAccountAuth,
    dashboardGeminiAuth,
    fetchImpl: globalThis.fetch,
    tokenEndpoint: `${upstreamBase}/token`,
    userinfoEndpoint: `${upstreamBase}/userinfo`,
    authEndpoint: `${upstreamBase}/auth`,
    cloudCodeBaseUrls: [upstreamBase],
    defaultCloudCodeClients: [{ clientId: 'default-agy.apps.googleusercontent.com', clientSecret: 'GOCSPX-defaultSecretValue1234567890' }],
    onboardPollMs: 10,
    callbackPort: 0
  });

  const apiServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const route = u.pathname.replace(/\/$/, '') || '/';
    void Promise.resolve(handleDashboardAccountImport(req, res, route, importer, sendJson)).then((handled) => {
      if (!handled && !res.headersSent) sendJson(res, 404, { error: 'unhandled' });
    });
  });

  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiPort = apiServer.address().port;

  function request(method, reqPath, body) {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
      const req = http.request({
        hostname: '127.0.0.1',
        port: apiPort,
        path: reqPath,
        method,
        headers: {
          Connection: 'close',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {})
        }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          resolve({ status: res.statusCode, text, json, headers: res.headers });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function close() {
    await importer.stop?.();
    apiServer.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await Promise.all([
      new Promise((r) => apiServer.close(r)),
      new Promise((r) => upstream.close(r))
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  }

    return {
    dir,
    importsDir,
    fakeSymlinks,
    state,
    accountStore,
    geminiStore,
    dashboardAccountAuth,
    dashboardGeminiAuth,
    importer,
    request,
    close
  };
}

test('maskSecret never reveals full secret value', () => {
  assert.equal(maskSecret('GOCSPX-abcdefghijklmnopqrstuvwx1234'), 'GOCSPX-***1234');
  assert.equal(maskSecret('short12'), '***12');
  assert.equal(maskSecret(''), '');
});

test('Mode 1: Refresh Token batch import (cloudcode direct + onboard + failure + gemini resume)', async () => {
  const h = await startMockGoogleAndHttpHarness();
  try {
    const res = await h.request('POST', '/dashboard/accounts/import/refresh-tokens', {
      providerType: 'cloudcode',
      tokensText: '1//0rt_valid_direct\n1//0rt_needs_onboard\n1//0rt_bad_invalid_secret'
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.total, 3);
    assert.equal(res.json.succeeded, 2);
    assert.equal(res.json.failed, 1);
    assert.ok(!res.text.includes('1//0rt_'), 'must not echo refresh tokens');
    assert.ok(!res.text.includes('ya29.'), 'must not echo access tokens');

    const stored = h.accountStore.list();
    assert.equal(stored.length, 2);
    const byEmail = new Map(stored.map((a) => [a.email, a]));
    assert.equal(byEmail.get('direct@example.com').projectId, 'proj-direct-01');
    assert.equal(byEmail.get('onboard@example.com').projectId, 'proj-onboarded-99');
    assert.ok(h.state.cloudReloads >= 1);

    const gemRes = await h.request('POST', '/dashboard/accounts/import/refresh-tokens', {
      providerType: 'gemini',
      tokensText: '1//0rt_gemini_one'
    });
    assert.equal(gemRes.status, 200);
    assert.equal(gemRes.json.succeeded, 1);
    const gemList = h.geminiStore.list();
    assert.equal(gemList.length, 1);
    assert.equal(gemList[0].enabled, false);
    assert.equal(gemList[0].providerMetadata.initialization.complete, false);
    assert.equal(h.state.geminiResumes.length, 1);
    assert.equal(h.state.geminiResumes[0].opts.action, 'resume');
    assert.equal(h.state.geminiResumes[0].opts.accountId, gemList[0].id);
  } finally {
    await h.close();
  }
});

test('Mode 2: JSON import (single, array, {accounts}, agy-session, online vs offline & dedup)', async () => {
  const h = await startMockGoogleAndHttpHarness();
  try {
    // 1. agy-session nested token with verifyOnline: true
    const agyRes = await h.request('POST', '/dashboard/accounts/import/json', {
      verifyOnline: true,
      content: JSON.stringify({
        token: { refresh_token: '1//0rt_agy_session', access_token: 'old_tok' }
      })
    });
    assert.equal(agyRes.status, 200);
    assert.equal(agyRes.json.succeeded, 1);
    assert.equal(h.accountStore.list().find((a) => a.email === 'agysess@example.com')?.projectId, 'proj-direct-01');

    // 2. Offline missing projectId -> 400
    const badOffline = await h.request('POST', '/dashboard/accounts/import/json', {
      verifyOnline: false,
      content: { email: 'noproj@example.com', refreshToken: 'rt-offline-1' }
    });
    assert.equal(badOffline.status, 400);

    // 3. Offline { accounts: [...] } with valid cloudcode + gemini + duplicate in same batch
    const batchOffline = await h.request('POST', '/dashboard/accounts/import/json', {
      verifyOnline: false,
      content: {
        accounts: [
          { email: 'off1@example.com', subjectId: 'sub-off-1', refreshToken: 'rt-off-1', projectId: 'proj-off-1' },
          { email: 'off1@example.com', subjectId: 'sub-off-1', refreshToken: 'rt-off-dup', projectId: 'proj-off-1' },
          { providerType: 'gemini', email: 'gemoff@example.com', subjectId: 'sub-gem-off', refreshToken: 'rt-gem-off' }
        ]
      }
    });
    assert.equal(batchOffline.status, 200);
    assert.equal(batchOffline.json.total, 3);
    assert.equal(batchOffline.json.succeeded, 2);
    assert.equal(batchOffline.json.failed, 1);
    assert.match(batchOffline.json.results[1].message, /重复/);
    assert.ok(h.accountStore.list().some((a) => a.email === 'off1@example.com'));
    assert.ok(h.geminiStore.list().some((a) => a.email === 'gemoff@example.com'));
  } finally {
    await h.close();
  }
});

test('Mode 3: Custom OAuth Client CRUD (masked secret) + priority hit + Custom Web OAuth & 409 busy check', async () => {
  const h = await startMockGoogleAndHttpHarness();
  try {
    const saveRes = await h.request('POST', '/dashboard/accounts/import/oauth-clients', {
      label: 'My Custom Desktop',
      providerType: 'cloudcode',
      clientId: 'custom-cid.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-customSecretValue1234567890AB'
    });
    assert.equal(saveRes.status, 200);
    assert.ok(!saveRes.text.includes('GOCSPX-customSecretValue1234567890AB'));

    const listRes = await h.request('GET', '/dashboard/accounts/import/oauth-clients');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.clients.length, 1);
    assert.equal(listRes.json.clients[0].secretMasked, 'GOCSPX-***90AB');
    assert.ok(!listRes.text.includes('GOCSPX-customSecretValue1234567890AB'));
    const savedClientId = listRes.json.clients[0].id;

    // Refresh token import hits saved custom OAuth client before default client
    const rtRes = await h.request('POST', '/dashboard/accounts/import/refresh-tokens', {
      providerType: 'cloudcode',
      tokensText: '1//0rt_custom_client_only'
    });
    assert.equal(rtRes.status, 200);
    assert.equal(rtRes.json.succeeded, 1);
    assert.equal(h.accountStore.list()[0].clientId, 'custom-cid.apps.googleusercontent.com');

    // Busy check when existing dashboardAccountAuth has an active job -> 409
    h.dashboardAccountAuth.job = { id: 'busy', status: 'waiting' };
    const busyRes = await h.request('POST', '/dashboard/accounts/import/custom-oauth/start', {
      oauthClientRecordId: savedClientId
    });
    assert.equal(busyRes.status, 409);
    h.dashboardAccountAuth.job = null;

    // Start custom web OAuth and complete via callback submission
    const startRes = await h.request('POST', '/dashboard/accounts/import/custom-oauth/start', {
      oauthClientRecordId: savedClientId
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.status, 'waiting');
    assert.ok(startRes.json.url.includes('custom-cid.apps.googleusercontent.com'));
    const authUrl = new URL(startRes.json.url);
    const redirectUri = authUrl.searchParams.get('redirect_uri');
    const stateParam = authUrl.searchParams.get('state');
    const jobId = startRes.json.id;

    const cbRes = await h.request('POST', `/dashboard/accounts/import/custom-oauth/${jobId}/callback`, {
      callbackUrl: `${redirectUri}?code=valid-oauth-code&state=${encodeURIComponent(stateParam)}`
    });
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.json.status, 'completed');
    assert.ok(h.accountStore.list().some((a) => a.email === 'oauthweb@example.com'));

    // Start and cancel custom web OAuth via DELETE
    const cancelStart = await h.request('POST', '/dashboard/accounts/import/custom-oauth/start', {
      oauthClientRecordId: savedClientId
    });
    assert.equal(cancelStart.status, 200);
    const statusCheck = await h.request('GET', `/dashboard/accounts/import/custom-oauth/${cancelStart.json.id}`);
    assert.equal(statusCheck.status, 200);
    assert.equal(statusCheck.json.status, 'waiting');
    const cancelRes = await h.request('DELETE', `/dashboard/accounts/import/custom-oauth/${cancelStart.json.id}`);
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.status, 'cancelled');

    // Delete saved OAuth client
    const delRes = await h.request('DELETE', `/dashboard/accounts/import/oauth-clients/${savedClientId}`);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.clients.length, 0);
  } finally {
    await h.close();
  }
});

test('Mode 4: /imports directory sync rejects symlinks and skips unchanged SHA-256 ledger entries', async () => {
  const h = await startMockGoogleAndHttpHarness();
  try {
    fs.mkdirSync(path.join(h.importsDir, 'accounts'), { recursive: true });
    fs.writeFileSync(path.join(h.importsDir, 'oauth-client.json'), JSON.stringify({
      label: 'Imported Client',
      providerType: 'cloudcode',
      clientId: 'imp-cid.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-importedSecret12345678901234'
    }));
    const acc1Path = path.join(h.importsDir, 'accounts', 'acc1.json');
    fs.writeFileSync(acc1Path, JSON.stringify({
      email: 'sync1@example.com',
      subjectId: 'sub-sync-1',
      accessToken: 'tok-initial-static',
      refreshToken: 'rt-sync-1',
      projectId: 'proj-sync-1'
    }));

    const outsideSecret = path.join(h.dir, 'outside.json');
    fs.writeFileSync(outsideSecret, JSON.stringify({
      email: 'evil@example.com',
      accessToken: 'tok-evil',
      projectId: 'proj-evil'
    }));
    const linkPath = path.join(h.importsDir, 'accounts', 'link.json');
    try {
      fs.symlinkSync(outsideSecret, linkPath);
    } catch {
      // Windows without SeCreateSymbolicLinkPrivilege: write placeholder and mark as symlink in fsProxy.lstatSync
      fs.writeFileSync(linkPath, '{}');
      h.fakeSymlinks.add(path.resolve(linkPath));
    }

    const statusBefore = await h.request('GET', '/dashboard/accounts/import/sync-status');
    assert.equal(statusBefore.status, 200);
    assert.equal(statusBefore.json.exists, true);
    assert.equal(statusBefore.json.pendingFiles, 1);
    assert.equal(statusBefore.json.symlinkRejected, 1);
    assert.equal(statusBefore.json.hasOAuthClientFile, true);

    const sync1 = await h.request('POST', '/dashboard/accounts/import/sync-dir', { verifyOnline: false });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json.imported, 1);
    assert.equal(sync1.json.symlinkRejected, 1);
    assert.equal(sync1.json.oauthClientsMerged, 1);
    assert.ok(!h.accountStore.list().some((a) => a.email === 'evil@example.com'));
    assert.ok(fs.existsSync(path.join(h.dir, 'import-ledger.json')));

    // Simulate gateway runtime rotating accessToken in AccountStore
    const saved = h.accountStore.list().find((a) => a.email === 'sync1@example.com');
    h.accountStore.updateCredentials(saved, { accessToken: 'tok-rotated-runtime-fresh' });

    // 2nd sync: unchanged SHA-256 + account still in store -> skippedUnchanged === 1, runtime token preserved!
    const sync2 = await h.request('POST', '/dashboard/accounts/import/sync-dir', { verifyOnline: false });
    assert.equal(sync2.status, 200);
    assert.equal(sync2.json.imported, 0);
    assert.equal(sync2.json.skippedUnchanged, 1);
    assert.equal(
      h.accountStore.list().find((a) => a.email === 'sync1@example.com').accessToken,
      'tok-rotated-runtime-fresh'
    );

    // 3rd sync after modifying file -> re-imported
    fs.writeFileSync(acc1Path, JSON.stringify({
      email: 'sync1@example.com',
      subjectId: 'sub-sync-1',
      accessToken: 'tok-updated-file-v2',
      refreshToken: 'rt-sync-2',
      projectId: 'proj-sync-1'
    }));
    const sync3 = await h.request('POST', '/dashboard/accounts/import/sync-dir', { verifyOnline: false });
    assert.equal(sync3.status, 200);
    assert.equal(sync3.json.imported, 1);
    assert.equal(
      h.accountStore.list().find((a) => a.email === 'sync1@example.com').accessToken,
      'tok-updated-file-v2'
    );
  } finally {
    await h.close();
  }
});

test('Mode 5: Manual import validation & UpdateService.authPending() mutex contract', async () => {
  const h = await startMockGoogleAndHttpHarness();
  try {
    assert.equal((await h.request('POST', '/dashboard/accounts/import/manual', {
      providerType: 'cloudcode', email: 'bad-email', refreshToken: 'rt', projectId: 'p1'
    })).status, 400);

    assert.equal((await h.request('POST', '/dashboard/accounts/import/manual', {
      providerType: 'cloudcode', email: 'ok@example.com', projectId: 'p1'
    })).status, 400);

    assert.equal((await h.request('POST', '/dashboard/accounts/import/manual', {
      providerType: 'cloudcode', email: 'ok@example.com', refreshToken: 'rt'
    })).status, 400);

    const okRes = await h.request('POST', '/dashboard/accounts/import/manual', {
      providerType: 'cloudcode',
      email: 'manual@example.com',
      accessToken: 'ya29.at_direct',
      autoResolveProject: true,
      weight: 3,
      enabled: true
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.account.projectId, 'proj-direct-01');
    assert.equal(okRes.json.account.weight, 3);
    assert.ok(!okRes.text.includes('ya29.at_direct'));

    // UpdateService mutex contract: importer.job === { status: 'processing' } while active, null when idle
    const updateSvc = new UpdateService({
      configDir: h.dir,
      gatewayVersion: '1.0.0',
      dashboardAuths: [h.importer]
    });
    assert.equal(h.importer.job, null);
    assert.equal(updateSvc.authPending(), false);

    let releaseHold;
    h.state.holdTokenPromise = new Promise((r) => { releaseHold = r; });
    const pendingReq = h.request('POST', '/dashboard/accounts/import/refresh-tokens', {
      providerType: 'cloudcode',
      tokensText: '1//0rt_valid_direct'
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(h.importer.job, { status: 'processing' });
    assert.equal(updateSvc.authPending(), true);

    releaseHold();
    await pendingReq;
    assert.equal(h.importer.job, null);
    assert.equal(updateSvc.authPending(), false);
  } finally {
    await h.close();
  }
});

test('Review Round 1 regressions: Gemini default client backfill, customOAuth starting/lock/abort, candidate priority, json body isolation, verified_email===true & 0.0.0.0 callback/status alias', async () => {
  const h = await startMockGoogleAndHttpHarness();
  try {
    const defaultGem = geminiOAuthClient();

    // 1. Important-1: Offline JSON & manual Gemini imports backfill system default geminiOAuthClient
    const gemOfflineRes = await h.request('POST', '/dashboard/accounts/import/json', {
      verifyOnline: false,
      content: {
        providerType: 'gemini',
        email: 'gem-backfill-json@example.com',
        subjectId: 'sub-gem-backfill-json',
        refreshToken: 'rt-gem-backfill-json'
      }
    });
    assert.equal(gemOfflineRes.status, 200);
    assert.equal(gemOfflineRes.json.succeeded, 1);
    const savedOfflineGem = h.geminiStore.list().find((a) => a.email === 'gem-backfill-json@example.com');
    assert.equal(savedOfflineGem.clientId, defaultGem.clientId);
    assert.equal(savedOfflineGem.clientSecret, defaultGem.clientSecret);

    const gemManualRes = await h.request('POST', '/dashboard/accounts/import/manual', {
      providerType: 'gemini',
      email: 'gem-backfill-manual@example.com',
      subjectId: 'sub-gem-backfill-manual',
      refreshToken: 'rt-gem-backfill-manual',
      autoInitializeGemini: false
    });
    assert.equal(gemManualRes.status, 200);
    const savedManualGem = h.geminiStore.list().find((a) => a.email === 'gem-backfill-manual@example.com');
    assert.equal(savedManualGem.clientId, defaultGem.clientId);
    assert.equal(savedManualGem.clientSecret, defaultGem.clientSecret);

    // 2. Minor-2: POST /dashboard/accounts/import/json ignores external strictOffline / autoDetectMode overrides
    const tokenCallsBefore = h.state.tokenCalls.length;
    const sneakRes = await h.request('POST', '/dashboard/accounts/import/json', {
      verifyOnline: false,
      strictOffline: false,
      autoDetectMode: true,
      content: {
        email: 'sneak@example.com',
        refreshToken: '1//0rt_valid_direct'
      }
    });
    assert.equal(sneakRes.status, 400);
    assert.equal(sneakRes.json.error.code, 'incomplete_offline_account');
    assert.equal(h.state.tokenCalls.length, tokenCallsBefore);

    // 3. Minor-3: Gemini _fetchUserInfo requires body.verified_email === true (rejects missing/undefined verified_email)
    const unverifiedGemRes = await h.request('POST', '/dashboard/accounts/import/refresh-tokens', {
      providerType: 'gemini',
      tokensText: 'rt-gem-unverified-email'
    });
    assert.equal(unverifiedGemRes.status, 200);
    assert.equal(unverifiedGemRes.json.succeeded, 0);
    assert.equal(unverifiedGemRes.json.failed, 1);
    assert.match(unverifiedGemRes.json.results[0].message, /身份信息/);
    assert.ok(!h.geminiStore.list().some((a) => a.email === 'unverified@example.com'));

    // 4. Minor-1 & Important-2 (client lock): saveOAuthClient uses _withImportLock, and explicit {clientId, clientSecret} precedes oauthClientRecordId
    const savedClientRes = await h.request('POST', '/dashboard/accounts/import/oauth-clients', {
      label: 'Saved Secondary',
      providerType: 'cloudcode',
      clientId: 'custom-cid.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-customSecretValue1234567890AB'
    });
    assert.equal(savedClientRes.status, 200);
    const savedRecordId = savedClientRes.json.client.id;

    h.state.tokenCalls.length = 0;
    const priorityRes = await h.request('POST', '/dashboard/accounts/import/refresh-tokens', {
      providerType: 'cloudcode',
      tokensText: 'rt-explicit-priority-check',
      oauthClientRecordId: savedRecordId,
      clientId: 'explicit-first.apps.googleusercontent.com',
      clientSecret: 'explicit-secret-first'
    });
    assert.equal(priorityRes.status, 200);
    assert.equal(priorityRes.json.succeeded, 1);
    assert.equal(h.state.tokenCalls[0].clientId, 'explicit-first.apps.googleusercontent.com');

    // Verify saveOAuthClient & deleteOAuthClient wait on _withImportLock
    let releaseLock;
    const lockBarrier = new Promise((r) => { releaseLock = r; });
    const heldLock = h.importer._withImportLock(() => lockBarrier);
    let saveResolved = false;
    const pendingSave = h.importer.saveOAuthClient({
      label: 'Locked Save',
      providerType: 'gemini',
      clientId: 'gem-custom.apps.googleusercontent.com',
      clientSecret: 'gem-custom-secret-val'
    }).then((res) => {
      saveResolved = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(saveResolved, false, 'saveOAuthClient must wait for _withImportLock');
    releaseLock();
    await heldLock;
    const savedGemClient = await pendingSave;
    assert.equal(saveResolved, true);

    // 5. Minor-4: _startCallbackServer listens on 0.0.0.0
    const cbProbe = await h.importer._startCallbackServer('probe-state');
    try {
      assert.equal(cbProbe.host, '0.0.0.0');
    } finally {
      cbProbe.close();
    }

    // 6. Important-2: startCustomOAuth synchronously sets status: 'starting' before awaiting callback server, preventing concurrent race
    const p1 = h.importer.startCustomOAuth({ oauthClientRecordId: savedGemClient.client.id });
    assert.equal(h.importer.customOAuthJob?.status, 'starting');
    assert.equal(h.importer.job?.status, 'starting');
    const p2 = h.importer.startCustomOAuth({ oauthClientRecordId: savedRecordId });
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    assert.equal(r1.status, 'fulfilled');
    assert.equal(r1.value.status, 'waiting');
    assert.equal(r2.status, 'rejected');
    assert.equal(r2.reason.status, 409);
    assert.equal(r2.reason.code, 'account_authorization_busy');

    // Both GET /custom-oauth/status/:jobId and GET /custom-oauth/:jobId work + Gemini custom-oauth completes
    const gemJobId = r1.value.id;
    const aliasStatus = await h.request('GET', `/dashboard/accounts/import/custom-oauth/status/${gemJobId}`);
    assert.equal(aliasStatus.status, 200);
    assert.equal(aliasStatus.json.status, 'waiting');
    assert.equal(aliasStatus.json.providerType, 'gemini');

    const gemAuthUrl = new URL(r1.value.url);
    const gemRedirect = gemAuthUrl.searchParams.get('redirect_uri');
    const gemState = gemAuthUrl.searchParams.get('state');
    assert.ok(gemRedirect.startsWith('http://127.0.0.1:'));

    const gemCb = await h.request('POST', `/dashboard/accounts/import/custom-oauth/${gemJobId}/callback`, {
      callbackUrl: `${gemRedirect}?code=valid-gemini-code&state=${encodeURIComponent(gemState)}`
    });
    assert.equal(gemCb.status, 200);
    assert.equal(gemCb.json.status, 'completed');
    assert.equal(gemCb.json.account.providerType, 'gemini');

    // 7. Important-2: _persistAccount inside startCustomOAuth respects _withImportLock & controller.signal.throwIfAborted()
    const abortStart = await h.request('POST', '/dashboard/accounts/import/custom-oauth/start', {
      oauthClientRecordId: savedRecordId
    });
    assert.equal(abortStart.status, 200);
    const abortJobId = abortStart.json.id;
    const abortAuthUrl = new URL(abortStart.json.url);
    const abortRedirect = abortAuthUrl.searchParams.get('redirect_uri');
    const abortState = abortAuthUrl.searchParams.get('state');

    // Remove existing oauthweb@example.com so we can verify aborted persist does not re-add it
    for (const acc of h.accountStore.list()) {
      if (acc.email === 'oauthweb@example.com') h.accountStore.remove(acc.id);
    }

    let releasePersistLock;
    const persistBarrier = new Promise((r) => { releasePersistLock = r; });
    const activePersistLock = h.importer._withImportLock(() => persistBarrier);

    const pendingCallback = h.request('POST', `/dashboard/accounts/import/custom-oauth/${abortJobId}/callback`, {
      callbackUrl: `${abortRedirect}?code=valid-oauth-code&state=${encodeURIComponent(abortState)}`
    });
    await new Promise((r) => setTimeout(r, 40));
    // Abort job while it is queued on _withImportLock before _persistAccount
    h.importer.customOAuthJob.controller.abort(new Error('cancelled_before_persist'));
    releasePersistLock();
    await activePersistLock;
    const abortedCbRes = await pendingCallback;
    assert.equal(abortedCbRes.status, 200);
    assert.equal(abortedCbRes.json.status, 'cancelled');
    assert.ok(!h.accountStore.list().some((a) => a.email === 'oauthweb@example.com'), 'aborted OAuth must not persist account');
  } finally {
    await h.close();
  }
});
