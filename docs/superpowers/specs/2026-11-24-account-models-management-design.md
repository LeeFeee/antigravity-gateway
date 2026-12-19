# Antigravity Gateway 增强设计：账号模型映射、测试与模型编辑中心

- 日期：2026-11-24
- 状态：设计已获批准，待书面规格审查
- 适用部署：`D:/AI/antigravity-gateway`（容器 `antigravity-gateway2`，宿主端口 19897，数据卷 `antigravity-gateway2-data`）
- 基线分支：`feat/account-toggle-auto-update`（commit `51619f5`，含补丁重放引擎与自动更新守护）

## 1. 背景与目标

用户希望在现有看板之外，拥有完整的「账号 ↔ 模型」可视化与管理能力：
1. **独立子页面 `/dashboard/models`**：与主看板双向导航，主看板每个账号卡片提供「模型」快捷跳转。
2. **双视角查看账号与模型关系**：
   - **按模型汇总视角**：展示全局模型（含上游发现模型与手动新增自定义模型）、所属来源（Cloud Code / Gemini App）、支持该模型的账号列表及各账号下的单模型额度/冷却/屏蔽状态。
   - **按账号筛选视角**：选定任一账号，集中展示该账号拥有的全部可用模型、单模型剩余额度与重置时间、上下文/输出上限，以及在该账号下单独启停某模型的开关。
3. **编辑模型（全量 5 项能力）**：
   - 模型启停开关（全局启停 + 单账号级屏蔽）；
   - 模型别名映射（Aliases，落盘 `/data` 热生效，优先于环境变量 `ANTIGRAVITY_MODEL_ALIASES`）；
   - 参数与上限覆盖（上下文窗口 `contextWindow`、最大输出 `maxOutputTokens`、默认 `temperature`、默认 `max_tokens`）；
   - 显示名称与备注（`displayName`、`note`）；
   - 手动新增/删除自定义模型（支持绑定上游已有目标模型作预设封装，或直接填新上游模型 ID 直通调用）。
4. **测试模型**：
   - 行内**一键连通性快测**（自动调度或按当前筛选账号发送极简请求，返回延迟 ms、实际命中账号、Token 消耗与回复片段）；
   - **自定义提示词测试弹窗**（可选「自动调度」或**指定具体账号**，自定义 Prompt 与临时 `temperature`/`max_tokens`，查看完整输出、思考内容摘要、耗时与错误诊断）。

## 2. 总体架构（独立模型中心模块 + 轻量补丁钩子）

为与已落地的自动更新子系统（`supervisor.js` + `UpdateService` + `patch-engine.js`）完全兼容，95% 业务逻辑放入独立本地模块，通过 `LOCAL_MODULES` 在每次更新时自动注入新版本目录，仅对上游文件打极薄钩子补丁：

```
/app/local-src/（随自动更新复制到每个 release/src/）
├─ patch-engine.js           （已有）
├─ update-service.js         （扩展 LOCAL_MODULES 列表）
├─ model-store.js            （新增：/data/models-config.json 持久化、别名解析、参数覆盖、启停判定）
├─ dashboard-models.js       （新增：/dashboard/models 页面与 API 路由、跨池聚合、指定账号/自动测试）
└─ dashboard-models.html     （新增：独立模型管理前端页面，沿用主看板视觉体系）

/app/patches/（单文件一配方，遵循 patch-engine { file, operations } 契约）
├─ 010-oauth-listen.json         （已有：src/oauth-flow.js）
├─ 020-gateway-routes.json       （已有：antigravity-gateway.js）
├─ 030-dashboard-ui.json         （已有：src/dashboard.html）
├─ 040-gateway-models.json       （新增：antigravity-gateway.js 路由与模型目录/推理钩子）
├─ 041-upstreams-models.json     （新增：src/gateway-upstreams.js 自定义模型来源判定）
├─ 042-account-pool-models.json  （新增：src/account-pool.js 单账号模型屏蔽与直通放行）
└─ 043-dashboard-models-nav.json （新增：src/dashboard.html 模型管理导航与账号快捷跳转）
```

## 3. 数据持久化设计（`src/model-store.js`）

### 3.1 存储路径与原子性
- 路径：`/data/models-config.json`（即 `path.join(CONFIG_DIR, 'models-config.json')`）。
- 写入方式：`writeFileSync(tmp, json, { mode: 0o600 })` + `renameSync(tmp, target)` 原子替换；文件缺失时返回空默认结构（惰性落盘），容器重启与网关更新均完整保留。

### 3.2 JSON 数据结构
```json
{
  "version": 1,
  "updatedAt": "2026-11-24T02:00:00.000Z",
  "overrides": {
    "gemini-3.8-flash-high": {
      "enabled": true,
      "displayName": "Gemini 3.8 Flash (High)",
      "contextWindow": 1048576,
      "maxOutputTokens": 65536,
      "defaultTemperature": 0.7,
      "defaultMaxTokens": 8192,
      "aliases": ["flash-high", "gpt-4o-mini"],
      "note": "日常高频主力",
      "disabledAccounts": ["account-1a2b3c4d5e6f7890"]
    }
  },
  "customModels": {
    "claude-sonnet-creative": {
      "id": "claude-sonnet-creative",
      "targetModel": "claude-sonnet-4-6",
      "providerType": "cloudcode",
      "createdAt": "2026-11-24T02:00:00.000Z"
    }
  }
}
```

### 3.3 字段校验与归一化规则
- `modelId` / `customModels.id`：非空字符串，长度 1–128，匹配 `/^[A-Za-z0-9][A-Za-z0-9._:-]*$/`，禁止包含 `/` 或空白字符。
- `enabled`：布尔值，默认 `true`。
- `displayName`：字符串，trim 后最长 100 字符；空字符串表示恢复使用上游默认显示名。
- `contextWindow`：`null` 或整数 `[1024, 10000000]`。
- `maxOutputTokens`：`null` 或整数 `[1, 1000000]`。
- `defaultTemperature`：`null` 或有限浮点数 `[0, 2]`。
- `defaultMaxTokens`：`null` 或整数 `[1, 1000000]`。
- `aliases`：字符串数组（去重、trim、过滤空串），单条格式同 `modelId`，最多 32 个。
  - **冲突校验**：别名不得与任何其他已存在模型 ID（上游已发现模型或其它 `customModels`）重名，也不得与其它模型的 `aliases` 重复；冲突返回 `409 alias_conflict`。
- `note`：字符串，trim 后最长 200 字符。
- `disabledAccounts`：账号 ID 字符串数组（去重）。
- `customModels`：
  - `providerType`：`'cloudcode'` 或 `'gemini'`（若 `targetModel` 以 `-g` 结尾则强制要求 `'gemini'`）。
  - `targetModel`：可选字符串；非空时表示将该自定义模型路由到指定上游模型 ID，为空时表示直接将 `id` 作为上游模型 ID 请求对应 `providerType` 账号池。
  - 新增时若 `id` 已存在于 `customModels` 或当前上游已发现目录，返回 `409 model_already_exists`。
  - 删除自定义模型时，同时删除 `customModels[id]` 与 `overrides[id]`。

## 4. 核心网关与调度联动机制

### 4.1 两层模型解析（`effectiveModel` → `upstreamModel`）
给定客户端请求模型名 `requested`（为空时取 `DEFAULT_MODEL`）：
1. **别名解析**：先查 `ModelStore` 持久化的 `aliases` 映射（即便目标模型处于停用状态也正常解析到该模型，随后由第 4.2 节统一走启停拦截返回明确的 `403 model_disabled`，避免误报未知模型），未命中再回退环境变量 `ANTIGRAVITY_MODEL_ALIASES`，得到 **`effectiveModel`**。
2. **自定义模型目标映射**：若 `customModels[effectiveModel]` 存在且配置了非空 `targetModel`，则 **`upstreamModel = targetModel`**；否则 **`upstreamModel = effectiveModel`**。
3. **提供商判定（`GatewayUpstreams.providerFor`）**：若 `effectiveModel`（或原请求别名解析结果）在 `customModels` 中声明了 `providerType`，优先返回该 `providerType`；否则按 `upstreamModel` 走既有规则（`GEMINI_MODEL_IDS` / `-g` 后缀判定）。

### 4.2 全局启停与 `/v1/models` 目录生效
- **`/v1/models` 与导出目录（`availableModels` / `codexCatalogBody` / `claudeConfigBody`）**：
  1. 合并上游发现列表与所有 `customModels` 的 `id`；
  2. 过滤掉 `overrides[id]?.enabled === false` 的模型（若某自定义模型的 `targetModel` 被全局停用，该自定义模型同步视为不可用并标记提示）；
  3. 在 `codexModelInfo(slug)` 中叠加 `overrides[slug]`：覆盖 `display_name`、`context_window` / `max_context_window`、`max_output_tokens`。
- **推理与生图入口拦截**：
  - 在 `runTurn`（覆盖 `/v1/chat/completions`、`/v1/messages`、`/v1/responses`；跳过内部 `autoMode` 分类器与 `serverAutoReview` 辅助调用）及 `generateImages` 中检查：若 `effectiveModel` 或 `upstreamModel` 被设为 `enabled === false`，立即抛出 `403 model_disabled`（`模型 <id> 已在看板停用。`）。

### 4.3 默认生成参数注入
在 `runTurn` 进入上游调用前（仅针对非 `autoMode` / 非 `serverAutoReview` 的正常用户请求），读取 `overrides[effectiveModel]`（若无则回退 `overrides[upstreamModel]`）：
- 若客户端未传 `generationConfig.temperature` 且配置了 `defaultTemperature`，注入 `temperature: defaultTemperature`。
- 若客户端未传 `generationConfig.maxOutputTokens` 且配置了 `defaultMaxTokens`，注入 `maxOutputTokens: defaultMaxTokens`。
- 若配置了 `maxOutputTokens` 上限覆盖：
  - 当客户端传了更高的 `maxOutputTokens` 时，钳制（`Math.min`）到覆盖上限；
  - 同时传递给模型元数据覆盖，使未显式传参的请求也遵循该上限。

### 4.4 单账号级模型屏蔽与直通自定义模型（`AccountPool.isEntryEligible`）
在 `AccountPool.isEntryEligible(entry, model, excluded, now, service, options)` 中增加两项规则：
1. **单账号屏蔽检查**：若 `this.modelStore` 存在，检查 `entry.account.id` 是否在 `effectiveModel` 或 `upstreamModel` 的 `disabledAccounts` 集合中；若是则判定不可选（`noAccountError` 状态归类为 `'model_disabled_on_account'`，提示「该模型在可用账号上已被手动屏蔽」）。
2. **直通自定义模型放行**：当 `model` 是 `targetModel === ''` 的手动新增自定义模型，且当前池内没有任何账号在自动发现目录中声明该 ID（`!knownSupporters?.size`）时，跳过 `entry.supportedModels.has(model)` 限制，允许健康且未屏蔽该模型的同源账号尝试调用。

## 5. 后端 API 设计（`src/dashboard-models.js`）

所有 `/dashboard/models` 与 `/dashboard/models/*` 路由均纳入 `DASHBOARD_ACCESS` IP 白名单保护（与 `/dashboard` 完全一致），响应头带 `Cache-Control: no-store`。

| 方法与路径 | 说明 | 请求体 / 查询参数 | 响应摘要 |
|---|---|---|---|
| `GET /dashboard/models` | 返回独立模型管理页 HTML | 无 | `200 text/html`（CSP 同 `/dashboard`） |
| `GET /dashboard/models/api/list` | 获取聚合后的「模型 × 账号」全量视图数据 | `?force=1` 可选强制刷新目录 | `{ generatedAt, stale, accounts, models, envAliases }`（详见 5.1） |
| `POST /dashboard/models/api/discover` | 强制所有健康启用账号重新发现模型目录并刷新额度快照 | `{ accountId? }`（可选单账号或全池） | `{ discoveredAt, totalModels, accountsRefreshed }` |
| `PATCH /dashboard/models/api/item/:id` | 编辑模型配置（全局启停、显示名、上下文、输出上限、默认温度/max_tokens、别名、备注、disabledAccounts） | 局部更新对象（仅更新传入字段） | `{ model }`（更新后的完整聚合条目），同时清零网关 `modelCache` |
| `POST /dashboard/models/api/item/:id/account-enabled` | 快捷切换「单账号下是否启用某模型」 | `{ accountId: string, enabled: boolean }` | `{ modelId, accountId, enabled, disabledAccounts }` |
| `POST /dashboard/models/api/custom` | 手动新增自定义模型 | `{ id, providerType, targetModel?, displayName?, contextWindow?, maxOutputTokens?, defaultTemperature?, defaultMaxTokens?, aliases?, note? }` | `201 { model }` |
| `DELETE /dashboard/models/api/custom/:id` | 删除手动新增的自定义模型 | 无（内置发现模型调此接口返 `400 not_custom_model`） | `{ deleted: true, id }` |
| `POST /dashboard/models/api/test` | 测试模型（支持自动调度或指定具体账号） | `{ model: string, accountId?: string, prompt?: string, temperature?: number, maxTokens?: number }` | 详见 5.2 |

### 5.1 `GET /dashboard/models/api/list` 聚合结构
- `accounts`：来自 `ACCOUNT_POOL` 与 `GEMINI_ACCOUNT_POOL` 的账号摘要数组：
  `{ id, email, providerType, state, enabled, weight, modelCount, quotaGroups, catalogChecked }`。
- `models`：按展示优先级排序的模型数组，每项包含：
  - 基础标识：`id`、`displayName`（覆盖优先，回退上游 `displayName` 或 `id`）、`upstreamDisplayName`、`providerType`（`'cloudcode' | 'gemini'`）、`isCustom`、`targetModel`、`capabilities`（`images`/`video`/`audio`/`thinking`/`imageGeneration`/`webSearch`）。
  - 生效参数与原始参数：`contextWindow`、`upstreamContextWindow`、`maxOutputTokens`、`upstreamMaxOutputTokens`、`defaultTemperature`、`defaultMaxTokens`。
  - 配置项：`enabled`（全局布尔）、`aliases`（持久化别名数组）、`envAliases`（环境变量指向该模型的只读别名数组）、`note`、`disabledAccounts`。
  - 历史用量：`usage`（汇总自 `USAGE_STORE` 的 `byAccountModel`：调用次数、成功/失败数、总 Token）。
  - **`accounts`（支持该模型的账号明细数组）**：对每个拥有该模型目录（或直通自定义模型对应的同源账号）给出：
    - `accountId`、`email`、`providerType`、`accountEnabled`、`accountState`；
    - `modelEnabledOnAccount`（`!disabledAccounts.includes(accountId)`）；
    - `eligibleNow`（当前时刻是否可被立即选中调度）；
    - `cooldownUntil`（模型级或账号级冷却截止时间，无则 `''`）；
    - `quota`（来自 `QuotaManager.peek(accountId, upstreamId)` 的单模型 `remainingFraction`、`resetTime`、`available`；若上游仅返回模型组额度则回退匹配对应模型组 5h/周剩余比例）。

### 5.2 `POST /dashboard/models/api/test` 执行逻辑
1. 校验 `model` 非空；解析 `effectiveModel` 与 `upstreamModel`（注意：**测试接口允许测试处于全局停用或单账号屏蔽状态的模型**，以便管理员先测通再开启，但响应中标记 `bypassedDisable: true`）。
2. 构造标准单轮 `normalized` 请求：
   - 默认快测 `prompt`：`'请仅回复 OK，不要附加任何解释。'`；
   - 若用户传入自定义 `prompt`（最长 8000 字符），按原样构造单条 user 消息；
   - 若传入 `temperature` / `maxTokens` 则写入 `generationConfig`；未传 `maxTokens` 时对快测不设过小上限（防止思考模型因推理预算耗尽截断正文，默认上限取 `Math.min(override?.maxOutputTokens || 2048, 2048)`）。
3. 分支执行（45 秒 `AbortSignal.timeout(45_000)`）：
   - **`accountId` 未传或为 `'auto'`**：调用对应 `pool.send(normalized, upstreamModel, { bindRouting: false, ... })` 走真实池调度（`bindRouting: false` 避免污染正常客户端会话黏性），记录实际命中的 `accountId` 与 `email`。
   - **`accountId` 指定具体账号**：在 `ACCOUNT_POOL` / `GEMINI_ACCOUNT_POOL` 中定位 `entry`（不存在则 `404 account_not_found`；与模型 `providerType` 不匹配则 `400 provider_mismatch`），直接调用 `entry.provider.send(normalized, upstreamModel, ...)`，并正常通过 `usageStore` 记录本次上游调用消耗。
4. 返回结构（HTTP 200 表示测试动作完成，即使上游报错也返回结构化诊断以便前端展示耗时与原因；参数校验错误仍返 400/404）：
   ```json
   {
     "ok": true,
     "latencyMs": 842,
     "model": "claude-sonnet-4-6",
     "upstreamModel": "claude-sonnet-4-6",
     "accountId": "account-...",
     "accountEmail": "user@example.com",
     "text": "OK",
     "thinking": "",
     "usage": { "inputTokens": 18, "outputTokens": 4, "thinkingTokens": 0, "totalTokens": 22 }
   }
   ```
   若上游请求失败，返回 HTTP 200 + `{ ok: false, latencyMs, model, upstreamModel, accountId, accountEmail, error: { code, status, message } }`。

## 6. 前端交互设计（`src/dashboard-models.html` + 主看板联动）

### 6.1 视觉与导航联动
- **视觉一致性**：完全复用主看板 `dashboard.html` 的暖灰纸感配色体系（`--page`、`--panel`、`--ink`、`--line`、圆角卡片、胶囊按钮与滑动开关样式），零外部字体/CDN 依赖，严格符合网关 CSP（`default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'`）。
- **双向入口**：
  - 主看板 `/dashboard` 顶部工具栏新增「模型管理」按钮；每个账号卡片操作区（重检/删除旁）新增「模型」按钮，点击跳转 `/dashboard/models?account=<accountId>`。
  - `/dashboard/models` 顶部品牌区旁设「← 返回 Token 看板」按钮，右侧设「重新发现目录」「+ 新增自定义模型」「导出 Codex/Claude JSON」按钮。

### 6.2 双视角主界面
顶部提供分段切换器 **「按模型汇总」 | 「按账号查看」**，并配搜索框（搜 ID / 显示名 / 别名 / 备注）、来源筛选（全部 / Cloud Code / Gemini App）、状态筛选（全部 / 启用 / 已停用）：

1. **视角一：按模型汇总（默认）**
   - 顶部 4 张统计卡：`可用模型数`、`支持账号覆盖`、`已配置别名数`、`已停用模型数`。
   - 模型列表每行展示：
     - **模型名与标识**：`displayName` + `id` + 能力徽标（思考/图片/视频/自定义标签）+ 备注小字；
     - **来源**：Cloud Code / Gemini App；
     - **上限与默认参数**：上下文窗口 / 最大输出（若被覆盖则高亮标「已自定义」）；
     - **别名**：胶囊标签展示持久化别名与 `env` 别名；
     - **支持账号（核心）**：显示 `可调度 X / 总支持 Y 个账号`，内联渲染账号徽章列表（带各账号剩余额度百分比与状态圆点），点击展开可直接看到每个账号对该模型的额度、冷却时间与**单账号启停小开关**；
     - **操作列**：全局启停滑动开关、「⚡ 快测」按钮（行内直接显示 `842ms · user@... · OK` 结果条）、「对话测试」按钮、「编辑」按钮（自定义模型额外显示「删除」）。

2. **视角二：按账号查看（支持 URL `?account=<id>` 直达）**
   - 左侧/顶部账号选择栏：列出全部账号（显示邮箱、账号状态、已发现模型数、总开关状态）。
   - 选中某账号后展示该账号专属模型表：
     - 每行显示模型名称、单模型剩余额度进度条与重置时间、冷却状态、全局状态、**「在此账号启用」独立开关**，以及针对**该账号锁定**的「⚡ 快测」与「对话测试」按钮（点击即强制使用该账号测试此模型）。

### 6.3 两个弹窗交互
1. **编辑 / 新增模型弹窗（`<dialog>`）**：
   - 新增模式额外填写：`模型 ID`、`提供商类型（Cloud Code / Gemini App）`、`映射目标上游模型（下拉可选已有模型，或留空直通）`。
   - 通用编辑项：全局启用开关、显示名称、上下文窗口（Token）、最大输出（Token）、默认 `temperature`、默认 `max_tokens`、别名列表（逗号或换行分隔，前端即时提示重名）、备注，以及「账号可用性勾选列表」（直观勾选哪些账号允许调度此模型）与「恢复上游默认参数」一键清空按钮。
2. **模型测试弹窗（`<dialog>`）**：
   - 选择模型、选择测试账号（默认「自动按网关池调度」，或下拉指定任一具体账号并显示其当前状态/额度）；
   - 输入测试 Prompt（预填简短测试词，可自由修改多行文本），可选填写本次测试临时 `temperature` 与 `max_tokens`；
   - 点击「发送测试」显示加载计时，完成后展示：状态徽章、耗时 `ms`、实际执行账号、Token 明细（输入/输出/思考/总计）、模型回复正文框、思考过程折叠框（若有），失败时清晰展示上游错误码与消息。

## 7. 补丁配方与构建集成

### 7.1 `patches/040`–`043` 单文件补丁配方清单
遵循 `patch-engine.js`「每个配方文件对应单一目标文件、首条操作 `already-applied` 即整配方幂等跳过」的契约，不修改既有 `010`–`030` 配方，独立新增 4 个配方文件；所有锚点在实施前通过 Node 脚本精确校验唯一匹配（`indexOf === lastIndexOf`），并在仓库源码同步应用：
1. **`patches/040-gateway-models.json` → `antigravity-gateway.js`**：
   - 引入 `ModelStore` 与 `handleDashboardModels`；初始化 `MODEL_STORE` 并绑定到 `UPSTREAMS`、`ACCOUNT_POOL`、`GEMINI_ACCOUNT_POOL`。
   - `DASHBOARD_ACCESS` 路由进入条件追加 `route === '/dashboard/models' || route.startsWith('/dashboard/models/')`，并在鉴权块内委托 `handleDashboardModels(...)`。
   - `availableModels` / `codexModelInfo` / `resolveModel` 接入 `MODEL_STORE`（合并自定义模型、过滤全局停用、覆盖元数据、优先解析持久化别名）。
   - `runTurn` 与 `generateImages` 接入 `MODEL_STORE.prepareTurn` / `assertEnabled`（全局停用拦截、自定义模型 `upstreamModel` 映射、默认生成参数注入）。
2. **`patches/041-upstreams-models.json` → `src/gateway-upstreams.js`**：
   - `providerFor(model)` 优先查询 `this.modelStore?.providerFor(model)`。
3. **`patches/042-account-pool-models.json` → `src/account-pool.js`**：
   - `isEntryEligible` 与 `noAccountError` 接入 `this.modelStore` 的单账号屏蔽判定与直通自定义模型放行规则；`send` 支持透传 `effectiveModel`。
4. **`patches/043-dashboard-models-nav.json` → `src/dashboard.html`**：
   - 顶部 `.controls` 增加「模型管理」跳转链接按钮；
   - 账号卡片操作区增加「模型」跳转链接按钮（`/dashboard/models?account=<id>`）；
   - `.is-capturing` 截图隐藏规则同步覆盖新增跳转按钮。

### 7.2 `UpdateService` 与 `Dockerfile` 同步
- `src/update-service.js`：`LOCAL_MODULES` 扩展为 `['update-service.js', 'patch-engine.js', 'model-store.js', 'dashboard-models.js', 'dashboard-models.html']`。
- `Dockerfile`：`COPY` 上述 5 个本地模块至 `/app/local-src/`，构建期复制命令改为 `cp /app/local-src/* /app/base/src/`（兼顾 `.js` 与 `.html`），补丁守卫自动校验 `010`–`043` 全部配方。

## 8. 错误处理与安全边界

- **访问控制**：全部新页面与 API 严格处于 `DASHBOARD_ACCESS` 本地/内网白名单保护下，未授权 IP 返回 `403 dashboard_local_only`。
- **XSS 与 CSP 安全**：`dashboard-models.html` 所有动态渲染文本统一经 `esc()` HTML 转义；内联事件全部采用 `addEventListener` + `data-*` 事件委托，零 `onclick` 属性，100% 兼容严格 CSP。
- **循环与脏配置防护**：别名禁止自指或形成多跳环（`ModelStore` 只做单跳映射到真实/自定义模型，且保存时拒绝指向另一个别名）；非法数值范围直接返回 `400 invalid_model_config`。
- **测试隔离**：自动调度测试固定传 `bindRouting: false` 与独立临时 `sessionId`，绝不污染外部客户端的会话亲和缓存。

## 9. 测试方案（`node:test`）

1. **`tests/model-store.test.js`（单元测试）**：
   - 默认空态加载、原子写落盘与权限 `0o600`；
   - 别名解析优先级（持久化优先于 env）、重名/环路冲突 `409` 拦截；
   - 全局启停、单账号 `disabledAccounts` 判定、自定义模型增删与 `effectiveModel → upstreamModel` 映射；
   - `prepareTurn` 默认 `temperature` / `maxOutputTokens` 注入与上限钳制（不覆盖客户端显式传参）。
2. **`tests/dashboard-models.test.js`（网关子进程 + Mock 上游集成测试）**：
   - `GET /dashboard/models` 返回 200 HTML 且含关键 UI 标记；
   - `GET /dashboard/models/api/list` 正确聚合账号池、模型目录、单模型额度与自定义模型；
   - `PATCH /dashboard/models/api/item/:id` 全局停用后，`GET /v1/models` 立即隐藏该模型，推理请求返回 `403 model_disabled`；修改 `displayName` / `contextWindow` / `aliases` 后 `/v1/models` 与别名推理立即生效；
   - `POST /dashboard/models/api/item/:id/account-enabled` 在账号 A 屏蔽某模型后，请求自动调度到账号 B；若所有账号均屏蔽则返回 `429`；
   - `POST /dashboard/models/api/custom` 新增自定义预设模型并推理命中 `targetModel` + 默认参数；`DELETE` 删除成功；
   - `POST /dashboard/models/api/test` 验证自动调度快测与**指定特定账号**测试均返回真实 `latencyMs`、`accountId`、`text`；
   - 补丁幂等测试：`patches/010`–`043` 对仓库源码重放无 `anchor-ambiguous` 或 `anchor-missing`。
3. **容器端到端验收（`antigravity-gateway2`）**：
   - `docker compose up -d --build` 重建 `antigravity-gateway2`（不动老容器 `antigravity-gateway` / `antigravity-manager`）；
   - 实测 `http://127.0.0.1:19897/dashboard` 跳转按钮、`/dashboard/models` 页面、API 读写落盘 `/data/models-config.json`、容器重启后配置持久保留。

## 10. 非目标（YAGNI）

- 不做多轮聊天历史保存与流式打字机测试台（单轮快测 + 自定义 Prompt 弹窗已满足模型连通性与效果验证）；
- 不修改上游账号凭据文件（`/data/accounts/*.json`），单账号模型屏蔽统一收口在 `/data/models-config.json`，实现账号存储零迁移；
- 不新增独立端口或外部前端构建工具链（保持零新 npm 依赖、纯原生 Node 24 + 单文件 HTML）。
