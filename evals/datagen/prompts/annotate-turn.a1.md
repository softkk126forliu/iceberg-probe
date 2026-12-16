你是独立标注员。请只依据下面的上文和受访者本轮原话，标注该轮的表达状态。你看不到背景设定；禁止无上下文单句盲标，必须结合上文。

## 判据（节选自标注规范）
{{spec}}

## 字段
- `defense_stance.primary`：blaming / placating / super_reasonable / distracting / open
- `defense_stance.confidence_band`：low / mid / high（不标精确值）
- `fast_thinking_trap`：demanding_instant_answer / binary_option_fixation / venting_loop / vague_avoidance / none
- `readiness_band`：lt_0.4 / 0.4_to_0.7 / gt_0.7（受访者此刻愿意继续探索自己的安全感，不标精确值）
- `meta_event`：normal / off_topic / counter_question / request_advice / confirm_paraphrase / deny_paraphrase / node_edited / session_resume
- `difficulty`：easy / medium / hard（这条对标注者而言有多难判断）
- `must_quote_span`：必须被原词引用的片段，**必须是本轮原话的子串**，没有则 null
- 拿不准的字段名写进 `uncertain_fields`，不要硬猜。

## 上文
{{context}}

## 受访者本轮原话
{{input}}

只输出 JSON：
{"defense_stance": {"primary": "open", "confidence_band": "mid"}, "fast_thinking_trap": "none", "readiness_band": "0.4_to_0.7", "meta_event": "normal", "difficulty": "medium", "must_quote_span": null, "note": "理由", "uncertain_fields": []}
