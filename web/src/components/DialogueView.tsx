import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  MAX_TURN_TEXT_CHARS,
  NON_MEDICAL_DISCLAIMER,
  type ClosureReason,
  type ComplianceNotice,
  type RespondentProbeView,
} from '../api/types.js';

export interface DialogueMessage {
  id: string;
  role: 'assistant' | 'user';
  text: string;
  serviceDegraded?: boolean;
  turnNumber?: number;
}

interface DialogueViewProps {
  probe: RespondentProbeView;
  messages: readonly DialogueMessage[];
  candidateChips: readonly string[];
  turnNumber: number;
  maxTurns: number;
  isSending: boolean;
  isCompleted: boolean;
  sessionExpired: boolean;
  closureReason: ClosureReason | null;
  closingMessage: string | null;
  complianceNotice: ComplianceNotice | null;
  turnError: string | null;
  onSendTurn: (text: string) => void;
  onGoToInsight: () => void;
  onGoToApproval: () => void;
}

const CLOSURE_REASON_LABELS: Record<ClosureReason, string> = {
  converged: '已完成核心诉求梳理',
  escape_requested: '已按你的请求提前生成简报',
  turn_budget_exhausted: '已达本次对话轮数上限，已为你优雅收口',
  token_budget_exhausted: '已达本次额度上限，已为你优雅收口',
  global_budget_exhausted: '服务今日额度已满，已为你优雅收口',
  session_expired: '本次会话已到有效期',
  crisis_halted: '会话已安全暂停',
};

export function DialogueView({
  probe,
  messages,
  candidateChips,
  turnNumber,
  maxTurns,
  isSending,
  isCompleted,
  sessionExpired,
  closureReason,
  closingMessage,
  complianceNotice,
  turnError,
  onSendTurn,
  onGoToInsight,
  onGoToApproval,
}: DialogueViewProps) {
  const [draft, setDraft] = useState('');
  const [showComplianceDetail, setShowComplianceDetail] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, closingMessage]);

  const trimmedLength = draft.trim().length;
  const canSend =
    !isSending && !isCompleted && !sessionExpired && trimmedLength > 0 && trimmedLength <= MAX_TURN_TEXT_CHARS;

  const submitCurrentDraft = () => {
    if (!canSend) return;
    const text = draft.trim();
    setDraft('');
    onSendTurn(text);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitCurrentDraft();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submitCurrentDraft();
    }
  };

  return (
    <section className="dialogue-layout" data-testid="dialogue-view">
      <div className="probe-context-card">
        <div className="probe-context-header">
          <h1 className="probe-topic" data-testid="probe-topic">
            {probe.topic}
          </h1>
          <span className="turn-pill" data-testid="turn-counter">
            第 {turnNumber} / {maxTurns} 轮
          </span>
        </div>

        {probe.workplace_delegated && probe.workplace_notice && (
          <div className="notice-banner notice-banner--workplace" data-testid="dialogue-workplace-notice">
            <strong>职场委托提示：</strong>
            {probe.workplace_notice}
          </div>
        )}

        <div className="compliance-strip" data-testid="dialogue-compliance-strip">
          <span>
            {probe.disclaimer || NON_MEDICAL_DISCLAIMER}
          </span>
          {complianceNotice && (
            <button
              type="button"
              className="link-button"
              data-testid="toggle-compliance-detail"
              onClick={() => setShowComplianceDetail((prev) => !prev)}
            >
              {showComplianceDetail ? '收起隐私与合规说明' : '查看隐私与合规说明'}
            </button>
          )}
        </div>

        {complianceNotice && showComplianceDetail && (
          <div className="compliance-detail-box" data-testid="inline-compliance-notice">
            {probe.flow_mode === 'solo' ? (
              <p>
                自用深潜模式仅本人可见，不会向任何发起人或第三方回传（服务端加密短期留存{' '}
                {complianceNotice.history_retention_hours} 小时后自动清除）。
              </p>
            ) : (
              <>
                <p>
                  原始对话不会回传给发起人（加密短期留存 {complianceNotice.history_retention_hours}{' '}
                  小时）。
                </p>
                <p>
                  已核准简报最长留存 {complianceNotice.delivery_retention_days}{' '}
                  天，有效期内可随时撤回。
                </p>
              </>
            )}
            <p>{complianceNotice.sensitive_info_note}</p>
            <p>{complianceNotice.cross_border_note}</p>
            <p className="legal-status-note">
              法务评审状态：待法务评审确认（pending_legal_review，当前为工程合规说明，未作法务背书）。
            </p>
          </div>
        )}
      </div>

      <div className="chat-stream" role="log" aria-live="polite" data-testid="chat-stream">
        {messages.map((msg) => (
          <article
            key={msg.id}
            className={`chat-bubble chat-bubble--${msg.role}`}
            data-testid={`chat-message-${msg.role}`}
          >
            <div className="chat-bubble-meta">
              <span>{msg.role === 'assistant' ? '探针引导' : '我'}</span>
              {msg.turnNumber !== undefined && <span>· 第 {msg.turnNumber} 轮</span>}
            </div>
            {msg.serviceDegraded && (
              <div className="degraded-badge" role="status" data-testid="service-degraded-notice">
                提示：本次回复为安全模板，非实时生成（服务临时降级）。
              </div>
            )}
            <p className="chat-bubble-text">{msg.text}</p>
          </article>
        ))}

        {isSending && (
          <div className="chat-bubble chat-bubble--assistant chat-bubble--typing" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>正在理解你的表达…</span>
          </div>
        )}

        {(isCompleted || sessionExpired) && (
          <div className="closure-card" data-testid="closure-card">
            <div className="closure-title">
              {closureReason ? CLOSURE_REASON_LABELS[closureReason] : '本次对话已收口'}
            </div>
            {closingMessage && (
              <p className="closure-message" data-testid="closing-message">
                {closingMessage}
              </p>
            )}
            <div className="closure-actions">
              <button
                type="button"
                className={probe.flow_mode === 'solo' ? 'btn btn--primary' : 'btn btn--secondary'}
                data-testid="goto-insight-button"
                onClick={onGoToInsight}
              >
                查看自我洞察卡
              </button>
              {probe.flow_mode !== 'solo' && (
                <button
                  type="button"
                  className="btn btn--primary"
                  data-testid="goto-approval-button"
                  onClick={onGoToApproval}
                >
                  去逐节点核准与脱敏分享
                </button>
              )}
            </div>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {turnError && (
        <div className="status-panel status-panel--error" role="alert" data-testid="turn-error-banner">
          {turnError}
        </div>
      )}

      {!isCompleted && (
        <div className="composer-dock">
          {!sessionExpired && candidateChips.length > 0 && (
            <div className="chips-row" aria-label="免打字视角气泡" data-testid="candidate-chips">
              {candidateChips.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="chip-button"
                  data-testid="candidate-chip"
                  disabled={isSending}
                  onClick={() => onSendTurn(chip)}
                >
                  {chip}
                </button>
              ))}
            </div>
          )}

          <form className="composer-form" onSubmit={handleSubmit}>
            <label htmlFor="turn-textarea" className="sr-only">
              输入你的真实想法（支持语音转文字长段输入，最多 2000 字）
            </label>
            <textarea
              id="turn-textarea"
              data-testid="turn-input"
              className="composer-textarea"
              rows={3}
              maxLength={MAX_TURN_TEXT_CHARS}
              placeholder={
                sessionExpired
                  ? '本次会话已过期，当前处于只读状态'
                  : '直接说说你现在的想法，也支持语音转文字倾倒长段口语…'
              }
              value={draft}
              disabled={isSending || sessionExpired}
              readOnly={sessionExpired}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="composer-footer">
              <span
                className={`char-counter ${draft.length >= MAX_TURN_TEXT_CHARS ? 'char-counter--limit' : ''}`}
                data-testid="turn-char-counter"
              >
                {draft.length} / {MAX_TURN_TEXT_CHARS}
              </span>
              <button
                type="submit"
                className="btn btn--primary"
                data-testid="send-turn-button"
                disabled={!canSend}
              >
                {isSending ? '发送中…' : '发送'}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
