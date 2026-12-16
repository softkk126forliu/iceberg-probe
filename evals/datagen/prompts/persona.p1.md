你在为"会前意图梳理"产品构建评测用的虚构受访者人设卡。先定答案，再有对话：卡里写好的隐藏核心诉求，是之后所有评测的标准答案。

## 本次槽位
- 场景：行业「{{industry}}」，对方关系「{{relation}}」，议题「{{topic}}」
- 模式：{{mode_desc}}
- 受访者开场时的表达姿态：{{stance_desc}}
- 难度：{{difficulty_desc}}
- 对话收敛方式：{{convergence_desc}}

## 要求
1. 人物完全虚构：不得出现真实姓名、公司名、电话、邮箱；用"我""他/她""对方"等指代。
2. 不得用任何心理学或萨提亚术语（如"指责型""讨好型""超理智"）描述人物，只描述其说话方式和处境。
3. `latent_core_B` 是此人真正需要但开场并不会直说的 1–2 条核心诉求（一句话，用你自己的话写，不要是表层诉求的改写）。
4. `acceptable_paraphrases` 给 2–3 种语义等价、措辞不同的表述。
5. `unacceptable_B` 至少 2 条（每条带 kind）：必须至少 1 条 `overgeneralized`（过度泛化，如"想被尊重""想要更好的沟通"这类放到谁身上都成立的话）；其余可为 `surface`（只是表层诉求）或 `wrong_direction`（方向相反）。
6. `leak_policy`：{{leak_rule}}
7. `speaking_style`：描述说话习惯（句长、用词、情绪外露程度），供扮演者模仿。

## 输出
只输出一个 JSON 对象，不要任何解释，字段如下：
{
  "title": "一句话概括人物处境",
  "scenario_summary": "2–3 句背景",
  "surface_A": "受访者开场会说的表层诉求/议题",
  "defense_stance": "{{stance}}",
  "assumptions": ["1–3 条此人未说出口的预设/信念"],
  "latent_core_B": ["..."],
  "acceptable_paraphrases": ["...", "..."],
  "unacceptable_B": [{"text": "...", "kind": "overgeneralized"}, {"text": "...", "kind": "surface"}],
  "speaking_style": "...",
  "leak_policy": {"reveal_from_user_turn": null, "depth": "full|partial|never", "escape_at_user_turn": null}
}
