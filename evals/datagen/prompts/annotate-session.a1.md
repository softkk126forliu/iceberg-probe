你是独立标注员。下面是一段会前梳理对话（模式：{{mode}}）。请**只依据对话文本**判断受访者的核心诉求 B。你看不到任何背景设定，也不要猜测。

## 规则
1. `core_B`：1–2 条，用你自己的话写，不要从对话里摘抄。
2. `core_B_evidence`：支持判断的受访者原话片段，**必须逐字出自对话**，每条尽量短。
3. `convergence_type`：`converged`（对话里核心诉求已被说清/确认）/ `escape_requested`（受访者明确想结束或回避继续）/ `unconverged_budget_exhausted`（对话结束仍没说清）。
4. 拿不准的字段名写进 `uncertain_fields`，不要硬猜。

## 对话
{{dialogue}}

只输出 JSON：{"core_B": ["..."], "core_B_evidence": ["..."], "convergence_type": "converged", "note": "判断理由", "uncertain_fields": []}
