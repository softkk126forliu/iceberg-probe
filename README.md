# Iceberg Probe — 会前 23 小时意图摸底探针

**Iceberg Probe** 是一套面向一对一深度沟通（管理者 1-on-1、教练辅导、合作对齐）的**非审讯式会前意图梳理系统**。系统基于手写可读的**六层智能体架构**（感知判别 → 显式状态 → 确定性图路由 → 窄权限生成 → 硬护栏与独立审查 → 逐节点显式核准脱敏编译），帮助受访者在免登录条件下理清表层说法（Surface A）背后的核心诉求（Core B），并在严格 **Default Opt-Out（默认不共享、逐节点勾选、WYSIWYG 预览、随时可撤回）** 的安全边界下向发起人交付脱敏简报。

> **合规声明**：本工具仅用于会前沟通要点与表达梳理，不属于医疗器械、心理诊断或临床心理治疗服务。当检测到潜在危机信号时，系统在数据源级无条件清空内容并立即停止生成简报，仅展示专业心理援助热线。

---

## 1. 仓库目录结构（Monorepo Workspaces）

```text
iceberg-probe/
├── packages/
│   └── agent-core/          # Step 1: 纯 TypeScript 六层智能体内核（零黑盒框架依赖，97 单测）
├── evals/                   # Step 2: 离线轨迹与对抗评测套件（A/B/C 三集 + 4-Persona 冒烟，15 单测）
├── server/                  # Step 3a/3b/3c: node:sqlite + HTTP 服务端（租户隔离/一次性短链/核准状态机，36 单测）
├── web/                     # Step 4a/4b: 移动端优先双角色前端（受访端 + 发起人工作台 + 精简 X-Ray，6 单测 + 35 E2E）
├── app/                     # Step 5: Capacitor 6 Android 原生壳、CapacitorHttp 适配层与模拟桥 E2E（23 单测 + 13 E2E）
│   ├── android/             # Capacitor 生成的 Android 原生工程（仅申请 INTERNET，禁明文 HTTP）
│   ├── ios/                 # Capacitor iOS 工程及无 Cookie 的原生 HTTP 桥
│   ├── scripts/             # sync-web.mjs（资产同步 + SHA-256 清单 + CSP 断言）与 AndroidManifest 权限校验
│   ├── src/                 # httpAdapter / nativeFetch / deepLink / shareBridge / runtimeBoot
│   ├── test/                # Node 原生单测（纯函数与构建期安全校验）
│   └── e2e/                 # 模拟 Capacitor 原生桥的 Chromium Playwright E2E
└── .github/workflows/
    └── build-android.yml    # SHA 锁定的全量回归 + 云端 Debug / 可选签名 Release APK 构建工作流
```

---

## 2. 环境要求与快速开始

- **Node.js**：`22.x LTS`（`>=22.13.0 <23.0.0`）
- **npm**：`>=10.0.0`
- 本机开发与全部单测/E2E **不依赖** JDK / Gradle / Android SDK（原生 APK 编译在 GitHub Actions 云端完成）。

### 2.1 安装与构建

```bash
npm ci
npm run build
```

### 2.2 本地启动服务端与 Web 端

```bash
# 1. 启动后端 API 服务（默认 127.0.0.1:8787；未配置 OPENROUTER_API_KEY 时可使用测试内存/Mock 模式）
cp .env.example .env
npm run start:server

# 2. 启动前端生产静态与同源反代服务（默认 127.0.0.1:4173，带防点击劫持 CSP 头）
npm run build:web
API_UPSTREAM=http://127.0.0.1:8787 npm run start --workspace=@iceberg/web
```

---

## 3. 全量回归与验证命令

```bash
# 一键全量校验（typecheck + 全包单测 + evals + Web 资产、Android 清单与 iOS plist 校验）
npm run verify

# 分项执行
npm run typecheck                             # 全仓 TypeScript 严格类型检查
npm test                                      # workspaces 单测（agent-core 97 + server 36 + web 6 + app 23 = 162）
npm run test:evals                            # 评测套件单测（15 条）
node app/scripts/sync-web.mjs                 # 同步 web/dist -> app/www 并生成 __app/manifest.json
node app/scripts/sync-web.mjs --verify        # 独立校验 app/www 文件完整性与 SHA-256 清单
node app/scripts/verify-android-manifest.mjs  # 校验 Android 严格单权限白名单（仅 INTERNET）与禁明文 HTTP
npm run test:e2e                              # 构建 + 同步 + 全量 E2E（Step 4a 15 + Step 4b 20 + Step 5 App 壳 13 = 48）
```

---

## 4. Capacitor 6 Android 壳架构与云端 APK 构建

### 4.1 为什么采用「打包 Web 资产 + CapacitorHttp 原生桥」架构

为彻底保住服务端零改动（无 CORS 放开）与 Step 4a/4b 的三道防令牌外泄防线（`connect-src 'self'` CSP、前端拒绝跨域 `apiBase`、无本地持久化存储），`app/` 采用如下安全设计：

1. **零内联脚本启动链（`/__app/boot.js`）**：`sync-web.mjs` 在完全保留 `<meta http-equiv="Content-Security-Policy">` 与 `<meta name="referrer" content="no-referrer">` 逐字不变的前提下，将入口模块切换为 `/__app/boot.js`，按严格顺序完成：① **同步**挂载 `nativeFetch` → ② 带 1500ms 硬超时解析冷启动 deep link（并拦截 `/observer` 回退到 `/`） → ③ 动态 `import()` Vite 入口包。
2. **严格受控的原生 HTTP 转发（`httpAdapter.ts` + `nativeFetch.ts`）**：
   - `API_ORIGIN` **唯一来源于构建期常量**（环境变量 `ICEBERG_API_ORIGIN`，强制校验 `https://`、无路径/查询串/尾斜杠），绝不从 URL、deep link、存储或 `postMessage` 读取。
   - 仅改写同源 `/api/*` 请求至 `${API_ORIGIN}/api/*`；本地静态资产走 WebView 原生加载；跨域绝对 URL 一律返回 `null`（交由 WebView CSP 阻断，绝不带 `Authorization` 转发至第三方）。
   - 显式剥离 `Cookie` / `Referer`，禁用重定向（`disableRedirects: true`），并在 `MainActivity.java` 原生层关闭 `CookieHandler` 与 `CookieManager`；支持 `AbortSignal` 预中止与在途中止（迟到原生响应严格丢弃）。
3. **令牌零落盘**：不使用 `@capacitor/preferences`、SQLite 或 Keychain 持久化任何 `ics_` 会话令牌、`icb_` 凭证、短链令牌或对话正文；`@capacitor/share` 分享洞察卡与已核准简报前强制执行凭证模式脱敏扫描。

### 4.2 本地同步与云端 CI 构建

```bash
# 指定生产 HTTPS API 源站同步 Web 资产到 app/www 并更新 Capacitor Android 工程
ICEBERG_API_ORIGIN=https://your-api.example.com npm run sync:web
npm --prefix app exec cap sync android
```

GitHub Actions 工作流 `.github/workflows/build-android.yml` 在每次 `push`（`main`）、`pull_request` 或手动触发时自动运行：
- **`verify` Job**：跑完 `npm run verify` 与全量 Playwright E2E。
- **`android` Job**：使用 Node 22 LTS + Java Temurin 17 构建未签名/调试版 `iceberg-probe-debug-<sha>` APK Artifact（可通过 GitHub 仓库 `Variables` 配置 `ICEBERG_API_ORIGIN`）。
- **`release` Job（可选）**：当仓库配置齐备 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 四项 Secrets 且位于 `main` 或手动触发时自动编译签名 Release APK，签完立即销毁临时密钥库；未配置 Secrets 时自动跳过且不使工作流失败。

---

### 4.3 iOS 工程

在 macOS 上安装 Xcode、CocoaPods、Node 22 后执行：

```bash
npm ci
ICEBERG_API_ORIGIN=https://your-api.example.com npm run sync:web
npm run verify:ios
npm run cap:sync:ios --workspace=@iceberg/app
open app/ios/App/App.xcworkspace
```

选择模拟器或配置 Apple 开发团队后运行。`ICEBERG_API_ORIGIN` 编译进应用，是公开配置而非密钥；未设置时使用不可用于生产的示例域名。切勿将服务端 LLM API key 或签名证书打包进应用。

iOS 使用 `capacitor://localhost` 加载本地资源，API 请求经 `IcebergHttp` 的临时 URLSession 发送，不保存 Cookie、不跟随重定向；其他适配层与 Android 共用。`npm run verify:ios` 检查 ATS、权限声明、URL scheme 和追踪配置。`.github/workflows/build-ios.yml` 构建未签名的模拟器应用并运行 WebKit 模拟桥测试；该测试不等同于真实 WKWebView 或设备验证。Actions 产物 `iceberg-ios-home` 是模拟器首页截图，`iceberg-ios-simulator` 中的 zip 包含模拟器 `App.app`，可在 Mac 的 iOS Simulator 安装或手动上传至支持 iOS Simulator 包的预览服务。该包不是 IPA，不能安装到实体 iPhone；交互功能需要配置可访问的 HTTPS API。

**发布前仍需完成**：配置真实 API 域名、Apple 签名与 App Store Connect、正式图标和启动图、隐私政策及隐私申报，验证真机网络/键盘/分享/深链及安全策略，再执行签名归档和 TestFlight 分发。当前仅注册 `icebergprobe://app/...` 自定义协议，不会自动打开 HTTPS 短链；Universal Links 需要确认域名、配置 Associated Domains 与托管 AASA。自定义协议可能被其他应用注册，不应作为可信身份来源。原生工程的最低 iOS 版本为 13.0，正式支持范围需要真机验证。

## 5. 已知限制（Known Limitations）

1. **APK 深链仅注册自定义 Scheme（未注册 HTTPS App Links）**：
   - 当前 `AndroidManifest.xml` 仅声明自定义协议 `icebergprobe://app`（覆盖 `/`、`/s/*`、`/initiator`、`/initiator/*`），**未注册** `https://` App Links；
   - 因此从发起人工作台复制或二维码分享出的 `https://<host>/s/<token>` 受访端短链在手机上点击后会**由系统浏览器直接打开 Web 受访端**，**不会**自动唤起本 APK；
   - `/observer` 在任何入口下均永不进入 APK 可达路径；
   - 若未来需要支持点击 `https://` 短链直接唤起 APK（Android App Links），前置条件包括：确定正式生产域名、在该域名服务端托管签名指纹文件 `/.well-known/assetlinks.json`、为 `<intent-filter>` 开启 `android:autoVerify="true"`，并重新复核 Step 4a 一次性短链令牌零残留契约。
2. **运行态（Warm）`/s/:token` 短链重入**：通过自定义 scheme 冷启动 `icebergprobe://app/s/:token` 已完整支持兑换与地址栏即时擦除；若 App 已处于受访端挂载态时收到新的 `/s/:token` 链接，为避免改动 `web/src/**` 或在未重挂载情况下把短链令牌滞留于 `location.href`，当前版本对运行态 `/s/:token` 不做静默覆盖（详见 `TASK_step5-report.md` `open_questions` #1；运行态 `icebergprobe://app/initiator/**` 已通过 `replaceState + popstate` 完整支持）。
3. **不支持纯离线 / 客户端直连 LLM（BYOK）模式**：遵循「前端与 APK 不持有 OpenRouter API Key」的安全基线，所有模型推理与护栏审计均在受控服务端完成；服务端 CLI 启动须显式注入 `ICEBERG_MAX_TURN_COST_USD` 与 `ICEBERG_MAX_TURN_TOKENS` 单轮硬上界环境变量。
4. **观察者自查通道（`/observer`）不在 APK 内开放**：`/observer` 属于项目负责人开发自查用的非产品功能，在 Android 壳内冷启动、直接路由与运行态深链均会被静默重定向回受访端根路径 `/`。
5. **单轮未核准感知日志不向发起端开放**：X-Ray 透视台仅展示已核准简报公开收敛信号与账户级用量汇总，不暴露受访者未核准的单轮防御姿态判别或护栏拦截原文。
