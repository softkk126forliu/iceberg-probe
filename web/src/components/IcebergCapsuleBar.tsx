import type { ApprovalStatus, SessionPhase } from '../api/types.js';

interface IcebergCapsuleBarProps {
  derivedDepth: number;
  lockedNodeCount: number;
  activeNodeCount: number;
  drawerOpen: boolean;
  phase: SessionPhase;
  approvalStatus: ApprovalStatus;
  isSolo?: boolean;
  sessionExpired: boolean;
  isEscaping: boolean;
  isWithdrawing: boolean;
  onToggleDrawer: () => void;
  onEscape: () => void;
  onWithdrawQuick: () => void;
  onOpenSettings: () => void;
}

export function IcebergCapsuleBar({
  derivedDepth,
  lockedNodeCount,
  activeNodeCount,
  drawerOpen,
  phase,
  approvalStatus,
  isSolo = false,
  sessionExpired,
  isEscaping,
  isWithdrawing,
  onToggleDrawer,
  onEscape,
  onWithdrawQuick,
  onOpenSettings,
}: IcebergCapsuleBarProps) {
  const clampedDepth = Math.max(1, Math.min(6, derivedDepth));
  const showEscape = phase !== 'completed' && phase !== 'crisis_halted';
  const showQuickWithdraw =
    !isSolo && approvalStatus === 'approved' && !sessionExpired && phase !== 'crisis_halted';

  return (
    <header className="top-bar" data-testid="iceberg-capsule-bar">
      <button
        type="button"
        className="capsule-trigger"
        data-testid="iceberg-capsule-toggle"
        aria-expanded={drawerOpen}
        aria-controls="iceberg-node-drawer"
        onClick={onToggleDrawer}
      >
        <span className="capsule-depth" data-testid="capsule-depth">
          冰山深度 {clampedDepth}/6
        </span>
        <span className="capsule-divider" aria-hidden="true">
          ·
        </span>
        <span className="capsule-nodes" data-testid="capsule-locked-count">
          已锁定 {lockedNodeCount}/{activeNodeCount} 节点
        </span>
        <span className="capsule-chevron" aria-hidden="true">
          {drawerOpen ? '▲' : '▼'}
        </span>
      </button>

      <div className="top-bar-actions">
        {showEscape && (
          <button
            type="button"
            className="btn btn--escape"
            data-testid="escape-button"
            disabled={isEscaping || sessionExpired}
            onClick={onEscape}
          >
            {isEscaping
              ? '整理中…'
              : sessionExpired
                ? '会话已过期'
                : isSolo
                  ? '直接出洞察卡'
                  : '直接出简报'}
          </button>
        )}

        {showQuickWithdraw && (
          <button
            type="button"
            className="btn btn--danger-subtle"
            data-testid="topbar-withdraw-button"
            disabled={isWithdrawing}
            onClick={onWithdrawQuick}
          >
            {isWithdrawing ? '撤回中…' : '撤回核准'}
          </button>
        )}

        <button
          type="button"
          className="btn btn--ghost"
          data-testid="settings-button"
          aria-label="打开设置与合规说明"
          onClick={onOpenSettings}
        >
          设置
        </button>
      </div>
    </header>
  );
}
