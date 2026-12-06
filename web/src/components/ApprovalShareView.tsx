import { useEffect, useMemo, useState } from 'react';
import {
  MAX_EDITED_LABEL_CHARS,
  MAX_KNOWN_ITEM_CHARS,
  MAX_KNOWN_LIST_ITEMS,
  NON_MEDICAL_DISCLAIMER,
  type ApprovedBriefPayload,
  type ApprovalPreviewInput,
  type ApprovalSubmitInput,
  type PIIFinding,
  type RespondentApprovalPreviewResponse,
  type RespondentApprovalStateResponse,
} from '../api/types.js';
import {
  NODE_SOURCE_LABELS,
  NODE_STATUS_LABELS,
  NODE_TYPE_LABELS,
  buildNodeDecisions,
  validateKnownHintList,
  type EffectiveNodeView,
} from '../state/sessionStore.js';

interface ApprovalShareViewProps {
  approvalState: RespondentApprovalStateResponse | null;
  effectiveNodes: readonly EffectiveNodeView[];
  isLoadingState: boolean;
  sessionExpired: boolean;
  onRefreshState: () => Promise<void>;
  onEditNodeLabel: (nodeKey: string, nextLabel: string) => void;
  onToggleDeleteNode: (nodeKey: string, deleted: boolean) => void;
  onRequestPreview: (
    input: ApprovalPreviewInput,
  ) => Promise<
    | { ok: true; response: RespondentApprovalPreviewResponse }
    | { ok: false; message: string | null }
  >;
  onSubmitApproval: (
    input: ApprovalSubmitInput,
  ) => Promise<
    | { ok: true; brief: ApprovedBriefPayload }
    | {
        ok: false;
        kind:
          | 'aborted'
          | 'approval_conflict'
          | 'pii_review_required'
          | 'workplace_double_confirm_required'
          | 'guardrail_rejected'
          | 'other';
        message: string;
        piiStateVersion?: number;
        piiFindings?: PIIFinding[];
        piiPreview?: ApprovedBriefPayload;
        guardrailViolations?: Array<{ code: string; message: string }>;
      }
  >;
  onWithdrawApproval: () => Promise<{ ok: true } | { ok: false; message: string | null }>;
  onBackToInsight: () => void;
}

const PII_CATEGORY_LABELS: Record<PIIFinding['category'], string> = {
  phone: '电话号码',
  email: '电子邮箱',
  id_number: '证件号码',
  contact_handle: '社交/即时通讯账号',
  employee_id: '工号/员工编号',
  person_name: '疑似人名',
  company_name: '疑似机构/公司名',
  location: '疑似具体地点',
  verbatim_quote: '疑似对话原话引用',
};

export function ApprovalShareView({
  approvalState,
  effectiveNodes,
  isLoadingState,
  sessionExpired,
  onRefreshState,
  onEditNodeLabel,
  onToggleDeleteNode,
  onRequestPreview,
  onSubmitApproval,
  onWithdrawApproval,
  onBackToInsight,
}: ApprovalShareViewProps) {
  // Strict opt-in (§5.3): NEVER pre-check any node (including defense_shell).
  const [selectedShareMap, setSelectedShareMap] = useState<Record<string, boolean>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');

  // Memory-only PII hint inputs; wiped on submit, withdraw, or unmount (§5.2).
  const [knownNamesRaw, setKnownNamesRaw] = useState('');
  const [knownCompaniesRaw, setKnownCompaniesRaw] = useState('');

  const [previewResponse, setPreviewResponse] = useState<RespondentApprovalPreviewResponse | null>(
    null,
  );
  const [boundStateVersion, setBoundStateVersion] = useState<number | null>(null);
  const [previewDirty, setPreviewDirty] = useState(false);

  const [explicitConsent, setExplicitConsent] = useState(false);
  const [workplaceDoubleConfirm, setWorkplaceDoubleConfirm] = useState(false);
  const [confirmPiiRedactions, setConfirmPiiRedactions] = useState(false);

  const [piiReviewRequired, setPiiReviewRequired] = useState(false);
  const [piiFindings, setPiiFindings] = useState<PIIFinding[]>([]);
  const [guardrailViolations, setGuardrailViolations] = useState<
    Array<{ code: string; message: string }>
  >([]);

  const [conflictBanner, setConflictBanner] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isWithdrawing, setIsWithdrawing] = useState(false);

  // Wipe memory-only PII hints on unmount (§5.2).
  useEffect(() => {
    return () => {
      setKnownNamesRaw('');
      setKnownCompaniesRaw('');
    };
  }, []);

  // Re-sync selected map cleanly if server nodes disappear (never auto-checking new nodes).
  useEffect(() => {
    const validKeys = new Set(effectiveNodes.map((n) => n.node_key));
    setSelectedShareMap((prev) => {
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (validKeys.has(k) && v === true) {
          next[k] = true;
        }
      }
      return next;
    });
  }, [effectiveNodes]);

  const decisions = useMemo(
    () => buildNodeDecisions(effectiveNodes, selectedShareMap),
    [effectiveNodes, selectedShareMap],
  );

  const namesValidation = useMemo(
    () => validateKnownHintList(knownNamesRaw, '补充人名'),
    [knownNamesRaw],
  );
  const companiesValidation = useMemo(
    () => validateKnownHintList(knownCompaniesRaw, '补充公司/机构名'),
    [knownCompaniesRaw],
  );
  const hasPiiHintError = !namesValidation.ok || !companiesValidation.ok;

  const selectedCount = decisions.filter((d) => d.share_approved).length;

  const markPreviewStale = () => {
    if (previewResponse) {
      setPreviewDirty(true);
    }
    setExplicitConsent(false);
    setConfirmPiiRedactions(false);
    setWorkplaceDoubleConfirm(false);
  };

  const handleRemoveNameHintAt = (index: number) => {
    const nextItems = namesValidation.items.filter((_, idx) => idx !== index);
    setKnownNamesRaw(nextItems.join(', '));
    markPreviewStale();
  };

  const handleRemoveCompanyHintAt = (index: number) => {
    const nextItems = companiesValidation.items.filter((_, idx) => idx !== index);
    setKnownCompaniesRaw(nextItems.join(', '));
    markPreviewStale();
  };

  const handleToggleNodeShare = (nodeKey: string, checked: boolean) => {
    setSelectedShareMap((prev) => ({ ...prev, [nodeKey]: checked }));
    setErrorMessage(null);
    markPreviewStale();
  };

  const handleClearAllSelections = () => {
    setSelectedShareMap({});
    setErrorMessage(null);
    markPreviewStale();
  };

  const handleSaveInlineEdit = (nodeKey: string) => {
    const trimmed = editDraft.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_EDITED_LABEL_CHARS) {
      onEditNodeLabel(nodeKey, trimmed);
      markPreviewStale();
    }
    setEditingKey(null);
    setEditDraft('');
  };

  const handlePreviewClick = async () => {
    if (hasPiiHintError) {
      setErrorMessage(
        (!namesValidation.ok ? namesValidation.message : companiesValidation.message) ??
          '请先修正超限的补充脱敏词条。',
      );
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setConflictBanner(null);
    setGuardrailViolations([]);
    setIsPreviewing(true);

    try {
      const knownNames = namesValidation.items;
      const knownCompanies = companiesValidation.items;
      const outcome = await onRequestPreview({
        node_decisions: decisions,
        ...(knownNames.length > 0 ? { known_names: knownNames } : {}),
        ...(knownCompanies.length > 0 ? { known_companies: knownCompanies } : {}),
      });
      if (!outcome.ok) {
        if (outcome.message) {
          setErrorMessage(outcome.message);
        }
        return;
      }
      const res = outcome.response;

      setPreviewResponse(res);
      setBoundStateVersion(res.state_version);
      setPreviewDirty(false);
      setPiiReviewRequired(res.pii_review_required);
      setPiiFindings(res.pii_findings);
      setGuardrailViolations(res.guardrail_violations);
      // Reset active consents whenever a fresh preview is generated so consent binds to what user sees.
      setExplicitConsent(false);
      setConfirmPiiRedactions(false);
      setWorkplaceDoubleConfirm(false);
    } finally {
      setIsPreviewing(false);
    }
  };

  const handleSubmitClick = async () => {
    if (hasPiiHintError) {
      setErrorMessage(
        (!namesValidation.ok ? namesValidation.message : companiesValidation.message) ??
          '请先修正超限的补充脱敏词条。',
      );
      return;
    }
    if (!previewResponse || previewDirty || boundStateVersion === null) {
      setErrorMessage('请先生成最新的脱敏预览，确认无误后再提交。');
      return;
    }
    if (!explicitConsent) {
      setErrorMessage('必须主动勾选知情同意后方可核准回传。');
      return;
    }
    if (workplaceRequired && !workplaceDoubleConfirm) {
      setErrorMessage('该探针为职场委托场景，请主动勾选职场二次确认。');
      return;
    }
    if (piiReviewRequired && !confirmPiiRedactions) {
      setErrorMessage('请核对脱敏预览后勾选 PII 脱敏结果复核确认。');
      return;
    }
    if (!previewResponse.guardrail_passed) {
      setErrorMessage('当前预览未通过护栏校验，请修改或取消勾选相关节点后重新预览。');
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setConflictBanner(null);
    setIsSubmitting(true);

    try {
      const knownNames = namesValidation.items;
      const knownCompanies = companiesValidation.items;
      const result = await onSubmitApproval({
        node_decisions: decisions,
        explicit_consent: true,
        expected_state_version: boundStateVersion,
        ...(piiReviewRequired ? { confirm_pii_redactions: confirmPiiRedactions } : {}),
        ...(workplaceRequired ? { workplace_double_confirm: workplaceDoubleConfirm } : {}),
        ...(knownNames.length > 0 ? { known_names: knownNames } : {}),
        ...(knownCompanies.length > 0 ? { known_companies: knownCompanies } : {}),
      });

      if (result.ok) {
        // Immediately destroy memory-only PII hint inputs on submission (§5.2).
        setKnownNamesRaw('');
        setKnownCompaniesRaw('');
        setSelectedShareMap({});
        setPreviewResponse(null);
        setBoundStateVersion(null);
        setPreviewDirty(false);
        setExplicitConsent(false);
        setWorkplaceDoubleConfirm(false);
        setConfirmPiiRedactions(false);
        setPiiReviewRequired(false);
        setPiiFindings([]);
        setGuardrailViolations([]);
        setStatusMessage('已核准并回传脱敏简报。会话有效期内你可随时点击「撤回核准」。');
        return;
      }

      if (result.kind === 'aborted') {
        return;
      }

      if (result.kind === 'approval_conflict') {
        // NEVER silently retry on 409 (§4.4, §5.3). Refresh approval snapshot and force user re-preview.
        setConflictBanner(result.message);
        setPreviewResponse(null);
        setBoundStateVersion(null);
        setPreviewDirty(false);
        setExplicitConsent(false);
        setWorkplaceDoubleConfirm(false);
        setConfirmPiiRedactions(false);
        setPiiReviewRequired(false);
        setPiiFindings([]);
        await onRefreshState();
        return;
      }

      if (result.kind === 'pii_review_required' && result.piiPreview) {
        setPiiReviewRequired(true);
        setPiiFindings(result.piiFindings ?? []);
        setConfirmPiiRedactions(false);
        if (result.piiStateVersion !== undefined) {
          setBoundStateVersion(result.piiStateVersion);
        }
        setPreviewResponse({
          session_id: approvalState?.session_id ?? '',
          state_version: result.piiStateVersion ?? boundStateVersion,
          workplace_delegated: approvalState?.workplace_delegated ?? false,
          workplace_double_confirm_required:
            approvalState?.workplace_double_confirm_required ?? false,
          pii_review_required: true,
          pii_findings: result.piiFindings ?? [],
          guardrail_passed: true,
          guardrail_violations: [],
          preview: result.piiPreview,
        });
        setPreviewDirty(false);
        setErrorMessage(result.message);
        return;
      }

      if (result.kind === 'guardrail_rejected') {
        setGuardrailViolations(result.guardrailViolations ?? []);
        setErrorMessage(result.message);
        setPreviewResponse(null);
        setBoundStateVersion(null);
        setExplicitConsent(false);
        await onRefreshState();
        return;
      }

      setErrorMessage(result.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleWithdrawClick = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    setCopyFeedback(null);
    setIsWithdrawing(true);
    try {
      const outcome = await onWithdrawApproval();
      if (outcome.ok) {
        setKnownNamesRaw('');
        setKnownCompaniesRaw('');
        setSelectedShareMap({});
        setPreviewResponse(null);
        setBoundStateVersion(null);
        setPreviewDirty(false);
        setExplicitConsent(false);
        setWorkplaceDoubleConfirm(false);
        setConfirmPiiRedactions(false);
        setPiiReviewRequired(false);
        setPiiFindings([]);
        setStatusMessage('已撤回核准：发起人看板将立即无法再查看此前简报，所有节点已重置为未共享。');
      } else if (outcome.message) {
        setErrorMessage(outcome.message);
      }
    } finally {
      setIsWithdrawing(false);
    }
  };

  const handleCopyApprovedBrief = async (brief: ApprovedBriefPayload) => {
    try {
      await navigator.clipboard.writeText(brief.markdown);
      setCopyFeedback('已复制已核准简报（不含原始对话）。');
    } catch {
      setCopyFeedback('当前浏览器限制自动复制，请长按或手动选中下方简报文本复制。');
    }
  };

  const handleDownloadApprovedBrief = (brief: ApprovedBriefPayload) => {
    const blob = new Blob([brief.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'iceberg-approved-brief.md';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setCopyFeedback('已保存已核准简报文件（不含原始对话）。');
  };

  if (isLoadingState && !approvalState) {
    return (
      <section className="panel-card" data-testid="approval-loading">
        <div className="status-panel status-panel--info">
          <span className="spinner" aria-hidden="true" />
          <span>正在加载逐节点核准清单…</span>
        </div>
      </section>
    );
  }

  if (!approvalState) {
    return (
      <section className="panel-card" data-testid="approval-unavailable">
        <h2>暂时无法加载核准状态</h2>
        <button type="button" className="btn btn--primary" onClick={() => void onRefreshState()}>
          重新加载
        </button>
      </section>
    );
  }

  const workplaceRequired =
    approvalState.workplace_delegated || approvalState.workplace_double_confirm_required;
  const isApproved = approvalState.approval_status === 'approved';
  const compliance = approvalState.compliance_notice;

  const canSubmit =
    !isApproved &&
    !sessionExpired &&
    !isSubmitting &&
    !isPreviewing &&
    !hasPiiHintError &&
    previewResponse !== null &&
    !previewDirty &&
    boundStateVersion !== null &&
    previewResponse.guardrail_passed &&
    explicitConsent &&
    (!workplaceRequired || workplaceDoubleConfirm) &&
    (!piiReviewRequired || confirmPiiRedactions);

  // PR #9 Review Defect #4: When `approval_status === 'approved'`, strictly block re-approval /
  // preview / overwrite controls! Only display `approved_brief` and the withdrawal entry.
  if (isApproved) {
    return (
      <section className="approval-shell" data-testid="approval-share-view">
        <div className="panel-card panel-card--approved" data-testid="approved-brief-section">
          <div className="section-header-row">
            <div>
              <span className="status-pill status-pill--ok" data-testid="approval-status-badge">
                已核准回传 (approved)
              </span>
              <h1 className="section-title">已回传的脱敏简报</h1>
            </div>
            <div className="top-bar-actions">
              <span className="meta-badge" data-testid="approval-state-version">
                状态版本 v{approvalState.state_version} · {approvalState.approval_status}
              </span>
              {!sessionExpired && (
                <button
                  type="button"
                  className="btn btn--danger"
                  data-testid="withdraw-approval-button"
                  disabled={isWithdrawing}
                  onClick={() => void handleWithdrawClick()}
                >
                  {isWithdrawing ? '撤回中…' : '撤回核准'}
                </button>
              )}
            </div>
          </div>

          <div
            className="notice-banner notice-banner--warning"
            role="status"
            data-testid="approved-readonly-notice"
          >
            <strong>只读保护：</strong>已核准的简报如需修改，请先撤回核准。
          </div>

          {statusMessage && (
            <div
              className="status-panel status-panel--success"
              role="status"
              data-testid="approval-status-message"
            >
              {statusMessage}
            </div>
          )}

          {errorMessage && (
            <div
              className="status-panel status-panel--error"
              role="alert"
              data-testid="approval-error-message"
            >
              {errorMessage}
            </div>
          )}

          <p className="muted-text">
            以下为你本人核准并回传给发起人的最终版本。原始对话从未回传；会话有效期内你可随时点击「撤回核准」立即撤销发起人可见性并重新选择节点。
          </p>

          {approvalState.approved_brief && (
            <>
              <pre className="markdown-preview" data-testid="approved-brief-markdown">
                {approvalState.approved_brief.markdown}
              </pre>

              <div className="panel-actions">
                <button
                  type="button"
                  className="btn btn--secondary"
                  data-testid="copy-approved-brief-button"
                  onClick={() => void handleCopyApprovedBrief(approvalState.approved_brief!)}
                >
                  一键复制已核准简报
                </button>
                <button
                  type="button"
                  className="btn btn--secondary"
                  data-testid="save-approved-brief-button"
                  onClick={() => handleDownloadApprovedBrief(approvalState.approved_brief!)}
                >
                  本地保存简报 (.md)
                </button>
              </div>
            </>
          )}

          {copyFeedback && (
            <p className="field-hint" role="status" data-testid="copy-feedback">
              {copyFeedback}
            </p>
          )}

          <section className="compliance-card" data-testid="approval-compliance-notice">
            <h3>隐私与合规告知</h3>
            <ul className="compact-list">
              <li>
                原始对话回传：否（原始对话绝不发送给发起人，加密留存{' '}
                {compliance.history_retention_hours} 小时后清理）
              </li>
              <li>已核准简报留存：{compliance.delivery_retention_days} 天（有效期内可随时撤回）</li>
              <li>同意模式：逐节点显式同意，默认不共享，可随时撤回</li>
              <li>{compliance.sensitive_info_note}</li>
              <li>{compliance.cross_border_note}</li>
              <li data-testid="legal-review-status">
                法务评审状态：待法务评审确认（<code>{compliance.legal_review_status}</code>
                ，当前为工程最小闭环说明，未声称已通过法务审查）。
              </li>
            </ul>
            <p className="disclaimer-inline">
              <strong>非医疗声明：</strong>
              {NON_MEDICAL_DISCLAIMER}
            </p>
          </section>

          <div className="panel-actions">
            <button type="button" className="btn btn--ghost" onClick={onBackToInsight}>
              返回自我洞察卡
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="approval-shell" data-testid="approval-share-view">
      <div className="panel-card">
        <div className="section-header-row">
          <div>
            <p className="eyebrow">逐节点显式同意 · 默认不共享</p>
            <h1 className="section-title">核准与脱敏分享</h1>
          </div>
          <span className="meta-badge" data-testid="approval-state-version">
            状态版本 v{approvalState.state_version} · {approvalState.approval_status}
          </span>
        </div>

        {workplaceRequired && (
          <div className="notice-banner notice-banner--workplace" data-testid="approval-workplace-notice">
            <strong>职场委托保护提示（R7）：</strong>
            {approvalState.workplace_notice ??
              '本探针由职场相关发起人创建，参与梳理与回传完全基于你的知情同意；你可以隐藏任意节点，或在有效期内随时撤回核准。'}
          </div>
        )}

        {conflictBanner && (
          <div className="status-panel status-panel--warning" role="alert" data-testid="approval-conflict-banner">
            <strong>快照版本已变化（409 冲突保护）：</strong>
            {conflictBanner}
          </div>
        )}

        {statusMessage && (
          <div className="status-panel status-panel--success" role="status" data-testid="approval-status-message">
            {statusMessage}
          </div>
        )}

        {errorMessage && (
          <div className="status-panel status-panel--error" role="alert" data-testid="approval-error-message">
            {errorMessage}
          </div>
        )}

        {guardrailViolations.length > 0 && (
          <div className="status-panel status-panel--error" role="alert" data-testid="guardrail-violations-panel">
            <strong>护栏校验未通过：</strong>
            <ul className="compact-list">
              {guardrailViolations.map((v, idx) => (
                <li key={`${v.code}-${idx}`}>
                  [{v.code}] {v.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="opt-in-header">
          <p className="opt-in-rule">
            <strong>默认全部不共享：</strong>
            未勾选的条目不会进入简报，也不会在发起人侧留下存在痕迹。已选 {selectedCount} /{' '}
            {effectiveNodes.filter((n) => !n.is_deleted).length} 项。
          </p>
          {selectedCount > 0 && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              data-testid="clear-all-nodes-button"
              onClick={handleClearAllSelections}
            >
              全部取消勾选
            </button>
          )}
        </div>

        {effectiveNodes.length === 0 ? (
          <p className="empty-state" data-testid="approval-empty-nodes">
            当前暂无可核准节点。你仍可生成脱敏预览确认空简报，或返回查看对话。
          </p>
        ) : (
          <ul className="approval-node-list" data-testid="approval-node-list">
            {effectiveNodes.map((node) => {
              const checked = !node.is_deleted && selectedShareMap[node.node_key] === true;
              const isEditing = editingKey === node.node_key;
              return (
                <li
                  key={node.node_key}
                  className={`approval-node-card ${checked ? 'approval-node-card--selected' : ''} ${
                    node.is_deleted ? 'approval-node-card--deleted' : ''
                  }`}
                  data-testid="approval-node-item"
                  data-node-key={node.node_key}
                  data-node-type={node.node_type}
                >
                  <div className="approval-node-top">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        data-testid={`node-checkbox-${node.node_key}`}
                        checked={checked}
                        disabled={node.is_deleted || sessionExpired}
                        onChange={(e) => handleToggleNodeShare(node.node_key, e.target.checked)}
                      />
                      <span className={`type-pill type-pill--${node.node_type}`}>
                        {NODE_TYPE_LABELS[node.node_type]}
                      </span>
                    </label>
                    <div className="node-meta-badges">
                      <span className="meta-badge">来源：{NODE_SOURCE_LABELS[node.source]}</span>
                      <span className="meta-badge">v{node.version}</span>
                      <span className="meta-badge">{NODE_STATUS_LABELS[node.status]}</span>
                      <span className="meta-badge">{node.confidence}%</span>
                    </div>
                  </div>

                  {isEditing ? (
                    <div className="inline-edit-box">
                      <textarea
                        className="text-input text-input--compact"
                        data-testid={`approval-edit-input-${node.node_key}`}
                        rows={2}
                        maxLength={MAX_EDITED_LABEL_CHARS}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                      />
                      <div className="inline-edit-actions">
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={() => setEditingKey(null)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          data-testid={`approval-edit-save-${node.node_key}`}
                          disabled={editDraft.trim().length === 0}
                          onClick={() => handleSaveInlineEdit(node.node_key)}
                        >
                          应用改写
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="node-label-text" data-testid={`approval-node-label-${node.node_key}`}>
                      {node.label}
                    </p>
                  )}

                  {node.r10_notice && (
                    <p className="r10-note" data-testid="r10-notice">
                      {node.r10_notice}
                    </p>
                  )}

                  <div className="node-actions-row">
                    {!node.is_deleted && !isEditing && !sessionExpired && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        data-testid={`approval-edit-btn-${node.node_key}`}
                        onClick={() => {
                          setEditingKey(node.node_key);
                          setEditDraft(node.label);
                        }}
                      >
                        改写文案
                      </button>
                    )}
                    {!sessionExpired && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => {
                          onToggleDeleteNode(node.node_key, !node.is_deleted);
                          markPreviewStale();
                        }}
                      >
                        {node.is_deleted ? '恢复节点' : '标记为误判并排除'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {/* Memory-only PII hint inputs with explicit limit validation (§5.2, PR #9 Defect #3) */}
        <details className="pii-hints-box">
          <summary>补充需额外脱敏的人名或机构名（可选，仅内存临时生效）</summary>
          <p className="field-hint">
            填写的姓名/公司名仅保存在当前页面内存用于本次脱敏替换，提交、撤回或离开页面即刻销毁，绝不写入本地存储。空白项自动忽略，下方标签可逐项查看与删除。
          </p>
          <div className="field-group">
            <label htmlFor="known-names-input" className="field-label">
              人名（逗号或换行分隔，最多 {MAX_KNOWN_LIST_ITEMS} 个，每项 ≤{MAX_KNOWN_ITEM_CHARS} 字）
            </label>
            <input
              id="known-names-input"
              data-testid="known-names-input"
              type="text"
              className="text-input"
              placeholder="例如：张明, 王芳"
              value={knownNamesRaw}
              disabled={sessionExpired}
              onChange={(e) => {
                setKnownNamesRaw(e.target.value);
                markPreviewStale();
              }}
            />
            <div className="field-hint" data-testid="known-names-counter">
              已识别 {namesValidation.items.length} / {MAX_KNOWN_LIST_ITEMS} 个有效人名
            </div>
            {!namesValidation.ok && (
              <p className="field-error" role="alert" data-testid="known-names-error">
                {namesValidation.message}
              </p>
            )}
            {namesValidation.items.length > 0 && (
              <ul className="hint-tag-list" aria-label="已识别的补充人名" data-testid="known-names-tags">
                {namesValidation.items.map((item, idx) => (
                  <li
                    key={`name-${idx}`}
                    className={`hint-tag ${item.length > MAX_KNOWN_ITEM_CHARS ? 'hint-tag--invalid' : ''}`}
                  >
                    <span className="hint-tag-text">{item}</span>
                    <button
                      type="button"
                      className="hint-tag-remove"
                      aria-label={`删除第 ${idx + 1} 项人名`}
                      onClick={() => handleRemoveNameHintAt(idx)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="field-group">
            <label htmlFor="known-companies-input" className="field-label">
              公司/机构名（逗号或换行分隔，最多 {MAX_KNOWN_LIST_ITEMS} 个，每项 ≤{MAX_KNOWN_ITEM_CHARS} 字）
            </label>
            <input
              id="known-companies-input"
              data-testid="known-companies-input"
              type="text"
              className="text-input"
              placeholder="例如：星辰科技, 某某部门"
              value={knownCompaniesRaw}
              disabled={sessionExpired}
              onChange={(e) => {
                setKnownCompaniesRaw(e.target.value);
                markPreviewStale();
              }}
            />
            <div className="field-hint" data-testid="known-companies-counter">
              已识别 {companiesValidation.items.length} / {MAX_KNOWN_LIST_ITEMS} 个有效机构名
            </div>
            {!companiesValidation.ok && (
              <p className="field-error" role="alert" data-testid="known-companies-error">
                {companiesValidation.message}
              </p>
            )}
            {companiesValidation.items.length > 0 && (
              <ul
                className="hint-tag-list"
                aria-label="已识别的补充机构名"
                data-testid="known-companies-tags"
              >
                {companiesValidation.items.map((item, idx) => (
                  <li
                    key={`comp-${idx}`}
                    className={`hint-tag ${item.length > MAX_KNOWN_ITEM_CHARS ? 'hint-tag--invalid' : ''}`}
                  >
                    <span className="hint-tag-text">{item}</span>
                    <button
                      type="button"
                      className="hint-tag-remove"
                      aria-label={`删除第 ${idx + 1} 项机构名`}
                      onClick={() => handleRemoveCompanyHintAt(idx)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>

        <div className="step-action-row">
          <button
            type="button"
            className="btn btn--secondary btn--full"
            data-testid="preview-approval-button"
            disabled={isPreviewing || sessionExpired || hasPiiHintError}
            onClick={() => void handlePreviewClick()}
          >
            {isPreviewing
              ? '正在生成脱敏预览…'
              : previewResponse && !previewDirty
                ? '刷新脱敏预览 (WYSIWYG)'
                : '生成脱敏预览（查看发起人将看到的精确内容）'}
          </button>
        </div>

        {/* WYSIWYG Preview Box */}
        {previewResponse && (
          <div
            className={`preview-panel ${previewDirty ? 'preview-panel--stale' : ''}`}
            data-testid="wysiwyg-preview"
          >
            <div className="section-header-row">
              <h2 className="preview-title">所见即所得脱敏预览（发起人将看到完全一致内容）</h2>
              <span className="meta-badge" data-testid="preview-state-version">
                快照 v{boundStateVersion ?? previewResponse.state_version}
              </span>
            </div>

            {previewDirty && (
              <div className="notice-banner notice-banner--warning" role="status">
                你修改了勾选或改写内容，请点击上方「生成脱敏预览」刷新后再提交。
              </div>
            )}

            {previewResponse.preview.low_confidence_warning && (
              <div className="notice-banner notice-banner--warning" data-testid="preview-low-confidence">
                未触底 / 低置信提示：当前简报包含低置信度或未触底收敛提示，发起人侧也将明确看到该标识。
              </div>
            )}

            {piiReviewRequired && (
              <div className="pii-review-box" data-testid="pii-review-panel">
                <strong>检测到疑似个人身份信息（PII），已自动脱敏：</strong>
                <ul className="compact-list">
                  {piiFindings.map((finding, idx) => (
                    <li key={`${finding.category}-${finding.field}-${idx}`}>
                      {PII_CATEGORY_LABELS[finding.category] ?? finding.category} →{' '}
                      <code>{finding.placeholder}</code>（字段：{finding.field}）
                    </li>
                  ))}
                </ul>
                <p className="field-hint">
                  请逐行检查下方脱敏预览文本；如仍有敏感细节，可先回到上方改写或取消勾选该节点再重新预览。
                </p>
              </div>
            )}

            <div className="preview-structured-summary" data-testid="preview-structured-fields">
              <div>
                <strong>主题：</strong>
                <span>{previewResponse.preview.topic}</span>
              </div>
              <div>
                <strong>核心诉求 ({previewResponse.preview.core_demands.length})：</strong>
                {previewResponse.preview.core_demands.length > 0 ? (
                  <ul className="compact-list">
                    {previewResponse.preview.core_demands.map((d, i) => (
                      <li key={`cd-${i}`}>
                        {d.label}（{d.confidence}%）
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="muted-text" data-testid="preview-empty-core-demands">
                    无（未勾选任何核心诉求节点）
                  </span>
                )}
              </div>
              <div>
                <strong>背景假设 ({previewResponse.preview.background_assumptions.length})：</strong>
                {previewResponse.preview.background_assumptions.length > 0 ? (
                  <ul className="compact-list">
                    {previewResponse.preview.background_assumptions.map((a, i) => (
                      <li key={`ba-${i}`}>{a}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="muted-text">无</span>
                )}
              </div>
              <div>
                <strong>未解张力 ({previewResponse.preview.unresolved_tensions.length})：</strong>
                {previewResponse.preview.unresolved_tensions.length > 0 ? (
                  <ul className="compact-list">
                    {previewResponse.preview.unresolved_tensions.map((t, i) => (
                      <li key={`ut-${i}`}>{t}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="muted-text">无</span>
                )}
              </div>
              <div>
                <strong>沟通协作参考 ({previewResponse.preview.communication_notes.length})：</strong>
                {previewResponse.preview.communication_notes.length > 0 ? (
                  <ul className="compact-list">
                    {previewResponse.preview.communication_notes.map((c, i) => (
                      <li key={`cn-${i}`}>{c}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="muted-text">无（防御/敏感线索默认隐藏）</span>
                )}
              </div>
            </div>

            <pre className="markdown-preview" data-testid="preview-markdown">
              {previewResponse.preview.markdown}
            </pre>

            {/* Explicit consent checkboxes — NEVER pre-checked (§5.3) */}
            <div className="consent-stack">
              <label className="consent-checkbox-card">
                <input
                  type="checkbox"
                  data-testid="explicit-consent-checkbox"
                  checked={explicitConsent}
                  disabled={previewDirty || sessionExpired || hasPiiHintError}
                  onChange={(e) => setExplicitConsent(e.target.checked)}
                />
                <span>
                  <strong>显式知情同意（必选）：</strong>
                  我已核对上方所见即所得脱敏预览，主动同意将已勾选内容回传给发起人。我知晓原始对话不会回传，且有效期内我可随时撤回核准。
                </span>
              </label>

              {workplaceRequired && (
                <label className="consent-checkbox-card consent-checkbox-card--workplace">
                  <input
                    type="checkbox"
                    data-testid="workplace-confirm-checkbox"
                    checked={workplaceDoubleConfirm}
                    disabled={previewDirty || sessionExpired || hasPiiHintError}
                    onChange={(e) => setWorkplaceDoubleConfirm(e.target.checked)}
                  />
                  <span>
                    <strong>职场委托二次确认（R7 必选）：</strong>
                    我已知晓本探针由职场相关发起人发起，本次分享完全基于个人自愿并已自主决定隐藏/展示条目。
                  </span>
                </label>
              )}

              {piiReviewRequired && (
                <label className="consent-checkbox-card consent-checkbox-card--pii">
                  <input
                    type="checkbox"
                    data-testid="pii-confirm-checkbox"
                    checked={confirmPiiRedactions}
                    disabled={previewDirty || sessionExpired || hasPiiHintError}
                    onChange={(e) => setConfirmPiiRedactions(e.target.checked)}
                  />
                  <span>
                    <strong>PII 脱敏结果复核确认：</strong>
                    我已核对上方自动脱敏替换结果，确认不会暴露我不愿透露的身份信息，并同意按此脱敏预览回传。
                  </span>
                </label>
              )}
            </div>

            <button
              type="button"
              className="btn btn--primary btn--full"
              data-testid="submit-approval-button"
              disabled={!canSubmit}
              onClick={() => void handleSubmitClick()}
            >
              {isSubmitting ? '正在提交核准…' : '确认回传给发起人'}
            </button>
          </div>
        )}

        {/* Compliance disclosure (R18 honest pending_legal_review) */}
        <section className="compliance-card" data-testid="approval-compliance-notice">
          <h3>隐私与合规告知</h3>
          <ul className="compact-list">
            <li>原始对话回传：否（原始对话绝不发送给发起人，加密留存 {compliance.history_retention_hours} 小时后清理）</li>
            <li>已核准简报留存：{compliance.delivery_retention_days} 天（有效期内可随时撤回）</li>
            <li>同意模式：逐节点显式同意，默认不共享，可随时撤回</li>
            <li>{compliance.sensitive_info_note}</li>
            <li>{compliance.cross_border_note}</li>
            <li data-testid="legal-review-status">
              法务评审状态：待法务评审确认（<code>{compliance.legal_review_status}</code>，当前为工程最小闭环说明，未声称已通过法务审查）。
            </li>
          </ul>
          <p className="disclaimer-inline">
            <strong>非医疗声明：</strong>
            {NON_MEDICAL_DISCLAIMER}
          </p>
        </section>

        <div className="panel-actions">
          <button type="button" className="btn btn--ghost" onClick={onBackToInsight}>
            返回自我洞察卡
          </button>
        </div>
      </div>
    </section>
  );
}
