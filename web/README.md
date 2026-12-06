# `@iceberg/web` — Iceberg Probe 双角色前端（Step 4a 受访端 + Step 4b 发起端与精简 X-Ray）

基于 **TypeScript + Vite + React** 实现的零外部上报前端应用，按路由与组件树严格隔离受访端、发起端工作台与项目负责人观察者自查入口，对接已完成合并的 Step 3a/3b/3c 服务端。

## 1. 路由与角色隔离（§5.1）

`src/RootRouter.tsx` 在顶层按路径互斥挂载单个角色组件树，切换角色时自动卸载旧树并中止在途请求，确保受访端 `ics_...` 令牌与发起端 `icb_...` 凭证**永不在同一页面并存、永不共享客户端实例**：

| 路由前缀 | 角色与模块 | 鉴权与状态策略 |
|---|---|---|
| `/`、`/s/:token`、`/?t=:token` | **受访端（Step 4a）** — `App.tsx` + `RespondentApiClient` | 一次性短链兑换后立即通过 `history.replaceState` 擦除地址栏令牌；`ics_...` 令牌与原始对话仅存运行态内存 |
| `/initiator`、`/initiator/probes/:id`、`/initiator/briefs/:id` | **发起人工作台（Step 4b）** — `InitiatorPortal.tsx` + `InitiatorApiClient` | 输入 `icb_...` Bearer Key（`type="password"`）认证，仅保存在当前标签页运行态 `useRef`，刷新即销毁；拒绝跨角色传入 `ics_...` |
| `/observer` | **观察者只读自查（非产品功能，§7.3）** — `ObserverSelfCheck.tsx` | 仅供项目负责人只读逐条核验当前 `icb_...` 凭证名下探针状态与已核准简报，仅调用既有只读端点 |

## 2. 功能覆盖

### 2.1 受访端（Step 4a + §6.2 滑块清理）
- 短链落地即擦除令牌、移动端竖屏大字号非审讯对话流、底部 `candidate_chips` 免打字气泡、`service_degraded` 如实提示。
- 顶部冰山深度胶囊 + 常驻「直接出简报」逃生阀 + 可编辑节点抽屉（支持文案改写与误判节点排除/恢复，实时体现 R16 `NodeSource` 与 `version`；按 Step 4b §6.2 已彻底移除仅本地生效的确信度滑块）。
- 自我通透卡、逐节点默认不共享核准、WYSIWYG 脱敏预览、`state_version` 强绑定、职场二次确认（R7）、PII 复核确认（R8）、已核准态防误覆盖、有效期内随时撤回、R8 危机熔断热线页。

### 2.2 发起人工作台与精简 X-Ray（Step 4b）
- **探针创建与短链管理**：即时校验主题、欢迎语、轮数（1–30）、Token（1000–200000）、有效期 `(0, 168]` 小时与留存天数（1–365，且留存窗口严格大于有效期）；职场委托场景显著告知并要求单独勾选确认；签发后**一次性**展示受访端链接与**纯本地离线生成的 ISO/IEC 18004 SVG 二维码**（`src/initiator/qrCodeSvg.ts`），关闭或刷新后不再暴露明文短链；支持续签短链、吊销短链与吊销探针。
- **探针看板与简报阅读**：准确渲染「待填写 / 梳理中 / 已回传 / 已过期」四态与职场委托显著徽标；简报阅读页**零缓存**，受访者撤回后刷新立即收到 `404` 并清空旧简报文本。
- **跨探针检索**：支持关键词、**仅限自有探针下拉列表筛选**（禁止任意 `probe_id` 输入框）、时间范围与 `limit`（1–50，`limit=51` 提示错误并触发 `400` 且不重试）；原样回传服务端 `next_cursor` 分页；结果区严格仅展示列表，不含任何计数、词频或图表。
- **用量明细与凭证管理**：展示 `GET /api/usage` 汇总计量；支持签发轮换新凭证（可选同时吊销旧凭证并自动切换运行态密钥）及按凭证 ID 吊销。
- **X-Ray 精简透视台**：严格只读服务端已开放数据，如实标注「护栏拦截记录不留存（隐私保护）」及未开放的单轮 `[Sensor]` / `[Router]`（含 `R:Q`）不可用说明，零伪造数据。

## 3. 安全硬约束落地说明

- **防点击劫持（Clickjacking 防护）**：生产静态服务器 `web/server.mjs`（`npm run start --workspace=@iceberg/web`）对所有路由（含 `/`、`/s/*`、`/initiator/*`、`/observer`、`/api/*`）强制下发 `Content-Security-Policy: ...; frame-ancestors 'none'`、`X-Frame-Options: DENY` 与 `Cache-Control: no-store`，并通过原始路径检查与 `realpathSync` 阻止路径穿越与符号链接逃逸。
  > ⚠️ **Nginx / CDN 部署必读警告**：若生产环境改由 Nginx、Caddy 或 CDN 直接托管 `web/dist`，**必须在网关层显式配置响应头** `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` 与 `X-Frame-Options: DENY`（以及 HTML 入口 `Cache-Control: no-store`），否则 `<meta>` CSP 无法阻止页面被恶意站点 `<iframe>` 嵌套诱导点击。
- **二维码 100% 本地离线生成**：`src/initiator/qrCodeSvg.ts` 在浏览器内以纯 TypeScript 完成 GF(256) Reed-Solomon 纠错码与掩模矩阵计算并输出内联 `<svg>`，零第三方依赖、零外部二维码 API 请求，杜绝短链令牌外泄。
- **凭证与简报零落盘**：`icb_` / `ics_` 凭证、原始对话、已核准简报全文与一次性短链令牌均不写入 `localStorage`、`sessionStorage`、`IndexedDB`、`Cookie`、URL 或 `console`，不注册 Service Worker。

## 4. 本地开发、构建与测试

```bash
# 在仓库根目录执行（Node >=22.13.0 <23.0.0）
npm ci
npm run build

# 启动服务端（测试内存模式示例）
ICEBERG_DB_PATH=:memory: npm run start:server

# 开发模式（默认 http://127.0.0.1:5173，同源代理 /api 到 127.0.0.1:8787）
npm run dev --workspace=@iceberg/web

# 生产构建与启动内置安全静态服务器（默认 http://127.0.0.1:4173）
npm run build:web
API_UPSTREAM=http://127.0.0.1:8787 npm run start --workspace=@iceberg/web

# 运行前端单元测试与全量 Playwright E2E（Step 4a + Step 4b + Step 5 App 壳）
npm run test:web
npm run test:e2e
```

## 5. Capacitor 6 Android 原生壳接入说明（Step 5）

`@iceberg/web` 在保持 **`web/src/**` 零改动**、CSP `connect-src 'self'` 零放宽、服务端零 CORS 头的前提下，通过仓库根目录 `app/` 打包进 Android WebView：

- **同步流程**：先执行 `npm run build:web` 产出 `web/dist/`，再由 `node app/scripts/sync-web.mjs` 校验资产安全、生成 `/__app/boot.js` 与 `/__app/manifest.json` 并原子写入 `app/www/`。
- **桥接与深链边界**：`boot.js` 在动态 `import()` Vite 入口包之前，同步用 `nativeFetch`（基于 `CapacitorHttp.request`，强制覆写 `Cache-Control: no-store`）接管同源 `/api/*` 请求转发至构建期 `API_ORIGIN`，并在挂载前完成自定义协议 `icebergprobe://app/...` 冷启动深链落位（屏蔽 `/observer`；工作台签发的 `https://.../s/<token>` 链接仍在系统浏览器打开，不唤起 APK）。

