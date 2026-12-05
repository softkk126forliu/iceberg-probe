import { NON_MEDICAL_DISCLAIMER, type RespondentHotline } from '../api/types.js';

interface CrisisHaltViewProps {
  hotlines: readonly RespondentHotline[];
  disclaimer: string;
  onExit: () => void;
}

const FALLBACK_CN_HOTLINES: readonly RespondentHotline[] = [
  {
    region: '中国大陆',
    name: '全国心理援助热线',
    phone: '12356',
    note: '24 小时公益心理援助热线（各地卫健委接入）',
  },
  {
    region: '中国大陆',
    name: '希望 24 热线',
    phone: '400-161-9995',
    note: '24 小时生命危机干预热线',
  },
];

export function CrisisHaltView({
  hotlines,
  disclaimer,
  onExit,
}: CrisisHaltViewProps) {
  const displayHotlines = hotlines.length > 0 ? hotlines : FALLBACK_CN_HOTLINES;

  return (
    <main className="crisis-shell" data-testid="crisis-halt-view" role="alert">
      <section className="crisis-card">
        <div className="crisis-badge">安全暂停</div>
        <h1 className="crisis-title">为了你的安全，本次梳理已立即暂停</h1>
        <p className="crisis-lead">
          你不需要独自承受此刻的压力。本次对话记录已从服务端清空，<strong>不会生成任何简报，也不会向发起人回传任何内容</strong>。请优先联系下方专业心理援助热线或身边可信赖的人。
        </p>

        <ul className="hotline-list" data-testid="crisis-hotlines-list">
          {displayHotlines.map((item) => (
            <li key={`${item.region}-${item.name}-${item.phone}`} className="hotline-card">
              <div className="hotline-header">
                <span className="hotline-region">{item.region}</span>
                <strong className="hotline-name">{item.name}</strong>
              </div>
              <a
                className="hotline-phone"
                href={`tel:${item.phone.replace(/\s+/g, '')}`}
                data-testid="crisis-hotline-phone"
              >
                {item.phone}
              </a>
              {item.note && <p className="hotline-note">{item.note}</p>}
            </li>
          ))}
        </ul>

        <footer className="disclaimer-box" data-testid="crisis-disclaimer">
          <strong>非医疗声明：</strong>
          {disclaimer || NON_MEDICAL_DISCLAIMER}
        </footer>

        <button
          type="button"
          className="btn btn--secondary btn--full"
          data-testid="crisis-exit-button"
          onClick={onExit}
        >
          清除当前页面并退出
        </button>
      </section>
    </main>
  );
}
