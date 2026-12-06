import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { clearVolatileBrowserStorage } from '../state/urlToken.js';
import {
  INITIATOR_SERVER_ERROR_MESSAGE,
  InitiatorApiClient,
  InitiatorApiError,
} from './initiatorClient.js';
import type {
  InitiatorBoardProbeItem,
  InitiatorBriefView,
} from './initiatorTypes.js';

/**
 * Minimal Read-Only Observer Self-Check Channel (`/observer` — §7.3, §8.3).
 *
 * Strictly non-product internal inspection view for the project lead:
 *  - Reuses ONLY existing initiator read endpoints (`GET /api/dashboard/probes`, `GET /api/probes/:id/brief`).
 *  - Holds `icb_` key strictly in volatile runtime ref; never touches Web Storage / Cookie / URL.
 *  - Read-only, single-tenant, item-by-item view — ZERO write actions, ZERO raw dialogue,
 *    ZERO token hashes / plaintext short-link tokens, ZERO aggregation / counts / charts.
 */
export function ObserverSelfCheck() {
  const client = useMemo(
    () =>
      new InitiatorApiClient({
        apiBase: import.meta.env.VITE_API_BASE as string | undefined,
      }),
    [],
  );

  const apiKeyRef = useRef<string | null>(null);
  const generationRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);

  const rotateGeneration = useCallback((): { generation: number; signal: AbortSignal } => {
    abortRef.current?.abort();
    const next = generationRef.current + 1;
    generationRef.current = next;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return { generation: next, signal: ctrl.signal };
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      apiKeyRef.current = null;
    };
  }, []);

  const [isReady, setIsReady] = useState(false);
  const [keyInput, setKeyInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [items, setItems] = useState<InitiatorBoardProbeItem[]>([]);
  const [selectedProbeId, setSelectedProbeId] = useState<string | null>(null);
  const [selectedBrief, setSelectedBrief] = useState<InitiatorBriefView | null>(null);
  const [briefNotice, setBriefNotice] = useState<string | null>(null);

  const clearObserverState = useCallback(
    (msg: string | null = null) => {
      rotateGeneration();
      apiKeyRef.current = null;
      clearVolatileBrowserStorage();
      setIsReady(false);
      setKeyInput('');
      setIsLoading(false);
      setItems([]);
      setSelectedProbeId(null);
      setSelectedBrief(null);
      setBriefNotice(null);
      setErrorMessage(msg);
    },
    [rotateGeneration],
  );

  const handleEnter = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const candidate = keyInput.trim();
    if (!candidate) return;

    const { generation: gen, signal } = rotateGeneration();
    setIsLoading(true);
    setErrorMessage(null);
    setKeyInput('');

    try {
      const list = await client.listBoardProbes(candidate, signal);
      if (generationRef.current !== gen) return;
      apiKeyRef.current = candidate;
      setItems(list);
      setIsReady(true);
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError && err.kind === 'aborted') return;
      const msg =
        err instanceof InitiatorApiError ? err.message : INITIATOR_SERVER_ERROR_MESSAGE;
      clearObserverState(msg);
    } finally {
      if (generationRef.current === gen) {
        setIsLoading(false);
      }
    }
  };

  const handleRefreshList = async () => {
    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    setIsLoading(true);
    setErrorMessage(null);
    try {
      const list = await client.listBoardProbes(key, signal);
      if (generationRef.current !== gen) return;
      setItems(list);
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          clearObserverState(err.message);
          return;
        }
        setErrorMessage(err.message);
      } else {
        setErrorMessage(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === gen) {
        setIsLoading(false);
      }
    }
  };

  const handleInspectBrief = async (probeId: string) => {
    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    setSelectedProbeId(probeId);
    setSelectedBrief(null);
    setBriefNotice(null);
    setIsLoading(true);

    try {
      const brief = await client.getApprovedBrief(key, probeId, signal);
      if (generationRef.current !== gen) return;
      setSelectedBrief(brief);
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          clearObserverState(err.message);
          return;
        }
        setBriefNotice(err.message);
      } else {
        setBriefNotice(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === gen) {
        setIsLoading(false);
      }
    }
  };

  return (
    <div className="ix-workbench-shell" data-testid="observer-selfcheck-view">
      <header className="ix-topbar">
        <div className="ix-topbar-brand">
          <span className="status-pill status-pill--warn" data-testid="observer-non-product-banner">
            观察者自查（非产品功能）
          </span>
          <span className="ix-role-boundary">
            仅供项目负责人只读逐条核验当前凭证名下探针状态与已核准简报，不含写操作或原始对话
          </span>
        </div>
        {isReady && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="observer-exit-button"
            onClick={() => clearObserverState(null)}
          >
            清除凭证并退出
          </button>
        )}
      </header>

      <main className="ix-main">
        {!isReady ? (
          <section className="panel-card">
            <h1 className="ix-section-title">观察者只读自查入口（非产品功能）</h1>
            <p className="ix-muted">
              复用既有发起端 <code>icb_</code> 凭证在运行态只读拉取自有探针条目与已核准脱敏简报。
            </p>
            {errorMessage && (
              <div className="status-panel status-panel--error" role="alert" data-testid="observer-auth-error">
                {errorMessage}
              </div>
            )}
            <form onSubmit={(e) => void handleEnter(e)} className="ix-form-stack">
              <label htmlFor="observer-key-input" className="field-label">
                发起人只读核验凭证 (icb_...)
              </label>
              <input
                id="observer-key-input"
                data-testid="observer-key-input"
                type="password"
                className="text-input"
                placeholder="icb_..."
                value={keyInput}
                disabled={isLoading}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setKeyInput(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn--primary"
                data-testid="observer-enter-button"
                disabled={isLoading || keyInput.trim().length === 0}
              >
                {isLoading ? '核验中…' : '进入只读自查'}
              </button>
            </form>
          </section>
        ) : (
          <section className="panel-card" data-testid="observer-readonly-list-panel">
            <div className="ix-section-head">
              <h1 className="ix-section-title">自有探针逐条只读核验</h1>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid="observer-refresh-button"
                disabled={isLoading}
                onClick={() => void handleRefreshList()}
              >
                刷新列表
              </button>
            </div>

            {errorMessage && (
              <div className="status-panel status-panel--error" role="alert">
                {errorMessage}
              </div>
            )}

            {items.length === 0 ? (
              <p className="empty-state">当前凭证名下暂无探针记录。</p>
            ) : (
              <ul className="ix-card-list" data-testid="observer-probe-list">
                {items.map((item) => (
                  <li key={item.probe_id} className="ix-item-card" data-testid="observer-probe-item">
                    <div className="ix-item-head">
                      <strong>{item.topic}</strong>
                      <div className="node-meta-badges">
                        <span className="meta-badge">{item.progress_label}</span>
                        <span className="meta-badge">{item.probe_status}</span>
                        {item.workplace_delegated && (
                          <span className="meta-badge">职场委托</span>
                        )}
                      </div>
                    </div>
                    <div className="ix-item-meta">
                      <span>探针 ID：{item.probe_id}</span>
                      <span>到期：{new Date(item.expires_at).toLocaleString('zh-CN')}</span>
                    </div>
                    <div className="ix-item-actions">
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        data-testid={`observer-inspect-brief-${item.probe_id}`}
                        disabled={isLoading}
                        onClick={() => void handleInspectBrief(item.probe_id)}
                      >
                        查看已核准简报（只读）
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {selectedProbeId && (
              <div className="ix-subtle-box ix-compact-top" data-testid="observer-brief-box">
                <h2>简报只读核验（{selectedProbeId}）</h2>
                {briefNotice && (
                  <p className="ix-muted" data-testid="observer-brief-unavailable">
                    {briefNotice}
                  </p>
                )}
                {selectedBrief && (
                  <div>
                    <pre className="markdown-preview" data-testid="observer-brief-markdown">
                      {selectedBrief.brief.markdown}
                    </pre>
                    <p className="disclaimer-inline">{selectedBrief.brief.disclaimer}</p>
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
