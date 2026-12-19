# Antigravity Gateway 账号模型映射、测试与模型编辑中心 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在 `D:/AI/antigravity-gateway` 新增独立子页面 `/dashboard/models` 与模型配置中心，支持「按模型汇总 / 按账号查看」双视角展示账号对应模型与额度、行内快测与指定账号自定义提示词测试，以及模型启停（全局 + 单账号）、别名、参数上限覆盖、显示名/备注、手动新增自定义模型，并与自动更新补丁重放机制完全兼容。

**架构：** 新增独立本地模块 `src/model-store.js`（`/data/models-config.json` 原子持久化、两层模型解析、参数覆盖与单账号屏蔽）、`src/dashboard-models.js`（`/dashboard/models` 页面与 API 路由、跨池聚合、自动/指定账号测试执行器）及 `src/dashboard-models.html`（双视角前端单页），随 `LOCAL_MODULES` 自动注入未来更新版本；对上游文件仅通过独立单文件配方 `patches/040`–`043` 打轻量钩子，绝不破坏既有 `010`–`030` 配方的 `already-applied` 幂等匹配。

**技术栈：** Node 24（零新 npm 依赖）、原生 `node:test`、原生 HTML/CSS/`<dialog>`（兼容严格 CSP）、Docker Compose。

**规格：** `docs/superpowers/specs/2026-11-24-account-models-management-design.md`（执行者两份都读）。

## 全局约束

- 零新 npm 依赖；全部持久化落在 `/data/models-config.json`（`0o600` 临时文件 + `renameSync` 原子写），账号凭据文件零迁移。
- 严禁触碰本地老容器 `antigravity-gateway` / `antigravity-manager`（端口 9897-9899）；仅操作 `D:/AI/antigravity-gateway` 的 `antigravity-gateway2`（宿主端口 19897，卷 `antigravity-gateway2-data`）。
- 遵循 `patch-engine.js` 单文件一配方契约：新增 `patches/040`–`043` 四个独立 JSON 配方，**严禁修改** `010`–`030` 配方，且新锚点不得破坏 `020`/`030` 首条操作 `replacement` 的子串存在性。
- 前端严格遵守网关 CSP（`default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'`）：零外部资源、零内联 `onclick` 属性，动态文本全部经 `esc()` 转义。
- Git pre-commit 钩子要求 commit subject 长度 ≤ 72 字符；`.superpowers/` 目录不入库。
- Windows 下测试统一使用 glob 命令：`node --test tests/*.test.js`（单文件：`node --test tests/<name>.test.js`）。

## 文件结构

```
D:/AI/antigravity-gateway/
├─ src/model-store.js                  # 新增：模型持久配置、别名解析、启停与参数覆盖核心逻辑
├─ src/dashboard-models.js             # 新增：/dashboard/models HTML 与 /dashboard/models/api/* 路由及测试执行器
├─ src/dashboard-models.html           # 新增：双视角模型管理前端页面（按模型汇总 + 按账号查看 + 测试/编辑弹窗）
├─ src/update-service.js               # 修改：LOCAL_MODULES 纳入上述 3 个新增模块
├─ patches/
│  ├─ 040-gateway-models.json          # 新增：antigravity-gateway.js 路由与模型目录/推理钩子
│  ├─ 041-upstreams-models.json        # 新增：src/gateway-upstreams.js 自定义模型 providerFor 判定
│  ├─ 042-account-pool-models.json     # 新增：src/account-pool.js 单账号模型屏蔽与直通自定义模型放行
│  └─ 043-dashboard-models-nav.json    # 新增：src/dashboard.html 顶部入口与账号卡片「模型」跳转按钮
├─ Dockerfile                          # 修改：COPY 全部 5 个本地模块至 /app/local-src 并同步构建守卫
├─ tests/
│  ├─ model-store.test.js              # 新增：ModelStore 单元测试
│  ├─ dashboard-models.test.js         # 新增：dashboard-models API/测试器单测 + HTML 内嵌脚本语法校验
│  └─ gateway-models.test.js           # 新增：真实网关子进程 + Mock 上游端到端集成测试 + 010-043 幂等校验
└─ docs/superpowers/specs/2026-11-24-account-models-management-design.md
```

---

### 任务 1：模型配置存储中心 `src/model-store.js`

**文件：**
- 创建：`src/model-store.js`
- 测试：`tests/model-store.test.js`

- [ ] **步骤 1.1：编写失败测试 `tests/model-store.test.js`**

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModelStore, ModelConfigError } = require('../src/model-store');

function makeStore(envAliases = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-store-'));
  return { dir, store: new ModelStore({ configDir: dir, envAliases: () => envAliases }) };
}

test('默认空态加载与 patchOverride 原子持久化', () => {
  const { dir, store } = makeStore();
  assert.deepEqual(store.snapshot().overrides, {});
  store.patchOverride('gemini-3.8-flash-high', {
    displayName: 'Flash High Pro',
    contextWindow: 1048576,
    maxOutputTokens: 32768,
    defaultTemperature: 0.6,
    defaultMaxTokens: 4096,
    aliases: ['flash-h', 'gpt-4o-mini'],
    note: '主力模型',
    disabledAccounts: ['acc-1']
  }, ['gemini-3.8-flash-high', 'claude-sonnet-4-6']);

  const reloaded = new ModelStore({ configDir: dir });
  const item = reloaded.getOverride('gemini-3.8-flash-high');
  assert.equal(item.displayName, 'Flash High Pro');
  assert.equal(item.contextWindow, 1048576);
  assert.deepEqual(item.aliases, ['flash-h', 'gpt-4o-mini']);
  assert.equal(reloaded.isAllowedOnAccount('acc-1', 'gemini-3.8-flash-high'), false);
  assert.equal(reloaded.isAllowedOnAccount('acc-2', 'gemini-3.8-flash-high'), true);
});

test('别名优先级与重名冲突拦截', () => {
  const { store } = makeStore({ 'shared-alias': 'claude-sonnet-4-6', 'env-only': 'claude-sonnet-4-6' });
  store.patchOverride('gemini-3.8-flash-low', { aliases: ['shared-alias'] }, ['gemini-3.8-flash-low', 'claude-sonnet-4-6']);
  assert.equal(store.resolveModelId('shared-alias').effectiveModel, 'gemini-3.8-flash-low');
  assert.equal(store.resolveModelId('env-only').effectiveModel, 'claude-sonnet-4-6');

  assert.throws(() => {
    store.patchOverride('gemini-3.8-flash-low', { aliases: ['claude-sonnet-4-6'] }, ['gemini-3.8-flash-low', 'claude-sonnet-4-6']);
  }, (err) => err instanceof ModelConfigError && err.code === 'alias_conflict' && err.status === 409);

  assert.throws(() => {
    store.patchOverride('claude-sonnet-4-6', { aliases: ['shared-alias'] }, ['gemini-3.8-flash-low', 'claude-sonnet-4-6']);
  }, (err) => err instanceof ModelConfigError && err.code === 'alias_conflict' && err.status === 409);
});

test('自定义模型增删、两层路由与全局停用拦截', () => {
  const { store } = makeStore();
  store.createCustomModel({
    id: 'sonnet-creative',
    providerType: 'cloudcode',
    targetModel: 'claude-sonnet-4-6',
    displayName: 'Sonnet Creative',
    defaultTemperature: 0.9,
    defaultMaxTokens: 2048
  }, ['claude-sonnet-4-6']);

  const resolved = store.resolveModelId('sonnet-creative');
  assert.equal(resolved.effectiveModel, 'sonnet-creative');
  assert.equal(resolved.upstreamModel, 'claude-sonnet-4-6');
  assert.equal(store.providerFor('sonnet-creative'), 'cloudcode');
  assert.deepEqual(store.applyCatalog(['claude-sonnet-4-6']), ['claude-sonnet-4-6', 'sonnet-creative']);

  const prepared = store.prepareTurn({ generationConfig: {} }, 'sonnet-creative');
  assert.equal(prepared.upstreamModel, 'claude-sonnet-4-6');
  assert.equal(prepared.normalized.generationConfig.temperature, 0.9);
  assert.equal(prepared.normalized.generationConfig.maxOutputTokens, 2048);

  // 客户端显式传 temperature 时不覆盖，但 maxOutputTokens 超过覆盖上限时钳制
  store.patchOverride('sonnet-creative', { maxOutputTokens: 1024 }, ['claude-sonnet-4-6']);
  const clamped = store.prepareTurn({ generationConfig: { temperature: 0.2, maxOutputTokens: 4096 } }, 'sonnet-creative');
  assert.equal(clamped.normalized.generationConfig.temperature, 0.2);
  assert.equal(clamped.normalized.generationConfig.maxOutputTokens, 1024);

  // 全局停用后从目录隐藏且 prepareTurn 抛 403
  store.patchOverride('sonnet-creative', { enabled: false }, ['claude-sonnet-4-6']);
  assert.deepEqual(store.applyCatalog(['claude-sonnet-4-6']), ['claude-sonnet-4-6']);
  assert.throws(() => store.assertEnabled('sonnet-creative'), (err) => err.code === 'model_disabled' && err.status === 403);

  store.deleteCustomModel('sonnet-creative');
  assert.equal(store.getCustomModel('sonnet-creative'), null);
});

test('setAccountEnabled 切换单账号屏蔽与直通自定义模型识别', () => {
  const { store } = makeStore();
  store.createCustomModel({ id: 'gemini-3.9-exp', providerType: 'cloudcode', targetModel: '' }, []);
  assert.equal(store.isDirectCustomModel('gemini-3.9-exp'), true);
  store.setAccountEnabled('gemini-3.9-exp', 'acc-9', false);
  assert.equal(store.isAllowedOnAccount('acc-9', 'gemini-3.9-exp'), false);
  store.setAccountEnabled('gemini-3.9-exp', 'acc-9', true);
  assert.equal(store.isAllowedOnAccount('acc-9', 'gemini-3.9-exp'), true);
});
```

- [ ] **步骤 1.2：运行测试确认红灯**

运行：`node --test tests/model-store.test.js`
预期：FAIL（`Cannot find module '../src/model-store'`）

- [ ] **步骤 1.3：实现 `src/model-store.js`**

实现 `ModelStore` 与 `ModelConfigError`（完整覆盖规格 §3–§4）：
- `MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`；校验 `contextWindow`（`null` 或整数 `1024..10000000`）、`maxOutputTokens`（`null` 或整数 `1..1000000`）、`defaultTemperature`（`null` 或有限数 `0..2`）、`defaultMaxTokens`（`null` 或整数 `1..1000000`）、`displayName`（`<=100`）、`note`（`<=200`）、`aliases`（`<=32`，去重，格式校验）。
- 冲突校验：保存 `aliases` 时，合并 `knownModels`、`Object.keys(customModels)` 及其他模型 `overrides[*].aliases`：若别名等于其他模型 ID 或已被其他模型占用或指向自身 ID（自指无意义，静默剔除或拒绝——此处与自身同名剔除，与其他模型或别名重名抛 `new ModelConfigError(..., 'alias_conflict', 409)`）。
- `createCustomModel(input, knownModels = [])`：校验 `id`、`providerType`（`'cloudcode' | 'gemini'`，若 `targetModel` 以 `-g` 结尾但 `providerType !== 'gemini'` 则抛 `400 invalid_model_config`）；若 `id` 已在 `customModels` 或 `knownModels` 中则抛 `409 model_already_exists`；写入 `customModels[id]` 并调用 `patchOverride` 落盘可选初始覆盖字段。同时提供 `getCustomModel(id)` 与 `listCustomModels()`（返回自定义模型对象数组）。
- `deleteCustomModel(id)`：不存在于 `customModels` 则抛 `400 not_custom_model`；同时删除 `customModels[id]` 与 `overrides[id]` 并原子保存。
- `setAccountEnabled(modelId, accountId, enabled)`：校验 `modelId` 与非空 `accountId`、`typeof enabled === 'boolean'`；增删 `overrides[modelId].disabledAccounts` 并保存。
- `resolveModelId(requested, defaultModel = '')`：
  - `raw = String(requested || defaultModel || '').trim()`；
  - 先查持久化别名映射表，再查 `envAliases()`，得到 `effectiveModel`；
  - 查 `custom = customModels[effectiveModel]`，`upstreamModel = custom?.targetModel || effectiveModel`；
  - 返回 `{ requested: raw, effectiveModel, upstreamModel, custom: custom || null }`。
- `providerFor(model)`：解析 `effectiveModel`，若 `customModels[effectiveModel]` 存在则返回其 `providerType`，否则返回 `null`（交由 `GatewayUpstreams` 原逻辑处理）。
- `isEnabled(modelId)`：`overrides[modelId]?.enabled !== false` 且若 `customModels[modelId]?.targetModel` 存在，其 `targetModel` 也必须 `enabled !== false`。
- `assertEnabled(modelId)`：对 `resolveModelId(modelId)` 的 `effectiveModel` 与 `upstreamModel` 检查 `overrides[*]?.enabled !== false`，否则抛 `new ModelConfigError(\`模型 \${disabledId} 已在看板停用。\`, 'model_disabled', 403)`。
- `isAllowedOnAccount(accountId, effectiveModel, upstreamModel = effectiveModel)`：检查 `accountId` 不在 `overrides[effectiveModel]?.disabledAccounts` 且不在 `overrides[upstreamModel]?.disabledAccounts` 中。
- `isDirectCustomModel(modelId)`：`Boolean(customModels[modelId] && !customModels[modelId].targetModel)`。
- `applyCatalog(discoveredModels = [])`：合并 `discoveredModels` 与 `Object.keys(customModels)` 去重，过滤 `!isEnabled(id)`。
- `applyModelInfo(slug, info)`：叠加 `overrides[slug]`（非空 `displayName` → `display_name`；非 null `contextWindow` → `context_window` & `max_context_window`；非 null `maxOutputTokens` → `max_output_tokens`）。
- `prepareTurn(normalized, model, { bypassDisable = false } = {})`：
  - 若 `!bypassDisable && !normalized?.autoMode && !normalized?.serverAutoReview`，调用 `assertEnabled(model)`；
  - 解析 `{ effectiveModel, upstreamModel }`；
  - 若 `!normalized?.autoMode && !normalized?.serverAutoReview`，读取 `ov = getEffectiveOverride(effectiveModel, upstreamModel)`：浅拷贝 `normalized` 与 `generationConfig = { ...(normalized?.generationConfig || {}) }`，未传 `temperature` 且 `ov.defaultTemperature != null` 时填 `ov.defaultTemperature`；未传 `maxOutputTokens` 且 `ov.defaultMaxTokens != null` 时填 `ov.defaultMaxTokens`；若 `ov.maxOutputTokens != null` 且当前 `generationConfig.maxOutputTokens > ov.maxOutputTokens`（或未设置时交给 `ov.maxOutputTokens` 上限），钳制 `generationConfig.maxOutputTokens = Math.min(generationConfig.maxOutputTokens ?? ov.maxOutputTokens, ov.maxOutputTokens)`；
  - 返回 `{ normalized: nextNormalized, effectiveModel, upstreamModel }`。

- [ ] **步骤 1.4：运行测试确认绿灯并检查语法**

运行：`node --check src/model-store.js && node --test tests/model-store.test.js`
预期：4/4 PASS

- [ ] **步骤 1.5：提交**

```bash
git add src/model-store.js tests/model-store.test.js
git commit -m "feat(models): add persistent ModelStore with aliases and overrides"
```

---

### 任务 2：模型管理后端路由与测试执行器 `src/dashboard-models.js`

**文件：**
- 创建：`src/dashboard-models.js`
- 测试：`tests/dashboard-models.test.js`

- [ ] **步骤 2.1：编写失败测试 `tests/dashboard-models.test.js`**

编写针对 `buildModelsView` 与 `handleDashboardModels` 的独立单测（注入内存 `ModelStore`、桩化的 `accountPool` / `geminiPool` / `quotaManager` / `usageStore`）：
- `GET /dashboard/models/api/list`：断言聚合出 `accounts`（含 `modelCount`）、`models`（含支持账号数组、单模型额度 `remainingFraction`、模型组额度回退、`aliases`、`envAliases`、`isCustom`、`usage`）。
- `PATCH /dashboard/models/api/item/:id`：修改 `displayName`、`aliases`、`enabled` 后返回最新模型对象，且触发 `onCacheInvalidate` 回调。
- `POST /dashboard/models/api/item/:id/account-enabled`：切换单账号屏蔽后，`models[*].accounts[*].modelEnabledOnAccount` 与 `eligibleNow` 同步变化。
- `POST /dashboard/models/api/custom` 与 `DELETE /dashboard/models/api/custom/:id`：创建 `201`、删除 `200`、删除非自定义模型返 `400`。
- `POST /dashboard/models/api/test`：
  1. `accountId` 缺省（自动池调度）：断言调用 `pool.send` 且传 `bindRouting: false`，返回 `{ ok: true, latencyMs, accountId, accountEmail, text: 'OK', usage }`；即使模型全局 `enabled: false` 仍允许测试并返回 `bypassedDisable: true`；
  2. 指定 `accountId`：断言精准调用该账号 `entry.provider.send`（不走随机选号），跨池 `provider_mismatch` 返 `400`，不存在账号返 `404`；
  3. 上游抛错时返回 HTTP `200` + `{ ok: false, error: { code, status, message } }`。

- [ ] **步骤 2.2：运行测试确认红灯**

运行：`node --test tests/dashboard-models.test.js`
预期：FAIL（`Cannot find module '../src/dashboard-models'`）

- [ ] **步骤 2.3：实现 `src/dashboard-models.js`**

核心导出：`{ handleDashboardModels, buildModelsView, executeModelTest, modelsPageHtml }`。
关键实现细节：
- `MODELS_HTML_FILE = path.join(__dirname, 'dashboard-models.html')`：`modelsPageHtml()` 直接调用 `fs.readFileSync(MODELS_HTML_FILE, 'utf8')`（任务 2 单测聚焦 `/dashboard/models/api/*` JSON 路由；任务 3 创建 `src/dashboard-models.html` 并补齐 `GET /dashboard/models` 与 `<script>` 语法校验测试）。
- 跨池聚合逻辑 `buildModelsView({ modelStore, accountPool, geminiPool, quotaManager, geminiQuotaManager, usageStore, envAliases, defaultModel })`：
  - 遍历两个池 `[ { pool: accountPool, quota: quotaManager, providerType: 'cloudcode' }, { pool: geminiPool, quota: geminiQuotaManager, providerType: 'gemini' } ]`；
  - 对每个 `entry`（`pool.entries.values()`）读取 `entry.supportedModels`（`Set`）或 `entry.provider.modelCatalog?.()`，收集模型 ID 与 `entry.provider.modelInfo?.(id)`；
  - 合并 `modelStore.listCustomModels()`：若为直通自定义模型且无账号显式列出，归入对应 `providerType` 池的所有健康/已管理账号作为候选支持账号；若设了 `targetModel`，继承 `targetModel` 的支持账号与上游元数据；
  - 单模型额度计算：优先取 `quota?.peek?.(accountId, upstreamId)?.models?.[upstreamId]`；若无单模型条目，按模型名称匹配 `quota?.peek?.(accountId)?.groups`（含 `gemini` 匹配 Gemini 组，含 `claude|gpt` 匹配 3P 组，取组内最低 `remainingFraction` 与最近 `resetTime`）；
  - 按 `MODEL_DISPLAY_PRIORITY` + 字母序排列。
- `executeModelTest({ body, modelStore, upstreams, accountPool, geminiPool, usageStore })`：
  - 校验 `body?.model` 非空字符串（否则 400）；`prompt` 默认 `'请仅回复 OK，不要附加任何解释。'`（最长 8000 字符）；
  - 解析 `{ effectiveModel, upstreamModel }`，记录 `bypassedDisable = !modelStore.isEnabled(effectiveModel)`；
  - 构造最小单轮 `normalized`：
    ```js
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
        ...(body.temperature != null ? { temperature: Number(body.temperature) } : {}),
        maxOutputTokens: Number(body.maxTokens) > 0 ? Number(body.maxTokens) : 2048
      }
    };
    ```
    经过 `modelStore.prepareTurn(baseNormalized, effectiveModel, { bypassDisable: true })` 叠加默认参数；
  - `AbortSignal.timeout(45_000)` 保护下计时执行：
    - 指定 `accountId`（非空且非 `'auto'`）：在两个池查找 `entry`，未找到抛 404，池类型与 `providerType` 不一致抛 400；直接调用 `entry.provider.send(prepared.normalized, upstreamModel, { signal, sessionId: 'dashboard-test-' + crypto.randomUUID(), requestId: crypto.randomUUID(), reuseConversation: false })` 并更新 `usageStore.recordUpstream`；
    - 自动调度：调用 `pool.send(prepared.normalized, upstreamModel, { signal, bindRouting: false, effectiveModel, sessionId: 'dashboard-test-' + crypto.randomUUID(), requestId: crypto.randomUUID(), reuseConversation: false, onAccountSelected: info => { picked = info; } })`；
  - 成功返回 `{ ok: true, latencyMs, bypassedDisable, model: effectiveModel, upstreamModel, accountId, accountEmail, text: result.text || '', thinking: result.thinking || '', usage: result.usage || {} }`；捕获上游执行异常返回 `{ ok: false, latencyMs, bypassedDisable, model: effectiveModel, upstreamModel, accountId, accountEmail, error: { code: err.code || 'test_failed', status: Number(err.status) || 502, message: err.message || String(err) } }`。
- `handleDashboardModels(req, res, route, ctx, sendJson)`：统一 `readJson`（限 64KB）、路由分发、`405` 兜底、合法 HTTP 状态码 `400..599` 归一化。

- [ ] **步骤 2.4：运行测试确认绿灯**

运行：`node --check src/dashboard-models.js && node --test tests/dashboard-models.test.js`
预期：全部 PASS

- [ ] **步骤 2.5：提交**

```bash
git add src/dashboard-models.js tests/dashboard-models.test.js
git commit -m "feat(models): add dashboard models API and targeted test runner"
```

---

### 任务 3：独立模型管理页面 `src/dashboard-models.html`

**文件：**
- 创建：`src/dashboard-models.html`
- 修改：`tests/dashboard-models.test.js`（追加 HTML 响应与内嵌 `<script>` 机器语法校验测试）

- [ ] **步骤 3.1：在 `tests/dashboard-models.test.js` 追加失败测试**

```js
test('GET /dashboard/models 返回完整页面且内嵌脚本通过 node --check', async () => {
  const html = modelsPageHtml();
  for (const marker of ['id="viewSwitch"', 'id="modelsTable"', 'id="accountModelsView"', 'id="editModelDialog"', 'id="testModelDialog"', 'id="addCustomModel"']) {
    assert.ok(html.includes(marker), `missing marker: ${marker}`);
  }
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 1);
  const tmp = path.join(os.tmpdir(), `dashboard-models-script-${process.pid}.js`);
  fs.writeFileSync(tmp, scripts[0]);
  try {
    execFileSync(process.execPath, ['--check', tmp]);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});
```

- [ ] **步骤 3.2：运行测试确认红灯**

运行：`node --test tests/dashboard-models.test.js`
预期：FAIL（`ENOENT: dashboard-models.html`）

- [ ] **步骤 3.3：实现 `src/dashboard-models.html`**

完整实现单文件前端页面，设计要求：
1. **样式一致**：复用 `src/dashboard.html` 的 CSS 变量（`--page:#f1f1ef`、`--panel:#f8f8f6`、`--panel-strong:#ffffff`、`--ink:#20201f`、`--line:rgba(24,24,23,.09)`、`--success:#2f6b4f`、`--warning:#9a6700`、`--danger:#b43b34`）、圆角面板、胶囊按钮、`.account-toggle` 滑动开关与 `.toast` 浮层。
2. **顶部导航与操作栏**：
   - 左侧品牌标识 + 标题「模型与账号映射中心」+ 副标题显示模型数与账号数 + `a.button`「← 返回 Token 看板」（`href="/dashboard"`）。
   - 右侧操作按钮：「重新发现目录」（`id="discoverBtn"`）、「+ 新增自定义模型」（`id="addCustomModel"`）、「导出目录 JSON」（下拉或双按钮导出当前生效 `/v1/models` 兼容结构）。
3. **过滤与视角切换栏**：
   - 分段切换器 `id="viewSwitch"`：`button[data-view="models"]`（按模型汇总）与 `button[data-view="accounts"]`（按账号查看）；初始化时解析 `new URLSearchParams(location.search).get('account')`，若匹配账号 ID 则自动切到「按账号查看」并选中该账号。
   - 搜索框 `id="searchInput"`（实时匹配 ID / 显示名 / 别名 / 备注）、来源下拉 `id="sourceFilter"`（`all` / `cloudcode` / `gemini`）、状态下拉 `id="stateFilter"`（`all` / `enabled` / `disabled`）。
4. **双视角主体**：
   - **视角 1 `id="modelsTable"`（按模型汇总）**：4 张统计卡 + 模型列表。每行含：模型显示名 & ID & 能力徽标（图片/思考/自定义/映射目标）& 备注；来源标签；上下文 / 最大输出（若与上游值不同显示「已覆盖」小标）；别名胶囊（持久别名实心 + env 别名虚线框）；**支持账号列**（显示 `可调度 X/Y`，渲染每个账号的脱敏邮箱 + 剩余额度百分比圆点，点击「展开账号」在行下展开各账号额度条、冷却时间与单账号模型启停开关 `data-action="toggle-account-model"`）；**操作列**（全局滑动开关 `data-action="toggle-model"`、「⚡ 快测」`data-action="quick-test"`、「对话测试」`data-action="open-test"`、「编辑」`data-action="open-edit"`，若 `isCustom` 附加「删除」`data-action="delete-custom"`）。行下挂载快测结果条（显示 `820ms · acc@… · Token · 回复片段` 或错误红字）。
   - **视角 2 `id="accountModelsView"`（按账号查看）**：左侧/上方账号选择卡片列（显示邮箱、状态徽标、账号总开关状态、支持模型数），右侧/下方为所选账号的模型明细表（单模型剩余额度条 + 重置时间、冷却状态、**在此账号启用开关**、锁定该账号的「⚡ 快测」与「对话测试」按钮）。
5. **两个 `<dialog>` 弹窗**：
   - `id="editModelDialog"`：兼容「编辑已有模型」与「新增自定义模型」两种模式（新增模式显示 ID 输入框、`providerType` 选择、`targetModel` 下拉建议列表；编辑模式显示恢复默认按钮）；包含全局启用开关、显示名、`contextWindow`、`maxOutputTokens`、`defaultTemperature`、`defaultMaxTokens`、别名多行文本框、备注、按账号勾选启用列表。
   - `id="testModelDialog"`：模型选择（只读或可切换）、测试账号下拉（`auto`「自动池调度」+ 各支持账号及其当前状态/额度）、Prompt 多行输入框（默认 `'请用一句话自我介绍，并说明你当前的模型角色。'`）、可选 `temperature` / `maxTokens`、「发送测试」按钮、结果面板（耗时、实际命中账号、输入/输出/思考 Token、回复正文 `<pre>`、思考过程 `<details>`）。
6. **CSP 与安全**：全部事件通过 `addEventListener` 绑定，零 `onclick=` 属性；所有插入 `innerHTML` 的动态字段一律包裹 `esc()`。

- [ ] **步骤 3.4：运行测试确认绿灯**

运行：`node --test tests/dashboard-models.test.js`
预期：全部 PASS（含 `<script>` 语法校验）

- [ ] **步骤 3.5：提交**

```bash
git add src/dashboard-models.html tests/dashboard-models.test.js
git commit -m "feat(dashboard): add standalone /dashboard/models dual-view UI page"
```

---

### 任务 4：补丁配方 `patches/040`–`043` 与网关端到端集成测试

**文件：**
- 创建：`patches/040-gateway-models.json`
- 创建：`patches/041-upstreams-models.json`
- 创建：`patches/042-account-pool-models.json`
- 创建：`patches/043-dashboard-models-nav.json`
- 修改：`antigravity-gateway.js`、`src/gateway-upstreams.js`、`src/account-pool.js`、`src/dashboard.html`（通过 `applyPatches` 应用配方）
- 测试：`tests/gateway-models.test.js`

- [ ] **步骤 4.1：编写失败集成测试 `tests/gateway-models.test.js`**

复用 `tests/gateway-enabled.test.js` 的子进程启动模式（临时目录建在 `.superpowers/tmp-test-*` 规避 NTFS File ID 精度问题，Windows 下 `-r ./tests/helpers/win32-acl-stub.cjs` 注入）+ 本地 `http.createServer` Mock 上游 Cloud Code 服务（实现 `/v1internal:fetchAvailableModels` 返回 `gemini-3.8-flash-low` 与 `claude-sonnet-4-6` 两个模型及额度，实现流式/非流式生成接口回显收到请求中的 `model`、`temperature`、`maxOutputTokens` 并返回 `"OK"`）：
1. **页面与列表聚合**：`GET /dashboard` 含 `/dashboard/models` 导航入口；`GET /dashboard/models` 返回 200；`GET /dashboard/models/api/list?force=1` 返回 2 个账号与发现的模型列表。
2. **编辑覆盖与别名路由**：`PATCH /dashboard/models/api/item/gemini-3.8-flash-low` 设置 `displayName: 'Custom Flash'`、`contextWindow: 524288`、`defaultTemperature: 0.35`、`aliases: ['my-fast']` → `GET /v1/models` 中 `display_name === 'Custom Flash'`、`context_window === 524288`；用 `model: 'my-fast'` 调 `POST /v1/chat/completions`（带 Bearer API Key）成功命中上游 `gemini-3.8-flash-low` 且上游收到 `temperature: 0.35`。
3. **全局停用拦截**：将 `claude-sonnet-4-6` 设为 `enabled: false` → `GET /v1/models` 不再包含 `claude-sonnet-4-6`，`POST /v1/chat/completions` 请求 `claude-sonnet-4-6` 返回 `403`（`model_disabled`）。
4. **单账号屏蔽与指定账号测试**：双账号（`acc-a`、`acc-b`）场景下，通过 `POST /dashboard/models/api/item/gemini-3.8-flash-low/account-enabled` 将 `acc-a` 设为 `enabled: false` → 连续 3 次 `POST /v1/chat/completions` 全部路由到 `acc-b`；同时调用 `POST /dashboard/models/api/test` 指定 `accountId: acc-a` 仍可精准直连 `acc-a` 完成管理员诊断测试。
5. **自定义模型增删**：`POST /dashboard/models/api/custom` 创建 `{ id: 'flash-preset', providerType: 'cloudcode', targetModel: 'gemini-3.8-flash-low', defaultTemperature: 0.8 }` → `/v1/models` 出现 `flash-preset`，调用成功映射到 `gemini-3.8-flash-low`；`DELETE /dashboard/models/api/custom/flash-preset` 删除后消失。
6. **全量补丁配方幂等校验**：对当前仓库运行 `applyPatches(repoRoot, patchesDir)`，断言 `010`–`043` 共 7 个配方全部以 `already-applied` 跳过，0 个 `anchor-missing` / `anchor-ambiguous`。

- [ ] **步骤 4.2：运行测试确认红灯**

运行：`node --test tests/gateway-models.test.js`
预期：FAIL（`/dashboard/models` 405/404 且 `040`–`043` 尚未存在）

- [ ] **步骤 4.3：核对锚点并创建 `patches/040`–`043` 四个配方文件**

写每个配方前先用 `node -e` 验证目标文件中锚点唯一（`indexOf !== -1 && indexOf(a, first + 1) === -1`），且严禁触碰 `020` op1 与 `030` op1 的 `replacement` 文本：

1. **`patches/040-gateway-models.json`**（目标：`antigravity-gateway.js`）：
   - op1（引入模块，锚定 `const { SessionManager, credentialScope } = require('./src/session-manager');`）：在其后追加 `const { ModelStore } = require('./src/model-store');` 与 `const { handleDashboardModels } = require('./src/dashboard-models');`。
   - op2（初始化绑定，锚定 `const SESSION_MANAGER = new SessionManager();`）：在其后构造 `const MODEL_STORE = new ModelStore({ configDir: CONFIG_DIR, envAliases: configuredAliases });` 并挂载 `UPSTREAMS.modelStore = MODEL_STORE; ACCOUNT_POOL.modelStore = MODEL_STORE; GEMINI_ACCOUNT_POOL.modelStore = MODEL_STORE;`。
   - op3（`availableModels` 目录合并与启停过滤，同时覆盖缓存命中与实时返回两个出口）：将 `if (!force && Date.now() - modelCache.at < MODEL_CACHE_MS && modelCache.models.length) return modelCache.models;` 替换为 `if (!force && Date.now() - modelCache.at < MODEL_CACHE_MS && modelCache.models.length) return MODEL_STORE.applyCatalog(modelCache.models);`，并将函数末尾 `  return modelCache.models;\n}` 替换为 `  return MODEL_STORE.applyCatalog(modelCache.models);\n}`（若无管理账号导致 `listModels` 抛错但 `MODEL_STORE.listCustomModels().length > 0`，catch 分支同样回退返回已启用的自定义模型列表）。
   - op4（`resolveModel` 两层解析，锚定 `  const aliases = configuredAliases();\n  const original = requested || DEFAULT_MODEL;\n  const mapped = Object.prototype.hasOwnProperty.call(aliases, original) ? aliases[original] : original;`）：改为通过 `MODEL_STORE.resolveModelId(requested, DEFAULT_MODEL).effectiveModel` 解析（保留原函数对 `preferFast` 的下游逻辑）。
   - op5（`codexModelInfo` 叠加覆盖，锚定 `    supports_reasoning_levels: effort ? [{ effort, description: \`Fixed by model name: \${slug}\` }] : [],` 所在返回对象或将 `codexModelInfo` 返回值包裹 `MODEL_STORE.applyModelInfo(slug, { ... })`——选文件内唯一短锚点：把 `function codexModelInfo(slug, priority) {` 内部 `const upstream = UPSTREAMS.poolFor(slug).modelInfo(slug);` 改为 `const resolvedSlug = MODEL_STORE.resolveModelId(slug).upstreamModel;\n  const upstream = UPSTREAMS.poolFor(slug).modelInfo(resolvedSlug);`，并在 `codexCatalogBody` 的 `const catalog = ordered.map((id, index) => codexModelInfo(id, index));` 改为 `const catalog = ordered.map((id, index) => MODEL_STORE.applyModelInfo(id, codexModelInfo(id, index)));`）。
   - op6（`runTurn` 启停拦截、参数注入与 `upstreamModel` 映射，锚定 `    const pool = UPSTREAMS.poolFor(model);` 至 `    let raw = await pool.send(prepared.normalized, upstreamModel, {` 之间的唯一片段）：在 `runTurn` 内调 `const modelTurn = MODEL_STORE.prepareTurn(normalized, model);` 用 `modelTurn.normalized` 走后续 `MEDIA_STORE.resolveNormalized`（在 `const resolved = await MEDIA_STORE.resolveNormalized(...)` 处即替换为先调 `const modelTurn = MODEL_STORE.prepareTurn(normalized, model); const resolved = await MEDIA_STORE.resolveNormalized(modelTurn.normalized, { scope: mediaScope, signal });`，并将 `const upstreamModel = model;` 改为 `const upstreamModel = modelTurn.upstreamModel;`，在 `pool.send` 选项中传入 `effectiveModel: modelTurn.effectiveModel,`）。
   - op7（`generateImages` 全局停用检查，锚定 `  const requestedModel = payload.model ? await resolveModel(payload.model) : '';`）：在其后追加 `  if (requestedModel) MODEL_STORE.assertEnabled(requestedModel);\n  const resolvedImageModel = requestedModel ? MODEL_STORE.resolveModelId(requestedModel).upstreamModel : '';` 并把下一行 `resolveImageModel(requestedModel, signal)` 改为 `resolveImageModel(resolvedImageModel, signal)`。
   - op8（`DASHBOARD_ACCESS` 进入条件放行，锚定 `if (route === '/dashboard' || route === '/dashboard/data' || route.startsWith('/dashboard/update') || route.startsWith('/dashboard/assets/') || route.startsWith('/dashboard/accounts/')) {`）：加入 `route === '/dashboard/models' || route.startsWith('/dashboard/models/') || `。
   - op9（挂载路由分发，锚定 `    if (route.startsWith('/dashboard/update')) {\n      handleDashboardUpdate(req, res, route, UPDATE_SERVICE, sendJson);\n      return;\n    }`）：在其后追加：
     ```js
         if (route === '/dashboard/models' || route.startsWith('/dashboard/models/')) {
           await handleDashboardModels(req, res, route, {
             modelStore: MODEL_STORE, upstreams: UPSTREAMS,
             accountPool: ACCOUNT_POOL, geminiPool: GEMINI_ACCOUNT_POOL,
             quotaManager: QUOTA_MANAGER, geminiQuotaManager: GEMINI_QUOTA_MANAGER,
             usageStore: USAGE_STORE, envAliases: configuredAliases,
             defaultModel: DEFAULT_MODEL,
             onCacheInvalidate: () => { modelCache.at = 0; upstreamModelCache.at = 0; }
           }, sendJson);
           return;
         }
     ```

2. **`patches/041-upstreams-models.json`**（目标：`src/gateway-upstreams.js`）：
   - 锚定 `  providerFor(model) {\n    if (GEMINI_MODEL_IDS.has(model)) return 'gemini';`
   - 替换为先查 `const customProvider = this.modelStore?.providerFor?.(model);\n    if (customProvider) return customProvider;\n    const upstream = this.modelStore?.resolveModelId?.(model)?.upstreamModel || model;\n    if (GEMINI_MODEL_IDS.has(upstream)) return 'gemini';`（同步将紧随其后的 `String(model).endsWith('-g')` 改为 `String(upstream).endsWith('-g')`）。

3. **`patches/042-account-pool-models.json`**（目标：`src/account-pool.js`）：
   - 为 `noAccountError`、`eligible`、`isEntryEligible`、`selectAccount`、`send` 接入 `effectiveModel` 参数与 `this.modelStore` 的 `isAllowedOnAccount(entry.account.id, effectiveModel || model, model)` 判定，以及 `this.modelStore?.isDirectCustomModel?.(effectiveModel || model) && !knownSupporters?.size` 直通放行；`noAccountError` 在被单账号屏蔽时归类 `model_disabled_on_account`。

4. **`patches/043-dashboard-models-nav.json`**（目标：`src/dashboard.html`，严格避开 `030` op1 区域）：
   - op1（截图隐藏，锚定 `.is-capturing.capture-canvas .card{border-color:var(--line);box-shadow:none}`）：前置 `.is-capturing .models-nav{visibility:hidden!important}`。
   - op2（顶部导航按钮，锚定 `<button class="button share-action" id="shareDashboard">生成图片</button>`）：前置 `<a class="button models-nav" href="/dashboard/models" style="text-decoration:none">模型管理</a>`。
   - op3（账号卡片变量，锚定 `data-account-label="'+esc(a.email||a.id)+'">删除账号</button>';`）：其后定义 `const modelsAction='<a class="account-action models-nav" style="text-decoration:none;display:inline-flex;align-items:center;justify-content:center" href="/dashboard/models?account='+encodeURIComponent(a.id)+'">模型</a>';`。
   - op4（账号卡片渲染，锚定 `+toggleAction+deleteAction+'</div></div>'+geminiActions`）：替换为 `+toggleAction+modelsAction+deleteAction+'</div></div>'+geminiActions`。

- [ ] **步骤 4.4：对仓库应用补丁并运行全量测试**

运行：
```bash
node -e "const {applyPatches}=require('./src/patch-engine'); console.log(JSON.stringify(applyPatches('.', './patches'), null, 2));"
node --check antigravity-gateway.js && node --check src/gateway-upstreams.js && node --check src/account-pool.js
node --test tests/*.test.js
```
预期：`040`–`043` 首次 `applied`，再次执行全部 7 个配方均为 `already-applied`；全部单测与集成测试 PASS。

- [ ] **步骤 4.5：提交**

```bash
git add patches/040-gateway-models.json patches/041-upstreams-models.json patches/042-account-pool-models.json patches/043-dashboard-models-nav.json antigravity-gateway.js src/gateway-upstreams.js src/account-pool.js src/dashboard.html tests/gateway-models.test.js
git commit -m "feat(gateway): wire model management routes, pool guards and patches"
```

---

### 任务 5：`UpdateService` 覆盖层扩展、`Dockerfile` 重构与容器端到端验收

**文件：**
- 修改：`src/update-service.js`
- 修改：`Dockerfile`
- 修改：`tests/update-service.test.js`

- [ ] **步骤 5.1：补充 `tests/update-service.test.js` 覆盖层复制失败测试**

在现有 `install` 成功用例（或新增用例）中，验证 `UpdateService.install` 会将 `LOCAL_MODULES` 中的全部 5 个文件（`update-service.js`、`patch-engine.js`、`model-store.js`、`dashboard-models.js`、`dashboard-models.html`）从 `localSrc` 复制到新版本 `release/src/` 目录（注：同步更新 `tests/update-service.test.js` 的 `makeFixture` 辅助函数在临时 `localSrc` 中创建这 5 个占位文件，确保既有 install 测试继续适配）。

- [ ] **步骤 5.2：运行测试确认红灯**

运行：`node --test tests/update-service.test.js`
预期：新增的 5 模块覆盖断言 FAIL

- [ ] **步骤 5.3：修改 `src/update-service.js` 与 `Dockerfile`**

1. `src/update-service.js` 顶部 `LOCAL_MODULES` 更新为：
   ```js
   const LOCAL_MODULES = [
     'update-service.js',
     'patch-engine.js',
     'model-store.js',
     'dashboard-models.js',
     'dashboard-models.html'
   ];
   ```
2. `Dockerfile` 第 24–31 行更新为：
   ```dockerfile
   COPY supervisor.js /app/supervisor.js
   COPY src/patch-engine.js src/update-service.js src/model-store.js src/dashboard-models.js src/dashboard-models.html /app/local-src/
   COPY patches/ /app/patches/

   RUN cp /app/local-src/* /app/base/src/ \
     && node -e "const {applyPatches}=require('/app/base/src/patch-engine');const r=applyPatches('/app/base','/app/patches');const blocked=r.skipped.filter(s=>!String(s.reason).startsWith('already-applied'));if(blocked.length){console.error('补丁未命中：',JSON.stringify(blocked));process.exit(1)}console.log('补丁状态：applied=['+r.applied.map(a=>a.recipe).join(', ')+'] already-applied=['+r.skipped.filter(s=>String(s.reason).startsWith('already-applied')).map(s=>s.recipe).join(', ')+']')"
   ```

- [ ] **步骤 5.4：运行全量测试并重建容器执行端到端验收**

1. 本地全量回归：`node --test tests/*.test.js` → 预期 0 fail。
2. 重建 `antigravity-gateway2` 容器（不动老容器）：
   `docker compose up -d --build`
3. 容器端到端核验清单（逐条记录实际输出到报告）：
   - `docker ps` 确认 `antigravity-gateway2` 运行正常，且 `antigravity-gateway` / `antigravity-manager` 状态未受影响；
   - `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:19897/dashboard/models` → `200`；
   - `curl -s http://127.0.0.1:19897/dashboard | grep -c "/dashboard/models"` → `>= 1`；
   - `curl -s http://127.0.0.1:19897/dashboard/models/api/list` → 返回合法 JSON，含 `accounts`、`models`；
   - 通过 `POST /dashboard/models/api/custom` 创建一个测试自定义模型 → `GET /v1/models`（带 `Authorization: Bearer <API_KEY>`）确认出现 → `docker compose restart` 重启容器 → 再次查询 `/dashboard/models/api/list` 确认 `/data/models-config.json` 持久化生效 → 调用 `DELETE /dashboard/models/api/custom/...` 清理测试条目，保持生产环境干净。

- [ ] **步骤 5.5：提交**

```bash
git add src/update-service.js Dockerfile tests/update-service.test.js
git commit -m "build(docker): bundle model management overlay modules and verify E2E"
```
