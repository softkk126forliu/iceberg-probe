# `@iceberg/web` — Iceberg Probe 受访端 Web 链路（Step 4a）

基于 **TypeScript + Vite + React** 实现的移动端优先（竖屏单手友好）受访端前端，对接已完成合并的 Step 3a/3b/3c 服务端。

## 1. 功能覆盖（Step 4a）

- **短链落地与即时抹除**：支持 `/s/:token` 与 `/?t=:token` 入口（以及落地页手动粘贴链接），调用 `POST /api/short-links/:token/redeem` 后立即通过 `history.replaceState` 清除地址栏中的一次性短链令牌。
- **竖屏非审讯对话流**：顶部「冰山进度胶囊（`derived_depth` + 已锁定节点数）+ 常驻『直接出简报』逃生阀」、中部大字号对话流（兼容最多 2000 字语音转写长段输入、如实标识 `service_degraded` 降级模板）、底部免打字视角气泡（`candidate_chips`）。
- **可编辑冰山节点抽屉（内存暂存，R16）**：下拉展开改写文案、标记/恢复误判节点、调整自评确信度滑块，实时展示节点来源（`NodeSource`）与版本号（`version`）；文案改写与排除决策在核准阶段随 `node_decisions` 一次性提交。
- **自我通透卡（`SelfInsightCard`）**：收口后展示 `surface_A`、`protective_shell`、`assumptions`、`core_B`（含确信度与状态）；当 `unconverged_budget_exhausted` 或 `low_confidence_warning = true` 时显著提示“未触底收敛”。
- **逐节点核准与所见即所得脱敏（`ApprovalShareView`）**：
  - 严格默认不共享（所有节点默认未勾选，不提供“全选”默认态）；`defense_shell` 默认隐藏并展示 `r10_notice`。
  - 支持内存级临时补充 `known_names` / `known_companies`（提交、撤回或离开页面即刻销毁）。
  - 所见即所得（WYSIWYG）脱敏预览与 `state_version` 强绑定；遇到 `409 approval_conflict` **绝不静默重试**，自动刷新最新快照并要求用户重新预览确认。
  - 强制显式知情同意（`explicit_consent`）、职场二次确认（`workplace_double_confirm`，R7）与 PII 脱敏复核确认（`confirm_pii_redactions`，R8）。
  - 支持一键复制与 `.md` 本地保存**已核准脱敏简报**（绝不导出原始对话）。
- **随时撤回与合规告知**：核准后在会话有效期内顶部栏与核准页均常驻显示「撤回核准」入口；展示 `NON_MEDICAL_DISCLAIMER` 与 `compliance_notice`（如实标注 `legal_review_status: 'pending_legal_review'`）。
- **高危安全熔断（R8）**：命中 `crisis_halted` 时立即清空页面对话/产物状态、停止输入并展示专业心理援助热线，不渲染任何简报、洞察卡或核准入口。

## 2. 安全硬约束落地说明

- **防点击劫持（Clickjacking 防护）**：生产静态服务器 `web/server.mjs`（`npm run start --workspace=@iceberg/web`）在**所有 HTTP 响应头**中强制下发 `Content-Security-Policy: ...; frame-ancestors 'none'` 与 `X-Frame-Options: DENY`（HTML `<meta>` CSP 按规范无法生效 `frame-ancestors`），并对 HTML 入口与 `/api/*` 下发 `Cache-Control: no-store, no-cache, must-revalidate`；同时通过原始 URL 拦截与 `realpathSync` 阻止路径穿越（`..`、`%2e%2e%2f`、双斜杠绝对路径）与符号链接逃逸。
  > ⚠️ **Nginx / CDN 部署必读警告**：若生产环境不使用 `web/server.mjs` 而改由 Nginx、Caddy 或 CDN 直接托管 `web/dist` 静态产物，**必须在网关/静态服务器层显式配置响应头** `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` 与 `X-Frame-Options: DENY`（以及 HTML 入口 `Cache-Control: no-store`），否则 `<meta>` CSP 无法阻止受访端核准页被恶意站点 `<iframe>` 嵌套诱导点击。
- **跨会话异步串扰隔离**：`App.tsx` 通过单调递增会话代际号（`generation`）与 `AbortController` 管理所有在途请求；一旦触发「清除本地会话数据并退出」、兑换新短链、令牌失效或危机熔断，立即 `abort()` 旧请求并在每个 `await` 后拦截非当前代际的状态写入。
- **PII 补充脱敏词显式边界校验**：`known_names` / `known_companies` 严格限制最多 50 项、每项 ≤80 字；超限时前端禁用预览/提交按钮并提示错误、客户端拒绝静默截断，确保 WYSIWYG 预览与实际提交范围完全一致。
- **已核准态防误覆盖**：`approval_status === 'approved'` 时隐藏勾选、预览与提交控件，仅展示已核准简报与「撤回核准」入口；如需修改须先显式撤回核准。
- **令牌与原始对话零持久化**：`session_token`（`ics_...`）、原始对话、节点草稿与 PII 提示词**仅存于浏览器内存**，不写入 `localStorage`、`sessionStorage`、`IndexedDB`、`Cookie` 或 Service Worker 缓存。
- **零三方外链与上报**：无任何统计/埋点 SDK、无外链字体/图标/CDN 脚本；`index.html` 配置 `<meta name="referrer" content="no-referrer">` 与同源 CSP（`connect-src 'self'`）。
- **令牌仅发往同源 `/api/*`**：`RespondentApiClient` 拒绝跨源 `VITE_API_BASE`，收到 `401` / `404` 立即清空内存与临时存储并退回落地页。

## 3. 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `VITE_API_PROXY_TARGET` | `http://127.0.0.1:8787` | Vite 本地 `dev` / `preview` 转发 `/api` 与 `/health` 的后端地址 |
| `VITE_API_BASE` | `''`（同源根路径） | 可选同源路径前缀（如 `/subpath`）；跨源 URL 会被安全策略忽略以防令牌外泄 |
| `E2E_APP_PORT` | `4177` | Playwright E2E 受访端同源测试服务端口 |
| `E2E_CONTROL_PORT` | `4178` | Playwright E2E 测试夹具控制端口（仅用于创建测试探针/短链） |

## 4. 本地开发与构建

> **Node 版本要求**：`>=22.13.0 <23.0.0`（与服务端一致）。

```bash
# 在仓库根目录执行
npm ci
npm run build

# 终端 1：启动服务端（内存测试模式示例）
ICEBERG_DB_PATH=:memory: npm run start:server

# 终端 2：启动前端开发服务器（默认 http://127.0.0.1:5173，自动代理 /api 到 127.0.0.1:8787）
npm run dev --workspace=@iceberg/web

# 生产构建与启动内置安全静态服务器（默认 http://127.0.0.1:4173，可通过 API_UPSTREAM 指定后端地址）
npm run build:web
API_UPSTREAM=http://127.0.0.1:8787 npm run start --workspace=@iceberg/web
```

## 5. 测试与 Playwright E2E

```bash
# 前端纯逻辑单测（URL 令牌抹除、严格默认不共享、请求白名单、错误码映射）
npm run test:web

# Playwright E2E（自动构建并用 MockLLMProvider + :memory: SQLite 启动本地测试服务端，零真实 LLM 调用）
npx playwright test
```
