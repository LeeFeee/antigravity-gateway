# Antigravity Gateway 真实模型调用日志中心 + 多方式账号导入 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在 `D:/AI/antigravity-gateway` 部署实例上新增 `/dashboard/logs` 真实模型调用与排障日志中心（支持多账号重试轨迹、上游真实错误原文、可选正文捕获开关、Live Tail、诊断日志联动与清理导出），并在主看板新增五合一账号导入中心（Refresh Token 批量换票、多格式 JSON 上传/粘贴、自定义 OAuth Client 管理与网页授权、宿主 `./imports` 挂载同步、手动表单直填，同时覆盖 Antigravity 与 Gemini App），保持与自动更新补丁重放完全兼容。

**架构：** 新增 5 个独立本地模块（`src/call-log-store.js`、`src/dashboard-logs.js`、`src/dashboard-logs.html`、`src/account-importer.js`、`src/dashboard-account-import-ui.js`）纳入 `LOCAL_MODULES`（共 10 个本地文件），通过 `AsyncLocalStorage` 无侵入贯穿单次客户端请求与底层多次选号尝试；对上游文件仅新增 3 个单文件补丁配方 `patches/050`–`052`，严禁修改既有 `010`–`043` 配方且不碰撞其首条 `replacement` 幂等锚点。

**技术栈：** Node 24（`node:async_hooks`、`node:crypto`、`node:fs`、零新 npm 依赖）、`node:test`、原生 HTML/CSS/`<dialog>`（兼容严格 CSP）、Docker Compose。

**规格：** `docs/superpowers/specs/2026-11-24-call-logs-and-account-imports-design.md`（执行者两份都读）。

## 全局约束

- 零新 npm 依赖；严禁触碰本地老容器 `antigravity-gateway` / `antigravity-manager`（端口 9897-9899），仅操作 `antigravity-gateway2`（宿主端口 `19897`，数据卷 `antigravity-gateway2-data`）。
- 脱敏铁律：所有写入磁盘（`model-calls.jsonl`）与返回前端的字段必须经过深度脱敏（抹除 `Bearer`、`access_token`、`refresh_token`、`client_secret`、`SAPISID`、Cookie 与 JWT）；已保存的 `oauth-clients.json` 接口绝不回显明文 `clientSecret`。
- 遵循 `patch-engine.js` 单文件一配方契约：新增 `patches/050`–`052` 三个独立 JSON 配方，**严禁修改** `010`–`043` 配方，且新锚点不得破坏 `020`/`030`/`040`/`042`/`043` 首条操作 `replacement` 的子串存在性。
- 前端严格遵守 CSP（`default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:`）：零外部资源、零内联 `on*=` 属性，动态 HTML 一律经 `esc()` 转义。
- Git pre-commit 钩子要求 commit subject 长度 ≤ 72 字符；`.superpowers/` 目录与 `imports/*.json` 凭据文件绝不入库。
- Windows 下测试统一使用 `node --test tests/*.test.js`（单文件：`node --test tests/<name>.test.js`）。

## 文件结构

```
D:/AI/antigravity-gateway/
├─ src/call-log-store.js                   # 新增：AsyncLocalStorage 请求追踪、JSONL 20MB×3 轮转、过滤/清理/导出、诊断日志读取
├─ src/dashboard-logs.js                   # 新增：/dashboard/logs 页面与 /dashboard/logs/api/* 路由
├─ src/dashboard-logs.html                 # 新增：双标签页调用与排障日志独立页面
├─ src/account-importer.js                 # 新增：5 种账号导入引擎、自定义 OAuth Client 存储与网页授权、/dashboard/accounts/import/* 路由
├─ src/dashboard-account-import-ui.js      # 新增：主看板五合一账号导入弹窗交互脚本（经 /dashboard/accounts/import/ui.js 加载）
├─ src/dashboard-models.js                 # 修改：executeModelTest 接入 callLogStore 记录看板测试调用
├─ src/dashboard-models.html               # 修改：顶部工具栏增加「调用日志」跳转按钮
├─ src/update-service.js                   # 修改：LOCAL_MODULES 扩展至全部 10 个本地覆盖层文件
├─ patches/
│  ├─ 050-gateway-logs-and-imports.json    # 新增：antigravity-gateway.js 路由挂载与调用日志采集钩子
│  ├─ 051-account-pool-call-logs.json      # 新增：src/account-pool.js 每次账号尝试与报错轨迹采集
│  └─ 052-dashboard-nav-and-import.json    # 新增：src/dashboard.html 顶部「调用日志」入口 + 账号导入按钮与脚本引用
├─ imports/.gitkeep                        # 新增：宿主机挂载导入空目录占位
├─ .gitignore                              # 修改：放行 /imports/.gitkeep，忽略 /imports/* 其余凭据文件
├─ Dockerfile                              # 修改：COPY 全部 10 个本地模块至 /app/local-src/
├─ docker-compose.yml                      # 修改：volumes 增加 ./imports:/imports:ro
└─ tests/
   ├─ call-log-store.test.js               # 新增：日志存储、轮转、脱敏、过滤、导出单测
   ├─ dashboard-logs.test.js               # 新增：日志 API、HTML 脚本语法校验、CSP/XSS 测试
   ├─ account-importer.test.js             # 新增：5 种账号导入方式与 Mock 上游全路径单测
   ├─ dashboard-account-import-ui.test.js  # 新增：导入弹窗 UI 脚本语法校验与交互测试
   └─ gateway-logs-imports.test.js         # 新增：网关子进程多账号重试日志 + 导入集成测试 + 010–052 共 10 配方双向重放校验
```

---

### 任务 1：调用日志存储与链路采集引擎 `src/call-log-store.js`

**文件：**
- 创建：`src/call-log-store.js`
- 测试：`tests/call-log-store.test.js`

- [ ] **步骤 1.1：编写失败单元测试 `tests/call-log-store.test.js`**

覆盖以下核心行为：
1. **上下文贯穿与多账号重试记录**：通过 `store.runWithContext({ route: '/v1/chat/completions', protocol: 'openai-chat', ip: '127.0.0.1', requestedModel: 'my-sonnet' }, async () => { ... })`，内部模拟第 1 次 `store.recordAttempt({ accountId: 'acc-1', accountEmail: 'a@test.com', model: 'claude-sonnet-4-6', durationMs: 320, ok: false, status: 429, category: 'quota', errorCode: 'direct_upstream_error', errorMessage: 'Bearer secret123 failed', errorDetails: '{"access_token":"tok_abc","error":"RESOURCE_EXHAUSTED"}' })` 与第 2 次成功尝试，随后调 `store.markFirstByte()`、`store.recordRequest(normalized)`、`store.finishSuccess({ result, status: 200 })`。断言生成的条目：`attemptCount === 2`、`attempts[0].errorMessage` 与 `errorDetails` 中的敏感凭据已被替换为 `[REDACTED]`、`capturePayloads === false` 时 `requestPreview === null` 且 `responsePreview === null`，但失败 `attempt` 的脱敏 `errorDetails` 完整保留。
2. **正文捕获开关与长度截断**：`store.updateSettings({ capturePayloads: true, maxPreviewChars: 500 })` 持久化落盘 `/data/logs/settings.json`（`0o600`），再次调用断言 `payloadCaptured === true`、超长文本按 `500` 字符截断并带 `...[已截断]` 后缀。
3. **20MB（可配阈值）三文件滚动轮转与跨分片查询**：构造 `maxBytes: 2048` 的实例写入多条记录触发 `.jsonl` → `.jsonl.1` → `.jsonl.2` 轮转，验证 `queryCalls({ page: 1, size: 50 })` 能按时间倒序合并跨分片记录，`sinceSeq` 能精确返回增量新记录。
4. **多维过滤、清理与导出**：验证按 `model`、`account`、`status: 'retry'`、`status: '4xx'`、`status: '429'`、`q` 关键词过滤；验证 `clearCalls({ before })` 与 `clearCalls({ all: true })` 准确清理分片与内存缓冲；验证 `exportLogs({ tab: 'calls', format: 'csv' })` 对 `=CMD(...)` 等公式前缀添加单引号防 CSV 注入；验证 `queryDiagnostics` 兼容读取同目录下 `auth-diagnostics.jsonl` 与 `.1`。

- [ ] **步骤 1.2：运行测试确认红灯**

运行：`node --test tests/call-log-store.test.js`
预期：FAIL（`Cannot find module '../src/call-log-store'`）

- [ ] **步骤 1.3：实现 `src/call-log-store.js`**

关键接口与实现细节：
- 使用 `const { AsyncLocalStorage } = require('node:async_hooks');`，复用并增强 `src/diagnostic-log.js` 的 `redactText`（同时对对象键如 `authorization`、`access_token`、`refresh_token`、`client_secret`、`cookie` 深度脱敏）。
- `class CallLogStore`：
  - 构造参数：`{ configDir, fsImpl = fs, now = () => Date.now(), maxBytes = 20 * 1024 * 1024, maxRingSize = 500 }`；日志目录 `path.join(configDir, 'logs')`，主文件 `model-calls.jsonl`，备份 `.1`、`.2`，设置文件 `settings.json`。启动时扫描主文件尾部初始化自增序号 `this.seq` 与最近 `maxRingSize` 条内存环形缓冲。
  - 采集 API（任何采集内部异常均 `try/catch` 静默吞掉，绝不影响网关主流程）：
    - `runWithContext(initialFields, fn)`：创建上下文 `{ id, startedAt, seq: 0, attempts: [], firstByteAt: 0, finalized: false, ...initialFields }` 并运行 `fn`；
    - `currentContext()`：返回当前异步上下文对象或 `null`；
    - `setModels({ requestedModel, effectiveModel, upstreamModel, providerType })`；
    - `recordRequest(normalized)`：仅当 `settings().capturePayloads === true` 时提取脱敏截断后的 `{ system, messages, toolNames, generationConfig }`；
    - `markFirstByte()`：首次调用时记录 `ttfbMs = now() - ctx.startedAt`；
    - `recordAttempt(attemptInfo)`：推入脱敏后的单次账号尝试明细（最多保留 16 次尝试）；
    - `finishSuccess({ status = 200, accountId, accountEmail, usage, result })` 与 `finishError(error, { status } = {})`：幂等封口（`if (ctx.finalized) return`），生成完整 `CallLogEntry` 写入环形缓冲并追加到 `model-calls.jsonl`（写前检查 `rotateIfNeeded`）。
  - 查询与管理 API：`settings()`、`updateSettings(patch)`、`diskStats()`、`queryCalls(params)`、`queryDiagnostics(params)`、`clearCalls({ before, all })`、`exportLogs(params)`。

- [ ] **步骤 1.4：运行测试确认绿灯**

运行：`node --check src/call-log-store.js && node --test tests/call-log-store.test.js`
预期：全部 PASS

- [ ] **步骤 1.5：提交**

```bash
git add src/call-log-store.js tests/call-log-store.test.js
git commit -m "feat(logs): add CallLogStore with rotation, redaction and live tail"
```

---

### 任务 2：排障日志路由与独立页面 `src/dashboard-logs.js` + `src/dashboard-logs.html`

**文件：**
- 创建：`src/dashboard-logs.js`
- 创建：`src/dashboard-logs.html`
- 修改：`src/dashboard-models.js`（看板模型测试接入 `ctx.callLogStore`）
- 修改：`src/dashboard-models.html`（顶部操作栏增加「调用日志」跳转按钮）
- 测试：`tests/dashboard-logs.test.js`

- [ ] **步骤 2.1：编写失败测试 `tests/dashboard-logs.test.js`**

覆盖：
1. `handleDashboardLogs` 全部路由：`GET /dashboard/logs`（返回 200 HTML + 严格 CSP + `no-store`）、`GET /dashboard/logs/api/calls`（分页、过滤、`sinceSeq` 增量）、`GET /dashboard/logs/api/diagnostics`、`GET/POST /dashboard/logs/api/settings`、`DELETE /dashboard/logs/api/calls`、`GET /dashboard/logs/api/export`（`jsonl` 与 `csv` 附件响应头及正文），未知方法返 `405`。
2. `src/dashboard-logs.html` 静态与运行时校验：包含必需 DOM ID（`captureToggle`、`liveTailBtn`、`logsTabs`、`callsFilterBar`、`callsTableBody`、`callDetailDialog`、`clearLogsDialog`），零内联 `on*=` 事件属性，抽取 `<script>` 通过 `node --check` 机器语法检查，并在 `node:vm` 中验证恶意错误文本经 `esc()` 安全转义渲染。
3. `executeModelTest`（`src/dashboard-models.js`）在传入 `callLogStore` 时自动写入 `source: 'dashboard-test'` 调用日志记录。

- [ ] **步骤 2.2：运行测试确认红灯**

运行：`node --test tests/dashboard-logs.test.js`
预期：FAIL（`Cannot find module '../src/dashboard-logs'`）

- [ ] **步骤 2.3：实现 `src/dashboard-logs.js`、`src/dashboard-logs.html` 并联动模型页**

1. 实现 `src/dashboard-logs.js`：导出 `{ handleDashboardLogs, logsPageHtml }`，严格对照规格 §3.3 表格实现 7 个端点，请求体限 64KB，错误状态码归一化至 `400..599`。
2. 实现 `src/dashboard-logs.html`：复用主看板暖灰纸感视觉变量（`--page`、`--panel`、`--ink` 等），顶部导航提供「← Token 看板」与「模型管理」双向入口；控制条提供「捕获请求/回复正文」滑动开关（附磁盘占用提示）、「🟢 实时尾随（Live Tail）」2s 增量刷新开关、JSONL/CSV 导出与按截止时间/全部清理弹窗；主体提供 4 张统计卡（总调用数、成功率、触发重试切换次数、平均延迟/TTFB）、双标签页（「模型调用日志」+「账号底层诊断日志」）、多维筛选栏（时间范围、协议路由、模型、账号、状态码含 `retry` 仅看发生重试的请求、全文搜索框）；点击调用行弹出全链路详情 `<dialog>`（元信息网格 + `attempts[1..N]` 步骤时间线及真实上游错误 JSON + 请求/回复/思考折叠预览 + 一键复制诊断 JSON）。
3. 更新自有模块 `src/dashboard-models.js`：在 `executeModelTest` 中若传入 `callLogStore`，用 `callLogStore.runWithContext({ source: 'dashboard-test', route: '/dashboard/models/api/test', protocol: 'dashboard-test', stream: false, requestedModel: body.model }, ...)` 包裹执行，记录指定单账号或自动调度的尝试与最终结果。
4. 更新自有模块 `src/dashboard-models.html`：在顶部 `href="/dashboard"` 返回按钮旁新增 `<a class="button" href="/dashboard/logs">调用日志</a>`（并复跑 `tests/dashboard-models.test.js` 确认原有测试继续全绿）。

- [ ] **步骤 2.4：运行测试确认绿灯**

运行：`node --check src/dashboard-logs.js && node --check src/dashboard-models.js && node --test tests/dashboard-logs.test.js && node --test tests/dashboard-models.test.js`
预期：全部 PASS

- [ ] **步骤 2.5：提交**

```bash
git add src/dashboard-logs.js src/dashboard-logs.html src/dashboard-models.js src/dashboard-models.html tests/dashboard-logs.test.js
git commit -m "feat(logs): add /dashboard/logs UI, API routes and test call hooks"
```

---

### 任务 3：多方式账号导入引擎与后端路由 `src/account-importer.js`

**文件：**
- 创建：`src/account-importer.js`
- 测试：`tests/account-importer.test.js`

- [ ] **步骤 3.1：编写失败单元测试 `tests/account-importer.test.js`**

启动本地 HTTP Mock 服务模拟 Google Token 端点（`/token`）、Userinfo 端点（`/userinfo`）、Cloud Code `loadCodeAssist` 与 `onboardUser` 端点，完整覆盖 5 种方式及并发互斥：
1. **方式 1（Refresh Token 单条/多行批量）**：粘贴 2 条 `cloudcode` refresh token（第 1 条直接返回 `projectId`，第 2 条首次无项目自动走 `onboardUser` 获取 `projectId`）与 1 条无效 token → 返回 `{ total: 3, succeeded: 2, failed: 1 }`，2 个账号已写入 `AccountStore` 并触发 `pool.reload()`；测 `gemini` refresh token 导入后写入 `GeminiAccountStore`（`complete: false`）并触发 `geminiAuth.start(..., { action: 'resume' })` 回调桩。
2. **方式 2（JSON 批量导入）**：分别测试单对象、数组、`{ accounts: [...] }` 及 `agy-session.json`（嵌套 `{ token: { refresh_token, access_token } }`），覆盖 `verifyOnline: true` 与 `verifyOnline: false`（离线完整字段入库 + 缺 `projectId` 拒绝 400 + 批内重复账号去重/提示）。
3. **方式 3（自定义 OAuth Client 管理与自定义网页 OAuth）**：保存自定义 Client 到 `/data/oauth-clients.json`（`0o600`），断言 `GET /dashboard/accounts/import/oauth-clients` 返回脱敏 `secretMasked` 绝不含明文 `clientSecret`；断言 Refresh Token 导入优先命中保存的候选 Client；验证 `custom-oauth/start` 在端口空闲时发起授权并在 `callback` 提交后成功入库，若既有 `dashboardAuth` 正忙则返回 `409`。
4. **方式 4（`/imports` 挂载目录指纹同步）**：在临时 `imports/` 目录放置 `oauth-client.json`、`accounts/acc1.json` 与一个符号链接文件 → 第 1 次 `syncImportsDir()` 拒绝符号链接、导入 `acc1` 并写入 `/data/import-ledger.json`；模拟网关运行中刷新了 `acc1` 的 `accessToken` 后执行第 2 次 `syncImportsDir()` → 断言因文件 SHA-256 未变而 `skippedUnchanged === 1`，网关内新 `accessToken` **未被旧文件覆盖**；修改 `imports/accounts/acc1.json` 后第 3 次同步才更新。
5. **方式 5（手动直填原始凭据）**：校验邮箱格式、缺少令牌报错、`cloudcode` 必填 `projectId`（或在线自动补全），合法输入成功落盘并 `reload()`。
6. **`UpdateService` 互斥契约**：导入进行中 `importer.job` 为 `{ status: 'processing' }`，完成后恢复 `null`。

- [ ] **步骤 3.2：运行测试确认红灯**

运行：`node --test tests/account-importer.test.js`
预期：FAIL（`Cannot find module '../src/account-importer'`）

- [ ] **步骤 3.3：实现 `src/account-importer.js`**

导出 `{ AccountImporter, handleDashboardAccountImport, maskSecret }`：
- 内部维护异步队列锁 `this.activeImports > 0` 与 `this.customOAuthJob`；`get job()` 在自定义 OAuth 活跃时返回 `{ status: this.customOAuthJob.status }`，在 `this.activeImports > 0` 时返回 `{ status: 'processing' }`，否则返回 `null`（100% 兼容 `UpdateService.authPending()`）。
- 支持注入可测端点配置（`tokenEndpoint`、`userinfoEndpoint`、`cloudCodeBaseUrls`、`fetchImpl`、`importsDir`），默认使用真实 Google OAuth2 / Cloud Code 端点（`cloudcode` 默认走 `nativeCloudCodeFetch`，`gemini` 走 `globalThis.fetch`）。
- 完整实现规格 §4.1 定义的全部 HTTP 路由：
  - `GET /dashboard/accounts/import/ui.js`：读取并返回 `path.join(__dirname, 'dashboard-account-import-ui.js')`（`Content-Type: text/javascript; charset=utf-8`，`Cache-Control: no-store`）；
  - `POST /dashboard/accounts/import/refresh-tokens`（上限 64KB，最多 50 条）；
  - `POST /dashboard/accounts/import/json`（上限 `2 MiB`，最多 100 个账号）；
  - `GET | POST /dashboard/accounts/import/oauth-clients` 与 `DELETE /dashboard/accounts/import/oauth-clients/:id`；
  - `POST /dashboard/accounts/import/custom-oauth/start`、`GET /dashboard/accounts/import/custom-oauth/:jobId`、`POST /dashboard/accounts/import/custom-oauth/:jobId/callback`、`DELETE /dashboard/accounts/import/custom-oauth/:jobId`；
  - `GET /dashboard/accounts/import/sync-status`（查看 `/imports` 目录状态与待同步文件数）与 `POST /dashboard/accounts/import/sync-dir`；
  - `POST /dashboard/accounts/import/manual`。

- [ ] **步骤 3.4：运行测试确认绿灯**

运行：`node --check src/account-importer.js && node --test tests/account-importer.test.js`
预期：全部 PASS

- [ ] **步骤 3.5：提交**

```bash
git add src/account-importer.js tests/account-importer.test.js
git commit -m "feat(accounts): add multi-mode AccountImporter and HTTP routes"
```

---

### 任务 4：五合一账号导入弹窗前端脚本 `src/dashboard-account-import-ui.js`

**文件：**
- 创建：`src/dashboard-account-import-ui.js`
- 测试：`tests/dashboard-account-import-ui.test.js`

- [ ] **步骤 4.1：编写失败测试 `tests/dashboard-account-import-ui.test.js`**

覆盖：
1. `node --check src/dashboard-account-import-ui.js` 语法检查通过；文件内容零内联 `on*=` 事件属性。
2. `GET /dashboard/accounts/import/ui.js` 通过 `handleDashboardAccountImport` 返回 `200` 与正确 `text/javascript` 头。
3. 在 `node:vm` 模拟最小浏览器 DOM（含 `#openAccountImport`、`#refresh`、`#toast`、`document.body`）加载 `dashboard-account-import-ui.js`：验证自动挂载 `<dialog id="accountImportDialog">` 及全部 5 个页签（`refresh-token`、`json`、`oauth-client`、`sync-dir`、`manual`），模拟提交 Refresh Token 批量导入与手动直填后触发 `#refresh` 点击刷新主看板数据，且对恶意返回消息执行 HTML 转义无 XSS。

- [ ] **步骤 4.2：运行测试确认红灯**

运行：`node --test tests/dashboard-account-import-ui.test.js`
预期：FAIL（`ENOENT: dashboard-account-import-ui.js`）

- [ ] **步骤 4.3：实现 `src/dashboard-account-import-ui.js`**

自包含浏览器端 IIFE 脚本（零外部依赖）：
- 页面加载后动态注入与主看板 `.auth-dialog` 视觉完全统一的样式和 `<dialog id="accountImportDialog">`，绑定 `#openAccountImport` 点击打开弹窗。
- 完整实现规格 §4.2 的 5 个页签交互：
  1. **Refresh Token 批量导入**：提供商单选（Antigravity / Gemini App）、多行 Token 输入框、可选指定 Client 下拉（自动加载已保存 Client 列表或临时手填）、提交进度与逐条成功/失败明细表格；
  2. **JSON 文件 / 粘贴导入**：支持 `<input type="file" accept=".json" multiple>` 与拖拽区域自动读取多文件内容合并预览 + 文本框直接编辑/粘贴 + 「联网刷新核验（推荐）」复选框；
  3. **自定义 OAuth 凭证**：新增/删除候选 Client（展示脱敏 Secret），以及直接选定某组 Client 发起网页 OAuth（含打开授权页、复制链接、2s 轮询状态、粘贴 localhost 回调 URL 提交）；
  4. **挂载目录同步（`/imports`）**：打开页签时调 `GET /dashboard/accounts/import/sync-status` 展示目录状态与文件列表，点「立即扫描同步」执行增量导入并展示新增/跳过未变/失败统计；
  5. **手动表单直填**：提供商类型、邮箱、`refreshToken`、`accessToken`、`projectId`（Antigravity 时显示并支持勾选联网自动补全）、权重、启用开关。
- 任一方式成功导入账号后，自动点击 `document.getElementById('refresh')?.click()` 立即刷新主看板账号池列表。

- [ ] **步骤 4.4：运行测试确认绿灯**

运行：`node --check src/dashboard-account-import-ui.js && node --test tests/dashboard-account-import-ui.test.js`
预期：全部 PASS

- [ ] **步骤 4.5：提交**

```bash
git add src/dashboard-account-import-ui.js tests/dashboard-account-import-ui.test.js
git commit -m "feat(dashboard): add 5-in-1 account import modal UI script"
```

---

### 任务 5：补丁配方 `patches/050`–`052` 应用与端到端集成测试

**文件：**
- 创建：`patches/050-gateway-logs-and-imports.json`
- 创建：`patches/051-account-pool-call-logs.json`
- 创建：`patches/052-dashboard-nav-and-import.json`
- 修改：`antigravity-gateway.js`、`src/account-pool.js`、`src/dashboard.html`（通过 `applyPatches` 应用配方）
- 测试：`tests/gateway-logs-imports.test.js`

- [ ] **步骤 5.1：编写失败集成测试 `tests/gateway-logs-imports.test.js`**

启动真实网关子进程（临时 `CONFIG_DIR` 建在 `.superpowers/` 下，`try/finally` 确保关闭 Mock Server + `server.closeAllConnections?.()`）+ 本地 Mock 上游服务（可控制账号 A 返回 `429 RESOURCE_EXHAUSTED`、账号 B 返回 `200 OK`，并模拟 Google Token/Userinfo 接口）：
1. **三页导航与资源可达**：`GET /dashboard` 包含 `/dashboard/logs`、`id="openAccountImport"` 与 `/dashboard/accounts/import/ui.js`；`GET /dashboard/accounts/import/ui.js` 返回 200 JS；`GET /dashboard/logs` 返回 200 HTML；`GET /dashboard/models` 包含 `/dashboard/logs` 链接。
2. **多账号重试真实调用日志与正文捕获开关**：
   - 默认模式（`capturePayloads: false`）下发起 `POST /v1/chat/completions`，账号 A 返回 429 后自动切到账号 B 返回 200 → 查询 `GET /dashboard/logs/api/calls`：断言最新记录 `status === 200`、`attemptCount === 2`、`attempts[0].status === 429` 且 `attempts[0].errorDetails` 含真实上游 `RESOURCE_EXHAUSTED` 原因、`attempts[1].status === 200`、`payloadCaptured === false`、`requestPreview === null`；
   - 调用 `POST /dashboard/logs/api/settings` 开启 `{ capturePayloads: true }` 后再发一次请求 → 断言新日志 `payloadCaptured === true`，`requestPreview.messages` 与 `responsePreview.text` 非空；
   - 发起一次必然失败的请求（如停用模型 403 或全账号 429）→ 断言失败请求同样被记录到 `/dashboard/logs/api/calls` 且 `ok === false`、`error.status` 准确。
3. **网关内账号导入实测**：调用 `POST /dashboard/accounts/import/manual` 与 `POST /dashboard/accounts/import/refresh-tokens` 导入新账号后，`GET /dashboard/data` 的 `accounts` 数组立即包含新导入账号且可参与后续推理调度。
4. **`010`–`052` 共 10 个补丁配方双向验证**：
   - 对当前仓库执行 `applyPatches(repoRoot, patchesDir)`：断言 10 个配方全部 `already-applied`（0 `anchor-missing` / `anchor-ambiguous`）；
   - 按 `052 → 010` 逆序反演还原干净源码后正向重放 `010 → 052`：断言 `10 applied / 0 skipped`。

- [ ] **步骤 5.2：运行测试确认红灯**

运行：`node --test tests/gateway-logs-imports.test.js`
预期：FAIL（`/dashboard/logs` 尚未挂载且 `050`–`052` 尚未存在）

- [ ] **步骤 5.3：核验锚点唯一性并创建 `patches/050`–`052` 配方文件**

写配方前必须用 `node -e` 核验所有锚点在当前目标文件中唯一，且**严禁触碰** `020`/`030`/`040`/`042`/`043` 各自 `operations[0].replacement` 文本：

1. **`patches/050-gateway-logs-and-imports.json`**（目标：`antigravity-gateway.js`）：
   - op1（引入模块，锚定 `const { resolveModelConfiguration } = require('./src/antigravity-model-config');`）：前置引入 `CallLogStore`、`handleDashboardLogs`、`AccountImporter`、`handleDashboardAccountImport`。
   - op2（初始化绑定，锚定 `// Only search results/history need this persistent key.`）：前置构造 `CALL_LOG_STORE`（挂到 `ACCOUNT_POOL.callLogStore` 与 `GEMINI_ACCOUNT_POOL.callLogStore`）和 `ACCOUNT_IMPORTER`（注入 `configDir`、`accountStore: ACCOUNT_STORE`、`accountPool: ACCOUNT_POOL`、`quotaManager: QUOTA_MANAGER`、`geminiStore: GEMINI_ACCOUNT_STORE`、`geminiPool: GEMINI_ACCOUNT_POOL`、`geminiQuotaManager: GEMINI_QUOTA_MANAGER`、`dashboardAccountAuth: DASHBOARD_ACCOUNT_AUTH`、`dashboardGeminiAuth: DASHBOARD_GEMINI_AUTH`、`agyPath: AGY_PATH`、`onChanged: () => { modelCache.at = 0; upstreamModelCache.at = 0; }`），并执行 `UPDATE_SERVICE.dashboardAuths.push(ACCOUNT_IMPORTER);`。
   - op3（`DASHBOARD_ACCESS` 白名单条件扩展）：将 `/dashboard/logs`、`/dashboard/logs/*`、`/dashboard/accounts/import`（注：`/dashboard/accounts/` 前缀已天然匹配 `/dashboard/accounts/import/*`，只需补充 `route === '/dashboard/logs' || route.startsWith('/dashboard/logs/')`！）加入 dashboard 鉴权块进入条件。
   - op4（挂载路由分发，锚定 `handleDashboardModels` 调用块并在其 `ctx` 补入 `callLogStore: CALL_LOG_STORE,`，紧随其后挂载 `/dashboard/logs*` → `handleDashboardLogs` 与 `/dashboard/accounts/import*` → `handleDashboardAccountImport`；注意顺序放在 `accountRecheckMatch` / `accountDeleteMatch` 之前，防止 `/dashboard/accounts/import` 被单段 `^/dashboard/accounts/([^/]+)$` DELETE 正则误命中！）。
   - op5（推理与生图调用日志包裹）：在 `runTurn` 中记录 `CALL_LOG_STORE.setModels(...)`、`CALL_LOG_STORE.recordRequest(modelTurn.normalized)`，包装 `onDelta` / `onThinkingDelta` 首次回调触发 `CALL_LOG_STORE.markFirstByte()`，完成时调用 `CALL_LOG_STORE.finishSuccess(...)`；在 `generateImages` 中同步记录生图请求与成功结果；在 `requestHandler` 的 `/v1/images/edits`、`/v1/images/generations`、`/v1/messages`、`/v1/chat/completions`、`/v1/responses` 分发入口用 `CALL_LOG_STORE.runWithContext({ id: res.getHeader('x-request-id'), source: 'client', route, protocol, ip: req.socket?.remoteAddress || '', clientLabel: String(req.headers['user-agent'] || '').slice(0, 120) }, ...)` 包裹，并在 `requestHandler` 的 `catch (rawError)` 中调用 `CALL_LOG_STORE.finishError(error, { status: timedOut ? 504 : (controller.signal.aborted ? 499 : error.status || 500) })`（确保在 `resolveModel` / `403 model_disabled` / `400` 校验阶段抛错也能完整记入调用日志！）。

2. **`patches/051-account-pool-call-logs.json`**（目标：`src/account-pool.js`，避开 `042` op1 区域）：
   - 在 `AccountPool.send` 的每次循环尝试前后记录 `attemptStartedAt = this.now()`，成功时调用 `this.callLogStore?.recordAttempt({ attempt: attempted.size, accountId: entry.account.id, accountEmail: entry.account.email, providerType: this.providerType, model, durationMs: this.now() - attemptStartedAt, ok: true, status: 200 })`，`catch (error)` 时调用 `this.callLogStore?.recordAttempt({ attempt: attempted.size, accountId: entry.account.id, accountEmail: entry.account.email, providerType: this.providerType, model, durationMs: this.now() - attemptStartedAt, ok: false, status: Number(error?.status) || 502, category: errorCategory(error), errorCode: String(error?.code || ''), errorMessage: String(error?.message || error), errorDetails: String(error?.details || '') })`；对 `AccountPool.generateImage` 同理记录尝试轨迹。

3. **`patches/052-dashboard-nav-and-import.json`**（目标：`src/dashboard.html`，避开 `030` 与 `043` 全部 `replacement` 连续子串）：
   - op1（顶部「调用日志」导航，锚定 `<a class="button models-nav" href="/dashboard/models"`）：前置 `<a class="button models-nav" href="/dashboard/logs" style="text-decoration:none;display:inline-flex;align-items:center">调用日志</a>`（保持 `043` op2 的 `模型管理</a><button...` 连续完整）。
   - op2（账号栏「导入 / 高级添加」按钮，锚定 `<button class="quota-view-toggle" id="quotaViewToggle"`）：前置 `<button class="auth-button add" id="openAccountImport" type="button" aria-haspopup="dialog">导入 / 高级添加</button>`。
   - op3（挂载导入弹窗脚本，锚定 `</body>\n</html>`）：替换为 `<script src="/dashboard/accounts/import/ui.js"></script>\n</body>\n</html>`。

- [ ] **步骤 5.4：应用补丁并运行全量测试**

运行：
```bash
node -e "const {applyPatches}=require('./src/patch-engine'); console.log(JSON.stringify(applyPatches('.', './patches'), null, 2));"
node --check antigravity-gateway.js && node --check src/account-pool.js
node --test tests/*.test.js
```
预期：`050`–`052` 首次 `applied`，二次运行全部 10 个配方 `already-applied`；全量测试 PASS。

- [ ] **步骤 5.5：提交**

```bash
git add patches/050-gateway-logs-and-imports.json patches/051-account-pool-call-logs.json patches/052-dashboard-nav-and-import.json antigravity-gateway.js src/account-pool.js src/dashboard.html tests/gateway-logs-imports.test.js
git commit -m "feat(gateway): wire call logs, multi-mode account imports and patches"
```

---

### 任务 6：覆盖层扩展、Compose 挂载更新与 `antigravity-gateway2` 容器端到端验收

**文件：**
- 修改：`src/update-service.js`
- 修改：`Dockerfile`
- 修改：`docker-compose.yml`
- 修改：`.gitignore`
- 创建：`imports/.gitkeep`
- 修改：`tests/update-service.test.js`

- [ ] **步骤 6.1：更新 `tests/update-service.test.js` 断言全部 10 个本地覆盖层模块**

更新 `makeService` 辅助函数与安装用例，断言 `UpdateService.install` 会将全部 10 个文件（`update-service.js`、`patch-engine.js`、`model-store.js`、`dashboard-models.js`、`dashboard-models.html`、`call-log-store.js`、`dashboard-logs.js`、`dashboard-logs.html`、`account-importer.js`、`dashboard-account-import-ui.js`）从 `localSrc` 复制到 `release/src/`。

- [ ] **步骤 6.2：运行测试确认红灯**

运行：`node --test tests/update-service.test.js`
预期：FAIL（尚未复制新增的 5 个模块）

- [ ] **步骤 6.3：更新 `src/update-service.js`、`Dockerfile`、`docker-compose.yml` 与 `.gitignore`**

1. `src/update-service.js`：`LOCAL_MODULES` 更新为包含全部 10 个模块名。
2. `Dockerfile`：`COPY` 上述全部 10 个文件到 `/app/local-src/`（`RUN cp /app/local-src/* /app/base/src/` 保持不变，构建守卫自动校验 `010`–`052` 共 10 个配方）。
3. 创建 `imports/.gitkeep` 空文件；`.gitignore` 顶层白名单区追加 `!/imports/`，并在黑名单区追加 `/imports/*` 与 `!/imports/.gitkeep`（确保宿主目录存在且放入 `imports/` 的账号 JSON 永远不会被 Git 追踪）。
4. `docker-compose.yml`：`volumes` 下追加 `- ./imports:/imports:ro`，`environment` 下追加 `AGY_IMPORTS_DIR: /imports`。

- [ ] **步骤 6.4：运行全量测试并重建 `antigravity-gateway2` 执行容器 E2E 验收**

1. 本地全量回归：`node --test tests/*.test.js` → 预期 0 fail；验证 `git check-ignore imports/test-secret.json` exit `0`（被忽略）且 `git check-ignore imports/.gitkeep` exit `1`（放行）。
2. 重建容器（严禁触碰老容器 `antigravity-gateway` / `antigravity-manager`）：
   `docker compose up -d --build`
3. 容器 E2E 逐项实测并记录到报告：
   - `docker ps` 确认 `antigravity-gateway2` 正常，老容器 `antigravity-gateway` / `antigravity-manager` 未受影响；
   - 验证三页互跳与资源：`GET /dashboard`、`GET /dashboard/models`、`GET /dashboard/logs`、`GET /dashboard/accounts/import/ui.js` 全部返回 `200`；
   - 验证真实调用日志采集：在 `/dashboard/models/api/test`（或 `/v1/chat/completions`）触发一次调用后，查询 `GET /dashboard/logs/api/calls` 确认真实调用记录（含耗时、账号、状态码）已落盘可见，随后验证日志清理或保留正常；
   - 验证账号导入与挂载目录接口：`GET /dashboard/accounts/import/oauth-clients` 返回 `200`（环境默认 Client 就绪且无明文 Secret 泄露），`GET /dashboard/accounts/import/sync-status` 返回 `/imports` 目录可读就绪；用 `POST /dashboard/accounts/import/manual` 导入一个临时测试账号 `e2e-import@example.com` → 确认出现在 `/dashboard/data` 账号池中 → 调用 `DELETE /dashboard/accounts/<id>?provider=cloudcode` 删除清理恢复原状。

- [ ] **步骤 6.5：提交**

```bash
git add src/update-service.js Dockerfile docker-compose.yml .gitignore imports/.gitkeep tests/update-service.test.js
git commit -m "build(docker): bundle call logs, account importer and /imports mount"
```
