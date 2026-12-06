import type {
  InitiatorBriefPayload,
  InitiatorUsageSummary,
} from './initiatorTypes.js';

interface XRayLitePanelProps {
  usage: InitiatorUsageSummary | null;
  isLoadingUsage: boolean;
  approvedBrief?: InitiatorBriefPayload | null;
  onRefreshUsage?: () => void;
}

const CONVERGENCE_DESC: Record<InitiatorBriefPayload['convergence_status'], string> = {
  converged: '已触底收敛 (converged)',
  escape_requested: '受访者主动提前收口 (escape_requested)',
  unconverged_budget_exhausted: '配额耗尽未触底收敛 (unconverged_budget_exhausted)',
};

/**
 * Step 4b Lite X-Ray Inspector (§6.1, §8.2).
 *
 * Strictly honest: displays ONLY fields actually exposed by existing server endpoints,
 * explicitly marks unexposed dimensions as unavailable, and highlights that rejected
 * drafts are never persisted (`trace_policy`). Zero fabricated numbers or placeholders.
 */
export function XRayLitePanel({
  usage,
  isLoadingUsage,
  approvedBrief,
  onRefreshUsage,
}: XRayLitePanelProps) {
  return (
    <section className="ix-xray-panel" data-testid="xray-lite-panel">
      <div className="ix-section-head">
        <div>
          <span className="ix-eyebrow">六层内核只读透视 · 精简诚实视图</span>
          <h2 className="ix-section-title">X-Ray 内核透视台（受限隐私视图）</h2>
        </div>
        {onRefreshUsage && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="xray-refresh-button"
            disabled={isLoadingUsage}
            onClick={onRefreshUsage}
          >
            {isLoadingUsage ? '刷新中…' : '刷新计量'}
          </button>
        )}
      </div>

      <p className="ix-muted">
        本面板严格只读服务端已开放接口，不伪造任何判别分数或路由轨迹；未向发起端暴露或因隐私策略不留存的维度均如实标注。
      </p>

      <div className="ix-xray-grid">
        <article className="ix-xray-card" data-testid="xray-sensor-section">
          <h3>[Sensor] 类型化感知判别</h3>
          <p className="ix-unavailable-tag" data-testid="xray-sensor-unavailable">
            单轮判别明细不可用：服务端未向发起端暴露 <code>last_diagnosis_json</code>（防止泄露受访者未核准的防御姿态与安全感分数）。
          </p>
          {approvedBrief ? (
            <div className="ix-kv-list" data-testid="xray-approved-convergence">
              <div>
                <span>已核准简报收敛态：</span>
                <strong>{CONVERGENCE_DESC[approvedBrief.convergence_status]}</strong>
              </div>
              <div>
                <span>低置信度提示标记：</span>
                <strong>{approvedBrief.low_confidence_warning ? '是 (true)' : '否 (false)'}</strong>
              </div>
            </div>
          ) : (
            <p className="ix-muted">打开一份已核准简报后，可在此查看经本人核准公开的收敛态标识。</p>
          )}
        </article>

        <article className="ix-xray-card" data-testid="xray-router-section">
          <h3>[Router] 确定性图路由与提问约束</h3>
          <p className="ix-unavailable-tag" data-testid="xray-router-unavailable">
            不可用：服务端未持久化且未通过发起端 API 返回单轮命中路由规则、<code>allowed_questions</code> 提问上限及滚动 <code>R:Q</code> 镜像提问比值。
          </p>
        </article>

        <article className="ix-xray-card ix-xray-card--privacy" data-testid="xray-guardrail-section">
          <h3>[Guardrail &amp; Critic] 护栏与独立审查</h3>
          <p className="ix-privacy-callout" data-testid="xray-guardrail-privacy-notice">
            护栏拦截记录不留存（隐私保护）：服务端强制执行{' '}
            <code>{'trace_policy = { store_raw_user_text: false, store_rejected_drafts: false }'}</code>
            ，被拦截初稿在源头即丢弃，不展示「被拦截初稿 vs 终稿」。
          </p>
        </article>

        <article className="ix-xray-card" data-testid="xray-cost-section">
          <h3>[Cost] 模型调用与 Token 开销</h3>
          {usage ? (
            <dl className="ix-dl" data-testid="xray-cost-values">
              <div>
                <dt>已记录对话轮数</dt>
                <dd>{usage.total_turns_recorded}</dd>
              </div>
              <div>
                <dt>LLM 调用总次数</dt>
                <dd>{usage.total_llm_calls}</dd>
              </div>
              <div>
                <dt>Prompt / Completion Tokens</dt>
                <dd>
                  {usage.prompt_tokens} / {usage.completion_tokens}
                </dd>
              </div>
              <div>
                <dt>总 Tokens</dt>
                <dd>{usage.total_tokens}</dd>
              </div>
              <div>
                <dt>估算总成本 (USD)</dt>
                <dd>${usage.estimated_cost_usd.toFixed(6)}</dd>
              </div>
            </dl>
          ) : (
            <p className="ix-muted">{isLoadingUsage ? '正在读取服务端计量…' : '暂无可用计量数据'}</p>
          )}
          <p className="ix-unavailable-tag" data-testid="xray-cost-partial-unavailable">
            单轮模型名称（<code>model_fast</code> / <code>model_deep</code>）、单轮耗时（
            <code>latency_ms</code>）与安全模板降级标记（<code>degraded_to_template</code>
            ）：不可用（<code>GET /api/usage</code> 仅返回当前发起人脱敏汇总值，且已按 R8 排除危机熔断会话）。
          </p>
        </article>
      </div>
    </section>
  );
}
