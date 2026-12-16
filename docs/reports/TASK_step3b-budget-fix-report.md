# Step 3b 全局预算预留上界与跨日边界修复交付报告（`fix/step3b-budget-reservation-bound` · PR #12 含评审返工）

> **基线分支**：`origin/main @ 0e5fe16`（与 PR #11 零文件冲突）
> **工作分支**：`fix/step3b-budget-reservation-bound`（初始提交 `87fcabf` + Copilot/复审返工提交）
> **改动边界核验**：`git diff --stat origin/main...HEAD` **严格仅出现三类路径**：`server/**`、`web/e2e/test-harness-server.mjs` 与 `TASK_step3b-budget-fix-report.md`（`packages/`、`evals/`、`app/`、`.github/`、`README.md`、`package.json`、`package-lock.json`、`.gitignore`、`playwright.config.ts` 及 `web/` 其余文件全部 **0 diff**）

---

## 1. 改动文件清单与语义变化

| 文件 | 语义变化 |
|---|---|
| `server/src/types.ts` | `QuotaConfig` 删除可选估计字段 `estimated_turn_cost_usd?` / `estimated_turn_tokens?`，替换为必填硬上界 `max_turn_cost_usd: number` 与 `max_turn_tokens: number` |
| `server/src/quota.ts` | 删除 `DEFAULT_ESTIMATED_TURN_COST_USD` / `DEFAULT_ESTIMATED_TURN_TOKENS`；`DEFAULT_QUOTA_CONFIG` 改为 `DefaultQuotaConfigBase`（不含 `max_turn_*` 猜测兜底值）；导出 `InvalidQuotaConfigError`、`assertValidReservationBounds()` 与 `assertValidQuotaConfig()` |
| `server/src/db.ts` | ① `ReserveGlobalBudgetInput` 改为必填 `max_turn_cost_usd` / `max_turn_tokens`；② `reserveGlobalBudget()` 在 `BEGIN IMMEDIATE` 前执行 `assertValidReservationBounds()`，预留额直接取显式上界；③ **[PR #12 返工 1]** 活跃预留聚合去掉 `usage_day = ?` 过滤，改为 `WHERE status = 'active' AND expires_at > ?`，消除跨 UTC 日边界在途预留漏计导致的次日超支；④ `recordLlmUsage()` 在无条件落库并 `COMMIT`（#4 契约）后，对实际花费超过预留上界的轮次输出 `[BUDGET_RESERVATION_OVERRUN]` 结构化 `console.error` 告警 |
| `server/src/session.ts` | `SessionDialogueService` 构造期合并默认值后立即调用 `assertValidQuotaConfig()` fail-closed；`reserveGlobalBudget()` 传入 `max_turn_cost_usd` / `max_turn_tokens` |
| `server/src/index.ts` | ① `createIcebergServer()` 在打开持久化 SQLite 前执行 `assertValidQuotaConfig()`；② `main()` 新增必填环境变量 `ICEBERG_MAX_TURN_COST_USD` 与 `ICEBERG_MAX_TURN_TOKENS` 校验，始终传入 `quotaConfig`，并将 `InvalidQuotaConfigError` 映射为退出码 `3`（`INVALID_CONFIG`） |
| `server/test/*.test.ts`（9 个既有测试文件） | 更新全部 `createIcebergServer()` 调用点与 CLI 子进程测试环境变量，按各测试 mock provider 的真实单轮最坏开销显式传入合法 `max_turn_*`（零放宽断言、零改 cap 语义） |
| `server/test/budget-reservation-bound.test.ts` | 新增 **4 条**确定性回归单测：`T1`（便宜轮次后不缩小预留额）、`T2`（全入口 fail-closed）、`T3`（事后越界告警不破坏记账）、**[返工 1 新增] `T4`（UTC 23:59 准入跨日未结算预留阻断次日 00:00:30 超额准入）** |
| `web/e2e/test-harness-server.mjs` | **[PR #12 返工 2 · 本 PR 唯一越出 `server/` 的文件]** 为 `createIcebergServer()` 显式补入 `quotaConfig: { max_turn_cost_usd, max_turn_tokens }`（支持环境变量 `E2E_MAX_TURN_COST_USD` / `E2E_MAX_TURN_TOKENS` 覆盖，默认 `0.01 / 4000`）。原因：该文件存在于 `main` 且与 PR #11（仅改 `web/README.md`）零冲突；`createIcebergServer()` 改为构造期 fail-closed 后若不同步此入口，整套 4a/4b 35 条 Playwright E2E 将因启动抛 `InvalidQuotaConfigError` 无法运行。全仓 `grep` 已核实本分支在 `server/**` 之外仅有这一处 `createIcebergServer` / `SessionDialogueService` / `reserveGlobalBudget` 调用点 |

---

## 2. 零超支不变量数学论证（上界 + 跨日在途纳入 → 单调性 → `≤ cap`）

对当前 UTC 日 $D$，记当日全局硬上限为 $C$，时刻 $t \in D$ 当日已落账真实累计花费为 $A_t(D)$，系统中**全部未过期活跃预留**集合为 $R_t$（不按预留创建日过滤），活跃预留总额为 $P_t = \sum_{i \in R_t} r_i$。定义当日承诺负载为：

$$L_t(D) = A_t(D) + P_t$$

1. **准入门控（`BEGIN IMMEDIATE` 排他写锁内原子判定）**：
   新轮次 $k$ 在时刻 $t \in D$ 请求准入时，仅当 $A_t(D) + P_t + r_k \le C$（其中 $r_k = \text{max\_turn\_cost\_usd}$）时才写入活跃预留，因此准入瞬间恒有 $L_{t^+}(D) \le C$。
2. **日内与跨日结算单调不增性**：
   - 因任何仍在途未过期的预留 $i \in R_t$（包括在 $D-1$ 临近 23:59 UTC 准入、跨越午夜仍在执行的预留）已被计入当日 $P_t$：
   - 当 $i$ 在当日 $D$ 内由 `recordLlmUsage()` 结算时，$i$ 从 $R$ 中移除（`status = 'settled'`），同时其真实花费 $a_i$ 计入 $A(D)$：
     $$L_{\text{after}}(D) - L_{\text{before}}(D) = (A(D) + a_i) + (P - r_i) - (A(D) + P) = a_i - r_i \le 0$$
   - 在 UTC 午夜 $D-1 \to D$ 切换瞬间，$A_{0}(D) = 0 \le A_{23:59}(D-1)$，而 $P$ 保持连续不变，故 $L_0(D) = P_0 \le A_{23:59}(D-1) + P_0 \le C$，**在日边界上 $L_t$ 依然单调不增且不超过 $C$**。
3. **结论**：对任意时刻 $t \in D$，恒有 $A_t(D) \le A_t(D) + P_t = L_t(D) \le C$。

---

## 3. 跨 UTC 日边界在途预留修复详解（PR #12 返工 1）

1. **漏洞机制**：`reserveGlobalBudget()` 将预留行的 `usage_day` 写为准入时刻的 UTC 日期，而 `recordLlmUsage()` 将真实账单的 `llm_usage_logs.usage_day` 写为结算时刻的 UTC 日期。若某轮在 `D` 日 `23:59:00Z` 准入、在 `D+1` 日 `00:00:45Z` 结算，旧查询 `WHERE usage_day = ? AND status = 'active' AND expires_at > ?` 在 `D+1` `00:00:30Z` 准入判定时完全看不见这笔在途预留（视作 `0`），从而在 `D+1` 放行超额新轮次，最终两笔账单双双落入 `D+1`，击穿 `D+1` 的每日上限。
2. **为什么仅靠 `max_turn_*` 显式上界覆盖不了该洞**：`max_turn_*` 解决的是单笔预留额 $r_k \ge a_k$ 的问题；而 `usage_day = ?` 过滤导致跨日在途项从求和集合 $R_t$ 中直接丢失（等效于将该在途轮次的预留额抹成 $0 < a_k$），因此必须独立移除该过滤条件。
3. **为什么选「跨日在途一律计入当日 $P_t$」而非「把结算归属改回准入日」**：
   - `getGlobalDailyUsage(day)` 按 `llm_usage_logs.usage_day` 统计当日真实发生的账单开销；若把 `00:01` 结算的花费倒记回前一日账本，会出现「`D+1` 实际发生了超 cap 的 LLM 扣费但账本被分摊隐藏在 `D`」的语义削弱；
   - 相反，任何当前 `status = 'active' AND expires_at > now` 的预留只可能在「今天或更晚」结算，将其无条件纳入当前准入的 $P_t$ 属于严格保守上界（over-count at worst, never under-count），完美保持「当日真实结算开销 ≤ 当日 cap」。
4. **为什么不新增索引、不改 SQLite Schema**：现有复合索引为 `idx_budget_res_day_status(usage_day, status, expires_at)`，去掉 `usage_day` 前缀后该聚合退化为表扫描；但 `global_budget_reservations` 仅在真实对话轮次产生一行，表规模极小（毫秒/微秒级以内），无需引入 Schema v5 迁移，也避免不必要地触动 `db-migrations.test.ts` 迁移链契约。

---

## 4. 新配置项契约、部署破坏性提示与 Cap 校验复核（返工 3 & 4）

### 4.1 配置项合法区间

| 字段（`QuotaConfig`） | CLI 环境变量 | 合法区间（Fail-Closed） | 缺失或非法时行为 |
|---|---|---|---|
| `max_turn_cost_usd` | `ICEBERG_MAX_TURN_COST_USD` | `Number.isFinite(v) && v > 0 && v <= global_daily_cost_cap_usd` | 编程入口与 `db.reserveGlobalBudget()`（开事务前）抛 `InvalidQuotaConfigError`；CLI 输出 `[INVALID CONFIG]` 并以退出码 `3` 退出 |
| `max_turn_tokens` | `ICEBERG_MAX_TURN_TOKENS` | `Number.isInteger(v) && v > 0 && v <= global_daily_token_cap` | 同上（拒绝 `> cap` 以杜绝「安全但任何一轮永远无法准入」的静默死锁） |

### 4.2 ⚠️ 运维部署破坏性变更提示（Breaking Deployment Contract）

- **合并本 PR 后，线上/容器通过 CLI 启动 `@iceberg/server`（`npm run start:server` / `node server/dist/src/index.js`）必须显式配置环境变量 `ICEBERG_MAX_TURN_COST_USD` 与 `ICEBERG_MAX_TURN_TOKENS`。**
- 任一变量缺失、非正数、`max_turn_tokens` 非整数或超过当日全局上限时，进程将在监听端口前直接输出 `[INVALID CONFIG] ...` 并以退出码 **`3`（`SERVER_EXIT_CODES.INVALID_CONFIG`）** 退出。这是保证零超支数学前提成立的有意 fail-closed 变更，部署清单/启动脚本必须同步补齐这两个环境变量。

### 4.3 `assertValidReservationBounds()` 对 Cap 本身校验的全仓复核结论（返工 4）

- `assertValidReservationBounds()` 同时校验了 `costCapUsd`（`Number.isFinite(v) && v > 0`）与 `tokenCap`（`Number.isInteger(v) && v > 0`）。
- 经全仓扫描 `grep -rn "global_daily_token_cap\|global_daily_cost_cap_usd\|token_cap\|cost_cap_usd"`（排除 `node_modules` 与 `dist`）：全仓所有调用点传入的 `global_daily_token_cap` 均为正整数（默认值 `2_000_000`、测试值 `1_000` / `5_000` / `600`），`global_daily_cost_cap_usd` 均为有限正数（`5.0` / `1.0` / `0.05` / `0.02` / `0.01` / `0.006`），**零误伤**。
- 保留该校验的必要性：若调用方误传 `NaN` 作为 cap，JavaScript 中 `maxTurnCostUsd > NaN` 与 `actualCost + reserveCost > NaN` 均会求值为 `false`，从而同时静默绕过启动校验与准入门控；显式校验 cap 有限正数/正整数闭合了这一边界。

---

## 5. 真实测试输出（本地唯一门禁全量实跑证据）

### 5.1 `typecheck` 与全 Workspace 单测 / 评测结果

```text
$ npm run typecheck
  - @iceberg/agent-core@0.1.0 typecheck: 0 errors
  - @iceberg/server@0.1.0 typecheck:     0 errors
  - @iceberg/web@0.1.0 typecheck:        0 errors
  - evals/tsconfig.json --noEmit:        0 errors

$ npm run test:core
# tests 97
# pass 97
# fail 0
# skipped 0

$ npm run test:server
# tests 36   (原基线 32 + T1/T2/T3/T4 新增 4 条)
# pass 36
# fail 0
# skipped 0

$ npm run test:evals
# tests 15
# pass 15
# fail 0
# skipped 0

$ npm run test:web
# tests 6
# pass 6
# fail 0
# skipped 0
```

### 5.2 全量 Playwright E2E 实跑输出（`npm run build:web && npx playwright test`：35 / 35 passed）

```text
$ npm run build:web && npx playwright test

> @iceberg/web@0.1.0 build
> tsc -p tsconfig.json --noEmit && vite build
✓ built in 2.86s

Running 35 tests using 1 worker

  ✓   1 web/e2e/initiator-board.spec.ts:192:3 › 4b-0. [§6.2.3 滑块清理验证] (1.3s)
  ✓   2 web/e2e/initiator-board.spec.ts:228:3 › 4b-1. [§10.2 #1 发起人认证] (701ms)
  ✓   3 web/e2e/initiator-board.spec.ts:266:3 › 4b-2. [§10.2 #2 & #8 创建探针 + 短链管理 + 本地二维码零外链] (1.7s)
  ✓   4 web/e2e/initiator-board.spec.ts:359:3 › 4b-3. [§10.2 #3 看板四态与职场委托标注] (815ms)
  ✓   5 web/e2e/initiator-board.spec.ts:427:3 › 4b-4. [§10.2 #4 简报读取与撤回即时性] (823ms)
  ✓   6 web/e2e/initiator-board.spec.ts:485:3 › 4b-5. [§10.2 #5 跨探针检索与游标分页] (1.3s)
  ✓   7 web/e2e/initiator-board.spec.ts:571:3 › 4b-6. [§10.2 #6 租户隔离] (809ms)
  ✓   8 web/e2e/initiator-board.spec.ts:608:3 › 4b-7. [§10.2 #7 凭证与简报零落盘] (580ms)
  ✓   9 web/e2e/initiator-board.spec.ts:656:3 › 4b-8. [§10.2 #9 X-Ray 精简版诚实性] (582ms)
  ✓  10 web/e2e/initiator-board.spec.ts:691:3 › 4b-9. [§10.2 #10 响应头保护] (44ms)
  ✓  11 web/e2e/initiator-board.spec.ts:702:3 › 4b-10. [§10.2 #11 观察者通道] (690ms)
  ✓  12 web/e2e/initiator-board.spec.ts:753:3 › 4b-11. [§10.2 #12, #13, #14 负向断言] (672ms)
  ✓  13 web/e2e/initiator-board.spec.ts:787:3 › 4b-12. [§8.1 #8 凭证轮换与吊销] (992ms)
  ✓  14 web/e2e/initiator-board.spec.ts:835:3 › 4b-13. [PR #10 缺陷 1] 探针详情竞态隔离 (1.6s)
  ✓  15 web/e2e/initiator-board.spec.ts:885:3 › 4b-14. [PR #10 缺陷 4] 简报阅读竞态隔离 (1.7s)
  ✓  16 web/e2e/initiator-board.spec.ts:940:3 › 4b-15. [PR #10 缺陷 5] clearSubViews 轮换代际并中止在途请求 (1.5s)
  ✓  17 web/e2e/initiator-board.spec.ts:987:3 › 4b-16. [PR #10 缺陷 3] 登出彻底清除选中 probe_id (699ms)
  ✓  18 web/e2e/initiator-board.spec.ts:1030:3 › 4b-17. [PR #10 缺陷 2a] 工作台历史栈与浏览器后退/前进 (642ms)
  ✓  19 web/e2e/initiator-board.spec.ts:1064:3 › 4b-18. [PR #10 缺陷 2b] 深链直接打开 /initiator/briefs/:id (486ms)
  ✓  20 web/e2e/initiator-board.spec.ts:1088:3 › 4b-19. [PR #10 缺陷 6] 签发弹窗二维码静区符合 ISO/IEC 18004 (724ms)
  ✓  21 web/e2e/respondent-flow.spec.ts:78:3 › 1. 正常链路 + 抽屉编辑(R16) + 隐藏节点零泄露 (2.6s)
  ✓  22 web/e2e/respondent-flow.spec.ts:226:3 › 2. 默认不共享（Default Opt-Out） (752ms)
  ✓  23 web/e2e/respondent-flow.spec.ts:270:3 › 3. state_version 冲突（409） (1.4s)
  ✓  24 web/e2e/respondent-flow.spec.ts:359:3 › 4. 短链一次性与统一 404 文案 (534ms)
  ✓  25 web/e2e/respondent-flow.spec.ts:385:3 › 5. 逃生阀 (599ms)
  ✓  26 web/e2e/respondent-flow.spec.ts:414:3 › 6. 危机熔断（R8） (521ms)
  ✓  27 web/e2e/respondent-flow.spec.ts:456:3 › 7. 撤回核准 + 职场二次确认(R7) + PII 脱敏确认(R8) + 服务降级如实提示 (2.1s)
  ✓  28 web/e2e/respondent-flow.spec.ts:527:3 › 8. 令牌与对话零残留 (743ms)
  ✓  29 web/e2e/respondent-flow.spec.ts:616:3 › 9. 未触底收敛提示与探针吊销自动清空 (1.0s)
  ✓  30 web/e2e/respondent-flow.spec.ts:654:3 › 10. 补充 PII 提示词脱敏生效与侧信道防护 (1.3s)
  ✓  31 web/e2e/respondent-flow.spec.ts:730:3 › 11. [PR #9 缺陷 1] 生产静态服务器安全头与穿越防护 (48ms)
  ✓  32 web/e2e/respondent-flow.spec.ts:786:3 › 12. [PR #9 缺陷 2] 异步返回会话代际隔离 (2.0s)
  ✓  33 web/e2e/respondent-flow.spec.ts:841:3 › 13. [PR #9 缺陷 3] PII 补充提示词显式校验 (909ms)
  ✓  34 web/e2e/respondent-flow.spec.ts:906:3 › 14. [PR #9 缺陷 4] 已核准态防误覆盖 (1.3s)
  ✓  35 web/e2e/respondent-flow.spec.ts:974:3 › 15. [PR #9 缺陷 5] 逃生阀遇到 410 session_expired (714ms)

  35 passed (1.0m)
```

### 5.3 `npm run test:server` 连续 20 次稳定性压测（36 / 36 全绿）

```text
Run 1/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 2/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 3/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 4/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 5/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 6/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 7/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 8/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 9/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 10/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 11/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 12/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 13/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 14/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 15/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 16/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 17/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 18/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 19/20: # tests 36 # pass 36 # fail 0 # skipped 0 
Run 20/20: # tests 36 # pass 36 # fail 0 # skipped 0
```

---

## 6. 反向验证证据（#1 与 #2 原文输出）

### 6.1 反向验证 #1：临时回退 `reserveGlobalBudget()` 预留额为旧 `MAX(observed)` 分支跑 `T1`

```text
not ok 1 - T1: cheap prior turn ($0.003 / 300) never shrinks subsequent reservation below worst-case bound ($0.004 / 400)
  ---
  duration_ms: 31.992162
  type: 'test'
  location: '/root/iceberg-probe/server/dist/test/budget-reservation-bound.test.js:19:1'
  failureType: 'testCodeFailure'
  error: 'Daily cost overspent: actual=0.011 > cap=0.01 (tokens=1100 vs cap=1000, admitted=2)'
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: true
  actual: false
  operator: '=='
```

### 6.2 反向验证 #2：临时将 `WHERE usage_day = ?` 过滤加回 `reservedRow` 聚合查询跑 `T4`

```text
$ npm run build --workspace=@iceberg/server && node --test server/dist/test/budget-reservation-bound.test.js

TAP version 13
# Subtest: T1: cheap prior turn ($0.003 / 300) never shrinks subsequent reservation below worst-case bound ($0.004 / 400)
ok 1 - T1: cheap prior turn ($0.003 / 300) never shrinks subsequent reservation below worst-case bound ($0.004 / 400)
# Subtest: T2: fail-closed validation on createIcebergServer, db.reserveGlobalBudget, and CLI env vars
ok 2 - T2: fail-closed validation on createIcebergServer, db.reserveGlobalBudget, and CLI env vars
# Subtest: T3: post-turn overrun emits structured console.error alert without rolling back usage or settlement
ok 3 - T3: post-turn overrun emits structured console.error alert without rolling back usage or settlement
# Subtest: T4: in-flight reservation admitted before UTC midnight (23:59 D) blocks over-admission on D+1 (00:00:30)
not ok 4 - T4: in-flight reservation admitted before UTC midnight (23:59 D) blocks over-admission on D+1 (00:00:30)
  ---
  duration_ms: 14.550645
  type: 'test'
  location: '/root/iceberg-probe/server/dist/test/budget-reservation-bound.test.js:361:1'
  failureType: 'testCodeFailure'
  error: 'Cross-day boundary overspent on 2026-12-06: actual=0.008 > cap=0.006 (tokens=800 vs cap=600)'
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: true
  actual: false
  operator: '=='
  stack: |-
    TestContext.<anonymous> (file:///root/iceberg-probe/server/dist/test/budget-reservation-bound.test.js:467:16)
  ...
1..4
# tests 4
# pass 3
# fail 1
```

恢复移除 `usage_day = ?` 后复跑，`36/36` 全绿。

---

## 7. 已知遗留风险与后续合并顺序说明

1. **上界由运营声明**：若线上单轮真实花费超过声明的 `max_turn_cost_usd` / `max_turn_tokens`，准入侧无法事前预知，仍可能出现超支；缓解手段为 `[BUDGET_RESERVATION_OVERRUN]` 结构化告警 + 运维日志监控。
2. **租约 TTL 过期释放 +「已花费未记账」**：若某个 turn 在调用外部 LLM 花费 token 之后、执行 `recordLlmUsage()` 之前进程崩溃，其预留行在 `lease_ttl_seconds` 到期后被标为 `released`，后续轮次可能被放行导致超支（独立洞，不在本次范围）。
3. **轮内多次 LLM 调用间无剩余额度复核**：单轮内多次子调用之间未做增量预算复核（不在本次范围）。
4. **后续与 PR #11 的合并衔接**：
   - `web/e2e/test-harness-server.mjs` **已在本 PR #12 同步完成**并通过 35 条 Playwright E2E 验证；
   - 待本 PR #12 由主账号审批合入 `main` 后，PR #11（`feat/step5-capacitor-android`）只需执行 `git merge origin/main`，并在 PR #11 独有的 `app/e2e/static-server.mjs`（约 L327）`createIcebergServer({...})` 处补上 `quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 4_000 }` 后重跑 CI 即可。
