import {
  NON_MEDICAL_DISCLAIMER,
  type FlowMode,
  type RespondentDeliverablesView,
} from '../api/types.js';
import { NODE_STATUS_LABELS } from '../state/sessionStore.js';
import { BSetAnnotationForm } from './BSetAnnotationForm.js';
import type { DialogueMessage } from './DialogueView.js';

interface SelfInsightCardProps {
  deliverables: RespondentDeliverablesView | null;
  flowMode?: FlowMode;
  messages?: readonly DialogueMessage[];
  onGoToApproval: () => void;
  onBackToDialogue: () => void;
  onStartNewSolo?: () => void;
}

const CONVERGENCE_BADGES: Record<
  RespondentDeliverablesView['self_insight_card']['convergence_status'],
  { label: string; tone: 'ok' | 'info' | 'warn' }
> = {
  converged: { label: '已触底收敛', tone: 'ok' },
  escape_requested: { label: '提前收口（逃生阀）', tone: 'info' },
  unconverged_budget_exhausted: { label: '未触底收敛（预算已满）', tone: 'warn' },
};

export function SelfInsightCard({
  deliverables,
  flowMode = 'delegated',
  messages = [],
  onGoToApproval,
  onBackToDialogue,
  onStartNewSolo,
}: SelfInsightCardProps) {
  const isSolo = flowMode === 'solo';

  if (!deliverables) {
    return (
      <section className="panel-card" data-testid="self-insight-empty">
        <h2>尚未生成自我洞察卡</h2>
        <p>
          完成对话收口或点击右上角「{isSolo ? '直接出洞察卡' : '直接出简报'}」后，可在此查看《自我通透卡》。
        </p>
        <div className="panel-actions">
          <button type="button" className="btn btn--secondary" onClick={onBackToDialogue}>
            返回对话
          </button>
          {!isSolo && (
            <button type="button" className="btn btn--primary" onClick={onGoToApproval}>
              进入核准页
            </button>
          )}
        </div>
      </section>
    );
  }

  const { self_insight_card: card, brief_preview: briefPreview } = deliverables;
  const badge = CONVERGENCE_BADGES[card.convergence_status];
  const showUnconvergedWarning =
    card.convergence_status === 'unconverged_budget_exhausted' ||
    briefPreview.low_confidence_warning ||
    Boolean(briefPreview.unconverged_notice);

  return (
    <section className="insight-shell" data-testid="self-insight-card">
      <div className="panel-card">
        <div className="section-header-row">
          <div>
            <p className="eyebrow">
              {isSolo ? '自用深潜 · 仅你本人可见' : '受访者自留 · 不自动发送'}
            </p>
            <h1 className="section-title">自我通透卡</h1>
          </div>
          <span className={`status-pill status-pill--${badge.tone}`} data-testid="convergence-status-badge">
            {badge.label}
          </span>
        </div>

        {showUnconvergedWarning && (
          <div className="notice-banner notice-banner--warning" role="status" data-testid="unconverged-warning">
            <strong>低置信 / 未触底提示：</strong>
            {briefPreview.unconverged_notice ??
              '当前尚未形成稳定确认的底层核心诉求，以下内容仅为阶段性低置信度线索，请勿将其视作已完全触底的最终结论。'}
          </div>
        )}

        <div className="insight-grid">
          <div className="insight-block" data-testid="insight-surface-a">
            <h2>1. 表层说法 (Surface A)</h2>
            {card.surface_A.length > 0 ? (
              <ul>
                {card.surface_A.map((item, idx) => (
                  <li key={`sa-${idx}`}>{item}</li>
                ))}
              </ul>
            ) : (
              <p className="muted-text">暂无记录</p>
            )}
          </div>

          <div className="insight-block" data-testid="insight-protective-shell">
            <h2>2. 保护性外壳（仅你本人可见）</h2>
            {card.protective_shell.length > 0 ? (
              <ul>
                {card.protective_shell.map((item, idx) => (
                  <li key={`ps-${idx}`}>{item}</li>
                ))}
              </ul>
            ) : (
              <p className="muted-text">未检测到明显保护外壳线索</p>
            )}
          </div>

          <div className="insight-block" data-testid="insight-assumptions">
            <h2>3. 隐含假设</h2>
            {card.assumptions.length > 0 ? (
              <ul>
                {card.assumptions.map((item, idx) => (
                  <li key={`as-${idx}`}>{item}</li>
                ))}
              </ul>
            ) : (
              <p className="muted-text">暂无明确隐含假设</p>
            )}
          </div>

          <div className="insight-block insight-block--core" data-testid="insight-core-b">
            <h2>4. 核心诉求 (Core B)</h2>
            {card.core_B.length > 0 ? (
              <ul className="core-b-list">
                {card.core_B.map((item, idx) => (
                  <li key={`cb-${idx}`} className="core-b-item">
                    <span className="core-b-label">{item.label}</span>
                    <span className="core-b-meta">
                      确信度 {item.confidence}% · {NODE_STATUS_LABELS[item.status]}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted-text">尚未收敛出明确的核心诉求</p>
            )}
          </div>
        </div>

        {isSolo && messages.length > 0 && (
          <BSetAnnotationForm
            flowMode={flowMode}
            messages={messages}
            defaultConvergenceStatus={card.convergence_status}
          />
        )}

        <footer className="disclaimer-box">
          <strong>非医疗声明：</strong>
          {card.disclaimer || NON_MEDICAL_DISCLAIMER}
        </footer>

        <div className="panel-actions panel-actions--stack">
          {!isSolo ? (
            <button
              type="button"
              className="btn btn--primary btn--full"
              data-testid="insight-proceed-approval"
              onClick={onGoToApproval}
            >
              下一步：逐节点核准与脱敏分享
            </button>
          ) : (
            onStartNewSolo && (
              <button
                type="button"
                className="btn btn--primary btn--full"
                data-testid="solo-new-session-button"
                onClick={onStartNewSolo}
              >
                结束本次并开始新梳理
              </button>
            )
          )}
          <button
            type="button"
            className="btn btn--ghost btn--full"
            onClick={onBackToDialogue}
          >
            回看刚才的对话
          </button>
        </div>
      </div>
    </section>
  );
}
