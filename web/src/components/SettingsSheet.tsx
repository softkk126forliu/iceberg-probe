import { NON_MEDICAL_DISCLAIMER, type ComplianceNotice } from '../api/types.js';

interface SettingsSheetProps {
  open: boolean;
  complianceNotice: ComplianceNotice | null;
  disclaimer: string;
  sessionExpiresAt: string | null;
  onClose: () => void;
  onClearAndExit: () => void;
}

export function SettingsSheet({
  open,
  complianceNotice,
  disclaimer,
  sessionExpiresAt,
  onClose,
  onClearAndExit,
}: SettingsSheetProps) {
  if (!open) return null;

  return (
    <div className="sheet-backdrop" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <section className="sheet-panel" data-testid="settings-sheet">
        <div className="section-header-row">
          <h2 id="settings-title" className="section-title">
            设置与合规说明
          </h2>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="close-settings-button"
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        <div className="settings-section">
          <h3>本地数据策略</h3>
          <p>
            本页面仅在当前标签页内存中保存会话凭证与对话显示，不写入 localStorage、IndexedDB、Cookie 或离线缓存。关闭页面或点击下方清除按钮将立即销毁本地会话数据。
          </p>
          {sessionExpiresAt && (
            <p className="field-hint">
              会话有效期至：{new Date(sessionExpiresAt).toLocaleString('zh-CN')}
            </p>
          )}
        </div>

        <div className="settings-section" data-testid="settings-compliance-notice">
          <h3>合规与隐私声明</h3>
          {complianceNotice ? (
            <ul className="compact-list">
              <li>原始对话不向发起人回传（raw_dialogue_shared: false）</li>
              <li>原始对话加密留存上限：{complianceNotice.history_retention_hours} 小时</li>
              <li>已核准简报留存上限：{complianceNotice.delivery_retention_days} 天</li>
              <li>同意机制：逐节点显式选择、默认隐藏、有效期内随时撤回</li>
              <li>{complianceNotice.sensitive_info_note}</li>
              <li>{complianceNotice.cross_border_note}</li>
              <li>
                法务评审状态：待法务评审确认（<code>{complianceNotice.legal_review_status}</code>
                ，当前未作法务或合规背书）
              </li>
            </ul>
          ) : (
            <p className="muted-text">进入有效会话后可查看服务端下发的完整合规参数。</p>
          )}
        </div>

        <div className="disclaimer-box" data-testid="settings-disclaimer">
          <strong>非医疗声明：</strong>
          {disclaimer || NON_MEDICAL_DISCLAIMER}
        </div>

        <div className="panel-actions panel-actions--stack">
          <button
            type="button"
            className="btn btn--danger btn--full"
            data-testid="clear-and-exit-button"
            onClick={onClearAndExit}
          >
            清除本地会话数据并退出
          </button>
          <button type="button" className="btn btn--ghost btn--full" onClick={onClose}>
            返回当前页面
          </button>
        </div>
      </section>
    </div>
  );
}
