# Antigravity Gateway 本地部署增强设计：账号启停开关 + 自动更新子系统

- 日期：2026-11-24
- 状态：已获用户批准（对话内逐节确认，方案 A 双进程守护）
- 适用部署：`D:/AI/antigravity-gateway`（容器 `antigravity-gateway2`，宿主端口 19897，数据卷 `antigravity-gateway2-data`）
- 上游仓库：`https://github.com/LeeFeee/antigravity-gateway`（当前 v2.3.0，main 分支；无 GitHub Release）

## 1. 背景与目标

用户要求：
1. 看板中每个账号（Antigravity 与 Gemini）后面有一个开关，开启时账号才参与调度。
2. 新增自动更新功能：检查到新版本即可下载更新，且更新后已实现的功能不丢失。

现状事实（代码调研结论）：
- 上游 `AccountStore.normalizeAccount` 已支持 `enabled` 字段（默认 true），`AccountPool` 全部路由/模型发现/额度入口已按 `enabled !== false` 过滤；`AccountStore.update(id, updates)` 已存在。缺的只是看板入口与一个 HTTP 路由。
- 上游无任何更新机制；本容器没有进程守护（`CMD` 直接 node）。
- 之前手工修改（OAuth 回调监听 `0.0.0.0`）在镜像构建时以 `sed` 打入，若直接下载官方新版会丢失。
- 容器内可直连 `api.github.com` 与 `raw.githubusercontent.com`（已实测 200）；`releases/latest` 返回 404，更新源使用 main 分支。
- OAuth client secret（候选 2）经老实例日志验证有效，通过 env 注入，与更新无关。

## 2. 总体架构（方案 A：双进程守护 + 补丁重放）

```
docker (restart: unless-stopped)
└─ tini (PID 1)
   └─ node supervisor.js            ← 常驻守护（镜像新增，入口）
      └─ node /data/current/antigravity-gateway.js   ← 网关子进程
            └─ src/update-service.js（挂载在网关进程内的更新模块）
```

- `/app/base`：镜像内烘焙的官方 2.3.0 源码 + 已应用全部补丁（首启默认版本）。
- `/data/current`：指向当前激活版本的软链（初始 → `/app/base`）。
- `/data/releases/<version>/`：下载并打补丁后的完整版本目录，保留最近 3 个。
- supervisor 职责：spawn/重启网关子进程（指数退避）、健康检查、回滚、SIGTERM 透传。
- 网关进程职责：原有全部功能 + 账号开关路由 + `/dashboard/update/*` 路由 + 定时检查。

## 3. 功能一：账号启停开关

### 3.1 后端（补丁 P2 → `antigravity-gateway.js`）

- 路由：`POST /dashboard/accounts/:id/enabled?provider=cloudcode|gemini`
  - body：`{ enabled: boolean }`（必须为 boolean，否则 400）
  - 校验 provider 与账号实际类型一致（沿用 `dashboardAccountPool` 的 provider 参数约定）
  - 行为：`pool.store.update(id, { enabled })` → `pool.reload()` → 返回该账号在 `pool.status()` 中的最新记录
  - 错误：账号不存在 → 404；provider 不合法 → 400；store 写失败 → 500
- 插入锚点：紧随现有 `accountDeleteMatch` 处理块之后；`dashboardAccountPool`、`sendJson`、`ACCOUNT_POOL`、`GEMINI_ACCOUNT_POOL` 均在作用域内。
- 调度排除不新增代码：`AccountPool.isEntryEligible` / `status()` / `noAccountError` 等已按 `enabled !== false` 过滤；停用后状态显示 `disabled`，立即不参与模型发现、推理、额度刷新调度入口。
- 上游已有联动（无需改动）：
  - 停用账号 `recheckAccount` 返回 409（`account_disabled`）。
  - 凭据 CAS 更新、删除、会话黏性清理逻辑不变。

### 3.2 前端（补丁 P3 → `src/dashboard.html`）

- 每个账号卡片 `account-head` 右侧（状态徽标与删除按钮之间）插入滑动开关：
  - `data-account-action="toggle"`、`data-account-id`、`data-account-provider`
  - 开关 UI：checkbox + CSS（沿用现有圆角/配色体系，尺寸对齐 `account-action`）
- `handleAccountAction` 新增 `toggle` 分支：POST 后 toast「账号已启用/已停用」→ `load()` 刷新。
- 停用账号卡片加 `account-row.disabled` 类（opacity 0.55）。
- 不改变删除确认弹窗、重新认证、重新检测等既有交互。

### 3.3 持久化

- `enabled` 写入账号 JSON（`/data/accounts/*.json`、`/data/gemini-accounts/*.json`），由 `AccountStore.save` 原子落盘；容器重启、版本更新均保留。

## 4. 功能二：自动更新子系统

### 4.1 新文件

- `src/update-service.js`（网关进程内模块，构造注入 `{ configDir, gatewayVersion, apiKey, dashboardAuths }`）
- `supervisor.js`（镜像新增入口，非上游文件，不受补丁机制管理）

### 4.2 supervisor 行为

- 启动：解析 `/data/current` → spawn `node /data/current/antigravity-gateway.js`（透传 env）。
- 子进程退出：读取 `/data/update/journal.json` 判断是否处于更新事务中：
  - 事务完成态 → 用新软链重新 spawn；健康检查（GET `/api/hello`，`Authorization: Bearer <API_KEY>`，校验返回 `version`）120s 超时 → 回滚软链到 journal.previous → 再 spawn。
  - 非更新场景意外退出 → 指数退避（1s→2s→…→60s 封顶）重启。
- 收到 SIGTERM/SIGINT：转发给子进程，等待退出后退出。
- 恢复：启动时若 journal 处于未完成事务 → 恢复 previous 软链后再启动（容器中断自愈）。

### 4.3 网关内 update-service

路由（全部位于既有 DASHBOARD_ACCESS 保护内）：

- `GET /dashboard/update/status` → `{ current, latest, latestTag, lastCheckAt, autoEnabled, intervalMinutes, busy, lastUpdateResult, patchesSkipped }`
- `POST /dashboard/update/check` → 拉 `https://raw.githubusercontent.com/LeeFeee/antigravity-gateway/main/package.json`（repo 可被 env `AGY_UPDATE_REPO` 覆盖），semver 比较，写 `/data/update/state.json`
- `POST /dashboard/update/settings` → body `{ autoEnabled, intervalMinutes ∈ {60,360,1440} }`，写 `/data/update/settings.json`
- `POST /dashboard/update/run` → 完整更新流程（见 4.4）

更新流程（run）：
1. busy 锁（进程内 mutex + state.json 占位）；`DASHBOARD_ACCOUNT_AUTH` / `DASHBOARD_GEMINI_AUTH` 存在进行中的授权 job → 409 拒绝。
2. 下载 `https://codeload.github.com/<repo>/tar.gz/refs/heads/main` → 解压到 `/data/releases/staging/`（tar 条目规范化校验，拒绝 `..`/绝对路径）。
3. 对解压目录重放全部补丁（见 §5）；任一补丁文件 `node --check` 失败 → 整体失败，删除 staging，journal 标记失败。
4. 校验 staging `package.json` 版本 semver 严格大于当前激活版本，否则视为无效更新。
5. 写 journal `{previous: {release, version}}` → 原子软链切换 `/data/current` → state.json 记录 `updating`。
6. `process.kill(process.pid, 'SIGTERM')` 触发网关既有优雅退出（排空请求后退出）；supervisor 按新软链拉起并健康检查。

回滚：健康检查失败或启动崩溃循环 → supervisor 恢复 journal.previous 软链 → 清理失败 release → 重新拉起。release 目录保留最近 3 个。

定时检查：update-service 内 `setInterval(intervalMinutes)`（读 settings.json，可热更）；发现新版本且 `autoEnabled=true` → 自动 run。

### 4.4 看板更新面板（补丁 P3）

- 位置：topbar 下方新增细条（非弹窗），显示 `v当前 → v最新`、上次检查时间、补丁告警（若有）。
- 控件：「检查更新」「立即更新」按钮、自动更新开关、间隔下拉（1h/6h/24h）。
- busy 时按钮禁用并 2s 轮询 status；更新完成页面自动刷新（version 变化检测）。

## 5. 补丁重放机制（P1–P3）

实现 `src/patch-engine.js`（约 150 行，移植自老实例 agw `deploy/update-console/src/patches.js` 思路，MIT 上游代码沿用其既有的锚点+语法校验设计）：

- 配方：`/app/patches/*.json`，形如 `{ name, file, operations: [{anchor, replacement}] }`。
- 规则：
  - 锚点必须在目标文件中**唯一**匹配；`anchor-missing` / `anchor-ambiguous` → 跳过该配方并记录告警（不中断其它配方，不装坏版本）。
  - 幂等：replacement 已存在 → `already-applied` 跳过。
  - 每个改动文件应用后 `node --check` 语法校验，失败则整个更新失败回滚。
- 配方清单：

| 补丁 | 目标文件 | 内容 |
|---|---|---|
| P1 | `src/oauth-flow.js` | `server.listen(port, '127.0.0.1')` → `'0.0.0.0'`（容器端口映射可达；发布仍限定宿主 127.0.0.1） |
| P2 | `antigravity-gateway.js` | ① enabled 路由；② `/dashboard/update/*` 路由；③ `initializeGateway` 中构造 `UpdateService` 并启动定时检查 |
| P3 | `src/dashboard.html` | 账号开关 UI + `handleAccountAction` toggle 分支 + 更新面板 UI/脚本 |

- 基础镜像：构建时先对 `/app/base` 应用同一补丁引擎（保证首启版本与后续下载版本行为一致）。
- 失配策略：跳过并出现在 `status.patchesSkipped` 与看板告警条；此时对应功能可能缺失，需人工介入（更新不因此回滚，因为网关本身语法完好）。

## 6. 安全与数据

- 更新源默认写死官方仓库，env 可覆盖但仅限 https。
- 解压路径穿越校验；补丁后语法校验；semver 只升不降。
- 全部状态在 `/data` 卷：`update/{state,settings,journal}.json`、`releases/`、`current` 软链。账号/用量/媒体文件不动。
- 新路由均在 `DASHBOARD_ACCESS` 白名单内；无新增对外端口（supervisor/更新仅容器内通信 + 宿主机已发布的 19897）。
- API Key 经 env 传递给 supervisor 用于健康检查，不落盘。

## 7. 测试方案

- 单元（node:test）：patch-engine（apply/skip/ambiguous/幂等/语法失败回滚）、semver 比较、settings 读写、state/journal 原子写。
- 集成：临时 configDir + 临时端口起 supervisor+网关：伪造高版本 tarball 走 check→run→切换→健康检查→回滚全链路；`enabled` 路由开/关后断言 `pool.status()` 与模型调度排除。
- 手动验收：
  1. 看板开关账号，curl `/v1/models` 与实际推理确认禁用账号不被选中；
  2. 伪造 v9.9.9 staging 演练更新+回滚；
  3. 重建容器确认旧数据卷兼容（账号、开关状态、用量保留）。

## 8. 非目标（YAGNI）

- 不做多实例/多仓库更新源管理；不做断点续传；不做更新窗口/灰度；不改上游账号数据结构（`enabled` 之外零迁移）。
