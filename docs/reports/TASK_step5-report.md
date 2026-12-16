# Step 5 交付报告：Capacitor 6 Android 壳、原生 HTTP 适配层与云端 APK 工作流（`feat/step5-capacitor-android` · 含 PR #11 评审返工与 PR #12 合并同步）

> **基线分支**：`origin/main @ 2717442`（已合入 PR #12 全局预算显式上界与跨日预留修复）
> **工作分支**：`feat/step5-capacitor-android`
> **服务端 / 内核 / 评测改动**：**0 行**（`git diff --stat origin/main -- server/ packages/ evals/` 为空）
> **`web/src/**` 改动**：**0 行**（`git diff --stat origin/main -- web/src/` 为空；`web/` 仅按 §2.3 例外清单补充 `web/README.md` 壳层说明）

---

## 1. 实现概览

按任务书架构 B（「打包 `web/dist` 静态资产 + 选择性走 `CapacitorHttp` 原生 HTTP 桥接远程 HTTPS API」），在不放宽任何 CSP、不加服务端 CORS、不放开前端跨域 `apiBase`、不引入任何本地持久化存储的前提下完成 Step 5 全量交付及 PR #11 评审全部 6 项修复：

| 模块 | 文件 | 说明 |
|---|---|---|
| Workspace 与 Capacitor 6 配置 | `package.json`, `app/package.json`, `app/capacitor.config.ts`, `app/tsconfig*.json`, `.gitignore` | 将 `app` 纳入根 workspaces；精确锁定 `@capacitor/core@6.2.4`、`@capacitor/cli@6.2.4`、`@capacitor/android@6.2.4`、`@capacitor/app@6.0.3`、`@capacitor/keyboard@6.0.4`、`@capacitor/share@6.0.4`（无 `^`/`~`）；根 `test:e2e` 统一前移 `npm run build && node app/scripts/sync-web.mjs && playwright test` 消除多 `webServer` 并发构建竞态 |
| 构建期同步与完整性校验 | `app/scripts/sync-web.mjs` | 同步前校验 `web/dist/index.html` 存在性、拦截 `..`/空字节/反斜杠/越界软链与 `.map`/密钥文件；校验构建期 `ICEBERG_API_ORIGIN`（强制 `https://` 纯 origin）；内存中编译 `app/src/*.ts`（禁 sourcemap）并写入临时目录，注入 `<script type="module" src="/__app/boot.js"></script>`（零内联脚本），逐字节断言 CSP 与 `referrer` `<meta>` 未变，生成 `__app/manifest.json`（SHA-256 + size）后原子替换 `app/www/`，支持 `--verify` 复核 |
| 纯函数 URL 改写器 | `app/src/httpAdapter.ts` | 导出构建期唯一常量 `API_ORIGIN`、`validateApiOrigin` 与纯函数 `rewriteApiUrl`：仅改写 `/api/*` 相对路径或同源 `/api/*` 绝对 URL 至 `${API_ORIGIN}/api/*`；本地资产与跨域绝对 URL 一律返回 `null`；出现 `..`、`%2e`、`%2f`、`%5c`、`\`、`\0`/`%00` 或非法 `apiOrigin` 立即抛错 |
| 原生 HTTP `fetch` 桥接层 | `app/src/nativeFetch.ts` | 预中止 `AbortSignal` 立即抛 `AbortError`；非 API 请求原样委派 WebView `fetch`；API 请求经 `CapacitorHttp.request` 转发（无条件剥离 `Cookie`/`Referer` 以及调用方传入的任意 `Cache-Control`/`Pragma`，**无论 `init.cache` 取何值一律强制覆写 `Cache-Control: no-store, no-cache, must-revalidate` 与 `Pragma: no-cache`**、`disableRedirects: true`、30s 可配超时），还原多值响应头并构造真实 `Response`（`204`/`205`/`304` 传 `null` body）；在途中止立即以 `AbortError` reject 并**严格丢弃迟到原生响应**；零 `console.*` 日志 |
| 深链决策、返回键、视口与系统分享 | `app/src/deepLink.ts`, `app/src/shareBridge.ts`, `app/src/runtimeBoot.ts` | `boot.js` 严格按「① 同步替换 `globalThis.fetch` → ② 1500ms 硬超时解析 `App.getLaunchUrl()` + `replaceState`（`/observer` 静默重置为 `/`）→ ③ 动态 `import(ENTRY)`」执行；桥接系统 `backButton` 复用 4b `pushState` 历史栈；`/__app/app-shell.css` 注入安全区与软键盘 inset；`@capacitor/share` 分享自我通透卡与已核准简报前强制剥离任何 `ics_`/`icb_`/短链凭证 |
| Android 原生工程与严格单权限校验 | `app/android/**`, `app/scripts/verify-android-manifest.mjs` | `AndroidManifest.xml` 仅声明唯一权限 `android.permission.INTERNET`，配置 `android:allowBackup="false"`、`android:usesCleartextTraffic="false"`、`@xml/network_security_config` 与 `windowSoftInputMode="adjustResize"`；补齐 `res/values/colors.xml` 主题色定义并修正 `ExampleInstrumentedTest.java` 包名断言；`MainActivity.java` 双层禁用 Cookie 存储；`verify-android-manifest.mjs` 收紧白名单至**仅 `android.permission.INTERNET`** |
| 单测与模拟桥 Playwright E2E | `app/test/*.test.ts`, `app/e2e/static-server.mjs`, `app/e2e/fake-bridge.ts`, `app/e2e/app-shell.spec.ts`, `playwright.config.ts` | `@iceberg/app` **23 条** `node --test` 单测 + **13 条** Chromium 模拟 Capacitor 桥 E2E；`app/e2e/static-server.mjs` 已同步 PR #12 显式配置 `quotaConfig: { max_turn_cost_usd, max_turn_tokens }`；`playwright.config.ts` 两个 `webServer` 仅负责启动服务，串联 `web-e2e`（35 条）与 `app-shell-e2e`（13 条）合计 **48 条**全绿 |
| 云端 APK 工作流与文档 | `.github/workflows/build-android.yml`, `README.md`, `web/README.md` | 全量 Action 40 位 SHA 锁定并附版本号注释，最小 `contents: read` 权限，串联 `verify`、`android`（产出 Debug APK Artifact）与可选 `release`；更新根 `README.md` 与 `web/README.md` |

---

## 2. PR #12 合并同步与 PR #11 Copilot 6 项评审意见逐条核对表

### 2.1 PR #12 合并连带改动（§0）

| 项目 | 结论与改动 | 验证证据 |
|---|---|---|
| 合并 `origin/main @ 2717442` | 已执行 `git merge origin/main`（非 rebase），无任何合并冲突；`server/**` 保持对 `origin/main` 0 diff | `git diff --stat origin/main -- server/` 为空 |
| `app/e2e/static-server.mjs` 补齐 `quotaConfig`（§0.1） | 在 `createIcebergServer()` 显式传入 `quotaConfig: { max_turn_cost_usd, max_turn_tokens }`（默认 `0.01 / 4000`，支持 `E2E_APP_SHELL_MAX_TURN_COST_USD` / `E2E_APP_SHELL_MAX_TURN_TOKENS` 覆盖；远大于该 mock 单轮 ~240 tokens / `$0.0005` 且 `<= cap`），并在文件头注释写明上下界约束；`web/e2e/test-harness-server.mjs` 保持 `origin/main` 状态未重复修改 | `npm run test:e2e` 48/48 全绿且零 `[BUDGET_RESERVATION_OVERRUN]` 告警 |
| 更新陈旧单测基线数字（§0.2） | `README.md` 与本报告已同步更新：`server` 单测 `32 → 36`，`app` 单测 `20 → 23`，`npm test` 总数 `155 → 162`（`97 + 36 + 6 + 23`），Playwright E2E `48`（`web 35 + app 13`） | 见 §3 实跑输出 |

### 2.2 Copilot 评审 6 项问题逐条闭环（结论 + 改动 + 证据）

| # | 级别与问题 | 结论 | 具体改动 | 验证证据 |
|---|---|---|---|---|
| **1** | **高**：`res/values/styles.xml` 引用了不存在的 `@color/colorPrimary` / `colorPrimaryDark` / `colorAccent`，导致 AAPT 资源链接失败 | **确认属实，已修复** | 新增 `app/android/app/src/main/res/values/colors.xml` 定义固定十六进制色值（`#1A365D` / `#0F2342` / `#1D4ED8`，零外部资源，`styles.xml` 未重复改）；全量自查 `AndroidManifest.xml` 与 `res/**/*.xml` 中全部 `@color/*`、`@string/*`、`@style/*`、`@drawable/*`、`@mipmap/*`、`@xml/*` 引用均存在定义，并在 `app/test/scriptsValidation.test.ts` 新增单测第 22 条锁死资源完整性 | 单测 #22 通过 + 云端 CI `Build Debug APK`（`./gradlew assembleDebug`）实跑证据（见 §3.5） |
| **2** | **中**：`ExampleInstrumentedTest.java` 断言包名为 `"com.getcapacitor.app"`，与 `applicationId` `"app.icebergprobe.mobile"` 不一致 | **确认属实，已修复** | 将 `app/android/app/src/androidTest/java/com/getcapacitor/myapp/ExampleInstrumentedTest.java:24` 断言改为 `assertEquals("app.icebergprobe.mobile", appContext.getPackageName())`，保持 Java 目录与 `package` 声明一致；并在 `scriptsValidation.test.ts` 单测第 22 条自动校核其与 `app/build.gradle` 的 `applicationId` 一致 | 单测 #22 通过 + CI Gradle 编译通过 |
| **3** | **中（决策点）**：未注册 HTTPS App Links，工作台签发的 `https://` 短链不会唤起 APK | **按默认决策执行（不引入 HTTPS App Links，显式声明限制）** | ① 因 HTTPS App Links 依赖正式生产域名、服务端托管 `/.well-known/assetlinks.json` 及 `android:autoVerify="true"`，越出「服务端 0 diff」边界且触及 4a 令牌零残留契约，故保持仅注册自定义协议 `icebergprobe://app/{/, /s/*, /initiator, /initiator/*}`（排除 `/observer`）；② 将 `app/e2e/app-shell.spec.ts` 中全部深链输入统一对齐为 `icebergprobe://app/...` 并修正 `5-4` 用例标题；③ 在 `README.md` §5、`web/README.md` §5 与本报告 §4 明确写出当前浏览器打开行为与未来开启 App Links 的 4 项前置条件，全文零暗示「点击 https 短链直接打开 App」 | `README.md` §5、本报告 §4、E2E `5-4`~`5-6` & `5-13` 全绿 |
| **4** | **中**：`verify-android-manifest.mjs` 的 `ALLOWED_ANDROID_PERMISSIONS` 含未使用的 `ACCESS_NETWORK_STATE`，宽于「仅 INTERNET」策略 | **确认属实，已收紧** | ① 将 `ALLOWED_ANDROID_PERMISSIONS` 收紧为仅含 `'android.permission.INTERNET'`；② 在 `app/test/scriptsValidation.test.ts` 新增单测第 21 条断言 `[...ALLOWED_ANDROID_PERMISSIONS]` 深度等于 `['android.permission.INTERNET']` 且出现 `ACCESS_NETWORK_STATE` 立即抛错；③ 在本报告 §4 记录合并后库级 Manifest 的后续 `aapt2 dump permissions` 硬核验建议 | `verify-android-manifest.mjs` 通过 + 单测 #21 通过 |
| **5** | **中**：`nativeFetch.ts` 仅在无 `Cache-Control` 或 `init.cache === 'no-store'` 时覆写 `no-store`，调用方传 `Cache-Control: max-age=60` 会被透传 | **确认属实，已修复** | ① 修改 `app/src/nativeFetch.ts` `extractSanitizedRequestHeaders()`：无条件删除任何大小写形式的 `Cache-Control` 与 `Pragma` 头，彻底移除 `init?.cache` 条件分支，对所有原生 API 请求强制写入 `Cache-Control: no-store, no-cache, must-revalidate` 与 `Pragma: no-cache`；② 在 `app/test/nativeFetch.test.ts` 新增单测第 18 条，覆盖传入 `Cache-Control: public, max-age=60`、`Pragma: cache`、`Request` 对象小写头及 7 种 `init.cache` 模式（含 `default`/`reload`/`force-cache`），断言最终请求头恒为 `no-store` 且零 `max-age` | 单测 #18 通过 + E2E `5-1`~`5-13` 全绿 |
| **6** | **中**：`playwright.config.ts` 两个 `webServer` 并发执行 `npm run build` 读写同一份 `dist` 存在竞态 | **确认属实，已修复** | ① `playwright.config.ts` 中两个 `webServer.command` 改为纯启动服务：`node web/e2e/test-harness-server.mjs` 与 `node app/e2e/static-server.mjs`（保持 `reuseExistingServer: false`、`workers: 1`、`retries: 0` 不变）；② 根 `package.json` 的 `test:e2e` 改为单次串行前置构建同步：`npm run build && node app/scripts/sync-web.mjs && playwright test`；③ `.github/workflows/build-android.yml` 中 `verify` job 原本已先跑 `npm run verify`（含 `build` + `sync-web`）再跑 `npx playwright test`，无需重复加步骤 | `npm run test:e2e` 48/48 全绿（耗时由 1.8m 降至 50.3s） |

---

## 3. 真实执行输出（验收证据）

### 3.1 零改动边界核验（对比 `origin/main @ 2717442`）

```text
$ git diff --stat origin/main -- server/ packages/ evals/ web/src/
(空输出，0 diff)

$ git diff --stat origin/main -- web/
 web/README.md | 12 ++++++++++--
 1 file changed, 10 insertions(+), 2 deletions(-)
```

### 3.2 `npm run verify`（`typecheck` + 全包单测 `162/162` + `evals 15/15` + `sync-web --verify` + `verify-android-manifest`）

```text
$ npm run verify
> iceberg-probe@0.1.0 verify
> npm run typecheck && npm test && npm run test:evals && npm run build:web && node app/scripts/sync-web.mjs && node app/scripts/sync-web.mjs --verify && node app/scripts/verify-android-manifest.mjs

  - @iceberg/agent-core@0.1.0 test:  # tests 97  | # pass 97  | # fail 0
  - @iceberg/server@0.1.0 test:      # tests 36  | # pass 36  | # fail 0
  - @iceberg/web@0.1.0 test:         # tests 6   | # pass 6   | # fail 0
  - @iceberg/app@0.1.0 test:         # tests 23  | # pass 23  | # fail 0
    (npm test workspaces 合计: 97 + 36 + 6 + 23 = 162 / 162 pass, 0 fail)

  - iceberg-probe@0.1.0 test:evals:  # tests 15  | # pass 15  | # fail 0

[sync-web] synced 10 files -> /root/iceberg-probe/app/www (entry=/assets/index-BhPXRIbF.js, api_origin=https://api.iceberg-probe.example)
[sync-web] verified 10 files in /root/iceberg-probe/app/www (entry=/assets/index-BhPXRIbF.js, api_origin=https://api.iceberg-probe.example)
[verify-android-manifest] OK (/root/iceberg-probe/app/android/app/src/main/AndroidManifest.xml) permissions=[android.permission.INTERNET] usesCleartextTraffic=false
```

`@iceberg/app` 全部 23 条单测列表：

```text
ok 1  - §6.1 & §6.2: resolveDeepLink accepts whitelisted respondent and initiator cold-start routes
ok 2  - §0 #5 & §6.2 #3: resolveDeepLink rejects /observer and /observer/* to /
ok 3  - §6.2 #5: resolveDeepLink ignores non-whitelisted, traversal (..), encoded, overlong, and null-byte inputs
ok 4  - §6.3: resolveWarmDeepLink routes initiator via popstate, blocks observer, and defers warm /s/:token
ok 5  - §7.3: sanitizeShareText strips ics_, icb_, and /s/:token credentials from shared content
ok 6  - §5.1 #6: API_ORIGIN is a validated https:// build-time constant
ok 7  - §5.1 #1: rewrites relative /api/* URLs (preserving path and query string)
ok 8  - §5.1 #1: rewrites same-origin absolute URLs whose pathname starts with /api/
ok 9  - §5.1 #2: returns null for non-/api/ local assets and SPA routes
ok 10 - §5.1 #3: returns null for all cross-origin absolute and protocol-relative URLs
ok 11 - §5.1 #4: throws on .., %2e, %2f, %5c, backslashes, and null bytes
ok 12 - §5.1 #5: validateApiOrigin & rewriteApiUrl strictly reject http://, paths, query, hash, and trailing slash
ok 13 - §5.2 #1: pre-aborted AbortSignal rejects immediately with AbortError without touching bridges
ok 14 - §5.2 #2: non-API local asset and cross-origin URLs delegate verbatim to originalFetch
ok 15 - §5.2 #3 & #4: forwards /api/* to CapacitorHttp, strips Cookie/Referer, enforces no-store, and returns real Response
ok 16 - §5.2 #3: handles 204/205 null-body responses, object data, 404/500 errors, and rejects out-of-range status codes
ok 17 - §5.2 #5, #6, #7: mid-flight abort rejects immediately and discards late native response; timeout rejects with TypeError
ok 18 - §5.2 #4 (PR #11 Rework #5): unconditionally overrides caller Cache-Control/Pragma headers and init.cache modes with strict no-store
ok 19 - §4: syncWebAssets validates dist, preserves CSP verbatim, writes manifest, and detects tampering
ok 20 - §4: syncWebAssets rejects missing index.html, symlink escape, sourcemaps, secrets, and http:// origin without leaving partial outDir
ok 21 - §8.2: verifyAndroidManifest passes real manifest and rejects forbidden permissions or cleartext traffic
ok 22 - §8.2 (PR #11 Rework #4): ALLOWED_ANDROID_PERMISSIONS strictly equals [android.permission.INTERNET] and rejects ACCESS_NETWORK_STATE
ok 23 - §8 (PR #11 Rework #1 & #2): all AndroidManifest & res XML @color/@string/@style/@drawable/@mipmap/@xml references exist and ExampleInstrumentedTest matches applicationId
1..23
# tests 23 | # pass 23 | # fail 0
```

### 3.3 `npm run test:e2e`（单次构建同步 + 48 条 Playwright E2E 全绿）

```text
$ npm run test:e2e
> iceberg-probe@0.1.0 test:e2e
> npm run build && node app/scripts/sync-web.mjs && playwright test

[sync-web] synced 10 files -> /root/iceberg-probe/app/www (entry=/assets/index-BhPXRIbF.js, api_origin=https://api.iceberg-probe.example)

Running 48 tests using 1 worker
  - [web-e2e]       1..35 passed (Step 4b 20 条 + Step 4a 15 条)
  - [app-shell-e2e] 36..48 passed (Step 5 模拟桥 13 条)

  48 passed (50.3s)
```

### 3.4 云端 GitHub Actions `Build Debug APK`（`./gradlew assembleDebug`）真实构建证据

本机无 JDK / Android SDK（`ANDROID_HOME=unset`），推送返工提交 `d950d5c` 至 PR #11 后由 GitHub Actions 云端实跑通过，真实构建记录与产物元数据如下：

- **Workflow Run**：`47654269486`（`https://github.com/softkk126forliu/iceberg-probe/actions/runs/47654269486`，`status=completed` / `conclusion=success`）

```text
=== JOB: Verify Workspace & E2E (id=146097008671) status=completed conclusion=success ===
  [2] Checkout repository: completed / success
  [3] Setup Node.js 22 LTS: completed / success
  [4] Install dependencies: completed / success
  [5] Run full workspace verification (typecheck, unit tests, evals, sync, manifest): completed / success
  [6] Install Playwright Chromium: completed / success
  [7] Run Playwright E2E (4a + 4b + App Shell): completed / success

=== JOB: Build Debug APK (id=146097575158) status=completed conclusion=success ===
  [2] Checkout repository: completed / success
  [3] Setup Node.js 22 LTS: completed / success
  [4] Setup Java Temurin 17: completed / success
  [5] Cache Gradle packages & wrapper: completed / success
  [6] Install npm dependencies: completed / success
  [7] Build web production bundle: completed / success
  [8] Sync web bundle & boot loader into app/www: completed / success
  [9] Sync Capacitor Android native project: completed / success
  [10] Verify AndroidManifest permissions & HTTPS policy: completed / success
  [11] Assemble Debug APK (./gradlew assembleDebug --no-daemon): completed / success
  [12] Upload Debug APK artifact: completed / success
  [13] Check optional release signing secret availability (boolean only, never echo secret): completed / success

=== JOB: Build Signed Release APK (Optional) (id=146098081948) status=completed conclusion=skipped ===

=== ARTIFACTS ===
{
  id: 15989332880,
  name: 'iceberg-probe-debug-75057b7a440dd8f2e2272fdc9fd2843b3aab6481',
  size_in_bytes: 3527304,
  expired: false,
  created_at: '2026-12-06T13:22:33Z'
}
```

---

## 4. 架构限制声明、`open_questions` 与后续加固项

1. **自定义协议深链范围与未注册 HTTPS App Links 限制（返工项 #3 必读声明）**：
   - 当前 `AndroidManifest.xml` **仅注册**自定义协议 `icebergprobe://app`（覆盖 `/`、`/s/*`、`/initiator`、`/initiator/*`），**未注册**任何 `https://` App Links；
   - 从发起人工作台复制或二维码分享出的 `https://<host>/s/<token>` 链接在手机端点击后**由系统浏览器打开 Web 受访端**，**不会**唤起本 APK；
   - `/observer` 在任何入口下均永不进入 APK 可达路径；
   - 未来若要开启 HTTPS App Links 的前置条件：① 确定正式生产域名；② 在该域名服务端托管签名指纹文件 `/.well-known/assetlinks.json`；③ 在 `<intent-filter>` 启用 `android:autoVerify="true"`；④ 重新复核 Step 4a 一次性短链令牌零残留契约。
2. **合并后 APK 权限的二次硬核验建议（返工项 #4 备注）**：
   - `app/scripts/verify-android-manifest.mjs` 静态审计的是 `app/android/app/src/main/AndroidManifest.xml` 源文件（现已严格锁死仅允许 `android.permission.INTERNET`）；虽然当前已逐一核查 `@capacitor/{android,app,keyboard,share}` 6.x 库级 `AndroidManifest.xml` 均为空权限，但若未来升级第三方原生插件，Gradle Manifest Merger 仍可能从依赖 AAR 合并额外权限。建议后续迭代在 CI `android` job 产出 APK 后追加一步 `aapt2 dump permissions app-debug.apk` 断言最终合并产物同样仅含 `android.permission.INTERNET`。
3. **Warm `/s/:token` 运行态短链重入（沿用初始决策）**：
   - 冷启动 `icebergprobe://app/s/:token` 已完整支持兑换与地址栏擦除；运行态 `icebergprobe://app/initiator/**` 已通过 `replaceState + popstate` 无刷新支持；运行态 `/s/:token` 因受访端 `<App />` 已挂载时只读初次挂载路径，为保住 `web/src/**` 0 diff 与地址栏零令牌残留暂不覆盖（若后续启用，仅需在 `web/src/App.tsx` 监听 `popstate` 同步执行 `scrubTokenFromBrowserUrl()` + `rotateSessionGeneration()` + `redeemShortLink()`）。
4. **生产 API Origin 变量与 Release 签名 Secrets 名称**：
   - CI 读取仓库 Variable `vars.ICEBERG_API_ORIGIN`（未配时回退占位 `https://api.iceberg-probe.example`）；
   - 可选 `release` job 读取 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 四项 Secrets（未配时自动跳过 `release` job，不影响工作流全绿）。
