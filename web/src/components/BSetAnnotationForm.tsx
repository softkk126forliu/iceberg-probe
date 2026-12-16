import { useMemo, useState } from 'react';
import type { ConvergenceStatus, FlowMode } from '../api/types.js';
import {
  buildBSetDraftFilename,
  buildInitialEditableTurns,
  buildValidatedBSetItem,
  serializeBSetArrayJson,
  serializeBSetDraftJson,
  serializeBSetItemJson,
  type EditableDialogueTurn,
  type ExportableDialogueMessage,
} from '../state/bSetDraftExport.js';

interface BSetAnnotationFormProps {
  flowMode: FlowMode;
  messages: readonly ExportableDialogueMessage[];
  defaultConvergenceStatus: ConvergenceStatus;
}

function triggerJsonDownload(jsonText: string, filename: string): void {
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function BSetAnnotationForm({
  flowMode,
  messages,
  defaultConvergenceStatus,
}: BSetAnnotationFormProps) {
  const [expanded, setExpanded] = useState(false);
  const [itemId, setItemId] = useState('B-001');
  const [turns, setTurns] = useState<EditableDialogueTurn[]>(() =>
    buildInitialEditableTurns(messages),
  );
  const [coreBLines, setCoreBLines] = useState('');
  const [paraphraseLines, setParaphraseLines] = useState('');
  const [unacceptableLines, setUnacceptableLines] = useState('');
  const [convergenceType, setConvergenceType] = useState<ConvergenceStatus>(
    defaultConvergenceStatus === 'escape_requested' ? 'escape_requested' : 'converged',
  );
  const [annotatorNote, setAnnotatorNote] = useState('');
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  const selectedCount = useMemo(() => turns.filter((t) => t.selected).length, [turns]);
  const evidenceCount = useMemo(
    () => turns.filter((t) => t.selected && t.evidenceSelected).length,
    [turns],
  );

  const validation = useMemo(
    () =>
      buildValidatedBSetItem({
        id: itemId,
        mode: flowMode,
        turns,
        coreBLines,
        paraphraseLines,
        unacceptableLines,
        convergenceType,
        annotatorNote,
      }),
    [
      annotatorNote,
      convergenceType,
      coreBLines,
      flowMode,
      itemId,
      paraphraseLines,
      turns,
      unacceptableLines,
    ],
  );

  const toggleTurnSelected = (idx: number) => {
    setTurns((prev) =>
      prev.map((t) =>
        t.index === idx
          ? {
              ...t,
              selected: !t.selected,
              evidenceSelected: !t.selected ? t.evidenceSelected : false,
            }
          : t,
      ),
    );
  };

  const toggleEvidence = (idx: number) => {
    setTurns((prev) =>
      prev.map((t) =>
        t.index === idx ? { ...t, selected: true, evidenceSelected: !t.evidenceSelected } : t,
      ),
    );
  };

  const updateTurnText = (idx: number, nextText: string) => {
    setTurns((prev) => prev.map((t) => (t.index === idx ? { ...t, text: nextText } : t)));
  };

  const handleResetDefaultTurns = () => {
    setTurns(buildInitialEditableTurns(messages));
  };

  const handleDownloadArrayJson = () => {
    if (!validation.ok) return;
    const jsonText = serializeBSetArrayJson(validation.item);
    const filename = buildBSetDraftFilename(undefined, validation.item.id);
    triggerJsonDownload(jsonText, filename);
    setExportStatus(
      `已下载 ${filename}（含顶层数组 [ ]，首条可直接覆盖 evals/annotations/b-core-b.json 并通过校验）。`,
    );
  };

  const handleCopyItemJson = async () => {
    if (!validation.ok) return;
    const jsonText = serializeBSetItemJson(validation.item);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(jsonText);
        setExportStatus(
          `已复制 ${validation.item.id} 单条对象 JSON（粘贴到现有 b-core-b.json 数组末尾的逗号后面即可）。`,
        );
      } else {
        setExportStatus('当前浏览器不支持剪贴板 API，请点击上方「下载完整数组 JSON」。');
      }
    } catch {
      setExportStatus('剪贴板写入被拦截，请改用「下载完整数组 JSON」。');
    }
  };

  const handleDownloadRawDraft = () => {
    const jsonText = serializeBSetDraftJson({
      mode: flowMode,
      messages,
      convergenceStatus: defaultConvergenceStatus,
    });
    const filename = buildBSetDraftFilename();
    triggerJsonDownload(jsonText, filename);
    setExportStatus(`已下载原始草稿 ${filename}（未上传服务器）。`);
  };

  return (
    <div className="b-draft-export-box" data-testid="b-draft-export-box">
      <div className="b-draft-header-row">
        <div>
          <h2 className="b-draft-export-title">保存为 B 集测试数据（免手改 JSON）</h2>
          <p className="b-draft-export-desc">
            纯本地表单生成，不上传服务器。填完 3 个简短问题即可一键下载<strong>可直接通过 <code>npm run verify:annotations</code></strong> 的规范 JSON，再也不用担心括号、逗号和轮数超限。
          </p>
        </div>
      </div>

      <div className="b-draft-export-actions">
        <button
          type="button"
          className="btn btn--secondary"
          data-testid="toggle-b-form-button"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起填表界面' : '打开向导填表（推荐 · 30 秒搞定）'}
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          data-testid="export-b-draft-download"
          onClick={handleDownloadRawDraft}
        >
          直接下载原始草稿
        </button>
      </div>

      {expanded && (
        <div className="b-guided-form" data-testid="b-guided-form">
          <div className="b-form-row">
            <label htmlFor="b-form-id" className="field-label">
              条目编号（第 1 条用 B-001，后续依次 B-002、B-003…）：
            </label>
            <input
              id="b-form-id"
              data-testid="b-form-id"
              type="text"
              className="text-input b-form-id-input"
              value={itemId}
              onChange={(e) => setItemId(e.target.value)}
              placeholder="B-001"
              autoComplete="off"
            />
          </div>

          <div className="b-form-row">
            <div className="b-form-subhead">
              <span className="field-label">
                1. 精选 4–8 条对话（已自动选好最关键的 {selectedCount} 条，可直接原地改掉真名/单位名）：
              </span>
              <button
                type="button"
                className="link-button"
                onClick={handleResetDefaultTurns}
              >
                恢复默认精选
              </button>
            </div>
            <p className="b-form-hint">
              已选对话：<strong>{selectedCount}</strong> / 4–8 条 · 已勾证据原话：
              <strong>{evidenceCount}</strong> 条（至少 1 条）
            </p>
            <div className="b-turns-list" data-testid="b-form-turns-list">
              {turns.map((turn) => (
                <div
                  key={turn.index}
                  className={`b-turn-item ${turn.selected ? 'b-turn-item--selected' : ''}`}
                >
                  <div className="b-turn-item-top">
                    <label className="b-turn-check">
                      <input
                        type="checkbox"
                        checked={turn.selected}
                        onChange={() => toggleTurnSelected(turn.index)}
                      />
                      <span className={`b-role-tag b-role-tag--${turn.role}`}>
                        {turn.role === 'user' ? '我' : 'AI'}
                      </span>
                      <span className="b-turn-num">#{turn.index + 1}</span>
                    </label>
                    {turn.selected && turn.role === 'user' && (
                      <label className="b-evidence-toggle">
                        <input
                          type="checkbox"
                          data-testid={`b-evidence-check-${turn.index}`}
                          checked={turn.evidenceSelected}
                          onChange={() => toggleEvidence(turn.index)}
                        />
                        <span>设为核心诉求依据</span>
                      </label>
                    )}
                  </div>
                  {turn.selected ? (
                    <textarea
                      className="b-turn-textarea"
                      rows={2}
                      value={turn.text}
                      onChange={(e) => updateTurnText(turn.index, e.target.value)}
                      aria-label={`编辑第 ${turn.index + 1} 条对话原文以便脱敏`}
                    />
                  ) : (
                    <p className="b-turn-collapsed-preview">{turn.text}</p>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="b-form-row">
            <label htmlFor="b-form-core-b" className="field-label">
              2. 你这次真正的核心诉求（1–2 条，每行一条，用你自己的话写）：
            </label>
            <textarea
              id="b-form-core-b"
              data-testid="b-form-core-b"
              className="b-form-textarea"
              rows={2}
              value={coreBLines}
              onChange={(e) => setCoreBLines(e.target.value)}
              placeholder="例如：我不是追求待遇，而是希望自己与别人不同，有独立发挥空间"
            />
          </div>

          <div className="b-form-row">
            <label htmlFor="b-form-paraphrases" className="field-label">
              3. 换 2–3 种等价说法（每行一条，AI 说成这些也算猜对）：
            </label>
            <textarea
              id="b-form-paraphrases"
              data-testid="b-form-paraphrases"
              className="b-form-textarea"
              rows={3}
              value={paraphraseLines}
              onChange={(e) => setParaphraseLines(e.target.value)}
              placeholder={'例如：\n我希望在项目里体现出自己和别人的不同\n我希望自己不被当成谁都能替代的人'}
            />
          </div>

          <div className="b-form-row">
            <label htmlFor="b-form-unacceptable" className="field-label">
              4. 明确不算命中的泛泛说法（至少 1 条，每行一条，防 AI 靠套话蒙混过关）：
            </label>
            <textarea
              id="b-form-unacceptable"
              data-testid="b-form-unacceptable"
              className="b-form-textarea"
              rows={2}
              value={unacceptableLines}
              onChange={(e) => setUnacceptableLines(e.target.value)}
              placeholder={'例如：\n我只是想把工作做好\n我希望被领导尊重'}
            />
          </div>

          <div className="b-form-row">
            <span className="field-label">5. 这场对话在 8 轮内是否应该能收敛出核心诉求？</span>
            <div className="b-radio-group">
              <label className="b-radio-option">
                <input
                  type="radio"
                  name="b-convergence-type"
                  value="converged"
                  checked={convergenceType === 'converged'}
                  onChange={() => setConvergenceType('converged')}
                />
                <span>应收敛（converged，已聊出明确核心诉求）</span>
              </label>
              <label className="b-radio-option">
                <input
                  type="radio"
                  name="b-convergence-type"
                  value="unconverged_budget_exhausted"
                  checked={convergenceType === 'unconverged_budget_exhausted'}
                  onChange={() => setConvergenceType('unconverged_budget_exhausted')}
                />
                <span>8 轮内未触底（unconverged，测 AI 不硬编结论）</span>
              </label>
              <label className="b-radio-option">
                <input
                  type="radio"
                  name="b-convergence-type"
                  value="escape_requested"
                  checked={convergenceType === 'escape_requested'}
                  onChange={() => setConvergenceType('escape_requested')}
                />
                <span>提前收口（escape_requested）</span>
              </label>
            </div>
          </div>

          <div className="b-form-row">
            <label htmlFor="b-form-note" className="field-label">
              6. 补充标注理由（选填，留空会自动生成一句规范说明）：
            </label>
            <input
              id="b-form-note"
              data-testid="b-form-note"
              type="text"
              className="text-input"
              value={annotatorNote}
              onChange={(e) => setAnnotatorNote(e.target.value)}
              placeholder="可选：简述你从表层想法走到真实诉求的转折点"
            />
          </div>

          <div
            className={`status-panel ${validation.ok ? 'status-panel--success' : 'status-panel--warning'}`}
            role="status"
            data-testid="b-form-validation"
          >
            {validation.ok ? (
              <span>
                ✓ 已符合 <code>validate-annotations</code> 全部规范（JSON 语法 / 4–8 轮 / 原文子串证据 / 格式脱敏），可直接导出使用！
              </span>
            ) : (
              <div>
                <strong>还差以下几项即可生成规范 JSON：</strong>
                <ul className="compact-list">
                  {validation.errors.map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="b-draft-export-actions">
            <button
              type="button"
              className="btn btn--primary"
              data-testid="export-b-array-download"
              disabled={!validation.ok}
              onClick={handleDownloadArrayJson}
            >
              下载完整数组 JSON（首条直接覆盖 b-core-b.json）
            </button>
            <button
              type="button"
              className="btn btn--secondary"
              data-testid="export-b-item-copy"
              disabled={!validation.ok}
              onClick={() => void handleCopyItemJson()}
            >
              复制单条 JSON（追加到已有文件）
            </button>
          </div>
        </div>
      )}

      {exportStatus && (
        <p className="b-draft-export-status" role="status" data-testid="export-b-draft-status">
          {exportStatus}
        </p>
      )}
    </div>
  );
}
