import { useMemo, useState } from 'react';
import { buildModalQrCode } from './qrCodeSvg.js';

interface OneTimeLinkModalProps {
  respondentUrl: string;
  expiresAt: string;
  onDismiss: () => void;
}

/**
 * One-time short-link plaintext reveal + offline local SVG QR code (§5.2, §5.3, §8.1 #3).
 *
 * Once dismissed (or if the page refreshes), the plaintext link/token is permanently wiped
 * from browser state and cannot be queried again because the server stores only SHA-256 hashes.
 */
export function OneTimeLinkModal({
  respondentUrl,
  expiresAt,
  onDismiss,
}: OneTimeLinkModalProps) {
  const [copied, setCopied] = useState<string | null>(null);

  const qr = useMemo(() => buildModalQrCode(respondentUrl), [respondentUrl]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(respondentUrl);
      setCopied('已复制受访端专属链接。');
    } catch {
      setCopied('浏览器限制自动复制，请手动全选下方链接复制。');
    }
  };

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="one-time-link-title"
      data-testid="one-time-link-modal"
    >
      <section className="ix-modal-card">
        <div className="ix-section-head">
          <h2 id="one-time-link-title" className="ix-section-title">
            专属短链已签发（一次性明文展示）
          </h2>
        </div>

        <div
          className="notice-banner notice-banner--warning"
          role="alert"
          data-testid="one-time-link-warning"
        >
          <strong>请立即保存，关闭后无法再查看：</strong>
          服务端仅保存令牌哈希值，不留存明文短链。关闭本弹窗或刷新页面后将无法再次查看该链接或二维码；受访者首次点开兑换后短链即刻失效。
        </div>

        <div className="ix-qr-box">
          <svg
            className="ix-qr-svg"
            viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`}
            data-matrix-size={qr.size}
            data-quiet-zone={qr.quietZone}
            role="img"
            aria-label="受访端专属短链本地二维码"
            data-testid="short-link-qrcode"
          >
            <rect width={qr.viewBoxSize} height={qr.viewBoxSize} fill="#ffffff" />
            <path d={qr.svgPath} fill="#0f172a" />
          </svg>
          <p className="ix-muted">本地离线生成二维码（零外部网络请求）</p>
        </div>

        <div className="field-group">
          <label htmlFor="one-time-url-box" className="field-label">
            受访者免安装访问链接（有效期至 {new Date(expiresAt).toLocaleString('zh-CN')}）
          </label>
          <input
            id="one-time-url-box"
            data-testid="issued-respondent-url"
            type="text"
            className="text-input"
            readOnly
            value={respondentUrl}
            onFocus={(e) => e.currentTarget.select()}
          />
        </div>

        {copied && (
          <p className="field-hint" role="status" data-testid="copy-short-link-feedback">
            {copied}
          </p>
        )}

        <div className="panel-actions panel-actions--stack">
          <button
            type="button"
            className="btn btn--primary btn--full"
            data-testid="copy-short-link-button"
            onClick={() => void handleCopy()}
          >
            一键复制受访端链接
          </button>
          <button
            type="button"
            className="btn btn--secondary btn--full"
            data-testid="dismiss-one-time-link-button"
            onClick={onDismiss}
          >
            我已妥善保存，关闭并清除明文展示
          </button>
        </div>
      </section>
    </div>
  );
}
