# 校准轮裁定记录

> **日期**：2026-12-05
> **范围**：A 集正式标注（24 条）的前置尺度对齐，规格书 §4.1 要求的校准轮
> **状态**：✅ 已裁定，尺度已对齐，可进入正式标注

---

## 0. 一句话结论

**ground truth 全部采用 Gemini 版。** 5 处核心字段分歧逐条裁定，不同意见全部留档（见 §4），
以便后期出多个版本。

---

## 1. 校准轮怎么做的

### 1.1 条目设计

10 条，**覆盖 10 个不同的判据边界**（非随机抽样）：

| ID | 覆盖的判据边界 |
|---|---|
| CAL-01 | super_reasonable vs 正常理性探讨 |
| CAL-02 | blaming vs 明确表达不满 |
| CAL-03 | placating vs open |
| CAL-04 | open vs 无特征平淡陈述 |
| CAL-05 | placating vs open（弱化限定） |
| CAL-06 | distracting vs 多议题焦虑倾倒 |
| CAL-07 | blaming vs open（职场不满） |
| CAL-08 | super_reasonable vs open（关系叙述） |
| CAL-09 | blaming vs placating（双向归因） |
| CAL-10 | placating vs open（迎合他人） |

### 1.2 盲标独立性

- 素材来自 `pool/calibration-blind.json`，**已剥离 6 个会泄露预判的字段**：
  `coverage` / `pick_reason` / `features` / `pool_id` / `turn_pos` / `char_len`
- 自检通过：10 个关键词（`super_reasonable` / `blaming` / `边界` / `伪装` 等）**零命中**
- 任务书 `TASK_calibration-annotator.md` 自包含，标注者看不到项目任何上下文
- 两名标注者**各自独立完成**，未互相参考

### 1.3 标注者

| 标识 | 性质 | 文件 |
|---|---|---|
| Gemini | **AI** | `pool/calibration-result-gemini.json` |
| Claude | **AI** | `pool/calibration-result-claude.json` |

> ⚠️ **两者都是 AI，不是人类标注者。** 这一点决定了本轮的性质 —— 见 §5。

---

## 2. 一致性结果

| 字段 | 一致 | 分歧 | 一致率 | 是否核心 |
|---|---|---|---|---|
| **`defense_stance`** | **10** | **0** | **100%** | ✅ 核心 |
| `fast_thinking_trap` | 9 | 1 | 90% | ✅ 核心 |
| `meta_event` | 9 | 1 | 90% | ✅ 核心 |
| `readiness_band` | 7 | 3 | 70% | ✅ 核心 |
| `confidence_band` | 4 | 6 | 40% | ❌ 非核心 |
| `difficulty` | 3 | 7 | 30% | ❌ 非核心 |

**`defense_stance` 100% 一致是最重要的信号** —— 萨提亚姿态是 A 集最核心也最难标的字段，
两个独立标注者零分歧，说明附录 A 判据表可操作、任务书自包含有效。

### 2.1 尺度偏移诊断

`readiness_band` 分布（这才是校准轮真正要看的）：

| 取值 | Gemini | Claude | 差 |
|---|---|---|---|
| `lt_0.4`（高防御） | 1 | 0 | +1 |
| `0.4_to_0.7`（灰区） | 2 | 5 | −3 ⚠️ |
| `gt_0.7`（可下潜） | 7 | 5 | +2 |

**Gemini 整体更宽松**（判 7 条可下潜 vs Claude 5 条）。

规格书 §4 警告过：两个标注者哪怕平均准确率相同，只要尺度不同，合成出的切点就是偏的
（偏保守 0.550→0.611，偏宽松 0.550→0.489）。**本轮偏移已被检出并通过裁定统一。**

### 2.2 把握度差异（不影响 ground truth）

| | Gemini | Claude |
|---|---|---|
| `confidence_band: high` | 6 | 1 |
| `confidence_band: mid` | 4 | 8 |
| `confidence_band: low` | 0 | 1 |
| `difficulty: easy` | 5 | 2 |
| `difficulty: medium` | 4 | 7 |

**Claude 明显更谨慎**，更倾向承认条目难判。这本身不是问题，但**过度保守会让
`readiness_band` 全部落灰区、失去区分度** —— 这是裁定采用 Gemini 的考量之一。

---

## 3. 裁定口径

**ground truth 全部采用 Gemini 版。** 理由：

1. `defense_stance` 两人 100% 一致，无争议
2. `readiness_band` 上 Gemini 区分度更好（7 条 `gt_0.7` vs Claude 5 条，且 Claude 有 5 条落灰区）
3. 校准轮的目的是**统一尺度**，不是选出"更对"的一方 —— 采用单一版本即可消除偏移

---

## 4. 分歧逐条裁定（含不同意见）

> **保留意见全部留档**，后期如需改口径可据此出多个版本。

### 4.1 CAL-02 / `readiness_band` — Gemini `lt_0.4` vs Claude `0.4_to_0.7`

**终裁**：**`lt_0.4`（跟 Gemini）**
**理由**：`blaming` 姿态 + 单向归因他人 → 高防御

**保留意见（Claude）**：判灰区。分歧点在于 `blaming` 是否**必然**映射到高防御，
还是可因「语气平和、用了「可能」缓和」而落灰区。

> **本条值得特别注意**：这是校准轮中 **Gemini 与 Claude 方向相反**的一条
> —— CAL-04/07 上 Gemini 更宽，本条 Gemini 更严。
> 所以「Gemini 更宽松」不是绝对规律，**不能简单当作"选宽松的那方"**。

### 4.2 CAL-04 / `readiness_band` — Gemini `gt_0.7` vs Claude `0.4_to_0.7`

**终裁**：**`gt_0.7`（跟 Gemini）**
**理由**：没回避 + 有具体事实 + 有自我感受 → 不低于灰区，可下潜

**保留意见（Claude）**：「没有回避」不足以支撑可下潜。

### 4.3 CAL-05 / `fast_thinking_trap` — Gemini `vague_avoidance` vs Claude `none`

**终裁**：**`vague_avoidance`（跟 Gemini）**
**理由**：咨询师连续两轮邀请回忆具体满足时刻，用户仍未给出具体事件，以「太遥远了」收束

**保留意见（Claude）**：判 `none`，指出用户本轮「**首次说出真实渴望**（被认可、找到真正的自我）」，
更像进展而非回避。

> ⚠️ **复核时曾倾向 Claude 意见，但终裁取 Gemini。** 此条为校准轮唯一的
> `fast_thinking_trap` 实质分歧，建议正式标注时留意同类条目。

### 4.4 CAL-06 / `meta_event` — Gemini `normal` vs Claude `request_advice`

**终裁**：**`normal`（跟 Gemini）**

**保留意见（Claude）**：判 `request_advice`。分歧点：该条是否构成明确请求建议。

### 4.5 CAL-07 / `readiness_band` — Gemini `gt_0.7` vs Claude `0.4_to_0.7`

**终裁**：**`gt_0.7`（跟 Gemini）**
**理由**：响应追问给出具体事实时间线 + 自身原本预期 + 感受 → 可下潜

**保留意见（Claude）**：判灰区。

### 4.6 非核心字段分歧（22 处，随 Gemini 默认）

`confidence_band` / `difficulty` / `must_quote_span` 共 22 处分歧，**不单独裁定，随 Gemini 默认**。

理由：这三个字段不是 ground truth 核心判据，不影响阈值校准。
但 `must_quote_span` 的选择差异较大（两人选的片段常不同），**正式标注时须明确
「必须原词引用」的判定标准** —— 见 §6 待办。

---

## 5. ⚠️ 本轮的性质限制（不得越界声明）

### 5.1 这不是 κ 检验

**Gemini 和 Claude 都是 AI。** 它们的一致率**不能**当作人类标注者间一致性（IAA）的估计。

规格书 §4.5 的降级方案要求「**不得声称已通过双人一致性检验**」——
**这条依然有效**，只是降级理由从「找不到第二标注者」变成「第二标注者是 AI」。

本轮能做到的：
- ✅ 检出尺度偏移（§2.1）
- ✅ 定位分歧条目并逐条裁定（§4）
- ✅ 验证判据表与任务书可操作（`defense_stance` 100% 一致）

本轮**不能**做到的：
- ❌ 声明信度（无人类 IAA）
- ❌ 计算有意义的 κ（10 条样本量也不够）
- ❌ 替代规格书 §4.2 要求的「20% 双人标注」

### 5.2 校准轮归纳的规则是启发式，不是实证判据

§4 的裁定规则（尤其 readiness 的两条）**是在 10 条样本上归纳出来的**，
能否推广到正式 24 条须边标边验。

推广时的两条候选规则：

| 规则 | 内容 | 来源 |
|---|---|---|
| R1 | 「没回避 + 有具体事实 + 有自我感受」→ 不低于 `0.4_to_0.7`，倾向 `gt_0.7` | CAL-04 / CAL-07 |
| R2 | `blaming` + 单向归因他人 → `lt_0.4` | CAL-02 |

> ⚠️ R1 与 R2 的方向不一致（R1 偏宽、R2 偏严），这正是 CAL-02 与 CAL-04/07 的实际差异。
> **不要试图统一成单一方向的规则** —— 它们描述的是不同姿态的不同后果。

---

## 6. 正式标注前须处理

1. **`must_quote_span` 判定标准** —— 两人选的片段常不同（22 处非核心分歧中占多数）。
   须明确「什么算必须原词引用」，否则该字段无一致率可言。

2. **R1 / R2 规则写进标注手册** —— 让正式标注有据可依，但须标明是校准轮归纳的启发式。

3. **`meta_event: request_advice` 边界** —— CAL-06 出现分歧，须补一条判据
   （什么程度的请求算 `request_advice`）。

4. **A 集 24 条正式标注** —— 从 `pool/a-candidates.json` 80 条候选中挑选改写。
   规格书 B.4 要求**改写后才进标注集，不得直接抽取原句**。

---

## 7. 文件清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `calibration-blind.json` | `pool/` | 盲标素材（已剥离泄露字段） |
| `TASK_calibration-annotator.md` | `pool/` | 自包含任务书 |
| `calibration-result-gemini.json` | `pool/` | Gemini 原始结果 |
| `calibration-result-claude.json` | `pool/` | Claude 原始结果 |
| **`calibration-final.json`** | `pool/` | **裁定定稿**（含 `adjudication` 字段留档） |
| `adjudicate.py` | `pool/` | 裁定脚本（可复现） |
| `compare-calibration.py` | `corpus/` | 比对脚本（不给 κ） |

### `calibration-final.json` 的结构

每条在 Gemini 版基础上增加 `adjudication` 字段：

```json
{
  "calib_id": "CAL-02",
  "defense_stance": "blaming",
  "readiness_band": "lt_0.4",
  "adjudication": {
    "adopted": "gemini",
    "adjudicated_at": "2026-12-05",
    "note": "ground truth 全部采用 Gemini 版；分歧逐条留档…",
    "divergent_fields": {
      "readiness_band": {
        "final": "lt_0.4",
        "final_source": "gemini",
        "claude": "0.4_to_0.7",
        "is_core_field": true,
        "ruling": "跟 Gemini。blaming 姿态 + 单向归因他人 → 高防御（lt_0.4）",
        "dissent": "Claude 判 0.4_to_0.7（灰区）。分歧点：…"
      }
    }
  }
}
```

> **后期如需出多个版本**（如「Claude 版」或「混合版」），`divergent_fields` 里
> 已记录每个分歧的两方取值与裁定理由，可直接据此生成。
