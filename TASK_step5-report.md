# Step 5 交付报告：Capacitor 6 Android 壳、原生 HTTP 适配层与云端 APK 工作流（`feat/step5-capacitor-android`）

> **基线分支**：`main @ 0e5fe16`（Step 4b PR #10 合并后）
> **工作分支**：`feat/step5-capacitor-android`
> **服务端 / 内核 / 评测改动**：**0 行**（`git diff --stat main -- server/ packages/ evals/` 为空）
> **`web/src/**` 改动**：**0 行**（`git diff --stat main -- web/src/` 为空；`web/` 仅按 §2.3 例外清单补充 `web/README.md` 9 行说明）

---

## 1. 实现概览

按任务书架构 B（「打包 `web/dist` 静态资产 + 选择性走 `CapacitorHttp` 原生 HTTP 桥接远程 HTTPS API」），在不放宽任何 CSP、不加服务端 CORS、不放开前端跨域 `apiBase`、不引入任何本地持久化存储的前提下完成 Step 5 全量交付：

| 模块 | 文件 | 说明 |
|---|---|---|
| Workspace 与 Capacitor 6 配置 | `package.json`, `app/package.json`, `app/capacitor.config.ts`, `app/tsconfig*.json`, `.gitignore` | 将 `app` 纳入根 workspaces；精确锁定 `@capacitor/core@6.2.4`、`@capacitor/cli@6.2.4`、`@capacitor/android@6.2.4`、`@capacitor/app@6.0.3`、`@capacitor/keyboard@6.0.4`、`@capacitor/share@6.0.4`（无 `^`/`~`）；配置 `server.androidScheme: 'https'`、`cleartext: false`、`loggingBehavior: 'none'`，并显式关闭 `CapacitorHttp.enabled` 与 `CapacitorCookies.enabled` 全局自动劫持 |
| 构建期同步与完整性校验 | `app/scripts/sync-web.mjs` | 同步前校验 `web/dist/index.html` 存在性、拦截 `..`/空字节/反斜杠/越界符号链接与 `.map`/密钥文件；校验构建期 `ICEBERG_API_ORIGIN`（强制 `https://` 纯 origin）；内存中编译 `app/src/*.ts`（禁 sourcemap）并写入临时目录，注入 `<script type="module" src="/__app/boot.js"></script>`（零内联脚本），逐字节断言 CSP 与 `referrer` `<meta>` 未变，扫描阻断 `ics_`/`icb_`/`sk-or-` 泄露，生成 SHA-256 校验清单 `__app/manifest.json` 后原子替换 `app/www/`，支持 `--verify` 独立完整性复核 |
| 纯函数 URL 改写器 | `app/src/httpAdapter.ts` | 导出构建期唯一常量 `API_ORIGIN`、`validateApiOrigin` 与纯函数 `rewriteApiUrl`：仅改写 `/api/*` 相对路径或同源 `/api/*` 绝对 URL 至 `${API_ORIGIN}/api/*`；本地资产与跨域绝对 URL 一律返回 `null`；出现 `..`、`%2e`、`%2f`、`%5c`、`\`、`\0`/`%00` 或非法 `apiOrigin`（如 `http://`、尾斜杠、路径、查询串）立即抛错 |
| 原生 HTTP `fetch` 桥接层 | `app/src/nativeFetch.ts` | 兼容 `typeof fetch`：预中止 `AbortSignal` 立即抛 `AbortError`；非 API 请求原样委派 WebView `fetch`；API 请求经 `CapacitorHttp.request` 转发（剥离 `Cookie`/`Referer`、强制 `Cache-Control: no-store`、`disableRedirects: true`、30s 可配超时），还原多值响应头并构造真实 `Response`（`204`/`205`/`304` 传 `null` body，越界状态码抛 `TypeError`）；在途中止立即以 `AbortError` reject 并**严格丢弃迟到原生响应**；零 `console.*` 日志 |
| 深链决策、返回键、视口与系统分享 | `app/src/deepLink.ts`, `app/src/shareBridge.ts`, `app/src/runtimeBoot.ts` | `boot.js` 严格按「① 同步替换 `globalThis.fetch` → ② 1500ms 硬超时解析 `App.getLaunchUrl()` + `replaceState`（`/observer` 静默重置为 `/`）→ ③ 动态 `import(ENTRY)`」执行；桥接系统 `backButton`（复用 4b `pushState` 历史栈从简报/详情退回看板，看板根才 `exitApp()`）；`appUrlOpen` 支持运行态 `/initiator/**` 切换；`/__app/app-shell.css` 注入 `env(safe-area-inset-*)` 与 `--app-keyboard-inset`；`@capacitor/share` 为自我通透卡与已核准简报提供系统 Share Sheet 分享并在调用前强制剥离任何 `ics_`/`icb_`/短链模式 |
| Android 原生工程与权限校验 | `app/android/**`, `app/scripts/verify-android-manifest.mjs` | `AndroidManifest.xml` 仅声明 `android.permission.INTERNET`，配置 `android:allowBackup="false"`、`android:usesCleartextTraffic="false"`、`@xml/network_security_config`（`cleartextTrafficPermitted="false"`）与 `windowSoftInputMode="adjustResize"`；`MainActivity.java` 在 JVM 与 WebView 双层禁用 Cookie 存储并阻断 `CapacitorCookieManager` URL 日志；`verify-android-manifest.mjs` 自动审计白名单、11 项高危权限黑名单与禁明文策略 |
| 单测与模拟桥 Playwright E2E | `app/test/*.test.ts`, `app/e2e/static-server.mjs`, `app/e2e/fake-bridge.ts`, `app/e2e/app-shell.spec.ts`, `playwright.config.ts` | 新增 `@iceberg/app` **20 条** `node --test` 单测 + **13 条** Chromium 模拟 Capacitor 桥 E2E（覆盖 §10.3 全部 12 项硬断言 + §6.4 返回键 + §7.3 系统分享 + §6.2 启动超时）；根 `playwright.config.ts` 串联 `web-e2e`（35 条）与 `app-shell-e2e`（13 条）合计 **48 条**全绿 |
| 云端 APK 工作流与文档 | `.github/workflows/build-android.yml`, `README.md`, `web/README.md` | 全量 Action 40 位 SHA 锁定并附版本号注释，顶层 `permissions: contents: read`，Node `22.x` + Temurin `17` + npm/Gradle hash 缓存；含 `verify`、`android`（上传含 SHA 的 Debug APK）与可选 `release`（Secrets 齐备时临时目录签名即删，缺失时整体跳过不失败）；补齐根 `README.md` |

---

## 2. 真实执行输出（验收证据）

### 2.1 环境与零改动边界核验（§10.1）

```text
$ node -v
v22.23.5

$ git diff --stat main -- server/ packages/ evals/
(空输出，0 diff)

$ git diff --stat main -- web/src/
(空输出，0 diff)

$ git diff --stat main -- web/
 web/README.md | 10 +++++++++-
 1 file changed, 9 insertions(+), 1 deletion(-)
```

### 2.2 `npm ci`、`npm run build:web`、`npm run typecheck`

```text
$ npm ci
added 179 packages, and audited 184 packages in 4s

$ npm run build:web
> iceberg-probe@0.1.0 build:web
> npm run build --workspace=@iceberg/web

> @iceberg/web@0.1.0 build
> tsc -p tsconfig.json --noEmit && vite build

vite v6.4.6 building for production...
transforming...
✓ 51 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.75 kB │ gzip:   0.46 kB
dist/assets/index-DLkiDVk4.css   21.84 kB │ gzip:   4.80 kB
dist/assets/index-BhPXRIbF.js   362.38 kB │ gzip: 108.02 kB
✓ built in 2.70s

$ npm run typecheck
> iceberg-probe@0.1.0 typecheck
> npm run build && npm run typecheck --workspaces --if-present && tsc -p evals/tsconfig.json --noEmit
  - @iceberg/agent-core@0.1.0 typecheck: 0 errors
  - @iceberg/server@0.1.0 typecheck:     0 errors
  - @iceberg/web@0.1.0 typecheck:        0 errors
  - @iceberg/app@0.1.0 typecheck:        0 errors
  - evals/tsconfig.json --noEmit:        0 errors
```

### 2.3 全量单测、评测与 `npm run verify`（§10.2）

> **关于 `npm test` 总数变化说明（§3 & §10.2）**：根 `package.json` 的 `"test": "npm run test --workspaces --if-present"` 语义逐字未改；因 `app` 加入 workspaces，`npm test` 在原有 `agent-core 97 + server 32 + web 6 = 135` 条基础上新增 `@iceberg/app` **20 条**单测，合计 **155 / 155 pass**。

```text
$ npm run verify
> iceberg-probe@0.1.0 verify
> npm run typecheck && npm test && npm run test:evals && npm run build:web && node app/scripts/sync-web.mjs && node app/scripts/sync-web.mjs --verify && node app/scripts/verify-android-manifest.mjs

> @iceberg/agent-core@0.1.0 test
# tests 97
# pass 97
# fail 0

> @iceberg/server@0.1.0 test
# tests 32
# pass 32
# fail 0

> @iceberg/web@0.1.0 test
# tests 6
# pass 6
# fail 0

> @iceberg/app@0.1.0 test
# tests 20
# pass 20
# fail 0

> iceberg-probe@0.1.0 test:evals
1..15
# tests 15
# suites 0
# pass 15
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 837.491597

[sync-web] synced 10 files -> /root/iceberg-probe/app/www (entry=/assets/index-BhPXRIbF.js, api_origin=https://api.iceberg-probe.example)
[sync-web] verified 10 files in /root/iceberg-probe/app/www (entry=/assets/index-BhPXRIbF.js, api_origin=https://api.iceberg-probe.example)
[verify-android-manifest] OK (/root/iceberg-probe/app/android/app/src/main/AndroidManifest.xml) permissions=[android.permission.INTERNET] usesCleartextTraffic=false
```

`@iceberg/app` 20 条单测明细（`npm run test:app`）：

```text
ok 1 - §6.1 & §6.2: resolveDeepLink accepts whitelisted respondent and initiator cold-start routes
ok 2 - §0 #5 & §6.2 #3: resolveDeepLink rejects /observer and /observer/* to /
ok 3 - §6.2 #5: resolveDeepLink ignores non-whitelisted, traversal (..), encoded, overlong, and null-byte inputs
ok 4 - §6.3: resolveWarmDeepLink routes initiator via popstate, blocks observer, and defers warm /s/:token
ok 5 - §7.3: sanitizeShareText strips ics_, icb_, and /s/:token credentials from shared content
ok 6 - §5.1 #6: API_ORIGIN is a validated https:// build-time constant
ok 7 - §5.1 #1: rewrites relative /api/* URLs (preserving path and query string)
ok 8 - §5.1 #1: rewrites same-origin absolute URLs whose pathname starts with /api/
ok 9 - §5.1 #2: returns null for non-/api/ local assets and SPA routes
ok 10 - §5.1 #3: returns null for all cross-origin absolute and protocol-relative URLs
ok 11 - §5.1 #4: throws on .., %2e, %2f, %5c, backslashes, and null bytes
ok 12 - §5.1 #5: validateApiOrigin & rewriteApiUrl strictly reject http://, paths, query, hash, and trailing slash
ok 13 - §5.2 #1: pre-aborted AbortSignal rejects immediately with AbortError without touching bridges
ok 14 - §5.2 #2: non-API local asset and cross-origin URLs delegate verbatim to originalFetch
ok 15 - §5.2 #3 & #4: forwards /api/* to CapacitorHttp, strips Cookie/Referer, enforces no-store, and returns real Response
ok 16 - §5.2 #3: handles 204/205 null-body responses, object data, 404/500 errors, and rejects out-of-range status codes
ok 17 - §5.2 #5, #6, #7: mid-flight abort rejects immediately and discards late native response; timeout rejects with TypeError
ok 18 - §4: syncWebAssets validates dist, preserves CSP verbatim, writes manifest, and detects tampering
ok 19 - §4: syncWebAssets rejects missing index.html, symlink escape, sourcemaps, secrets, and http:// origin without leaving partial outDir
ok 20 - §8.2: verifyAndroidManifest passes real manifest and rejects forbidden permissions or cleartext traffic
1..20
# tests 20
# pass 20
# fail 0
```

### 2.4 全量 Playwright E2E（§10.2 & §10.3：Step 4b 20 条 + Step 4a 15 条 + Step 5 App 壳 13 条 = 48 / 48）

```text
$ npx playwright test

Running 48 tests using 1 worker

  ✓   1 [web-e2e] › web/e2e/initiator-board.spec.ts:192:3 › 4b-0. [§6.2.3 滑块清理验证] (1.3s)
  ✓   2 [web-e2e] › web/e2e/initiator-board.spec.ts:228:3 › 4b-1. [§10.2 #1 发起人认证] (666ms)
  ✓   3 [web-e2e] › web/e2e/initiator-board.spec.ts:266:3 › 4b-2. [§10.2 #2 & #8 创建探针 + 短链管理 + 本地二维码零外链] (1.8s)
  ✓   4 [web-e2e] › web/e2e/initiator-board.spec.ts:359:3 › 4b-3. [§10.2 #3 看板四态与职场委托标注] (921ms)
  ✓   5 [web-e2e] › web/e2e/initiator-board.spec.ts:427:3 › 4b-4. [§10.2 #4 简报读取与撤回即时性] (995ms)
  ✓   6 [web-e2e] › web/e2e/initiator-board.spec.ts:485:3 › 4b-5. [§10.2 #5 跨探针检索与游标分页] (1.6s)
  ✓   7 [web-e2e] › web/e2e/initiator-board.spec.ts:571:3 › 4b-6. [§10.2 #6 租户隔离] (830ms)
  ✓   8 [web-e2e] › web/e2e/initiator-board.spec.ts:608:3 › 4b-7. [§10.2 #7 凭证与简报零落盘] (583ms)
  ✓   9 [web-e2e] › web/e2e/initiator-board.spec.ts:656:3 › 4b-8. [§10.2 #9 X-Ray 精简版诚实性] (556ms)
  ✓  10 [web-e2e] › web/e2e/initiator-board.spec.ts:691:3 › 4b-9. [§10.2 #10 响应头保护] (18ms)
  ✓  11 [web-e2e] › web/e2e/initiator-board.spec.ts:702:3 › 4b-10. [§10.2 #11 观察者通道] (509ms)
  ✓  12 [web-e2e] › web/e2e/initiator-board.spec.ts:753:3 › 4b-11. [§10.2 #12, #13, #14 负向断言] (651ms)
  ✓  13 [web-e2e] › web/e2e/initiator-board.spec.ts:787:3 › 4b-12. [§8.1 #8 凭证轮换与吊销] (969ms)
  ✓  14 [web-e2e] › web/e2e/initiator-board.spec.ts:835:3 › 4b-13. [PR #10 缺陷 1] 探针详情竞态隔离 (1.5s)
  ✓  15 [web-e2e] › web/e2e/initiator-board.spec.ts:885:3 › 4b-14. [PR #10 缺陷 4] 简报阅读竞态隔离 (1.7s)
  ✓  16 [web-e2e] › web/e2e/initiator-board.spec.ts:940:3 › 4b-15. [PR #10 缺陷 5] clearSubViews 轮换代际并中止在途请求 (1.5s)
  ✓  17 [web-e2e] › web/e2e/initiator-board.spec.ts:987:3 › 4b-16. [PR #10 缺陷 3] 登出彻底清除选中 probe_id (698ms)
  ✓  18 [web-e2e] › web/e2e/initiator-board.spec.ts:1030:3 › 4b-17. [PR #10 缺陷 2a] 工作台历史栈与浏览器后退/前进 (583ms)
  ✓  19 [web-e2e] › web/e2e/initiator-board.spec.ts:1064:3 › 4b-18. [PR #10 缺陷 2b] 深链直接打开 /initiator/briefs/:id (513ms)
  ✓  20 [web-e2e] › web/e2e/initiator-board.spec.ts:1088:3 › 4b-19. [PR #10 缺陷 6] 签发弹窗二维码静区符合 ISO/IEC 18004 (659ms)
  ✓  21 [web-e2e] › web/e2e/respondent-flow.spec.ts:78:3 › 1. 正常链路 + 抽屉编辑(R16) + 隐藏节点零泄露 (1.5s)
  ✓  22 [web-e2e] › web/e2e/respondent-flow.spec.ts:226:3 › 2. 默认不共享（Default Opt-Out） (814ms)
  ✓  23 [web-e2e] › web/e2e/respondent-flow.spec.ts:270:3 › 3. state_version 冲突（409） (1.4s)
  ✓  24 [web-e2e] › web/e2e/respondent-flow.spec.ts:359:3 › 4. 短链一次性与统一 404 文案 (568ms)
  ✓  25 [web-e2e] › web/e2e/respondent-flow.spec.ts:385:3 › 5. 逃生阀 (583ms)
  ✓  26 [web-e2e] › web/e2e/respondent-flow.spec.ts:414:3 › 6. 危机熔断（R8） (435ms)
  ✓  27 [web-e2e] › web/e2e/respondent-flow.spec.ts:456:3 › 7. 撤回核准 + 职场二次确认(R7) + PII 脱敏确认(R8) + 服务降级如实提示 (2.0s)
  ✓  28 [web-e2e] › web/e2e/respondent-flow.spec.ts:527:3 › 8. 令牌与对话零残留 (767ms)
  ✓  29 [web-e2e] › web/e2e/respondent-flow.spec.ts:616:3 › 9. 未触底收敛提示与探针吊销自动清空 (950ms)
  ✓  30 [web-e2e] › web/e2e/respondent-flow.spec.ts:654:3 › 10. 补充 PII 提示词脱敏生效与侧信道防护 (1.3s)
  ✓  31 [web-e2e] › web/e2e/respondent-flow.spec.ts:730:3 › 11. [PR #9 缺陷 1] 生产静态服务器安全头与穿越防护 (43ms)
  ✓  32 [web-e2e] › web/e2e/respondent-flow.spec.ts:786:3 › 12. [PR #9 缺陷 2] 异步返回会话代际隔离 (2.0s)
  ✓  33 [web-e2e] › web/e2e/respondent-flow.spec.ts:841:3 › 13. [PR #9 缺陷 3] PII 补充提示词显式校验 (942ms)
  ✓  34 [web-e2e] › web/e2e/respondent-flow.spec.ts:906:3 › 14. [PR #9 缺陷 4] 已核准态防误覆盖 (1.6s)
  ✓  35 [web-e2e] › web/e2e/respondent-flow.spec.ts:974:3 › 15. [PR #9 缺陷 5] 逃生阀遇到 410 session_expired (860ms)
  ✓  36 [app-shell-e2e] › app/e2e/app-shell.spec.ts:140:3 › 5-1. [§10.3 #1 & #2] API 请求直达构建期 API_ORIGIN（非 localhost），Authorization 完整，且零 Cookie / Referer (719ms)
  ✓  37 [app-shell-e2e] › app/e2e/app-shell.spec.ts:178:3 › 5-2. [§10.3 #3 & §7.1] 本地资产请求（/assets/*、/__app/*）未被改写仍走 WebView，且安全区 CSS 生效 (336ms)
  ✓  38 [app-shell-e2e] › app/e2e/app-shell.spec.ts:208:3 › 5-3. [§10.3 #4] 跨域绝对 URL 未被改写（绝不经 CapacitorHttp 外泄 Authorization，且被 WebView CSP 阻断） (363ms)
  ✓  39 [app-shell-e2e] › app/e2e/app-shell.spec.ts:230:3 › 5-4. [§10.3 #5] 冷启动 /s/:token deep link -> 令牌通过 CapacitorHttp 成功兑换，且 location 零令牌残留 (401ms)
  ✓  40 [app-shell-e2e] › app/e2e/app-shell.spec.ts:260:3 › 5-5. [§10.3 #6] 冷启动 /observer 与 /observer/ deep link（含直接路由）-> 被拒绝落在 /，无观察者界面且不报错 (425ms)
  ✓  41 [app-shell-e2e] › app/e2e/app-shell.spec.ts:280:3 › 5-6. [§10.3 #7] 冷启动 /initiator/briefs/:id -> 认证后无需二次点选直达对应已核准简报 (672ms)
  ✓  42 [app-shell-e2e] › app/e2e/app-shell.spec.ts:302:3 › 5-7. [§10.3 #8] AbortSignal 预中止立即返回 aborted，在途中止丢弃迟到原生响应防串扰 (1.6s)
  ✓  43 [app-shell-e2e] › app/e2e/app-shell.spec.ts:373:3 › 5-8. [§10.3 #9] 204 / 205 空体响应不崩，404 / 500 状态与 ok 正确，res.json() 与多值头完整可用 (351ms)
  ✓  44 [app-shell-e2e] › app/e2e/app-shell.spec.ts:447:3 › 5-9. [§10.3 #10 & §7.3] 受访端+发起端全链路存储与 console 零令牌/简报残留，且系统分享 (@capacitor/share) 脱敏生效 (1.5s)
  ✓  45 [app-shell-e2e] › app/e2e/app-shell.spec.ts:550:3 › 5-10. [§10.3 #11] index.html 的 CSP 与 referrer meta 逐字未变，且页面零内联脚本 (300ms)
  ✓  46 [app-shell-e2e] › app/e2e/app-shell.spec.ts:583:3 › 5-11. [§10.3 #12] 页面零外部域名请求（浏览器仅访问本地静态资产，API 仅访问配置的 API_ORIGIN） (496ms)
  ✓  47 [app-shell-e2e] › app/e2e/app-shell.spec.ts:608:3 › 5-12. [§6.4] 系统返回键桥接：从简报/详情按返回键回到看板（不退出应用），在看板根再按才退出应用 (591ms)
  ✓  48 [app-shell-e2e] › app/e2e/app-shell.spec.ts:643:3 › 5-13. [§6.2 #1 & §6.3] getLaunchUrl 超时（1500ms）不阻塞启动，且运行态 appUrlOpen 支持 /initiator 并拒绝 /observer (2.1s)

  48 passed (1.8m)
```

---

## 3. `open_questions` 与关键工程记录（对应 §12）

1. **Warm `/s/:token` deep link（运行态已挂载受访端时收到新短链，§6.3 / §12 #1）**：
   - **当前实现与取舍**：已严格按 §6.3 候选 A 实现（不触碰 `web/src/**`，保住 0 diff）：
     - **冷启动** `/s/:token` 已完整支持兑换与地址栏即时擦除（E2E `5-4` 实测通过）；
     - **运行态 `appUrlOpen`** 对 `/initiator`、`/initiator/**` 及 `/` 通过 `replaceState + PopStateEvent('popstate')` 无刷新切换（E2E `5-9`、`5-13` 实测通过）；对 `/observer` 严格拦截；
     - 对**运行态** `/s/:token` 暂不写入 `location.href`（`defer_warm_short_link`）。原因：4a 的 `App.tsx` 仅在初次挂载 `useEffect(..., [])` 时读取并调用 `scrubTokenFromBrowserUrl()`，若在 `<App />` 已挂载时由壳层直接 `replaceState(null, '', '/s/:token')`，不仅不会触发兑换，还会导致一次性短链明文滞留在 `window.location.href` 中破坏令牌零残留。
   - **若后续确认必须支持运行态 `/s/:token` 重入**：
     - ① **最小改动**：在 `web/src/App.tsx` 新增 `popstate` 监听，当检测到 `extractShortLinkTokenFromLocation(location.pathname, location.search)` 非空时，**同步**先执行 `scrubTokenFromBrowserUrl()`，再调用既有的 `rotateSessionGeneration()` 中止旧会话在途请求并调用 `redeemShortLink(token)`；
     - ② **对 4a E2E #8（令牌零残留）与 #12（会话代际隔离）的影响**：只要 `scrubTokenFromBrowserUrl()` 在事件回调内同步执行且复用 `rotateSessionGeneration()`，不会破坏 4a #8 与 #12；
     - ③ **需新增断言**：会话 A 在途 `submitTurn` 未返回时触发 `appUrlOpen('/s/<token_B>')`，断言会话 A 迟到响应被丢弃、成功切入会话 B、且全程 `location.href` / 存储 / `console` 零 `<token_B>` 残留。

2. **Capacitor 6 在 Node 22 LTS 下的可用性（§8.1 / §12 #2）**：
   - 实测在 `node v22.23.5` 下，`@capacitor/core@6.2.4`、`@capacitor/cli@6.2.4`、`@capacitor/android@6.2.4`、`@capacitor/app@6.0.3`、`@capacitor/keyboard@6.0.4`、`@capacitor/share@6.0.4` 全部正常安装、`npx cap add android` 与 `npx cap sync android` 零报错完成，无需升级至 Capacitor 7。

3. **`ACCESS_NETWORK_STATE` 是否被 Capacitor 默认注入（§8.2 / §12 #3）**：
   - 经逐一核查 `app/android/app/src/main/AndroidManifest.xml` 以及 `node_modules/@capacitor/{android,app,keyboard,share}` 四个包的库级 `AndroidManifest.xml`，Capacitor 6 **未默认注入** `ACCESS_NETWORK_STATE`。当前 APK 仅声明唯一权限 `android.permission.INTERNET`（`verify-android-manifest.mjs` 已按 §8.2 同时将 `INTERNET` 与 `ACCESS_NETWORK_STATE` 纳入允许集合，其余任何权限一律非零退出）。

4. **`sync-web.mjs` 注入 `boot.js` 与 Vite 产物 `crossorigin` / 执行顺序处理（§4 / §5.3 / §12 #4）**：
   - **根因说明**：若在 `index.html` 中保留 Vite 静态 `<script type="module" crossorigin src="/assets/index-*.js"></script>` 仅在其前面前置 `<script type="module" src="/__app/boot.js"></script>`，按 ES Module 规范，`boot.js` 一旦执行到异步 `await App.getLaunchUrl()` 让出微任务队列，浏览器就会立即并行执行后续静态入口模块，导致 `App.tsx` 在冷启动 deep link `replaceState` 完成前提前挂载而漏读 `/s/:token`。
   - **已落地的最小修法**：严格遵循 §5.3 说明，`sync-web.mjs` 解析 Vite 入口路径后将静态入口标签替换为单一 `<script type="module" src="/__app/boot.js"></script>`，由 `boot.js` 在完成同步 `nativeFetch` 挂载与 `await App.getLaunchUrl()`（含 1500ms 硬超时）落位 `location` 之后，再执行 `await import(ENTRY)` 加载 `/assets/index-*.js`，同时完全规避了 WebView 本地资产协议下的脚本 `crossorigin` 属性问题（E2E `5-2`、`5-4`、`5-6`、`5-10` 实测验证）。

5. **生产 API Origin 变量名与 Release 签名 Secrets 名称确认（§9 / §12 #5）**：
   - **API Origin 配置项**：构建流 `.github/workflows/build-android.yml` 读取 GitHub Repository Variable `vars.ICEBERG_API_ORIGIN`（未设置时回退占位 `https://api.iceberg-probe.example`）。正式打包连接真实线上后端前，请在仓库 Settings → Variables → Actions 中配置 `ICEBERG_API_ORIGIN`（纯 `https://域名`，无尾斜杠与路径）。
   - **Release 签名 Secrets 占位名**：工作流 `release` job 与 `app/android/app/build.gradle` 当前使用以下 4 个 Secrets 名称（未配置时通过布尔输出门控自动跳过 `release` job，不会导致 CI 失败）：
     - `ANDROID_KEYSTORE_BASE64`（Keystore 文件 Base64 编码）
     - `ANDROID_KEYSTORE_PASSWORD`
     - `ANDROID_KEY_ALIAS`
     - `ANDROID_KEY_PASSWORD`
     若你已有既定命名规范，请告知以同步调整。
