import { useState, type FormEvent } from 'react';
import { MAX_SOLO_TOPIC_CHARS, NON_MEDICAL_DISCLAIMER } from '../api/types.js';
import { parseManualShortLinkInput } from '../state/urlToken.js';

const SOLO_TOPIC_EXAMPLES = [
  '想跟主管谈转岗或加薪，但一直不知道怎么开口',
  '跨部门项目推进卡住，开会前想理清我真正要争取什么',
  '有个重要的工作或生活决定拿不准，想理清自己到底在顾虑什么',
] as const;

interface LandingViewProps {
  isRedeeming: boolean;
  isStartingSolo: boolean;
  soloAccessCodeRequired: boolean;
  soloErrorMessage: string | null;
  errorMessage: string | null;
  onSoloInteract?: () => void;
  onStartSolo: (topic: string, accessCode?: string) => void;
  onManualRedeem: (token: string) => void;
}

export function LandingView({
  isRedeeming,
  isStartingSolo,
  soloAccessCodeRequired,
  soloErrorMessage,
  errorMessage,
  onSoloInteract,
  onStartSolo,
  onManualRedeem,
}: LandingViewProps) {
  const [soloTopic, setSoloTopic] = useState('');
  const [soloAccessCode, setSoloAccessCode] = useState('');
  const [soloInputError, setSoloInputError] = useState<string | null>(null);

  const [rawInput, setRawInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);

  const isBusy = isRedeeming || isStartingSolo;

  const handleSoloSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedTopic = soloTopic.trim();
    if (trimmedTopic.length === 0 || trimmedTopic.length > MAX_SOLO_TOPIC_CHARS) {
      setSoloInputError(`请先用 1–${MAX_SOLO_TOPIC_CHARS} 字写下你想梳理的议题，或点选下方示例。`);
      return;
    }
    const trimmedCode = soloAccessCode.trim();
    if (soloAccessCodeRequired && trimmedCode.length === 0) {
      setSoloInputError('当前实例已开启试用保护，请先填写访问口令。');
      return;
    }
    setSoloInputError(null);
    onStartSolo(trimmedTopic, trimmedCode || undefined);
  };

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
        <h1 className="landing-title">会前意图梳理 · 冰山探针</h1>
        <p className="landing-subtitle">
          重要沟通前不知道怎么开口，或心里一团乱麻？通过 4–8 轮非审讯式提问，帮你把「表层想法」剥离成清晰的「核心诉求」，生成仅供你本人查看的《自我通透卡》。
        </p>

        <ol className="how-it-works" aria-label="使用步骤">
          <li>
            <strong>写下议题</strong>：一句话说出眼下纠结或要谈的事
          </li>
          <li>
            <strong>对话 4–8 轮</strong>：像聊天一样回应，随时可提前收口
          </li>
          <li>
            <strong>拿到洞察卡</strong>：理清核心诉求，自留不外传
          </li>
        </ol>

        {isBusy && (
          <div className="status-panel status-panel--info" role="status" data-testid="redeeming-status">
            <span className="spinner" aria-hidden="true" />
            <span>
              {isStartingSolo
                ? '正在为你建立私密自用会话…'
                : '正在验证专属链接并建立加密会话…'}
            </span>
          </div>
        )}

        {!isBusy && errorMessage && (
          <div className="status-panel status-panel--error" role="alert" data-testid="landing-error">
            {errorMessage}
          </div>
        )}

        {!isBusy && (
          <>
            <section className="landing-section landing-section--solo" data-testid="solo-entry-section">
              <div className="landing-section-header">
                <h2 className="landing-section-title">自己开始一次梳理（自用深潜）</h2>
                <span className="landing-section-badge">免短链 · 仅自己可见</span>
              </div>

              {soloErrorMessage && (
                <div className="status-panel status-panel--error" role="alert" data-testid="solo-error">
                  {soloErrorMessage}
                </div>
              )}

              <div className="solo-examples" aria-label="示例议题">
                <span className="solo-examples-label">不知道怎么写？点个示例试试：</span>
                <div className="solo-example-chips">
                  {SOLO_TOPIC_EXAMPLES.map((example, idx) => (
                    <button
                      key={example}
                      type="button"
                      className="chip-button chip-button--example"
                      data-testid={`solo-example-${idx}`}
                      onClick={() => {
                        onSoloInteract?.();
                        setSoloTopic(example);
                        setSoloInputError(null);
                      }}
                    >
                      {example}
                    </button>
                  ))}
                </div>
              </div>

              <form className="solo-start-form" onSubmit={handleSoloSubmit}>
                <label htmlFor="solo-topic-input" className="field-label">
                  你现在最想理清的一件事或一次沟通：
                </label>
                <input
                  id="solo-topic-input"
                  data-testid="solo-topic-input"
                  type="text"
                  className="text-input"
                  maxLength={MAX_SOLO_TOPIC_CHARS}
                  value={soloTopic}
                  onFocus={() => onSoloInteract?.()}
                  onChange={(e) => {
                    onSoloInteract?.();
                    setSoloTopic(e.target.value);
                    if (soloInputError) setSoloInputError(null);
                  }}
                  placeholder="例如：下周要和主管 1v1，不知道怎么提职责边界问题"
                  autoComplete="off"
                />

                {soloAccessCodeRequired && (
                  <div className="solo-access-code-field">
                    <label htmlFor="solo-access-code-input" className="field-label">
                      试用访问口令（防公网额度被刷，向分享者获取）：
                    </label>
                    <input
                      id="solo-access-code-input"
                      data-testid="solo-access-code-input"
                      type="password"
                      className="text-input"
                      value={soloAccessCode}
                      onChange={(e) => {
                        setSoloAccessCode(e.target.value);
                        if (soloInputError) setSoloInputError(null);
                      }}
                      placeholder="输入访问口令"
                      autoComplete="off"
                    />
                  </div>
                )}

                {soloInputError && (
                  <p className="field-error" role="alert">
                    {soloInputError}
                  </p>
                )}

                <button
                  type="submit"
                  className="btn btn--primary btn--full"
                  data-testid="solo-start-button"
                >
                  开始自我梳理
                </button>
              </form>
            </section>

            <div className="landing-divider" role="separator">
              <span>或 · 委托模式</span>
            </div>

            <section className="landing-section landing-section--delegated">
              <form className="manual-redeem-form" onSubmit={handleSubmit}>
                <label htmlFor="manual-link-input" className="field-label">
                  已收到发起人的专属链接？可直接粘贴打开：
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
                  className="btn btn--secondary btn--full"
                  data-testid="manual-redeem-button"
                >
                  通过专属链接进入
                </button>
              </form>
            </section>
          </>
        )}

        <ul className="privacy-highlights">
          <li>免登录访问，会话凭证与原始对话仅存于当前页面内存，不写入本地持久化存储</li>
          <li>自用模式仅你本人可见；委托模式默认不共享任何节点，所有分享须经你逐条核准</li>
        </ul>

        <footer className="disclaimer-box" data-testid="non-medical-disclaimer">
          <strong>非医疗声明：</strong>
          {NON_MEDICAL_DISCLAIMER}
        </footer>
      </section>
    </main>
  );
}
