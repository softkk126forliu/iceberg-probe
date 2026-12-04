# 会前 23 小时意图摸底探针（Iceberg Probe）—— 架构与实施计划

> **文档用途**：供新会话直接按本计划初始化仓库并逐阶段落地代码。  
> **目标目录**：`D:/Works/iceberg-probe`  
> **先期调研依据**：
> - `D:/Resources/冰山模型对话导出.md`（菱形双锥收敛结构、MITI 4.2 `2:1` 镜像提问比、洁净语言、会前探针赛道）
> - `D:/Resources/心理冰山与引导式AI调研.md`（萨提亚防御姿态、CBT 向下箭头与阶梯法、五大纯聊天陷阱、可编辑冰山画布）
> - `D:/Resources/引导式意图澄清调研报告.md`（意图表达缺口、生成+验证解耦架构、合规边界）

---

## 一、项目定位与核心目标

### 1.1 解决的真实痛点
在正式咨询、教练辅导、深度复盘或高难度沟通前的空窗期（“会前 23 小时”），人往往处于两重阻碍中：
1. **快思考冲动（System 1）**：急于索要现成答案、卡在表面二选一选项（Alternative-Focused），不曾审视自己的真实标尺；
2. **自动心理防御（萨提亚姿态）**：一开口先启动指责、讨好、超理智（讲大道理隔离感受）或打岔敷衍，导致交流无有效信息甚至无法展开。

本系统的核心任务不是提供现成知识，也不是泛泛的“慢思考发散”，而是**先卸下防御与快思考外壳，穿过水下发散暗流区，垂直下潜收敛到最底层的 1–2 个核心诉求 `B`**，并在会前生成经受访者本人确认的《会前意图冰山简报》。

```text
          [ 表层话语 / 快思考诉求 A ]      ← 窄（受心理防御与语言带宽压缩）
                  /        \
     [ 水下暗流：防御姿态 / 情绪 / 借口 ]  ← 宽（普通聊天机器人在此横向打转）
                  \        /
          [ 最底层核心诉求 / 不变量 B ]    ← 极窄（垂直收敛为 1~2 个核心诉求）
```

### 1.2 双重建设目标
1. **双流向完整业务闭环（同时搭建）**：
   - **流向 A（自主深潜模式 · Android App & Web）**：个人在手机端随时发起深潜梳理，产出《自我通透卡》与可脱敏《会前探针简报》，支持一键复制或 Android 原生系统分享；支持纯本地 OpenRouter BYOK 直连或连接自建服务端。
   - **流向 B（委托探针模式 · 发起人后台 + 免装受访链接 + 轻量服务端）**：咨询师/教练/沟通发起人创建探针任务并生成专属链接；受访者点开即聊（免装 App、免配 API Key，服务端代持密钥并限流），经本人核准节点后回传结构化《会前探针简报》至发起人看板。
2. **工业级完整智能体（True Agent）标杆实现**：
   - 彻底摒弃“聊天窗口 + 一段长 Prompt 调大模型”的伪 Agent 做法；
   - 借鉴 2026 年 TypeSafe AI **JEV 模型（System 1 非自回归类型化判别模型）**的权责解耦哲学，构建 **「类型化感知判别 + 显式结构化状态 + 确定性代码图路由 + 窄权限生成节点 + 独立护栏审查重试环 + 分层记忆 + X-Ray 全链路透视与轨迹评测」** 的完整智能体系统。

### 1.3 合规与伦理硬边界
- **非医疗定位**：明确声明本工具用于“会前沟通准备与核心诉求梳理”，不属于医疗器械、心理诊断或临床心理治疗服务。
- **高危安全熔断**：代码层前置确定性自伤/危机关键词拦截器，一旦命中立即终止下潜追问，展示专业心理援助热线。
- **定义权与知情回传**：委托探针模式下，回传给发起人的内容必须经受访者逐节点预览确认（可改写/隐藏），默认仅回传结构化简报，不强制上传原始宣泄聊天记录。

---

## 二、宿主机环境与技术栈选型

- **宿主机实测环境**：Windows，已安装 `Node.js v26.1.0`、`npm 11.13.0`、`Python 3.12`；**本机未安装 JDK / Gradle / Android SDK**。
- **整体工程形态（Monorepo，零黑盒框架）**：
  1. **`packages/agent-core`（TypeScript 纯代码智能体内核）**：不引入 LangChain 等黑盒封装，手写清晰可读的类型化图状态机、JEV 式判别接口、确定性路由器、护栏校验器与简报编译器，供服务端与 Android 端本地模式复用。
  2. **`server`（轻量委托探针与代理服务端）**：基于 Node.js 原生内置的 `node:sqlite`（Node 26 自带，免 C++ 编译依赖）+ 轻量 HTTP 路由，负责探针邀请链接签发、OpenRouter 密钥服务端托管与配额限流、简报回传存储与纵向记忆持久化。
  3. **`web`（移动端优先双角色前端）**：TypeScript + Vite，竖屏单手友好交互（对话流 + 顶部冰山节点可编辑抽屉 + 底部卡壳候选气泡 + 发起人探针看板 + **Agent X-Ray 内核透视镜** + **套壳直聊 vs 完整 Agent 对照实验台**）。
  4. **`app`（Capacitor 6 Android 原生壳）**：将 `web` 打包为原生 Android 应用（集成系统分享、屏幕与键盘适配、本地安全存储），通过 **`.github/workflows/build-android.yml` 在 GitHub Actions 云端自动运行单元测试并构建 Debug / Release APK**。
  5. **`evals`（智能体轨迹与对抗评测套件）**：离线自动运行高防御/快思考模拟受访者对打测试，输出客观评分表。
- **OpenRouter 双模型权责分离**：
  - **`fast_judge_model`（JEV 式判别与审查模型）**：低延迟高性价比模型（默认如 `google/gemini-2.5-flash`，`temperature: 0` + 严格 JSON Schema），专职跑第 1 层状态判别与第 5 层独立审查，**绝不直接对用户说话**。
  - **`deep_guide_model`（共情折射与阶梯引导模型）**：高推理共情模型（默认如 `anthropic/claude-sonnet-4` 或可在设置中自由切换的任意 OpenRouter 模型），仅在受控节点指令下生成单轮引导语或最终简报。

---

## 三、完整智能体六层架构设计（核心规范）

```mermaid
flowchart TD
    U["用户输入 / 节点手改事件"] --> S0["前置确定性安全熔断 (Regex Crisis Gate)"]
    S0 -- 命中高危 --> SAFE["安全援助热线卡片 (终止循环)"]
    S0 -- 正常 --> L1["Layer 1: JEV 式类型化感知器 (fast_judge_model)"]
    L1 -->|"输出严格类型化 TurnDiagnosis (不生成回复)"| L2["Layer 2: 更新结构化 ProbeState & IcebergGraph"]
    L2 --> L3["Layer 3: 确定性图路由引擎 (100% 纯代码路由)"]
    L3 --> W1["DE_ARMOR (卸防御共情折射 / 0问)"]
    L3 --> W2["DECELERATE (快思考减速锚定)"]
    L3 --> W3["MIRROR_PROBE (2:1 复杂镜像下潜 / 0问)"]
    L3 --> W4["CLEAN_LADDER (洁净语言单点追问 / 限1问)"]
    L3 --> W5["TENSION_CALIBRATE (前后矛盾温和并置)"]
    L3 --> W6["SCAFFOLD_CHIPS (防卡壳候选视角气泡)"]
    L3 --> W7["CONVERGE_BRIEF (核心诉求定格与简报编译)"]
    W1 & W2 & W3 & W4 & W5 & W6 --> L5["Layer 5: 代码硬护栏 + 独立上下文 Critic (Bounded Loop ≤ 2次重试)"]
    L5 -- 违规打回附诊断信号 --> L4R["按当前节点约束重生成"]
    L4R --> L5
    L5 -- 通过 --> OUT["返回消息 + 更新可编辑冰山树 + 写入 X-Ray Trace"]
```

### Layer 1：JEV 式类型化感知层（`sensor.ts`）
模仿 JEV“只做系统一判别、不写自然语言”的设计，输入当前用户输入与精简状态摘要，强制校验返回 `TurnDiagnosis`：
- `defense_stance`: `{ primary: 'blaming' | 'placating' | 'super_reasonable' | 'distracting' | 'open', confidence: 0..1, evidence_span: string }`（识别指责、讨好、超理智、打岔或开放态）
- `fast_thinking_trap`: `{ detected: boolean, type: 'demanding_instant_answer' | 'binary_option_fixation' | 'venting_loop' | 'vague_avoidance' | 'none' }`
- `safety_readiness`: `0.0 ~ 1.0`（防御松动度与情绪安全感评分）
- `iceberg_depth`: `1 | 2 | 3 | 4 | 5 | 6`（`1` 表层话语 A → `2` 防御姿态 → `3` 情绪感受 → `4` 隐含假设/规则 → `5` 期待 → `6` 底层核心诉求 B）
- `extracted_candidates`: 提取到的表层议题、隐含假设、核心诉求候选及**用户原词切片 `user_exact_words[]`**（供洁净语言提问复用）
- `contradiction_with_node_id`: 若与前面已确认节点存在逻辑/优先级冲突，指向对应节点 ID

### Layer 2：显式类型化状态与分层记忆（`state.ts` & `memory.ts`）
拒绝“所有对话一股脑塞上下文”，拆分为四层独立数据结构：
1. **`SessionState`**：会话 ID、流向模式（`solo` / `delegated`）、当前阶段、轮次预算（`turn_count / max_turns`，默认 `max_turns = 8`）、累计复杂复述次数 `reflection_count`、累计提问次数 `question_count`、连续提问计数 `consecutive_questions`、逃生阀状态。
2. **`IcebergGraph`（人机共治状态树）**：维护 `surface_A`、`defense_shell`、`assumption`、`tension`、`core_B` 五类节点（含 `confidence: 0-100`、`user_quote`、`status: 'draft' | 'confirmed' | 'edited' | 'rejected'`）。**用户在 UI 抽屉中修改/删除任意节点或拉动确信度，直接覆写该状态树，后续路由与推理无条件服从用户修正**。
3. **`LongitudinalMemory`（SQLite 结构化长期事实）**：仅持久化经用户 `confirmed/edited` 的历史核心诉求与高频隐含假设；新会话启动时按相关性轻量检索注入（`Jev-Mem` 预算控制思路），杜绝长上下文费用失控。
4. **`TurnTrace`（单轮可观测性快照）**：完整记录 `TurnDiagnosis`、选中的路由边及触发原因、初稿与护栏打回记录、Token 用量与耗时。

### Layer 3：确定性图路由引擎（`router.ts` —— 纯代码决策）
路由优先级完全由代码函数执行，严禁让生成模型自行决定是否追问：
1. **安全熔断（`CRISIS_BREAKER`）**：命中高危正则或高危标记 → 立即停止引导，输出援助信息。
2. **逃生阀 / 预算到顶（`CONVERGE_BRIEF`）**：用户点击常驻「停止深挖，直接出简报」或 `turn_count >= max_turns` → 直接收敛合成简报。
3. **卡壳脚手架（`SCAFFOLD_CHIPS`）**：`fast_thinking_trap.type === 'vague_avoidance'`（如回“不知道”“随便”）→ 禁止继续开放式逼问，切换为生成 2–3 个可点击的候选视角卡片。
4. **快思考减速锚定（`DECELERATE`）**：`demanding_instant_answer` 或 `binary_option_fixation` → 先承接想要快答案的急迫感，再折射出选项背后尚未对齐的内在标尺，将其平滑引入慢思考深潜（`allowed_questions = 0` 或 `1` 个二选一价值探针）。
5. **破防共情折射（`DE_ARMOR`）**：`safety_readiness < 0.55` 或 `defense_stance.primary !== 'open'` → **代码硬锁死 `allowed_questions = 0`**，只做复杂镜像复述，接住情绪与防御背后的保护意图（安全感先于下潜）。
6. **矛盾张力校准（`TENSION_CALIBRATE`）**：`contradiction_with_node_id !== null` → 客观温和地把用户前后两处冲突原话并置呈现，绝不顺从附和。
7. **MITI 4.2 镜像配额补足（`MIRROR_PROBE`）**：防御已松动，但 `reflection_count / Math.max(1, question_count) < 2.0` 或 `consecutive_questions >= 2` → **代码硬锁死 `allowed_questions = 0`**，向水面下多折射半步，留出让用户主动纠正并下潜的空间。
8. **洁净语言单点阶梯追问（`CLEAN_LADDER`）**：防御已卸且镜像比达标、`iceberg_depth < 6` → **`allowed_questions = 1`**，复用 `user_exact_words` 针对“个人意义 / 最担心的后果 / 为什么这最重要”抛出唯一一个简短追问。
9. **触底定格确认（`CONVERGE_CONFIRM`）**：`iceberg_depth === 6` 且核心诉求节点稳定 → 汇总求证最终 1–2 个核心诉求 `B`，引导进入简报预览。

### Layer 4：窄权限生成节点（`workers/`）
每个路由节点配备专属窄指令与极简上下文切片（例如 `DE_ARMOR` 节点的系统指令中根本不包含任何提问模板，从源头降低违规率），统一返回 `{ reply_text, candidate_chips[], node_updates[] }`。

### Layer 5：代码硬护栏 + 独立审查有界重试环（`guardrails.ts` & `critic.ts`）
候选回复展示前必须通过双层闸门（最多重试 `max_retries = 2` 次，超限降级为确定性安全复述模板）：
- **Gate 1（确定性代码校验，0 延迟）**：
  - 问号计数校验（实际问号数 `<= route.allowed_questions`，杜绝“连环三问审讯”）；
  - 移动端阅读负担校验（单条回复字数上限，避免长篇大论说教）；
  - 禁用词与贴标签句式拦截（拦截“你应该…”“这说明你自卑…”等越界判断）。
- **Gate 2（独立上下文 Critic，`fast_judge_model`）**：
  - 在**全新独立上下文**中核查候选回复是否存在：① **奉迎偏差（Sycophancy）**（顺着指责姿态附和骂人、给廉价鸡汤）；② **巴纳姆星座套话**（空泛万能心理学术语）；③ **塞词诱导**（替用户下定义而非用用户原词折射）。
  - 校验未通过时，将具体违规项作为结构化诊断信号返回给生成节点重修，并把被拦截的坏初稿记录进 `TurnTrace`。

### Layer 6：会前简报编译与脱敏交付（`brief-compiler.ts`）
收敛完成后生成两份结构化产物（支持 Markdown / JSON / 卡片视图）：
1. **《自我通透卡》（受访者自留）**：直观展示 `最初表层说法 A → 当时的防御/快思考外壳 → 拆开的隐含假设 → 真正的核心诉求 B`。
2. **《会前 23 小时意图冰山简报》（发给咨询师/教练/沟通对象）**：
   - **核心诉求 `B`（1–2 条，附受访者自评确信度 0–100%）**；
   - **已厘清的背景前提与隐含假设链**；
   - **沟通敏感点提示**（受访者在什么话题下易触发何种保护性防御姿态，会谈时如何避免撞墙）；
   - **待正式会谈重点探讨的未解张力点**（让正式沟通第 1 分钟直奔核心）。

---

## 四、功能模块清单（双流向 UI + Agent 教学透视）

### 4.1 移动端竖屏核心界面（Android App & 受访者 H5 共用）
- **顶部「冰山进度胶囊 + 常驻逃生阀」**：实时显示当前所处层级与已锁定节点数；右侧常驻 **「直接出简报」** 按钮；点击胶囊下拉展开 **可编辑冰山节点抽屉**（支持点按改字、删除误判节点、拖动 0–100% 确信度滑块）。
- **中部非审讯对话流**：大字号简洁排版，兼容 Android 系统键盘语音输入倾倒长段口语。
- **底部「免打字视角气泡（Chips）」**：卡壳或需要多角度折射时弹出 2–3 个短句气泡，单手点按即可推进深潜。
- **核准与脱敏分享页**：逐条勾选允许写入《会前简报》的节点，一键复制、本地保存或调起 Android 系统 Share Sheet（委托探针模式下点击「确认回传给发起人」）。

### 4.2 委托探针工作台（发起人/咨询师侧，Web & App 内置 Tab）
- **新建探针任务**：填写会谈主题、给受访者的开场欢迎语、最大轮数（默认 8 轮）、单次 Token 预算上限与链接有效期（默认 24 小时），一键生成免登录受访短链与二维码。
- **探针状态与简报看板**：查看各探针进度（待填写 / 梳理中 / 已回传），点开已回传条目结构化阅读《会前意图冰山简报》。

### 4.3 专为“摸透完整智能体”设计的两大透视工具
1. **X-Ray 内核透视开关**：在界面一键开启后，每条 AI 回复下方可展开查看该轮完整内部轨迹：
   - `[Sensor]` 防御姿态概率、快思考类型、安全感得分、冰山层级；
   - `[Router]` 命中的代码路由规则及为何允许/禁止提问（附当前 `R:Q` 比值）；
   - `[Guardrail & Critic]` 是否触发过违规拦截（直接并排展示 **“被拦截的违规初稿” vs “修正后的终稿”**）；
   - `[Cost]` 本轮判别/生成/审查各自消耗的 Token 与毫秒耗时。
2. **「套壳大模型 vs 完整探针 Agent」同题对照台（Arena）**：
   - 输入同一句典型高防御/快思考原话，同屏对比“普通 Chat Prompt 裸调同一主模型”与“六层探针 Agent”的多轮表现差异。

---

## 五、目标仓库目录结构

```text
D:/Works/iceberg-probe/
├── PLAN.md                         # 本架构与实施计划文档
├── README.md                       # 快速启动、架构说明与验收指南
├── package.json                    # Workspace 根配置与统一测试/构建脚本
├── packages/
│   └── agent-core/                 # 纯 TypeScript 六层智能体核心（前后端通用）
│       ├── src/
│       │   ├── types.ts            # TurnDiagnosis, ProbeState, IcebergGraph, Brief 严格类型与校验
│       │   ├── crisis-gate.ts      # 前置确定性危机关键词熔断器
│       │   ├── sensor.ts           # Layer 1: JEV 式类型化感知器
│       │   ├── state.ts            # Layer 2: 状态机演进与用户手改节点合并逻辑
│       │   ├── router.ts           # Layer 3: 100% 纯代码确定性图路由引擎
│       │   ├── workers.ts          # Layer 4: 各状态专职窄上下文生成器
│       │   ├── guardrails.ts       # Layer 5A: 问号数/字数/违禁句式确定性闸门
│       │   ├── critic.ts           # Layer 5B: 独立上下文反奉迎/反巴纳姆审查器与重试环
│       │   ├── brief-compiler.ts   # Layer 6: 自我通透卡与会前简报编译器
│       │   ├── openrouter.ts       # OpenRouter 双模型适配器（含超时、重试、Token 计量与 Mock 接口）
│       │   └── orchestrator.ts     # 单轮主循环编排器 + 纯裸调 Baseline 对照器
│       └── test/                   # 内核确定性单元测试（状态转移、护栏拦截、2:1 比例等）
├── server/                         # 轻量委托探针与 OpenRouter 托管服务端
│   ├── src/
│   │   ├── db.ts                   # 基于 node:sqlite 的探针任务、简报、纵向记忆与 Trace 存储
│   │   ├── routes.ts               # 探针创建/查询、受访会话推进、简报核准回传、配额限流 API
│   │   └── index.ts                # 服务入口（支持静态托管构建后的 web 产物）
│   └── test/                       # 服务端接口、鉴权隔离、配额超限与脱敏回传集成测试
├── web/                            # 移动端优先前端（自主深潜 + 受访端 + 发起人看板 + X-Ray + 对照台）
│   ├── index.html
│   ├── vite.config.ts
│   └── src/
│       ├── main.ts
│       ├── api-client.ts           # 自动适配「服务端托管模式」与「Android 本地 BYOK 直连模式」
│       ├── local-store.ts          # IndexedDB 本地会话与纵向已确认诉求存储
│       └── views/                  # 对话主视图、冰山树编辑抽屉、简报脱敏页、发起人看板、X-Ray 面板、Arena 对照台
├── app/                            # Capacitor 6 Android 移动应用容器
│   ├── capacitor.config.json       # 安全与离线同源配置
│   ├── package.json
│   ├── scripts/sync-web.mjs        # 将 web 构建产物同步至 Android 资产目录并做安全检查
│   └── android/                    # Android 原生工程（系统分享、状态栏/软键盘适配、网络安全配置）
├── evals/                          # 智能体自动化评测套件
│   ├── personas.ts                 # 4 类高防御/快思考模拟受访者（指责型/超理智型/讨好敷衍型/逼问答案型）
│   ├── run-evals.ts                # 轨迹（Trajectory）+ 结果（Outcome）评测运行器（支持 Mock 与真实 OpenRouter）
│   └── rubrics.ts                  # 破防前零提问率、R:Q 达标率、护栏修复率、核心诉求 B 命中率计算
└── .github/
    └── workflows/
        ├── ci.yml                  # Node 内核测试 + 服务端集成测试 + 离线模拟评测回归
        └── build-android.yml       # 云端 JDK 17 + Gradle 单元测试与 Android Debug/Release APK 自动打包
```

---

## 六、分阶段实施步骤与验收判据（供新会话逐步执行）

### Step 1：初始化 Workspace 与 `agent-core` 六层智能体内核
- **实现内容**：搭建根工程与 TypeScript 配置；完整实现 `crisis-gate`、`sensor`、`state`、`router`、`workers`、`guardrails`、`critic`、`brief-compiler`、`openrouter` 与 `orchestrator`，同时提供零网络依赖的确定性 `MockLLMProvider` 以便本地秒级测试所有分支。
- **验收判据**：运行内核单元测试全部通过——验证：① 防御未卸时 `allowed_questions === 0` 且含问号初稿必被护栏拦截重写；② 连续提问达 2 次或 `R:Q < 2:1` 时强制切回 `MIRROR_PROBE`；③ 用户手改/删除冰山节点后下一轮状态树精确同步；④ 高危关键词 100% 熔断；⑤ 达到 `max_turns` 或点逃生开关立即输出结构化简报。

### Step 2：实现 `evals/` 轨迹评测套件与 Baseline 对照逻辑
- **实现内容**：编写 4 类模拟受访者 Persona 与自动化评测脚本，支持跑确定性回归测试，以及在配置 `OPENROUTER_API_KEY` 后跑真实双模型「套壳直聊 vs 六层探针 Agent」定量对比报告。
- **验收判据**：`npm run eval:mock` 100% 通过且关键轨迹指标（破防前零提问合规率、单轮问句上限合规率）为 `100%`。

### Step 3：搭建 `server/` 委托探针与 SQLite 存储服务端
- **实现内容**：基于 `node:sqlite` 实现探针邀请创建、有效期与单探针轮数/Token 配额校验、受访端对话推进接口、受访者核准后简报回传接口、发起人看板查询接口及跨会话已确认诉求检索。
- **验收判据**：服务端集成测试全部通过——验证受访端拿不到服务端 OpenRouter Key、未核准前发起人看不到草稿、超配额自动优雅收口、脱敏隐藏节点不会泄露到回传简报中。

### Step 4：开发 `web/` 移动端优先界面、发起人看板与 X-Ray 透视台
- **实现内容**：完成竖屏对话流、顶部冰山进度胶囊与可编辑节点抽屉（改字/删节点/拉确信度）、底部免打字候选视角气泡、常驻「直接出简报」逃生开关、简报脱敏预览与导出页、委托探针发起/查看看板、**X-Ray 单轮 Trace 透视抽屉**、**套壳 vs Agent 同题对照台**，以及设置页（切换服务端模式 / 本地 OpenRouter BYOK 模式与模型选择）。
- **验收判据**：`npm run build:web` 零报错通过，本地启动后可在手机视口下完整走通「自主深潜」与「发探针链接 → 受访填写核准 → 看板收简报」两条链路，X-Ray 面板完整展示每轮判别、路由与护栏拦截详情。

### Step 5：初始化 `app/` Capacitor Android 工程与云端 APK 工作流
- **实现内容**：初始化 Capacitor 6 Android 工程，编写 `sync-web.mjs` 同步脚本与配置校验测试，接入系统原生分享与移动端视口/软键盘适配；编写 `.github/workflows/ci.yml` 与 `.github/workflows/build-android.yml`（含 Action Commit SHA 锁定、最小 `permissions`、Debug APK 产物上传与可选 Secrets Release 签名构建）。
- **验收判据**：`npm test`（含内核、服务端、评测、Web 构建与 Android 资产同步检查）在本机一键全绿通过。
