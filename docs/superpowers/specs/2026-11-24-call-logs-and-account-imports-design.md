# Antigravity Gateway 增强设计：真实模型调用日志中心 + 多方式账号导入

- 日期：2026-11-24
- 状态：设计已获批准，待书面规格审查
- 适用部署：`D:/AI/antigravity-gateway`（容器 `antigravity-gateway2`，宿主端口 `19897`，数据卷 `antigravity-gateway2-data`）
- 基线分支：`feat/account-models-management`（commit `f6d63b8`）

## 1. 背景与目标

在已落地「账号开关 + 自动更新」与「模型管理中心」的基础上，继续补齐两大核心运维能力：

1. **真实模型调用与排障日志中心（`/dashboard/logs`）**：
   - 默认记录每次模型调用的完整链路元数据、多次选号/重试轨迹（`attempts`）、耗时/TTFB、Token 消耗及脱敏后的**上游真实错误原文**；
   - 提供页面级**「正文捕获开关（`capturePayloads`）」**，开启后额外记录请求摘要（消息/工具/参数预览）与响应摘要（回复正文/思考片段/工具调用/原始错误体）；
   - 支持双标签页（「模型调用日志」+ 既有「账号底层诊断日志 `auth-diagnostics`」）、Live Tail 实时尾随、多维筛选、展开重试轨迹、JSONL 分片自动轮转、按时间清理与导出 JSONL / CSV。
2. **多方式账号导入与接入中心（覆盖 Antigravity 与 Gemini App 双类型）**：
   - 在保留现有网页 OAuth 的基础上，新增 **5 种添加方式**：
     ① Refresh Token 单条/多行批量在线换票入库；
     ② JSON 文件拖拽上传 / 文本粘贴批量导入（兼容单对象、数组、`{"accounts":[...]}`、老网关备份、`agy-session.json`）；
     ③ 自定义 OAuth Client 凭证管理（保存候选 Client 并用于 Refresh Token 导入或指定 Client 网页 OAuth）；
     ④ 宿主挂载目录（`./imports:/imports:ro`）一键指纹增量扫描同步；
     ⑤ 手动表单直填原始凭据字段入库。

## 2. 总体架构与自动更新兼容设计

延续「独立本地覆盖层模块（`/app/local-src/`）+ 单文件锚点补丁配方（`/app/patches/`）」架构，确保网关自动更新拉取上游新版本时自动复制新模块并重放补丁，绝不破坏既有 `010`–`043` 配方幂等性：

```
/app/local-src/（LOCAL_MODULES 共 10 个文件，随自动更新注入每个 release/src/）
├─ patch-engine.js                   （已有）
├─ update-service.js                 （更新 LOCAL_MODULES 列表）
├─ model-store.js                    （已有）
├─ dashboard-models.js               （小幅增强：将看板测试接入调用日志上下文）
├─ dashboard-models.html             （小幅增强：顶部增加「调用日志」导航入口）
├─ call-log-store.js                 （新增：AsyncLocalStorage 链路追踪、JSONL 轮转读写、过滤/清理/导出、诊断日志读取）
├─ dashboard-logs.js                 （新增：/dashboard/logs 页面与 /dashboard/logs/api/* 路由）
├─ dashboard-logs.html               （新增：双标签页调用与排障日志独立页面）
├─ account-importer.js               （新增：5 种账号导入方式、自定义 OAuth Client 存储与自定义网页 OAuth、/imports 增量同步）
└─ dashboard-account-import-ui.js    （新增：主看板五合一账号导入弹窗交互脚本，通过 /dashboard/accounts/import/ui.js 同源加载）

/app/patches/（单文件一配方，严禁修改 010–043）
├─ 010..043                          （已有 7 个配方）
├─ 050-gateway-logs-and-imports.json （新增：antigravity-gateway.js 路由挂载 + 调用日志采集包裹）
├─ 051-account-pool-call-logs.json   （新增：src/account-pool.js 每次上游尝试与报错轨迹采集）
└─ 052-dashboard-nav-and-import.json （新增：src/dashboard.html 顶部「调用日志」入口 + 账号栏「导入 / 高级添加」按钮与脚本挂载）
```

## 3. 子系统一：真实模型调用与排障日志中心

### 3.1 存储布局与轮转策略（`src/call-log-store.js`）
- 目录：`/data/logs/`（权限 `0o700`）。
- 调用日志文件：`model-calls.jsonl` 及滚动备份 `model-calls.jsonl.1`、`model-calls.jsonl.2`：
  - 单文件上限 `20 MiB`（`20 * 1024 * 1024` 字节，构造可配），超限时执行 `.1 → .2`、`current → .1` 滚动重命名，最多保留约 `60 MiB` 最近记录，单条追加失败绝不阻塞或影响正常网关推理响应。
  - 同时维护内存环形缓冲（最近 `500` 条）以实现毫秒级 Live Tail 增量拉取，历史翻页与多维检索按时间倒序流式扫描 `.jsonl` → `.1` → `.2`（单次查询最多扫描最近 `20,000` 行）。
- 日志设置文件：`/data/logs/settings.json`（`0o600` 原子写）：
  ```json
  {
    "capturePayloads": false,
    "maxPreviewChars": 4000,
    "updatedAt": "2026-11-24T10:00:00.000Z"
  }
  ```
- 账号诊断日志读取：直接兼容读取网关既有的 `/data/logs/auth-diagnostics.jsonl` 与 `auth-diagnostics.jsonl.1`，解析时间、事件名、关联账号、错误码与详情。

### 3.2 单条调用日志数据结构（`CallLogEntry`）
通过 `AsyncLocalStorage` 在请求入口创建上下文，贯穿模型解析、账号池多次选号尝试、流式首包与最终完成/异常出口：
```json
{
  "seq": 1042,
  "id": "fe92a1c0-...",
  "ts": "2026-11-24T10:15:30.120Z",
  "source": "client",
  "route": "/v1/chat/completions",
  "protocol": "openai-chat",
  "stream": true,
  "ip": "172.18.0.1",
  "clientLabel": "claude-code/1.0",
  "requestedModel": "my-sonnet",
  "effectiveModel": "claude-sonnet-4-6",
  "upstreamModel": "claude-sonnet-4-6",
  "providerType": "cloudcode",
  "accountId": "account-8f3c...",
  "accountEmail": "dev@example.com",
  "attemptCount": 2,
  "attempts": [
    {
      "attempt": 1,
      "accountId": "account-1a2b...",
      "accountEmail": "first@example.com",
      "providerType": "cloudcode",
      "model": "claude-sonnet-4-6",
      "durationMs": 412,
      "ok": false,
      "status": 429,
      "category": "quota",
      "errorCode": "direct_upstream_error",
      "errorMessage": "Upstream HTTP 429: Resource has been exhausted",
      "errorDetails": "{\"error\":{\"code\":429,\"message\":\"Quota exceeded...\",\"status\":\"RESOURCE_EXHAUSTED\"}}"
    },
    {
      "attempt": 2,
      "accountId": "account-8f3c...",
      "accountEmail": "dev@example.com",
      "providerType": "cloudcode",
      "model": "claude-sonnet-4-6",
      "durationMs": 1850,
      "ok": true,
      "status": 200
    }
  ],
  "status": 200,
  "ok": true,
  "ttfbMs": 640,
  "latencyMs": 2275,
  "usage": {
    "inputTokens": 1240,
    "outputTokens": 318,
    "thinkingTokens": 512,
    "cachedTokens": 0,
    "totalTokens": 2070
  },
  "error": null,
  "payloadCaptured": true,
  "requestPreview": {
    "system": "You are a helpful coding assistant...",
    "messages": [{ "role": "user", "text": "Fix the race condition in..." }],
    "toolNames": ["bash", "read"],
    "generationConfig": { "temperature": 0.7, "maxOutputTokens": 16384 }
  },
  "responsePreview": {
    "text": "The race condition occurs because...",
    "thinking": "Let's inspect the lock acquisition order...",
    "toolCalls": [],
    "finishReason": "STOP"
  }
}
```
- **脱敏铁律**：无论 `capturePayloads` 是否开启，所有写入磁盘与返回前端的错误详情、请求头/文本片段一律经过增强版 `redactDeep`（复用并扩展 `src/diagnostic-log.js` 的 `redactText`，抹除 `Bearer`、`access_token`、`refresh_token`、`client_secret`、`SAPISID`、Cookie 及 JWT）；`requestPreview` / `responsePreview` 单字段按 `maxPreviewChars`（默认 `4000` 字符，可配 `500..16000`）截断并标注 `...[已截断]`。
- 当 `capturePayloads === false` 时，`requestPreview` 与 `responsePreview` 固定为 `null`，但失败请求的 `error`（`{ code, status, message, details }`）及每次失败 `attempt` 的真实上游 `errorDetails` **始终保留**，确保默认模式下即可直接定位上游 400/401/403/429/500 根因。

### 3.3 日志后端 API（`src/dashboard-logs.js`）
所有路由受 `DASHBOARD_ACCESS` 白名单保护：

| 方法与路径 | 说明 | 查询参数 / 请求体 | 响应摘要 |
|---|---|---|---|
| `GET /dashboard/logs` | 返回独立排障日志页 HTML | 无 | `200 text/html`（严格 CSP） |
| `GET /dashboard/logs/api/calls` | 分页与多维查询模型调用日志（含增量尾随） | `page`, `size`(默认30,最大100), `sinceSeq`(Live Tail增量), `days`(1/7/30/all), `model`, `account`, `status`(`2xx`/`4xx`/`429`/`5xx`/具体码/`retry`含重试), `route`, `q`(全文关键词：搜 ID/模型/账号/报错原文/正文预览) | `{ items, total, page, size, hasMore, latestSeq, stats, settings }` |
| `GET /dashboard/logs/api/diagnostics` | 分页查询账号底层诊断日志（`auth-diagnostics.jsonl`） | `page`, `size`, `days`, `event`, `account`, `q` | `{ items, total, page, size, hasMore }` |
| `GET /dashboard/logs/api/settings` | 读取日志配置与文件占用统计 | 无 | `{ capturePayloads, maxPreviewChars, diskBytes, fileCount }` |
| `POST /dashboard/logs/api/settings` | 更新正文捕获开关与预览截断长度 | `{ capturePayloads?: boolean, maxPreviewChars?: number }` | `{ capturePayloads, maxPreviewChars, updatedAt }` |
| `DELETE /dashboard/logs/api/calls` | 清理调用日志（按截止时间或全部清空） | `{ before?: ISOString, all?: boolean }` | `{ deletedCount, remainingCount }` |
| `GET /dashboard/logs/api/export` | 导出筛选后的日志 | `tab=calls|diagnostics`, `format=jsonl|csv` + 同上过滤参数 | 附件下载流（CSV 防公式注入转义） |

### 3.4 日志页面前端设计（`src/dashboard-logs.html`）
- **三页统一顶部导航**：主看板 `/dashboard`、模型中心 `/dashboard/models`、调用日志 `/dashboard/logs` 顶部均提供互跳入口。
- **顶部状态与控制条**：
  - **「捕获请求/回复正文」滑动开关**（实时显示当前开关状态与日志磁盘占用体积）；
  - **「🟢 实时尾随（Live Tail）」切换按钮**（开启后每 2 秒按 `sinceSeq` 增量拉取新调用并平滑插入顶部，翻到第 2 页时自动暂停）；
  - 「导出 JSONL」「导出 CSV」「清理日志」按钮。
- **统计概览卡片**：当前筛选范围内 `总调用数`、`成功率`、`触发重试切换次数`（高亮 `attemptCount > 1`）、`平均延迟 / 平均 TTFB`。
- **双标签页与多维筛选栏**：
  - Tab 1「模型调用日志」：时间、入口协议徽标、模型（若发生别名/自定义映射显示 `requested → upstream`）、最终账号（若 `attemptCount > 1` 显示橙色 `重试×N` 徽标）、HTTP 状态码徽标、`TTFB / 总耗时`、Token 总量、错误/回复摘要；
  - 点击任意行打开 **「调用全链路排障详情弹窗」**：顶部展示请求元信息卡片 → 中部以**步骤时间线**展示 `attempts[1..N]` 每一次选号、耗时、上游状态码与原始错误 JSON → 底部折叠/分栏展示请求预览（消息/工具/参数）、模型回复与思考内容、一键复制脱敏诊断 JSON。
  - Tab 2「账号底层诊断日志」：按事件类型、账号、关键词筛选查看 OAuth 探测、额度刷新异常、账号隔离与恢复事件。

## 4. 子系统二：多方式账号导入与接入中心

### 4.1 后端导入引擎（`src/account-importer.js`）
所有写操作共享进程内异步互斥锁（`importMutex`），并暴露兼容 `UpdateService.authPending()` 契约的 `get job()`（导入执行中返回 `{ status: 'processing' }`，自定义网页 OAuth 进行中返回 `{ status: 'starting' | 'waiting' | 'processing' }`，空闲返回 `null`），推入 `UPDATE_SERVICE.dashboardAuths` 数组，防止账号导入或自定义网页 OAuth 进行中触发自动更新重启。

#### 方式 1：Refresh Token 单条/批量在线导入（`POST /dashboard/accounts/import/refresh-tokens`）
- **输入**：`{ providerType: 'cloudcode' | 'gemini', tokensText: string, clientId?: string, clientSecret?: string, autoInitializeGemini?: boolean }`（`tokensText` 支持按换行、逗号或空白分隔的多条 `refresh_token`，单批最多 50 条）。
- **候选 OAuth Client 优先级**：
  1. 请求体显式传入的 `{ clientId, clientSecret }`；
  2. `/data/oauth-clients.json` 中已保存的同类型候选凭证列表；
  3. 系统默认凭证（`cloudcode` 取环境变量 `ANTIGRAVITY_GOOGLE_CLIENT_ID/SECRET` 或 `discoverClientCredentials`；`gemini` 取 `geminiOAuthClient()`）。
- **单条核验与入库流程**：
  1. 依次用候选 Client 调用 Google `https://oauth2.googleapis.com/token`（`grant_type=refresh_token`）换取 `access_token`（记录命中的 `clientId/clientSecret`）；
  2. 调用 `https://www.googleapis.com/oauth2/v2/userinfo` 获取已验证的 `email` 与 `subjectId`；
  3. 若 `providerType === 'cloudcode'`：调用 Cloud Code `loadCodeAssist` 发现 `projectId`，若首次使用未分配项目则自动执行 `onboardUser` + 轮询获取 `projectId`（复用 `OAuthFlow` 同款协议），保存至 `ACCOUNT_STORE`（`enabled: true`）并触发 `ACCOUNT_POOL.reload()` 与异步额度刷新；
  4. 若 `providerType === 'gemini'`：按 `geminiAccountId` 保存至 `GEMINI_ACCOUNT_STORE`（初始 `enabled: false, initialization: { stage: 'authorized', complete: false, desiredEnabled: true }`），重载 `GEMINI_ACCOUNT_POOL`；若 `autoInitializeGemini !== false` 且当前无运行中的 Gemini 授权任务，自动触发 `DASHBOARD_GEMINI_AUTH.start(undefined, { accountId: saved.id, action: 'resume' })` 完成协议确认与模型核验（多条批量时首条自动启动，其余标记「已保存待点继续初始化」）。
- **输出**：`{ total, succeeded, failed, results: [{ index, ok, emailMasked, accountId, providerType, message }] }`（绝不回显原始 token）。

#### 方式 2：JSON 文件上传 / 粘贴批量导入（`POST /dashboard/accounts/import/json`）
- **输入**：`{ content: string | object | array, defaultProviderType?: 'cloudcode' | 'gemini', verifyOnline?: boolean, clientId?: string, clientSecret?: string }`（请求体上限 `2 MiB`，单批最多 100 个账号）。
- **多格式自动识别**：
  - 单账号 JSON 对象、账号数组 `[...]`、`{ accounts: [...] }`；
  - 官方 CLI 登录态 `agy-session.json` / `jetski-standalone-oauth-token`（含嵌套 `{ token: { access_token, refresh_token, expiry } }`）；
  - 自动按记录中的 `providerType === 'gemini'` / `authMethod === 'gemini-oauth'` 或 `defaultProviderType` 分流。
- **两种校验模式**：
  - `verifyOnline: true`（默认推荐）：对含 `refreshToken` 的记录执行与方式 1 相同的在线刷新与身份/项目补全（若原 JSON 已带合法 `projectId` 则直接保留无需重复 onboard）；
  - `verifyOnline: false`（离线快速恢复）：对已具备完整字段（`cloudcode` 需 `email` 或 `subjectId` + `refreshToken`/`accessToken` + `projectId`；`gemini` 需 `email` + `subjectId` + `refreshToken`/`accessToken`）的备份 JSON 直接归一化校验入库（自动检测批内重复身份冲突）。

#### 方式 3：自定义 OAuth Client 凭证管理与网页授权
- **存储文件**：`/data/oauth-clients.json`（`0o600` 原子写，最多保存 32 组）：
  `{ clients: [{ id, label, providerType: 'cloudcode' | 'gemini', clientId, clientSecret, createdAt }] }`。
- **管理接口**：
  - `GET /dashboard/accounts/import/oauth-clients`：返回已保存列表（仅返回 `id`、`label`、`providerType`、`clientId` 与 `secretMasked: "GOCSPX-***xxxx"`，**绝不返回明文 `clientSecret`**）及环境变量默认配置就绪状态；
  - `POST /dashboard/accounts/import/oauth-clients`：新增或更新一组 `{ label, providerType, clientId, clientSecret }`；
  - `DELETE /dashboard/accounts/import/oauth-clients/:id`：删除指定组。
- **指定自定义 Client 发起网页 OAuth**：
  - `POST /dashboard/accounts/import/custom-oauth/start`（传入保存的 `oauthClientRecordId` 或一次性 `{ providerType, clientId, clientSecret }`）：检查 `51121` 回调端口空闲（`DASHBOARD_ACCOUNT_AUTH` 与 `DASHBOARD_GEMINI_AUTH` 均无活跃授权），临时以该专属 Client 实例启动 OAuth 授权流，支持自动回调与手动粘贴回调 URL（`POST .../callback`、`GET .../status/:jobId`、`DELETE .../:jobId`）。

#### 方式 4：宿主挂载目录一键扫描同步（`POST /dashboard/accounts/import/sync-dir`）
- **目录约定**：环境变量 `AGY_IMPORTS_DIR`（容器默认 `/imports`，`docker-compose.yml` 配置 `./imports:/imports:ro` 只读挂载；宿主机保留 `D:/AI/antigravity-gateway/imports/.gitkeep`，`.gitignore` 忽略 `imports/*` 但放行 `!/imports/.gitkeep` 防止凭据误入 Git）。
- **扫描规则**：
  1. 检查目录是否存在且可读；拒绝任何符号链接文件（`lstatSync().isSymbolicLink()` 直接跳过告警），总读取体积上限 `2 MiB`；
  2. 若存在 `oauth-client.json`：自动合并候选 Client 到 `/data/oauth-clients.json`；
  3. 扫描 `*.json` 与子目录 `accounts/*.json`（含 `agy-session.json`）：计算每个文件的 `SHA-256` 指纹并与 `/data/import-ledger.json` 比对——**指纹未变且目标账号仍存在于账号库时跳过**（避免旧静态文件覆盖网关运行中已轮换的新令牌）；新增或变更文件按方式 2 导入并更新账本指纹。
- **输出**：`{ directory, scannedFiles, imported, skippedUnchanged, failed, details }`。

#### 方式 5：手动表单直填原始凭据（`POST /dashboard/accounts/import/manual`）
- **输入**：`{ providerType: 'cloudcode' | 'gemini', email, subjectId?, refreshToken?, accessToken?, expiresAt?, projectId?, clientId?, clientSecret?, weight?, enabled? }`。
- **校验与入库**：
  - 必填校验：`email`（合法邮箱格式），`refreshToken` 与 `accessToken` 至少填一项；`cloudcode` 必填 `projectId`（若未填 `projectId` 但勾选了「联网自动补全项目」且提供了 `refreshToken`/`accessToken`，可自动调用 `loadCodeAssist` 补全）；
  - `gemini` 手动直填默认置 `initialization: { stage: 'authorized', complete: false }`（除非显式勾选「标记为已完成初始化」或随后在看板点击「继续初始化」）；
  - 写入对应 `AccountStore`（`newGrant: true`），`pool.reload()`，清零模型缓存并返回脱敏账号摘要。

### 4.2 前端导入交互（`src/dashboard-account-import-ui.js`）
- 主看板 `.account-toolbar` 新增按钮 **「导入 / 高级添加」**（`id="openAccountImport"`）；点击打开模态 `<dialog id="accountImportDialog">`，顶部设 5 个清晰切换页签：
  1. **Refresh Token 导入**：选择 Antigravity / Gemini App、多行文本框粘贴 Token、可选展开指定 Client、一键校验导入并展示逐行进度结果表；
  2. **JSON 文件 / 粘贴**：支持点击选择或拖拽 `.json` 多文件自动读取合并、或直接粘贴 JSON，附带「联网刷新核验（推荐）」开关；
  3. **自定义 OAuth 凭证**：上半区用指定 Client 直接发起网页 OAuth（含复制授权链接与粘贴回调 URL），下半区管理已保存的候选 OAuth Client 列表；
  4. **目录同步（`/imports`）**：显示宿主机 `D:/AI/antigravity-gateway/imports/` 放置指引、当前目录检测状态与「立即扫描同步」按钮及同步结果明细；
  5. **手动直填凭据**：结构化表单填写各原始字段，支持权重与初始启用状态设置。
- 导入成功后自动触发主看板刷新数据（调用全局刷新按钮或派发刷新事件），新账号立即出现在账号池卡片列表中。

## 5. 补丁配方与构建改动清单

严格遵循 `patch-engine.js`「一文件一配方、不修改 `010`–`043`、不触碰既有配方首条 `replacement`」铁律：

1. **`patches/050-gateway-logs-and-imports.json` → `antigravity-gateway.js`**：
   - 引入 `CallLogStore`、`handleDashboardLogs`、`AccountImporter`、`handleDashboardAccountImport`；
   - 初始化 `CALL_LOG_STORE`（挂载到 `ACCOUNT_POOL` 与 `GEMINI_ACCOUNT_POOL`）与 `ACCOUNT_IMPORTER`（推入 `UPDATE_SERVICE.dashboardAuths`）；
   - `DASHBOARD_ACCESS` 进入条件追加 `route === '/dashboard/logs' || route.startsWith('/dashboard/logs/') || route.startsWith('/dashboard/accounts/import')` 并挂载对应路由处理；
   - 在 `/v1/messages`、`/v1/chat/completions`、`/v1/responses`、`/v1/images/generations`、`/v1/images/edits` 处理链路接入 `CALL_LOG_STORE` 上下文采集（记录请求预览、流式首包 `ttfbMs`、完成态 `usage`/响应预览及异常出口真实错误）。
2. **`patches/051-account-pool-call-logs.json` → `src/account-pool.js`**：
   - 在 `AccountPool.send` 与 `AccountPool.generateImage` 的每次账号尝试成功/失败分支调用 `this.callLogStore?.recordAttempt(...)` 记录选号耗时、状态码与上游原始脱敏报错。
3. **`patches/052-dashboard-nav-and-import.json` → `src/dashboard.html`**：
   - 顶部 `.controls` 在「模型管理」旁新增「调用日志」跳转按钮（`href="/dashboard/logs"`，带 `.models-nav` 类自动兼容分享截图隐藏）；
   - `.account-toolbar` 新增「导入 / 高级添加」按钮；
   - `</body>` 前新增 `<script src="/dashboard/accounts/import/ui.js"></script>`。
4. **自有模块与容器配置直接更新**：
   - `src/dashboard-models.js` / `src/dashboard-models.html`：接入 `callLogStore` 记录看板测试调用，顶部增加「调用日志」链接；
   - `src/update-service.js` 与 `Dockerfile`：`LOCAL_MODULES` 扩展至 10 个本地模块；
   - `docker-compose.yml`：`volumes` 增加 `./imports:/imports:ro`；新增 `imports/.gitkeep` 并更新 `.gitignore`。

## 6. 测试与验收方案（`node:test`）

1. **`tests/call-log-store.test.js`**：JSONL 写入、20MB 阈值自动滚动轮转（`.1`/`.2`）、密钥/Bearer/Cookie/JWT 深度脱敏、`capturePayloads` 开关截断、多维过滤、Live Tail `sinceSeq` 增量拉取、按时间清理、CSV 公式注入防护与导出、诊断日志合并读取。
2. **`tests/account-importer.test.js`**：Mock Google Token / Userinfo / Cloud Code `loadCodeAssist` & `onboardUser` 服务，完整测试：① 单条与批量 Refresh Token 换票入库（Antigravity + Gemini App）；② 单对象/数组/`agy-session.json` 在线与离线 JSON 导入及重复检测；③ 自定义 OAuth Client 增删改查（Secret 绝不回显）与自定义网页 OAuth 流程；④ `/imports` 目录扫描、符号链接拒绝与 SHA-256 账本增量跳过；⑤ 手动表单直填校验与入库。
3. **`tests/dashboard-logs-and-imports.test.js`**：`dashboard-logs.html` 与 `dashboard-account-import-ui.js` 的 `node --check` 语法检查、零内联 `on*=` CSP 校验、XSS 转义测试，以及真实网关子进程端到端验证（模拟第 1 账号 429 → 第 2 账号 200 的多账号重试轨迹完整落盘到 `/dashboard/logs/api/calls`、正文捕获开关热切换、`010`–`052` 共 10 个配方正反双向重放与幂等校验）。
4. **在线容器 `antigravity-gateway2`（`19897`）端到端验收**：`docker compose up -d --build` 重建（不动老容器 `antigravity-gateway` / `antigravity-manager`），实测三页导航互跳、真实模型调用日志产生与清理、5 种账号导入接口与挂载目录 `/imports` 同步可用。

## 7. 非目标（YAGNI）

- 不做外部数据库（如 SQLite / Elasticsearch）引入，保持零新 npm 依赖与纯文件原子/追加存储；
- 不提供在前端明文导出已有账号的 `refreshToken` / `clientSecret`（保障已入库凭据单向保密）；
- 不做后台自动定时轮询宿主 `/imports` 目录（保持显式点击「立即扫描同步」与启动时可控触发，行为透明可预期）。
