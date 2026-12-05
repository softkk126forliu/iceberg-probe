import { useState } from 'react';
import { MAX_EDITED_LABEL_CHARS } from '../api/types.js';
import {
  NODE_SOURCE_LABELS,
  NODE_STATUS_LABELS,
  NODE_TYPE_LABELS,
  type EffectiveNodeView,
} from '../state/sessionStore.js';

interface NodeDrawerProps {
  open: boolean;
  nodes: readonly EffectiveNodeView[];
  onEditLabel: (nodeKey: string, nextLabel: string) => void;
  onToggleDelete: (nodeKey: string, deleted: boolean) => void;
  onChangeConfidence: (nodeKey: string, confidence: number) => void;
  onClose: () => void;
}

export function NodeDrawer({
  open,
  nodes,
  onEditLabel,
  onToggleDelete,
  onChangeConfidence,
  onClose,
}: NodeDrawerProps) {
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');

  if (!open) return null;

  const startEdit = (node: EffectiveNodeView) => {
    setEditingKey(node.node_key);
    setDraftText(node.label);
  };

  const commitEdit = (nodeKey: string) => {
    const trimmed = draftText.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_EDITED_LABEL_CHARS) {
      onEditLabel(nodeKey, trimmed);
    }
    setEditingKey(null);
    setDraftText('');
  };

  return (
    <section
      id="iceberg-node-drawer"
      className="node-drawer"
      data-testid="node-drawer"
      aria-label="可编辑冰山节点抽屉"
    >
      <div className="drawer-header">
        <div>
          <h2 className="drawer-title">冰山节点抽屉（本地内存暂存）</h2>
          <p className="drawer-hint">
            可在此改写文案、删除误判节点或调整自评确信度。改写与排除决策将在核准页随提交生效；确信度滑块仅在本地内存暂存用于自查（当前服务端 API 尚未接收确信度覆盖）。
          </p>
        </div>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          data-testid="close-drawer-button"
          onClick={onClose}
        >
          收起
        </button>
      </div>

      {nodes.length === 0 ? (
        <p className="empty-state" data-testid="drawer-empty-state">
          对话刚开始，尚未提炼出冰山节点。发送一轮想法后会自动更新。
        </p>
      ) : (
        <ul className="drawer-node-list">
          {nodes.map((node) => {
            const isEditing = editingKey === node.node_key;
            return (
              <li
                key={node.node_key}
                className={`drawer-node-card ${node.is_deleted ? 'drawer-node-card--deleted' : ''}`}
                data-testid={`drawer-node-${node.node_key}`}
              >
                <div className="node-meta-row">
                  <span className={`type-pill type-pill--${node.node_type}`}>
                    {NODE_TYPE_LABELS[node.node_type]}
                  </span>
                  <span className="meta-badge" data-testid={`drawer-source-${node.node_key}`}>
                    来源：{NODE_SOURCE_LABELS[node.source]}
                  </span>
                  <span className="meta-badge" data-testid={`drawer-version-${node.node_key}`}>
                    v{node.version}
                  </span>
                  <span className="meta-badge">{NODE_STATUS_LABELS[node.status]}</span>
                </div>

                {isEditing ? (
                  <div className="inline-edit-box">
                    <textarea
                      className="text-input text-input--compact"
                      data-testid={`drawer-edit-input-${node.node_key}`}
                      rows={2}
                      maxLength={MAX_EDITED_LABEL_CHARS}
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                    />
                    <div className="inline-edit-actions">
                      <span className="char-hint">
                        {draftText.trim().length}/{MAX_EDITED_LABEL_CHARS}
                      </span>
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
                        data-testid={`drawer-edit-save-${node.node_key}`}
                        disabled={draftText.trim().length === 0}
                        onClick={() => commitEdit(node.node_key)}
                      >
                        暂存改写
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="node-label-text" data-testid={`drawer-label-${node.node_key}`}>
                    {node.label}
                  </p>
                )}

                {node.r10_notice && (
                  <p className="r10-note">{node.r10_notice}</p>
                )}

                <div className="confidence-row">
                  <label htmlFor={`conf-${node.node_key}`} className="confidence-label">
                    确信度：<strong data-testid={`drawer-confidence-${node.node_key}`}>{node.confidence}%</strong>
                    {node.has_local_confidence_edit && (
                      <span className="local-tag">（本地暂存）</span>
                    )}
                  </label>
                  <input
                    id={`conf-${node.node_key}`}
                    data-testid={`drawer-slider-${node.node_key}`}
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    disabled={node.is_deleted}
                    value={node.confidence}
                    onChange={(e) => onChangeConfidence(node.node_key, Number(e.target.value))}
                  />
                </div>

                <div className="node-actions-row">
                  {!node.is_deleted && !isEditing && (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      data-testid={`drawer-edit-btn-${node.node_key}`}
                      onClick={() => startEdit(node)}
                    >
                      改写文案
                    </button>
                  )}
                  <button
                    type="button"
                    className={node.is_deleted ? 'btn btn--secondary btn--sm' : 'btn btn--danger-subtle btn--sm'}
                    data-testid={`drawer-delete-btn-${node.node_key}`}
                    onClick={() => onToggleDelete(node.node_key, !node.is_deleted)}
                  >
                    {node.is_deleted ? '恢复该节点' : '删除误判节点'}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
