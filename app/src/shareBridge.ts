/**
 * Android System Share Sheet Bridge (`@capacitor/share`, §7.3).
 *
 * Security invariants:
 *  - Uses ONLY the native OS Share Sheet (`Capacitor.Plugins.Share.share`) — zero uploads,
 *    zero third-party endpoints.
 *  - Strictly strips any `ics_` session tokens, `icb_` initiator credentials, or `/s/:token`
 *    short-link URLs from shared text/title/url payloads.
 *  - Enhances `[data-testid="self-insight-card"]` and `[data-testid="approved-brief-section"]`
 *    in the App shell without modifying `web/src/**` (0 diff).
 */

export interface SharePayload {
  title?: string;
  text?: string;
  dialogTitle?: string;
}

export interface CapacitorSharePluginLike {
  share(options: SharePayload): Promise<{ activityType?: string } | void>;
}

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bics_[A-Za-z0-9_-]+/gi,
  /\bicb_[A-Za-z0-9_-]+/gi,
  /https?:\/\/[^\s"'<>]*\/s\/[A-Za-z0-9_%-]+/gi,
  /(?:^|[\s"'<>])\/s\/[A-Za-z0-9_%-]+/gi,
  /([?&]t=)[A-Za-z0-9_%-]+/gi,
];

/**
 * Strip any accidental token or credential pattern before passing text to the OS Share Sheet (§7.3).
 */
export function sanitizeShareText(rawText: string): string {
  let clean = rawText;
  clean = clean.replace(CREDENTIAL_PATTERNS[0]!, '[REDACTED]');
  clean = clean.replace(CREDENTIAL_PATTERNS[1]!, '[REDACTED]');
  clean = clean.replace(CREDENTIAL_PATTERNS[2]!, '[REDACTED_LINK]');
  clean = clean.replace(CREDENTIAL_PATTERNS[3]!, (match) => {
    const prefix = match.startsWith('/') ? '' : match[0]!;
    return `${prefix}[REDACTED_LINK]`;
  });
  clean = clean.replace(CREDENTIAL_PATTERNS[4]!, '$1[REDACTED]');
  return clean.trim();
}

export interface SelfInsightSections {
  badge?: string;
  surfaceA: string[];
  protectiveShell: string[];
  assumptions: string[];
  coreB: string[];
  disclaimer?: string;
}

export function formatSelfInsightShareText(sections: SelfInsightSections): string {
  const lines: string[] = ['# 自我通透卡 · Iceberg Probe'];
  if (sections.badge) {
    lines.push(`状态：${sections.badge}`);
  }
  lines.push('');

  const appendList = (heading: string, items: string[], emptyFallback: string) => {
    lines.push(`## ${heading}`);
    if (items.length === 0) {
      lines.push(`- ${emptyFallback}`);
    } else {
      for (const item of items) {
        lines.push(`- ${item}`);
      }
    }
    lines.push('');
  };

  appendList('1. 表层说法 (Surface A)', sections.surfaceA, '暂无记录');
  appendList('2. 保护性外壳（仅本人可见）', sections.protectiveShell, '未检测到明显保护外壳线索');
  appendList('3. 隐含假设', sections.assumptions, '暂无明确隐含假设');
  appendList('4. 核心诉求 (Core B)', sections.coreB, '尚未收敛出明确的核心诉求');

  if (sections.disclaimer) {
    lines.push(sections.disclaimer);
  }

  return sanitizeShareText(lines.join('\n'));
}

function collectBlockItems(block: Element | null): string[] {
  if (!block) return [];
  const items: string[] = [];
  block.querySelectorAll('li').forEach((li) => {
    const text = (li.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text) items.push(text);
  });
  return items;
}

export function extractSelfInsightFromDom(cardRoot: Element): string {
  const badge = (
    cardRoot.querySelector('[data-testid="convergence-status-badge"]')?.textContent ?? ''
  ).trim();
  const surfaceA = collectBlockItems(cardRoot.querySelector('[data-testid="insight-surface-a"]'));
  const protectiveShell = collectBlockItems(
    cardRoot.querySelector('[data-testid="insight-protective-shell"]'),
  );
  const assumptions = collectBlockItems(
    cardRoot.querySelector('[data-testid="insight-assumptions"]'),
  );
  const coreB = collectBlockItems(cardRoot.querySelector('[data-testid="insight-core-b"]'));
  const disclaimer = (cardRoot.querySelector('.disclaimer-box')?.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim();

  return formatSelfInsightShareText({
    badge,
    surfaceA,
    protectiveShell,
    assumptions,
    coreB,
    disclaimer,
  });
}

export function extractApprovedBriefFromDom(sectionRoot: Element): string {
  const rawMarkdown =
    sectionRoot.querySelector('[data-testid="approved-brief-markdown"]')?.textContent ?? '';
  return sanitizeShareText(rawMarkdown);
}

export async function dispatchNativeShare(
  getSharePlugin: () => CapacitorSharePluginLike | undefined,
  payload: SharePayload,
): Promise<boolean> {
  const plugin = getSharePlugin();
  if (!plugin || typeof plugin.share !== 'function') {
    return false;
  }

  const safeTitle = payload.title ? sanitizeShareText(payload.title) : undefined;
  const safeText = payload.text ? sanitizeShareText(payload.text) : '';
  const safeDialogTitle = payload.dialogTitle
    ? sanitizeShareText(payload.dialogTitle)
    : undefined;

  if (!safeText) {
    return false;
  }

  await plugin.share({
    ...(safeTitle ? { title: safeTitle } : {}),
    text: safeText,
    ...(safeDialogTitle ? { dialogTitle: safeDialogTitle } : {}),
  });
  return true;
}

export function installAppShareEnhancer(
  doc: Document,
  getSharePlugin: () => CapacitorSharePluginLike | undefined,
): void {
  const enhanceInsightCard = (card: Element) => {
    if (card.querySelector('[data-testid="app-share-insight-button"]')) {
      return;
    }
    const actionStack = card.querySelector('.panel-actions');
    if (!actionStack) return;

    const shareBtn = doc.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'btn btn--secondary btn--full';
    shareBtn.setAttribute('data-testid', 'app-share-insight-button');
    shareBtn.textContent = '系统分享自我通透卡';
    shareBtn.addEventListener('click', () => {
      const text = extractSelfInsightFromDom(card);
      void dispatchNativeShare(getSharePlugin, {
        title: '自我通透卡 · Iceberg Probe',
        text,
        dialogTitle: '分享自我通透卡',
      }).catch(() => {});
    });

    actionStack.appendChild(shareBtn);
  };

  const enhanceApprovedBrief = (section: Element) => {
    const markdownEl = section.querySelector('[data-testid="approved-brief-markdown"]');
    if (!markdownEl) return;
    if (section.querySelector('[data-testid="app-share-brief-button"]')) {
      return;
    }
    const actionsRow = section.querySelector('.panel-actions');
    if (!actionsRow) return;

    const shareBtn = doc.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'btn btn--primary';
    shareBtn.setAttribute('data-testid', 'app-share-brief-button');
    shareBtn.textContent = '系统分享已核准简报';
    shareBtn.addEventListener('click', () => {
      const text = extractApprovedBriefFromDom(section);
      void dispatchNativeShare(getSharePlugin, {
        title: '已核准脱敏简报 · Iceberg Probe',
        text,
        dialogTitle: '分享已核准简报',
      }).catch(() => {});
    });

    actionsRow.insertBefore(shareBtn, actionsRow.firstChild);
  };

  const scan = () => {
    doc.querySelectorAll('[data-testid="self-insight-card"]').forEach(enhanceInsightCard);
    doc.querySelectorAll('[data-testid="approved-brief-section"]').forEach(enhanceApprovedBrief);
  };

  const startObserver = () => {
    const rootEl = doc.getElementById('root') ?? doc.body;
    if (!rootEl || typeof MutationObserver === 'undefined') return;
    scan();
    const observer = new MutationObserver(() => {
      scan();
    });
    observer.observe(rootEl, { childList: true, subtree: true });
  };

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', startObserver, { once: true });
  } else {
    startObserver();
  }
}
