import { useState } from 'react';
import type {
  InitiatorBriefView,
  InitiatorUsageSummary,
} from './initiatorTypes.js';
import { XRayLitePanel } from './XRayLitePanel.js';

interface BriefReaderSectionProps {
  probeId: string;
  briefView: InitiatorBriefView | null;
  isLoading: boolean;
  errorMessage: string | null;
  usage: InitiatorUsageSummary | null;
  isLoadingUsage: boolean;
  onRefresh: () => void;
  onRefreshUsage: () => void;
  onBack: () => void;
}

const CONVERGENCE_LABELS: Record<InitiatorBriefView['brief']['convergence_status'], string> = {
  converged: '已触底收敛',
  escape_requested: '受访者提前收口',
  unconverged_budget_exhausted: '配额耗尽（未触底收敛）',
};

/**
 * Initiator Approved-Brief Reader (§5.4, §5.5, §8.1 #5).
 *
 * - Never caches brief content across visits; if respondent withdraws approval,
 *   re-fetching immediately yields 404 and clears old content from view.
 * - Prominently marks `workplace_delegated` probes without implying unconditional consent.
 */
export function BriefReaderSection({
  probeId,
  briefView,
  isLoading,
  errorMessage,
  usage,
  isLoadingUsage,
  onRefresh,
  onRefreshUsage,
  onBack,
}: BriefReaderSectionProps) {
  const [xrayExpanded, setXrayExpanded] = useState(false);

  return (
    <section className="panel-card" data-testid="initiator-brief-reader">
      <div className="ix-section-head">
        <div>
          <span className="ix-eyebrow">受访者逐节点核准产物 · 实时校验可见性</span>
          <h2 className="ix-section-title">会前探针脱敏简报</h2>
        </div>
        <div className="top-bar-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            data-testid="refresh-brief-button"
            disabled={isLoading}
            onClick={onRefresh}
          >
            {isLoading ? '校验中…' : '刷新可见性'}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="brief-back-button"
            onClick={onBack}
          >
            返回列表
          </button>
        </div>
      </div>

      {isLoading && !briefView && (
        <div className="status-panel status-panel--info" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>正在实时向服务端请求已核准简报…</span>
        </div>
      )}

      {!isLoading && errorMessage && (
        <div
          className="status-panel status-panel--warning"
          role="alert"
          data-testid="initiator-uniform-404"
        >
          <div>
            <strong>当前简报不可见：</strong>
            <span>{errorMessage}</span>
            <p className="ix-muted ix-compact-top">
              探针标识：<code>{probeId}</code>（服务端对不存在、无权访问、未核准、已撤回或已过期统一返回防枚举结果，不缓存历史文本）。
            </p>
          </div>
        </div>
      )}

      {briefView && (
        <div className="ix-brief-body" data-testid="initiator-brief-content">
          {briefView.workplace_delegated && (
            <div
              className="notice-banner notice-banner--workplace"
              data-testid="brief-workplace-badge"
            >
              <strong>【职场委托探针】显著提示（R7）：</strong>
              本探针处于职场委托语境，以下内容仅包含受访者本人选择公开并经自动脱敏的条目（隐藏条目不留痕迹，原始对话绝不回传，且受访者可随时撤回）。请仅将其作为会前沟通对齐参考，不得视作无条件自愿背书或单方面考评依据。
            </div>
          )}

          <div className="ix-meta-strip">
            <span className="status-pill status-pill--info" data-testid="brief-convergence-badge">
              {CONVERGENCE_LABELS[briefView.brief.convergence_status]}
            </span>
            <span className="meta-badge">
              核准时间：{new Date(briefView.approved_at).toLocaleString('zh-CN')}
            </span>
          </div>

          {briefView.brief.low_confidence_warning && (
            <div
              className="notice-banner notice-banner--warning"
              role="status"
              data-testid="brief-low-confidence-warning"
            >
              <strong>低置信 / 未触底提示：</strong>
              本次梳理尚未形成稳定确认的底层核心诉求，以下内容仅为阶段性线索，会谈时请留出充分澄清空间。
            </div>
          )}

          <div className="preview-structured-summary" data-testid="brief-structured-sections">
            <div>
              <strong>会谈主题：</strong>
              <span data-testid="brief-topic">{briefView.brief.topic}</span>
            </div>

            <div data-testid="brief-core-demands">
              <strong>核心诉求：</strong>
              {briefView.brief.core_demands.length > 0 ? (
                <ul className="compact-list">
                  {briefView.brief.core_demands.map((item, idx) => (
                    <li key={`cd-${idx}`}>
                      {item.label}（确信度 {item.confidence}%）
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="muted-text">未包含已核准核心诉求条目</span>
              )}
            </div>

            <div data-testid="brief-assumptions">
              <strong>背景与隐含假设：</strong>
              {briefView.brief.background_assumptions.length > 0 ? (
                <ul className="compact-list">
                  {briefView.brief.background_assumptions.map((item, idx) => (
                    <li key={`ba-${idx}`}>{item}</li>
                  ))}
                </ul>
              ) : (
                <span className="muted-text">无</span>
              )}
            </div>

            <div data-testid="brief-tensions">
              <strong>待探讨张力点：</strong>
              {briefView.brief.unresolved_tensions.length > 0 ? (
                <ul className="compact-list">
                  {briefView.brief.unresolved_tensions.map((item, idx) => (
                    <li key={`ut-${idx}`}>{item}</li>
                  ))}
                </ul>
              ) : (
                <span className="muted-text">无</span>
              )}
            </div>

            <div data-testid="brief-communication-notes">
              <strong>沟通协作参考：</strong>
              {briefView.brief.communication_notes.length > 0 ? (
                <ul className="compact-list">
                  {briefView.brief.communication_notes.map((item, idx) => (
                    <li key={`cn-${idx}`}>{item}</li>
                  ))}
                </ul>
              ) : (
                <span className="muted-text">无</span>
              )}
            </div>
          </div>

          <pre className="markdown-preview" data-testid="initiator-brief-markdown">
            {briefView.brief.markdown}
          </pre>

          <footer className="disclaimer-box" data-testid="initiator-brief-disclaimer">
            <strong>非医疗声明：</strong>
            {briefView.brief.disclaimer}
          </footer>

          <div className="ix-inline-xray-toggle">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              data-testid="toggle-brief-xray-button"
              aria-expanded={xrayExpanded}
              onClick={() => setXrayExpanded((prev) => !prev)}
            >
              {xrayExpanded ? '收起 X-Ray 内核透视' : '展开 X-Ray 内核透视（精简受限视图）'}
            </button>
          </div>

          {xrayExpanded && (
            <XRayLitePanel
              usage={usage}
              isLoadingUsage={isLoadingUsage}
              approvedBrief={briefView.brief}
              onRefreshUsage={onRefreshUsage}
            />
          )}
        </div>
      )}
    </section>
  );
}
