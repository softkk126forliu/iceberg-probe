# Step 3b 全局预算预留上界修复交付报告（`fix/step3b-budget-reservation-bound`）

> **基线分支**：`origin/main @ 0e5fe16`（独立于 PR #11，零交叉冲突）
> **工作分支**：`fix/step3b-budget-reservation-bound`
> **改动边界核验**：`git diff --stat origin/main...HEAD` **仅包含 `server/` 与本报告文件**（`packages/`、`evals/`、`web/`、`app/`、`.github/`、根配置文件全部 **0 diff**）

---

## 1. 改动文件清单与语义变化

| 文件 | 语义变化 |
|---|---|
| `server/src/types.ts` | `QuotaConfig` 删除可选估计字段 `estimated_turn_cost_usd?` / `estimated_turn_tokens?`，替换为必填硬上界 `max_turn_cost_usd: number` 与 `max_turn_tokens: number` |
| `server/src/quota.ts` | 删除 `DEFAULT_ESTIMATED_TURN_COST_USD` / `DEFAULT_ESTIMATED_TURN_TOKENS`；`DEFAULT_QUOTA_CONFIG` 改为 `DefaultQuotaConfigBase`（`Omit<QuotaConfig, 'max_turn_cost_usd' \| 'max_turn_tokens'>`，绝不提供猜测兜底值）；新增导出 `InvalidQuotaConfigError`、`assertValidReservationBounds()` 与 `assertValidQuotaConfig()` |
| `server/src/db.ts` | ① `ReserveGlobalBudgetInput` 删除 `estimated_turn_*` 与 `default_turn_*`，改为必填 `max_turn_cost_usd` / `max_turn_tokens`；② `reserveGlobalBudget()` 在 `BEGIN IMMEDIATE` **之前**执行 `assertValidReservationBounds()`（非法直接抛 `InvalidQuotaConfigError`，零事务副作用），预留额直接取显式上界 `input.max_turn_cost_usd` / `input.max_turn_tokens`，并删除已无用途的 `COUNT(*)` / `MAX(total_tokens)` / `MAX(estimated_cost_usd)` 聚合列；③ `recordLlmUsage()` 在无条件落库并 `COMMIT`（守住 #4 契约）后，对绑定 `reservation_id` 且实际花费超过预留上界的轮次输出 `[BUDGET_RESERVATION_OVERRUN]` 结构化 `console.error` 告警（不抛错、不回滚、不影响返回值） |
| `server/src/session.ts` | `SessionDialogueService` 构造期合并 `DEFAULT_QUOTA_CONFIG` 与 `options.quotaConfig` 后立即调用 `assertValidQuotaConfig()`；`reserveGlobalBudget()` 传入 `max_turn_cost_usd` / `max_turn_tokens`，移除旧 `DEFAULT_ESTIMATED_TURN_*` 引用 |
| `server/src/index.ts` | ① `createIcebergServer()` 在打开持久化 SQLite 文件之前执行 `assertValidQuotaConfig()`；② `main()` 新增必填环境变量 `ICEBERG_MAX_TURN_COST_USD` 与 `ICEBERG_MAX_TURN_TOKENS` 校验，始终传入 `quotaConfig`，且 `catch` 分支将 `InvalidQuotaConfigError` 映射为 `SERVER_EXIT_CODES.INVALID_CONFIG`（退出码 `3`） |
| `server/test/*.test.ts`（9 个既有测试文件） | 更新全部 `createIcebergServer()` 调用点与 CLI 子进程测试环境变量，按各自 mock provider 的真实单轮最坏开销显式传入合法 `max_turn_cost_usd` / `max_turn_tokens`（未放宽任何既有断言、未改任何 cap 语义） |
| `server/test/budget-reservation-bound.test.ts`（新增） | 新增 `T1`（便宜轮次后不缩小预留额确定性回归）、`T2`（构造期 / DB 层 / CLI fail-closed 校验）、`T3`（事后越界结构化告警不破坏无条件记账）共 3 条单测 |

---

## 2. 零超支不变量数学论证（上界 → 单调性 → `≤ cap`）

记当日全局硬上限为 $C = \text{cap}$，$t$ 时刻已结算真实累计花费为 $A_t$，当前活跃预留集合为 $R_t$，活跃预留总额为 $P_t = \sum_{i \in R_t} r_i$。定义系统承诺负载为：

$$L_t = A_t + P_t$$

1. **准入门控（`BEGIN IMMEDIATE` 排他写锁内原子判定）**：
   新轮次 $k$ 请求准入时，仅当 $A_t + P_t + r_k \le C$（其中 $r_k = \text{max\_turn\_cost\_usd}$）时才写入活跃预留，因此准入瞬间恒有：
   $$L_{t^+} = A_t + P_t + r_k \le C$$
2. **结算单调不增性（上界条件）**：
   设轮次 $k$ 实际发生花费为 $a_k$。在 `recordLlmUsage()` 结算时，$r_k$ 从 $P$ 中移除（`status = 'settled'`），同时 $a_k$ 加入 $A$：
   $$L_{\text{after}} - L_{\text{before}} = (A + a_k) + (P - r_k) - (A + P) = a_k - r_k$$
   当且仅当每一轮预留额都是单轮最坏花费的硬上界（$\forall k,\ a_k \le r_k$）时，$L_{\text{after}} \le L_{\text{before}}$ **单调不增**！
3. **结论**：
   由初始态 $L_0 = 0 \le C$、每次准入保持 $L \le C$、每次结算或主动释放（$a_k = 0 \le r_k$）均保持 $L$ 单调不增，推得任意时刻真实累计花费满足：
   $$A_t \le A_t + P_t = L_t \le C$$
   旧逻辑取 $r_k = \max_{\text{observed}} a_j$ 破坏了 $a_k \le r_k$（例如 3 次调用便宜轮 $0.003$ 使后续 $r_k$ 降为 $0.003$，放行两轮 4 次调用 $0.004$ 后 $0.003 + 0.004 + 0.004 = 0.011 > 0.01$）。改为显式硬上界 $r_k = \text{max\_turn\_*}$ 后，$a_k \le r_k$ 重新成立，彻底消除并发/跨轮超支。

---

## 3. 新配置项契约说明

| 字段（`QuotaConfig`） | CLI 环境变量 | 合法区间（Fail-Closed） | 缺失或非法时行为 |
|---|---|---|---|
| `max_turn_cost_usd` | `ICEBERG_MAX_TURN_COST_USD` | `Number.isFinite(v) && v > 0 && v <= global_daily_cost_cap_usd` | 编程入口抛 `InvalidQuotaConfigError`；`db.reserveGlobalBudget()` 在开事务前抛 `InvalidQuotaConfigError`（0 活跃预留残留）；CLI 打印 `[INVALID CONFIG]` 并以 `SERVER_EXIT_CODES.INVALID_CONFIG (3)` 退出 |
| `max_turn_tokens` | `ICEBERG_MAX_TURN_TOKENS` | `Number.isInteger(v) && v > 0 && v <= global_daily_token_cap` | 同上（拒绝 `> cap` 以防止「安全但任何一轮都永远无法准入」的静默死锁故障） |

---

## 4. 真实测试结果

### 4.1 各 Workspace 全量回归

> 注：本分支严格从 `origin/main @ 0e5fe16` 拉出，尚未合入 PR #11 的 `app/` 目录，故当前仓库 workspaces 为 `agent-core`、`server`、`web` 加上 `evals`。

```text
$ npm run typecheck
  - @iceberg/agent-core: 0 errors
  - @iceberg/server:     0 errors
  - @iceberg/web:        0 errors
  - evals:               0 errors

$ npm run test:core
# tests 97
# pass 97
# fail 0
# skipped 0

$ npm run test:server
# tests 35   (原基线 32 + 新增 budget-reservation-bound.test.ts 3 条)
# pass 35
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

### 4.2 `npm run test:server` 连续 20 次稳定性压测（§3.4）

```text
Run 1/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 2/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 3/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 4/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 5/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 6/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 7/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 8/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 9/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 10/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 11/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 12/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 13/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 14/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 15/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 16/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 17/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 18/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 19/20: # tests 35 # pass 35 # fail 0 # skipped 0 
Run 20/20: # tests 35 # pass 35 # fail 0 # skipped 0
```

---

## 5. 反向验证证据（§3.3）

临时将 `server/src/db.ts` 中 `reserveGlobalBudget()` 的预留计算回退为旧 `MAX(observed)` 分支（保留 `server/test/budget-reservation-bound.test.ts`），实跑输出原文如下——精确复现 `admitted=2`、`actual=0.011 > cap=0.01` 与 `tokens=1100 vs cap=1000`：

```text
$ npm run build --workspace=@iceberg/server && node --test server/dist/test/budget-reservation-bound.test.js

TAP version 13
# [BUDGET_RESERVATION_OVERRUN] {"event":"budget_reservation_overrun","usage_day":"2026-12-06","session_id":"ses_ec6c21467f9e9621dc5497a0","reservation_id":"res_12c53435af97e6f2a75a08fd","reserved_cost_usd":0.003,"actual_cost_usd":0.004,"reserved_tokens":300,"actual_tokens":400}
# [BUDGET_RESERVATION_OVERRUN] {"event":"budget_reservation_overrun","usage_day":"2026-12-06","session_id":"ses_7133f7bebcbdb1eb8445430c","reservation_id":"res_2750c2600632ef2d990435cb","reserved_cost_usd":0.003,"actual_cost_usd":0.004,"reserved_tokens":300,"actual_tokens":400}
# Subtest: T1: cheap prior turn ($0.003 / 300) never shrinks subsequent reservation below worst-case bound ($0.004 / 400)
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
  stack: |-
    TestContext.<anonymous> (file:///root/iceberg-probe/server/dist/test/budget-reservation-bound.test.js:133:16)
    Test.runInAsyncScope (node:async_hooks:214:14)
    Test.run (node:internal/test_runner/test:1047:25)
    Test.start (node:internal/test_runner/test:944:17)
    startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)
  ...
# Subtest: T2: fail-closed validation on createIcebergServer, db.reserveGlobalBudget, and CLI env vars
ok 2 - T2: fail-closed validation on createIcebergServer, db.reserveGlobalBudget, and CLI env vars
# Subtest: T3: post-turn overrun emits structured console.error alert without rolling back usage or settlement
ok 3 - T3: post-turn overrun emits structured console.error alert without rolling back usage or settlement
1..3
# tests 3
# pass 2
# fail 1
```

恢复修复后重新执行 `npm run test:server`，35/35 全绿。

---

## 6. 已知遗留风险与后续合并注意事项（§6 & §7）

1. **上界由运营声明（有意折中）**：若线上模型涨价或单轮真实花费超过运营声明的 `max_turn_cost_usd` / `max_turn_tokens`，准入侧无法事前预知，仍可能出现超支。缓解措施为 §2.8 已落地的 `[BUDGET_RESERVATION_OVERRUN]` 结构化日志告警（配合运维日志监控及时调高声明上界）。
2. **租约 TTL 过期释放（独立问题，不在本次范围）**：若某个 turn 在已实际调用外部 LLM 花费 token 后、执行 `recordLlmUsage()` 之前发生进程崩溃，其预留行在 `lease_ttl_seconds` 到期后会被标为 `released`，可能让后续轮次准入造成「已花费未记账」型超支。
3. **轮内多次调用间无再校验（不在本次范围）**：单轮内部（`crisis_classifier` → `sensor` → `worker` → `critic` 及重试）不在每次子调用前复核剩余全局额度；若未来需绝对硬截断，可在 `agent-core` 每次 `provider.complete()` 前注入剩余预算钩子。
4. **PR #11 Rebase / Merge `main` 时的 E2E Harness 同步提示（重要）**：
   - 本 PR 严格遵守 §1 铁律**未触碰 `web/**` 与 `app/**`**。
   - 但由于 `createIcebergServer()` 现已强制要求显式传入 `quotaConfig.{max_turn_cost_usd, max_turn_tokens}`（§2.6 & T2），当本 PR #12 合入 `main` 后、PR #11 合入 `main` 重跑 Playwright E2E 前，需在两个测试 Harness 入口（`web/e2e/test-harness-server.mjs:224` 与 PR #11 的 `app/e2e/static-server.mjs:318`）为 `createIcebergServer({...})` 补上 `quotaConfig: { max_turn_cost_usd: 0.01, max_turn_tokens: 1_000 }`（两处均在 `web/src/**` 与 `server/**` 之外，不触碰核心源码零改动边界）。
