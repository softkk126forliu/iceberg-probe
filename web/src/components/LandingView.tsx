import { useState, type FormEvent } from 'react';
import { NON_MEDICAL_DISCLAIMER } from '../api/types.js';
import { parseManualShortLinkInput } from '../state/urlToken.js';

interface LandingViewProps {
  isRedeeming: boolean;
  errorMessage: string | null;
  onManualRedeem: (token: string) => void;
}

export function LandingView({
  isRedeeming,
  errorMessage,
  onManualRedeem,
}: LandingViewProps) {
  const [rawInput, setRawInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const token = parseManualShortLinkInput(rawInput);
    if (!token) {
      setInputError('请输入有效的专属探针链接或访问令牌。');
      return;
    }
    setInputError(null);
    setRawInput('');
    onManualRedeem(token);
  };

  return (
    <main className="landing-shell" data-testid="landing-view">
      <section className="landing-card">
        <div className="brand-badge" aria-hidden="true">
          ICEBERG PROBE
        </div>
        <h1 className="landing-title">会前 23 小时意图梳理</h1>
        <p className="landing-subtitle">
          通过简短、非审讯式对话，帮你把表层想法理清为核心诉求。免登录访问，原始对话不会回传给发起人，所有分享内容均须经你逐条预览与核准。
        </p>

        {isRedeeming && (
          <div className="status-panel status-panel--info" role="status" data-testid="redeeming-status">
            <span className="spinner" aria-hidden="true" />
            <span>正在验证专属链接并建立加密会话…</span>
          </div>
        )}

        {!isRedeeming && errorMessage && (
          <div className="status-panel status-panel--error" role="alert" data-testid="landing-error">
            {errorMessage}
          </div>
        )}

        {!isRedeeming && (
          <form className="manual-redeem-form" onSubmit={handleSubmit}>
            <label htmlFor="manual-link-input" className="field-label">
              如已收到发起人的专属链接，可直接粘贴打开：
            </label>
            <input
              id="manual-link-input"
              data-testid="manual-link-input"
              type="text"
              className="text-input"
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              placeholder="粘贴 /s/... 链接或短链令牌"
              autoComplete="off"
              spellCheck={false}
            />
            {inputError && (
              <p className="field-error" role="alert">
                {inputError}
              </p>
            )}
            <button
              type="submit"
              className="btn btn--primary btn--full"
              data-testid="manual-redeem-button"
            >
              进入本次梳理
            </button>
          </form>
        )}

        <ul className="privacy-highlights">
          <li>一次性短链进入，打开后地址栏令牌立即清除</li>
          <li>会话凭证与原始对话仅存于当前页面内存，不写入本地持久化存储</li>
          <li>默认不共享任何节点，有效期内可随时撤回核准</li>
        </ul>

        <footer className="disclaimer-box" data-testid="non-medical-disclaimer">
          <strong>非医疗声明：</strong>
          {NON_MEDICAL_DISCLAIMER}
        </footer>
      </section>
    </main>
  );
}
