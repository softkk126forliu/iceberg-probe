import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { NON_MEDICAL_DISCLAIMER } from '../api/types.js';
import { clearVolatileBrowserStorage } from '../state/urlToken.js';
import { BriefReaderSection } from './BriefReaderSection.js';
import {
  INITIATOR_SERVER_ERROR_MESSAGE,
  InitiatorApiClient,
  InitiatorApiError,
  validateCreateProbeInputClient,
} from './initiatorClient.js';
import {
  INITIATOR_MAX_CREDENTIAL_LABEL_CHARS,
  INITIATOR_MAX_EXPIRES_HOURS,
  INITIATOR_MAX_OPENING_PROMPT_CHARS,
  INITIATOR_MAX_RETENTION_DAYS,
  INITIATOR_MAX_SEARCH_QUERY_CHARS,
  INITIATOR_MAX_SEARCH_LIMIT,
  INITIATOR_MAX_TOKENS,
  INITIATOR_MAX_TOPIC_CHARS,
  INITIATOR_MAX_TURNS,
  INITIATOR_MIN_RETENTION_DAYS,
  INITIATOR_MIN_SEARCH_LIMIT,
  INITIATOR_MIN_TOKENS,
  INITIATOR_MIN_TURNS,
  type InitiatorBoardProbeItem,
  type InitiatorBriefView,
  type InitiatorCredentialView,
  type InitiatorFlowMode,
  type InitiatorSearchItem,
  type InitiatorUsageSummary,
  type ProbeDetailResponse,
} from './initiatorTypes.js';
import { OneTimeLinkModal } from './OneTimeLinkModal.js';
import { XRayLitePanel } from './XRayLitePanel.js';

type WorkbenchTab = 'board' | 'create' | 'search' | 'usage' | 'xray' | 'credentials';

interface RouteTarget {
  subview: 'none' | 'probe_detail' | 'brief_reader';
  probeId: string | null;
}

function parseInitiatorRoute(pathname: string): RouteTarget {
  const briefMatch = pathname.match(/^\/initiator\/briefs\/([^/?#]+)\/?$/);
  if (briefMatch && briefMatch[1]) {
    try {
      return { subview: 'brief_reader', probeId: decodeURIComponent(briefMatch[1]) };
    } catch {
      return { subview: 'none', probeId: null };
    }
  }
  const detailMatch = pathname.match(/^\/initiator\/probes\/([^/?#]+)\/?$/);
  if (detailMatch && detailMatch[1]) {
    try {
      return { subview: 'probe_detail', probeId: decodeURIComponent(detailMatch[1]) };
    } catch {
      return { subview: 'none', probeId: null };
    }
  }
  return { subview: 'none', probeId: null };
}

function buildRespondentShareUrl(token: string): string {
  const origin =
    typeof window !== 'undefined' && window.location
      ? window.location.origin
      : 'http://127.0.0.1:4173';
  return `${origin}/s/${encodeURIComponent(token)}`;
}

const PROGRESS_PILL_TONE: Record<InitiatorBoardProbeItem['progress_status'], string> = {
  pending: 'ix-progress--pending',
  in_progress: 'ix-progress--inprogress',
  delivered: 'ix-progress--delivered',
  expired: 'ix-progress--expired',
};

const SHORT_LINK_STATUS_LABELS: Record<
  ProbeDetailResponse['short_links'][number]['status'],
  string
> = {
  active: '有效未使用 (active)',
  redeemed: '已兑换绑定 (redeemed)',
  revoked: '已主动吊销 (revoked)',
  expired: '已过有效期 (expired)',
};

export function InitiatorPortal() {
  const client = useMemo(
    () =>
      new InitiatorApiClient({
        apiBase: import.meta.env.VITE_API_BASE as string | undefined,
      }),
    [],
  );

  // `icb_` credential lives strictly in volatile runtime ref — NEVER persisted to Web Storage or URL (§5.1).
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

  const initialRoute = parseInitiatorRoute(
    typeof window !== 'undefined' ? window.location.pathname : '/initiator',
  );

  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [keyInput, setKeyInput] = useState('');
  const [isVerifyingKey, setIsVerifyingKey] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<WorkbenchTab>('board');
  const [globalNotice, setGlobalNotice] = useState<string | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);

  // Probe Board state
  const [boardProbes, setBoardProbes] = useState<InitiatorBoardProbeItem[]>([]);
  const [isLoadingBoard, setIsLoadingBoard] = useState(false);

  // Probe Detail & Short-Link Manager state + synchronous ownership ref
  const selectedDetailIdRef = useRef<string | null>(
    initialRoute.subview === 'probe_detail' ? initialRoute.probeId : null,
  );
  const [selectedProbeIdForDetail, setSelectedProbeIdForDetail] = useState<string | null>(
    initialRoute.subview === 'probe_detail' ? initialRoute.probeId : null,
  );
  const [probeDetail, setProbeDetail] = useState<ProbeDetailResponse | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [newLinkHoursInput, setNewLinkHoursInput] = useState('24');
  const [isMutatingProbeOrLink, setIsMutatingProbeOrLink] = useState(false);

  // One-time plaintext link modal state (wiped immediately on dismiss)
  const [oneTimeLink, setOneTimeLink] = useState<{
    respondentUrl: string;
    expiresAt: string;
  } | null>(null);

  // Brief Reader state (NEVER cached across visits — §5.5) + synchronous ownership ref
  const selectedBriefIdRef = useRef<string | null>(
    initialRoute.subview === 'brief_reader' ? initialRoute.probeId : null,
  );
  const [selectedProbeIdForBrief, setSelectedProbeIdForBrief] = useState<string | null>(
    initialRoute.subview === 'brief_reader' ? initialRoute.probeId : null,
  );
  const [briefView, setBriefView] = useState<InitiatorBriefView | null>(null);
  const [isLoadingBrief, setIsLoadingBrief] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);

  const syncSelectedDetailId = useCallback((probeId: string | null) => {
    selectedDetailIdRef.current = probeId;
    setSelectedProbeIdForDetail(probeId);
  }, []);

  const syncSelectedBriefId = useCallback((probeId: string | null) => {
    selectedBriefIdRef.current = probeId;
    setSelectedProbeIdForBrief(probeId);
  }, []);

  // Create Probe form state
  const [topicInput, setTopicInput] = useState('');
  const [openingPromptInput, setOpeningPromptInput] = useState('');
  const [flowModeInput, setFlowModeInput] = useState<InitiatorFlowMode>('delegated');
  const [workplaceDelegatedInput, setWorkplaceDelegatedInput] = useState(false);
  const [workplaceAckChecked, setWorkplaceAckChecked] = useState(false);
  const [maxTurnsInput, setMaxTurnsInput] = useState('8');
  const [maxTokensInput, setMaxTokensInput] = useState('24000');
  const [expiresHoursInput, setExpiresHoursInput] = useState('24');
  const [retentionDaysInput, setRetentionDaysInput] = useState('30');
  const [isCreatingProbe, setIsCreatingProbe] = useState(false);

  // Cross-Probe Search state (strictly list + verbatim cursor pagination, zero aggregation — §7.4)
  const [searchQ, setSearchQ] = useState('');
  const [searchProbeFilter, setSearchProbeFilter] = useState('');
  const [searchFrom, setSearchFrom] = useState('');
  const [searchTo, setSearchTo] = useState('');
  const [searchLimitRaw, setSearchLimitRaw] = useState('20');
  const [searchResults, setSearchResults] = useState<InitiatorSearchItem[]>([]);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchNextCursor, setSearchNextCursor] = useState<string | null>(null);
  const [hasExecutedSearch, setHasExecutedSearch] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Usage state
  const [usageSummary, setUsageSummary] = useState<InitiatorUsageSummary | null>(null);
  const [isLoadingUsage, setIsLoadingUsage] = useState(false);

  // Credentials state
  const [credLabelInput, setCredLabelInput] = useState('');
  const [credDaysInput, setCredDaysInput] = useState('30');
  const [revokePrevChecked, setRevokePrevChecked] = useState(false);
  const [issuedCredentials, setIssuedCredentials] = useState<InitiatorCredentialView[]>([]);
  const [oneTimeRotatedKey, setOneTimeRotatedKey] = useState<{
    apiKey: string;
    credentialId: string;
  } | null>(null);
  const [revokeCredIdInput, setRevokeCredIdInput] = useState('');
  const [isMutatingCredential, setIsMutatingCredential] = useState(false);
  const [credFeedback, setCredFeedback] = useState<string | null>(null);
  const [credError, setCredError] = useState<string | null>(null);

  const wipeInitiatorSession = useCallback(
    (errMsg: string | null = null, resetUrlToRoot = false) => {
      rotateGeneration();
      apiKeyRef.current = null;
      clearVolatileBrowserStorage();

      if (resetUrlToRoot && typeof window !== 'undefined' && window.location.pathname !== '/initiator') {
        window.history.replaceState(null, '', '/initiator');
      }

      // Reset EVERY state variable & subview selection ref (PR #10 Defect #3)
      setIsAuthenticated(false);
      setKeyInput('');
      setIsVerifyingKey(false);
      setAuthError(errMsg);
      setActiveTab('board');
      setGlobalNotice(null);
      setGlobalError(null);

      setBoardProbes([]);
      setIsLoadingBoard(false);

      syncSelectedDetailId(null);
      setProbeDetail(null);
      setIsLoadingDetail(false);
      setDetailError(null);
      setNewLinkHoursInput('24');
      setIsMutatingProbeOrLink(false);

      setOneTimeLink(null);

      syncSelectedBriefId(null);
      setBriefView(null);
      setIsLoadingBrief(false);
      setBriefError(null);

      setTopicInput('');
      setOpeningPromptInput('');
      setFlowModeInput('delegated');
      setWorkplaceDelegatedInput(false);
      setWorkplaceAckChecked(false);
      setMaxTurnsInput('8');
      setMaxTokensInput('24000');
      setExpiresHoursInput('24');
      setRetentionDaysInput('30');
      setIsCreatingProbe(false);

      setSearchQ('');
      setSearchProbeFilter('');
      setSearchFrom('');
      setSearchTo('');
      setSearchLimitRaw('20');
      setSearchResults([]);
      setSearchHasMore(false);
      setSearchNextCursor(null);
      setHasExecutedSearch(false);
      setIsSearching(false);
      setSearchError(null);

      setUsageSummary(null);
      setIsLoadingUsage(false);

      setCredLabelInput('');
      setCredDaysInput('30');
      setRevokePrevChecked(false);
      setIssuedCredentials([]);
      setOneTimeRotatedKey(null);
      setRevokeCredIdInput('');
      setIsMutatingCredential(false);
      setCredFeedback(null);
      setCredError(null);
    },
    [rotateGeneration, syncSelectedBriefId, syncSelectedDetailId],
  );

  const loadBoardAndUsage = useCallback(
    async (boundGen?: number) => {
      const gen = boundGen ?? generationRef.current;
      const signal = abortRef.current?.signal;
      const key = apiKeyRef.current;
      if (!key || generationRef.current !== gen) return;

      setIsLoadingBoard(true);
      setIsLoadingUsage(true);
      try {
        const [board, usage] = await Promise.all([
          client.listBoardProbes(key, signal),
          client.getUsage(key, signal),
        ]);
        if (generationRef.current !== gen) return;
        setBoardProbes(board);
        setUsageSummary(usage);
      } catch (err) {
        if (generationRef.current !== gen) return;
        if (err instanceof InitiatorApiError) {
          if (err.kind === 'aborted') return;
          if (err.kind === 'unauthorized') {
            wipeInitiatorSession(err.message, true);
            return;
          }
          setGlobalError(err.message);
        } else {
          setGlobalError(INITIATOR_SERVER_ERROR_MESSAGE);
        }
      } finally {
        if (generationRef.current === gen) {
          setIsLoadingBoard(false);
          setIsLoadingUsage(false);
        }
      }
    },
    [client, wipeInitiatorSession],
  );

  const openProbeDetail = useCallback(
    async (
      probeId: string,
      options: { historyMode?: 'push' | 'replace' | 'none' } = {},
    ) => {
      const key = apiKeyRef.current;
      if (!key) return;

      // PR #10 Defect #1: Always rotate generation + AbortController on every subview navigation
      const { generation: gen, signal } = rotateGeneration();

      syncSelectedBriefId(null);
      setBriefView(null);
      setBriefError(null);
      setIsLoadingBrief(false);

      syncSelectedDetailId(probeId);
      setProbeDetail(null);
      setDetailError(null);
      setIsLoadingDetail(true);

      const historyMode = options.historyMode ?? 'push';
      if (typeof window !== 'undefined' && historyMode !== 'none') {
        const targetPath = `/initiator/probes/${encodeURIComponent(probeId)}`;
        if (historyMode === 'push' && window.location.pathname !== targetPath) {
          window.history.pushState(null, '', targetPath);
        } else {
          window.history.replaceState(null, '', targetPath);
        }
      }

      try {
        const detail = await client.getProbeDetail(key, probeId, signal);
        // Double guard: generation match + active probeId ownership match
        if (generationRef.current !== gen || selectedDetailIdRef.current !== probeId) {
          return;
        }
        setProbeDetail(detail);
      } catch (err) {
        if (generationRef.current !== gen || selectedDetailIdRef.current !== probeId) {
          return;
        }
        if (err instanceof InitiatorApiError) {
          if (err.kind === 'aborted') return;
          if (err.kind === 'unauthorized') {
            wipeInitiatorSession(err.message, true);
            return;
          }
          setProbeDetail(null);
          setDetailError(err.message);
        } else {
          setDetailError(INITIATOR_SERVER_ERROR_MESSAGE);
        }
      } finally {
        if (generationRef.current === gen && selectedDetailIdRef.current === probeId) {
          setIsLoadingDetail(false);
        }
      }
    },
    [client, rotateGeneration, syncSelectedBriefId, syncSelectedDetailId, wipeInitiatorSession],
  );

  const openBriefReader = useCallback(
    async (
      probeId: string,
      options: { historyMode?: 'push' | 'replace' | 'none' } = {},
    ) => {
      const key = apiKeyRef.current;
      if (!key) return;

      // PR #10 Defect #4: Always rotate generation + AbortController on every subview navigation
      const { generation: gen, signal } = rotateGeneration();

      // Strictly clear any previous brief/detail before requesting (§5.5: zero stale brief retention).
      syncSelectedDetailId(null);
      setProbeDetail(null);
      setDetailError(null);
      setIsLoadingDetail(false);

      syncSelectedBriefId(probeId);
      setBriefView(null);
      setBriefError(null);
      setIsLoadingBrief(true);

      const historyMode = options.historyMode ?? 'push';
      if (typeof window !== 'undefined' && historyMode !== 'none') {
        const targetPath = `/initiator/briefs/${encodeURIComponent(probeId)}`;
        if (historyMode === 'push' && window.location.pathname !== targetPath) {
          window.history.pushState(null, '', targetPath);
        } else {
          window.history.replaceState(null, '', targetPath);
        }
      }

      try {
        const loaded = await client.getApprovedBrief(key, probeId, signal);
        // Double guard: generation match + active probeId ownership match
        if (generationRef.current !== gen || selectedBriefIdRef.current !== probeId) {
          return;
        }
        setBriefView(loaded);
        setBriefError(null);
      } catch (err) {
        if (generationRef.current !== gen || selectedBriefIdRef.current !== probeId) {
          return;
        }
        if (err instanceof InitiatorApiError) {
          if (err.kind === 'aborted') return;
          if (err.kind === 'unauthorized') {
            wipeInitiatorSession(err.message, true);
            return;
          }
          setBriefView(null);
          setBriefError(err.message);
          // Re-sync board under current active generation `gen`
          void loadBoardAndUsage(gen);
        } else {
          setBriefView(null);
          setBriefError(INITIATOR_SERVER_ERROR_MESSAGE);
        }
      } finally {
        if (generationRef.current === gen && selectedBriefIdRef.current === probeId) {
          setIsLoadingBrief(false);
        }
      }
    },
    [
      client,
      loadBoardAndUsage,
      rotateGeneration,
      syncSelectedBriefId,
      syncSelectedDetailId,
      wipeInitiatorSession,
    ],
  );

  const clearSubViews = useCallback(
    (options: { historyMode?: 'push' | 'replace' | 'none' } = {}) => {
      // PR #10 Defect #5: Rotate generation & abort in-flight subview requests immediately
      rotateGeneration();

      syncSelectedDetailId(null);
      setProbeDetail(null);
      setDetailError(null);
      setIsLoadingDetail(false);

      syncSelectedBriefId(null);
      setBriefView(null);
      setBriefError(null);
      setIsLoadingBrief(false);

      setOneTimeLink(null);
      setOneTimeRotatedKey(null);

      const historyMode = options.historyMode ?? 'push';
      if (typeof window !== 'undefined' && historyMode !== 'none') {
        if (historyMode === 'push' && window.location.pathname !== '/initiator') {
          window.history.pushState(null, '', '/initiator');
        } else {
          window.history.replaceState(null, '', '/initiator');
        }
      }
    },
    [rotateGeneration, syncSelectedBriefId, syncSelectedDetailId],
  );

  // PR #10 Defect #2: Derive subview state from URL on browser Back / Forward (`popstate`)
  useEffect(() => {
    const handlePopState = () => {
      const pathname = window.location.pathname;
      if (pathname !== '/initiator' && !pathname.startsWith('/initiator/')) {
        return;
      }

      const target = parseInitiatorRoute(pathname);
      if (target.subview === 'probe_detail' && target.probeId) {
        if (apiKeyRef.current) {
          void openProbeDetail(target.probeId, { historyMode: 'none' });
        } else {
          rotateGeneration();
          syncSelectedBriefId(null);
          setBriefView(null);
          setBriefError(null);
          syncSelectedDetailId(target.probeId);
          setProbeDetail(null);
          setDetailError(null);
        }
        return;
      }

      if (target.subview === 'brief_reader' && target.probeId) {
        if (apiKeyRef.current) {
          void openBriefReader(target.probeId, { historyMode: 'none' });
        } else {
          rotateGeneration();
          syncSelectedDetailId(null);
          setProbeDetail(null);
          setDetailError(null);
          syncSelectedBriefId(target.probeId);
          setBriefView(null);
          setBriefError(null);
        }
        return;
      }

      // `/initiator` root
      clearSubViews({ historyMode: 'none' });
      if (apiKeyRef.current) {
        void loadBoardAndUsage();
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [
    clearSubViews,
    loadBoardAndUsage,
    openBriefReader,
    openProbeDetail,
    rotateGeneration,
    syncSelectedBriefId,
    syncSelectedDetailId,
  ]);

  const handleAuthenticateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const candidateKey = keyInput.trim();
    if (!candidateKey) {
      setAuthError('请输入以 icb_ 开头的发起人 API Key。');
      return;
    }

    const { generation: gen, signal } = rotateGeneration();
    setIsVerifyingKey(true);
    setAuthError(null);
    setKeyInput('');

    try {
      const usage = await client.getUsage(candidateKey, signal);
      if (generationRef.current !== gen) return;

      apiKeyRef.current = candidateKey;
      setUsageSummary(usage);
      setIsVerifyingKey(false);
      setIsAuthenticated(true);

      await loadBoardAndUsage(gen);
      if (generationRef.current !== gen) return;

      // Single source of truth: derive post-auth subview directly from current URL pathname
      const routeTarget = parseInitiatorRoute(
        typeof window !== 'undefined' ? window.location.pathname : '/initiator',
      );
      if (routeTarget.subview === 'brief_reader' && routeTarget.probeId) {
        await openBriefReader(routeTarget.probeId, { historyMode: 'none' });
      } else if (routeTarget.subview === 'probe_detail' && routeTarget.probeId) {
        await openProbeDetail(routeTarget.probeId, { historyMode: 'none' });
      } else {
        syncSelectedDetailId(null);
        syncSelectedBriefId(null);
      }
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError && err.kind === 'aborted') return;
      apiKeyRef.current = null;
      const msg =
        err instanceof InitiatorApiError ? err.message : INITIATOR_SERVER_ERROR_MESSAGE;
      wipeInitiatorSession(msg, false);
    } finally {
      if (generationRef.current === gen) {
        setIsVerifyingKey(false);
      }
    }
  };

  // Instant client-side validation for Create Probe (§8.1 #2: prevent invalid requests before sending)
  const createProbeValidation = useMemo(() => {
    const parsedTurns = Number(maxTurnsInput);
    const parsedTokens = Number(maxTokensInput);
    const parsedHours = Number(expiresHoursInput);
    const parsedRetention = Number(retentionDaysInput);

    const baseCheck = validateCreateProbeInputClient({
      topic: topicInput,
      opening_prompt: openingPromptInput.length > 0 ? openingPromptInput : undefined,
      flow_mode: flowModeInput,
      workplace_delegated: workplaceDelegatedInput,
      max_turns: parsedTurns,
      max_tokens: parsedTokens,
      expires_in_hours: parsedHours,
      retention_days: parsedRetention,
    });

    if (!baseCheck.ok) {
      return { ok: false as const, message: baseCheck.message };
    }
    if (workplaceDelegatedInput && !workplaceAckChecked) {
      return {
        ok: false as const,
        message: '勾选职场委托场景后，须单独确认知晓受访者自愿性保护与逐节点撤回规则。',
      };
    }
    return {
      ok: true as const,
      message: null,
      values: {
        topic: topicInput.trim(),
        opening_prompt: openingPromptInput.length > 0 ? openingPromptInput : undefined,
        flow_mode: flowModeInput,
        workplace_delegated: workplaceDelegatedInput,
        max_turns: parsedTurns,
        max_tokens: parsedTokens,
        expires_in_hours: parsedHours,
        retention_days: parsedRetention,
      },
    };
  }, [
    expiresHoursInput,
    flowModeInput,
    maxTokensInput,
    maxTurnsInput,
    openingPromptInput,
    retentionDaysInput,
    topicInput,
    workplaceAckChecked,
    workplaceDelegatedInput,
  ]);

  const handleCreateProbeSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!createProbeValidation.ok) return;

    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    setGlobalError(null);
    setGlobalNotice(null);
    setIsCreatingProbe(true);

    try {
      const created = await client.createProbe(key, createProbeValidation.values, signal);
      if (generationRef.current !== gen) return;

      const shareUrl = buildRespondentShareUrl(created.short_link.token);
      setOneTimeLink({
        respondentUrl: shareUrl,
        expiresAt: created.short_link.expires_at,
      });

      setTopicInput('');
      setOpeningPromptInput('');
      setWorkplaceDelegatedInput(false);
      setWorkplaceAckChecked(false);
      setGlobalNotice(`探针「${created.probe.topic}」已创建，请立即复制一次性短链。`);
      setActiveTab('board');
      await loadBoardAndUsage(gen);
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          wipeInitiatorSession(err.message, true);
          return;
        }
        setGlobalError(err.message);
      } else {
        setGlobalError(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === gen) {
        setIsCreatingProbe(false);
      }
    }
  };

  const handleIssueAdditionalLink = async (probeId: string) => {
    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    const hours = Number(newLinkHoursInput);
    if (!Number.isFinite(hours) || hours <= 0 || hours > INITIATOR_MAX_EXPIRES_HOURS) {
      setDetailError(`短链有效期须在 (0, ${INITIATOR_MAX_EXPIRES_HOURS}] 小时之间。`);
      return;
    }

    setDetailError(null);
    setIsMutatingProbeOrLink(true);
    try {
      const issued = await client.issueShortLink(key, probeId, hours, signal);
      if (generationRef.current !== gen) return;

      setIsMutatingProbeOrLink(false);
      setOneTimeLink({
        respondentUrl: buildRespondentShareUrl(issued.short_link.token),
        expiresAt: issued.short_link.expires_at,
      });
      await openProbeDetail(probeId, { historyMode: 'replace' });
      await loadBoardAndUsage();
    } catch (err) {
      if (generationRef.current !== gen) return;
      setIsMutatingProbeOrLink(false);
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          wipeInitiatorSession(err.message, true);
          return;
        }
        setDetailError(err.message);
        if (err.kind === 'conflict') {
          await openProbeDetail(probeId, { historyMode: 'replace' });
          await loadBoardAndUsage();
        }
      } else {
        setDetailError(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    }
  };

  const handleRevokeShortLink = async (probeId: string, linkId: string) => {
    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    setDetailError(null);
    setIsMutatingProbeOrLink(true);
    try {
      await client.revokeShortLink(key, probeId, linkId, signal);
      if (generationRef.current !== gen) return;
      setIsMutatingProbeOrLink(false);
      await openProbeDetail(probeId, { historyMode: 'replace' });
      await loadBoardAndUsage();
    } catch (err) {
      if (generationRef.current !== gen) return;
      setIsMutatingProbeOrLink(false);
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          wipeInitiatorSession(err.message, true);
          return;
        }
        setDetailError(err.message);
      } else {
        setDetailError(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    }
  };

  const handleRevokeProbe = async (probeId: string) => {
    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    setDetailError(null);
    setIsMutatingProbeOrLink(true);
    try {
      await client.revokeProbe(key, probeId, signal);
      if (generationRef.current !== gen) return;
      setIsMutatingProbeOrLink(false);
      await openProbeDetail(probeId, { historyMode: 'replace' });
      await loadBoardAndUsage();
    } catch (err) {
      if (generationRef.current !== gen) return;
      setIsMutatingProbeOrLink(false);
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          wipeInitiatorSession(err.message, true);
          return;
        }
        setDetailError(err.message);
      } else {
        setDetailError(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    }
  };

  // Search limit & date range inline check
  const parsedSearchLimit = searchLimitRaw.trim() === '' ? 20 : Number(searchLimitRaw);
  const isSearchLimitOutOfRange =
    !Number.isInteger(parsedSearchLimit) ||
    parsedSearchLimit < INITIATOR_MIN_SEARCH_LIMIT ||
    parsedSearchLimit > INITIATOR_MAX_SEARCH_LIMIT;

  const executeSearch = async (cursor?: string) => {
    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    let fromIso: string | undefined;
    let toIso: string | undefined;
    if (searchFrom.trim()) {
      const d = new Date(searchFrom);
      if (Number.isNaN(d.getTime())) {
        setSearchError('起始时间格式无效，请重新选择。');
        return;
      }
      fromIso = d.toISOString();
    }
    if (searchTo.trim()) {
      const d = new Date(searchTo);
      if (Number.isNaN(d.getTime())) {
        setSearchError('截止时间格式无效，请重新选择。');
        return;
      }
      toIso = d.toISOString();
    }
    if (fromIso && toIso && fromIso > toIso) {
      setSearchError('起始时间不能晚于截止时间。');
      return;
    }

    setSearchError(null);
    setIsSearching(true);
    try {
      const page = await client.searchBriefs(
        key,
        {
          q: searchQ.trim() || undefined,
          probe_id: searchProbeFilter || undefined,
          from: fromIso,
          to: toIso,
          limit: parsedSearchLimit,
          cursor,
        },
        signal,
      );
      if (generationRef.current !== gen) return;

      setHasExecutedSearch(true);
      setSearchResults((prev) => (cursor ? [...prev, ...page.results] : page.results));
      setSearchHasMore(page.has_more);
      setSearchNextCursor(page.next_cursor);
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          wipeInitiatorSession(err.message, true);
          return;
        }
        // Do NOT retry on 400 (§4.3)
        setSearchError(err.message);
        if (!cursor) {
          setSearchResults([]);
          setSearchHasMore(false);
          setSearchNextCursor(null);
        }
      } else {
        setSearchError(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === gen) {
        setIsSearching(false);
      }
    }
  };

  const handleSearchSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void executeSearch(undefined);
  };

  const parsedCredDays = credDaysInput.trim() === '' ? undefined : Number(credDaysInput);
  const isCredDaysInvalid =
    parsedCredDays !== undefined &&
    (!Number.isInteger(parsedCredDays) || parsedCredDays < 1 || parsedCredDays > 365);

  const handleRotateCredential = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isCredDaysInvalid) {
      setCredError('凭证有效天数须为 1–365 之间的整数。');
      return;
    }
    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    setCredError(null);
    setCredFeedback(null);
    setIsMutatingCredential(true);

    try {
      const rotated = await client.rotateCredential(
        key,
        {
          label: credLabelInput.trim() || undefined,
          expires_in_days: parsedCredDays,
          revoke_previous: revokePrevChecked,
        },
        signal,
      );
      if (generationRef.current !== gen) return;

      // If previous key was revoked, seamlessly switch runtime ref to the newly issued key.
      if (rotated.revoked_previous) {
        apiKeyRef.current = rotated.api_key;
      }

      setIssuedCredentials((prev) => [rotated.credential, ...prev]);
      setOneTimeRotatedKey({
        apiKey: rotated.api_key,
        credentialId: rotated.credential.id,
      });
      setCredLabelInput('');
      setRevokePrevChecked(false);
      setCredFeedback(
        rotated.revoked_previous
          ? '已签发新凭证并同时吊销旧凭证，当前页面已切换使用新凭证。请立即保存下方一次性明文密钥。'
          : '已签发新凭证（旧凭证仍有效，可用于平滑过渡）。请立即保存下方一次性明文密钥。',
      );
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          wipeInitiatorSession(err.message, true);
          return;
        }
        setCredError(err.message);
      } else {
        setCredError(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === gen) {
        setIsMutatingCredential(false);
      }
    }
  };

  const handleRevokeCredentialById = async (credentialId: string) => {
    const cleanId = credentialId.trim();
    if (!cleanId) return;

    const gen = generationRef.current;
    const signal = abortRef.current?.signal;
    const key = apiKeyRef.current;
    if (!key) return;

    setCredError(null);
    setCredFeedback(null);
    setIsMutatingCredential(true);
    try {
      const res = await client.revokeCredential(key, cleanId, signal);
      if (generationRef.current !== gen) return;

      setIssuedCredentials((prev) =>
        prev.map((c) => (c.id === res.credential_id ? { ...c, status: 'revoked' } : c)),
      );
      setRevokeCredIdInput('');
      setCredFeedback(`凭证 ${res.credential_id} 已吊销。`);
    } catch (err) {
      if (generationRef.current !== gen) return;
      if (err instanceof InitiatorApiError) {
        if (err.kind === 'aborted') return;
        if (err.kind === 'unauthorized') {
          wipeInitiatorSession(err.message, true);
          return;
        }
        setCredError(err.message);
      } else {
        setCredError(INITIATOR_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === gen) {
        setIsMutatingCredential(false);
      }
    }
  };

  const resetToBoardList = () => {
    clearSubViews({ historyMode: 'push' });
    void loadBoardAndUsage();
  };

  const switchWorkbenchTab = (nextTab: WorkbenchTab, refreshBoard = false) => {
    clearSubViews({ historyMode: 'push' });
    setGlobalError(null);
    setActiveTab(nextTab);
    if (refreshBoard) {
      void loadBoardAndUsage();
    }
  };

  // ==========================================================================
  // Unauthenticated Entry Gate (`/initiator`)
  // ==========================================================================
  if (!isAuthenticated) {
    return (
      <main className="landing-shell" data-testid="initiator-auth-view">
        <section className="landing-card">
          <div className="brand-badge">ICEBERG PROBE · 发起人工作台</div>
          <h1 className="landing-title">委托探针工作台认证</h1>
          <p className="landing-subtitle">
            请输入以 <code>icb_</code> 开头的发起人访问凭证。凭证仅保存在当前标签页运行态，不写入本地存储、Cookie 或地址栏，刷新页面后需重新输入。
          </p>

          {authError && (
            <div
              className="status-panel status-panel--error"
              role="alert"
              data-testid="initiator-auth-error"
            >
              {authError}
            </div>
          )}

          <form onSubmit={(e) => void handleAuthenticateSubmit(e)} className="ix-auth-form">
            <label htmlFor="initiator-key-field" className="field-label">
              发起人凭证 (Bearer API Key)
            </label>
            <input
              id="initiator-key-field"
              data-testid="initiator-key-input"
              type="password"
              className="text-input"
              placeholder="icb_..."
              value={keyInput}
              disabled={isVerifyingKey}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setKeyInput(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn--primary btn--full"
              data-testid="initiator-auth-submit"
              disabled={isVerifyingKey || keyInput.trim().length === 0}
            >
              {isVerifyingKey ? '正在校验凭证…' : '进入发起人工作台'}
            </button>
          </form>

          <footer className="disclaimer-box">
            <strong>视角与伦理边界：</strong>
            发起人仅能阅读经受访者本人逐节点勾选核准并自动脱敏后的《会前探针简报》，无法读取原始对话或隐藏节点。
            <br />
            {NON_MEDICAL_DISCLAIMER}
          </footer>
        </section>
      </main>
    );
  }

  // ==========================================================================
  // Authenticated Initiator Workbench
  // ==========================================================================
  return (
    <div className="ix-workbench-shell" data-testid="initiator-workbench">
      <header className="ix-topbar">
        <div className="ix-topbar-brand">
          <span className="brand-badge ix-no-margin">发起人工作台</span>
          <span className="ix-role-boundary" data-testid="initiator-restricted-perspective-banner">
            受限视角：仅展示受访者主动核准后的脱敏简报，原始对话不回传，撤回即不可见
          </span>
        </div>
        <button
          type="button"
          className="btn btn--danger-subtle btn--sm"
          data-testid="initiator-signout-button"
          onClick={() => wipeInitiatorSession(null, true)}
        >
          清除凭证并退出
        </button>
      </header>

      <nav className="ix-nav-tabs" aria-label="发起人工作台分区" data-testid="initiator-nav-tabs">
        <button
          type="button"
          className={`ix-nav-tab ${activeTab === 'board' ? 'ix-nav-tab--active' : ''}`}
          data-testid="initiator-tab-board"
          onClick={() => switchWorkbenchTab('board', true)}
        >
          探针看板
        </button>
        <button
          type="button"
          className={`ix-nav-tab ${activeTab === 'create' ? 'ix-nav-tab--active' : ''}`}
          data-testid="initiator-tab-create"
          onClick={() => switchWorkbenchTab('create', false)}
        >
          新建探针
        </button>
        <button
          type="button"
          className={`ix-nav-tab ${activeTab === 'search' ? 'ix-nav-tab--active' : ''}`}
          data-testid="initiator-tab-search"
          onClick={() => switchWorkbenchTab('search', true)}
        >
          简报检索
        </button>
        <button
          type="button"
          className={`ix-nav-tab ${activeTab === 'usage' ? 'ix-nav-tab--active' : ''}`}
          data-testid="initiator-tab-usage"
          onClick={() => switchWorkbenchTab('usage', true)}
        >
          用量明细
        </button>
        <button
          type="button"
          className={`ix-nav-tab ${activeTab === 'xray' ? 'ix-nav-tab--active' : ''}`}
          data-testid="initiator-tab-xray"
          onClick={() => switchWorkbenchTab('xray', true)}
        >
          X-Ray 透视
        </button>
        <button
          type="button"
          className={`ix-nav-tab ${activeTab === 'credentials' ? 'ix-nav-tab--active' : ''}`}
          data-testid="initiator-tab-credentials"
          onClick={() => switchWorkbenchTab('credentials', false)}
        >
          凭证管理
        </button>
      </nav>

      <main className="ix-main">
        {globalNotice && (
          <div className="status-panel status-panel--success" role="status" data-testid="initiator-global-notice">
            {globalNotice}
          </div>
        )}
        {globalError && (
          <div className="status-panel status-panel--error" role="alert" data-testid="initiator-global-error">
            {globalError}
          </div>
        )}

        {/* Subview 1: Brief Reader (overrides tab body when a brief is open) */}
        {selectedProbeIdForBrief ? (
          <BriefReaderSection
            probeId={selectedProbeIdForBrief}
            briefView={briefView}
            isLoading={isLoadingBrief}
            errorMessage={briefError}
            usage={usageSummary}
            isLoadingUsage={isLoadingUsage}
            onRefresh={() => void openBriefReader(selectedProbeIdForBrief, { historyMode: 'replace' })}
            onRefreshUsage={() => void loadBoardAndUsage()}
            onBack={resetToBoardList}
          />
        ) : selectedProbeIdForDetail ? (
          /* Subview 2: Probe Detail & Short-Link Management */
          <section className="panel-card" data-testid="initiator-probe-detail">
            <div className="ix-section-head">
              <div>
                <span className="ix-eyebrow">探针详情与一次性短链管理</span>
                <h2 className="ix-section-title">
                  {probeDetail ? probeDetail.probe.topic : '探针详情'}
                </h2>
              </div>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-testid="detail-back-button"
                onClick={resetToBoardList}
              >
                返回看板列表
              </button>
            </div>

            {isLoadingDetail && !probeDetail && (
              <div className="status-panel status-panel--info" role="status">
                <span className="spinner" aria-hidden="true" />
                <span>正在加载探针详情…</span>
              </div>
            )}

            {detailError && (
              <div
                className="status-panel status-panel--warning"
                role="alert"
                data-testid="initiator-uniform-404"
              >
                {detailError}
              </div>
            )}

            {probeDetail && (
              <div className="ix-detail-stack">
                {probeDetail.probe.workplace_delegated && (
                  <div
                    className="notice-banner notice-banner--workplace"
                    data-testid="detail-workplace-badge"
                  >
                    <strong>【职场委托探针】显著标注（R7）：</strong>
                    该探针处于上下级/HR 等职场委托场景。受访者打开链接时将看到显著告知并须二次确认，可自主隐藏任意节点或随时撤回核准。
                  </div>
                )}

                <dl className="ix-dl">
                  <div>
                    <dt>探针 ID</dt>
                    <dd>
                      <code>{probeDetail.probe.id}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>探针状态</dt>
                    <dd data-testid="detail-probe-status">{probeDetail.probe.status}</dd>
                  </div>
                  <div>
                    <dt>流向模式</dt>
                    <dd>{probeDetail.probe.flow_mode}</dd>
                  </div>
                  <div>
                    <dt>配额上限</dt>
                    <dd>
                      最多 {probeDetail.probe.max_turns} 轮 / {probeDetail.probe.max_tokens} Tokens
                    </dd>
                  </div>
                  <div>
                    <dt>访问截止时间</dt>
                    <dd>{new Date(probeDetail.probe.expires_at).toLocaleString('zh-CN')}</dd>
                  </div>
                  <div>
                    <dt>到期物理清理时间</dt>
                    <dd>{new Date(probeDetail.probe.purge_after).toLocaleString('zh-CN')}</dd>
                  </div>
                </dl>

                {probeDetail.probe.opening_prompt && (
                  <div className="ix-subtle-box">
                    <strong>开场欢迎语：</strong>
                    <p className="ix-compact-top">{probeDetail.probe.opening_prompt}</p>
                  </div>
                )}

                {probeDetail.probe.status === 'active' && (
                  <div className="ix-action-bar">
                    <div className="ix-inline-issue-form">
                      <label htmlFor="issue-link-hours" className="field-label ix-no-margin">
                        新短链有效小时数 (0, 168]：
                      </label>
                      <input
                        id="issue-link-hours"
                        data-testid="issue-link-hours-input"
                        type="number"
                        min={1}
                        max={INITIATOR_MAX_EXPIRES_HOURS}
                        step="1"
                        className="text-input ix-short-input"
                        value={newLinkHoursInput}
                        onChange={(e) => setNewLinkHoursInput(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        data-testid="issue-short-link-button"
                        disabled={isMutatingProbeOrLink}
                        onClick={() => void handleIssueAdditionalLink(probeDetail.probe.id)}
                      >
                        签发新一次性短链
                      </button>
                    </div>

                    <button
                      type="button"
                      className="btn btn--danger-subtle btn--sm"
                      data-testid="revoke-probe-button"
                      disabled={isMutatingProbeOrLink}
                      onClick={() => void handleRevokeProbe(probeDetail.probe.id)}
                    >
                      吊销整条探针
                    </button>
                  </div>
                )}

                <div className="ix-links-section">
                  <h3>短链列表（仅展示安全元数据，明文令牌签发后不留存）</h3>
                  <p className="field-hint">
                    服务端不存储明文短链，刷新或关闭签发弹窗后无法再次查看明文链接；如需重发请先吊销旧短链再签发新短链。
                  </p>
                  <ul className="ix-card-list" data-testid="short-links-list">
                    {probeDetail.short_links.map((lnk) => (
                      <li
                        key={lnk.id}
                        className="ix-item-card"
                        data-testid="short-link-row"
                        data-link-id={lnk.id}
                        data-link-status={lnk.status}
                      >
                        <div className="ix-item-head">
                          <code>{lnk.id}</code>
                          <span className="meta-badge" data-testid={`short-link-status-${lnk.id}`}>
                            {SHORT_LINK_STATUS_LABELS[lnk.status]}
                          </span>
                        </div>
                        <div className="ix-item-meta">
                          <span>有效期至：{new Date(lnk.expires_at).toLocaleString('zh-CN')}</span>
                          {lnk.redeemed_at && (
                            <span>兑换时间：{new Date(lnk.redeemed_at).toLocaleString('zh-CN')}</span>
                          )}
                          {lnk.revoked_at && (
                            <span>吊销时间：{new Date(lnk.revoked_at).toLocaleString('zh-CN')}</span>
                          )}
                        </div>
                        {lnk.status === 'active' && (
                          <div className="ix-item-actions">
                            <button
                              type="button"
                              className="btn btn--danger-subtle btn--sm"
                              data-testid={`revoke-short-link-${lnk.id}`}
                              disabled={isMutatingProbeOrLink}
                              onClick={() =>
                                void handleRevokeShortLink(probeDetail.probe.id, lnk.id)
                              }
                            >
                              吊销该短链
                            </button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </section>
        ) : activeTab === 'board' ? (
          /* Tab 1: Probe Board */
          <section className="panel-card" data-testid="initiator-board-panel">
            <div className="ix-section-head">
              <div>
                <span className="ix-eyebrow">单发起人租户隔离视图</span>
                <h1 className="ix-section-title">探针进度与简报看板</h1>
              </div>
              <div className="top-bar-actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  data-testid="refresh-board-button"
                  disabled={isLoadingBoard}
                  onClick={() => void loadBoardAndUsage()}
                >
                  {isLoadingBoard ? '刷新中…' : '刷新状态'}
                </button>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  data-testid="goto-create-probe-button"
                  onClick={() => setActiveTab('create')}
                >
                  + 新建探针
                </button>
              </div>
            </div>

            {boardProbes.length === 0 ? (
              <p className="empty-state" data-testid="board-empty-state">
                {isLoadingBoard ? '正在加载探针列表…' : '当前暂无探针记录，点击右上角「新建探针」签发第一条短链。'}
              </p>
            ) : (
              <ul className="ix-card-list" data-testid="board-probe-list">
                {boardProbes.map((item) => (
                  <li
                    key={item.probe_id}
                    className="ix-item-card"
                    data-testid="board-probe-item"
                    data-probe-id={item.probe_id}
                    data-progress-status={item.progress_status}
                  >
                    <div className="ix-item-head">
                      <h2 className="ix-item-title">{item.topic}</h2>
                      <div className="node-meta-badges">
                        <span
                          className={`ix-progress-pill ${PROGRESS_PILL_TONE[item.progress_status]}`}
                          data-testid="probe-progress-badge"
                        >
                          {item.progress_label}
                        </span>
                        <span className="meta-badge" data-testid="probe-status-badge">
                          状态：{item.probe_status}
                        </span>
                        <span className="meta-badge" data-testid="probe-approved-flag">
                          {item.has_approved_brief ? '已核准简报可读' : '暂无可读简报'}
                        </span>
                      </div>
                    </div>

                    {item.workplace_delegated && (
                      <div
                        className="ix-workplace-inline"
                        data-testid="board-workplace-badge"
                      >
                        <strong>【职场委托探针】</strong>
                        受访者享有逐节点隐藏与有效期内随时撤回权，请勿视作无条件考评材料。
                      </div>
                    )}

                    <div className="ix-item-meta">
                      <span>到期时间：{new Date(item.expires_at).toLocaleString('zh-CN')}</span>
                      {item.approved_at && (
                        <span>
                          核准回传时间：{new Date(item.approved_at).toLocaleString('zh-CN')}
                        </span>
                      )}
                    </div>

                    <div className="ix-item-actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        data-testid={`open-probe-detail-${item.probe_id}`}
                        onClick={() => void openProbeDetail(item.probe_id)}
                      >
                        短链与探针管理
                      </button>
                      <button
                        type="button"
                        className={
                          item.has_approved_brief
                            ? 'btn btn--primary btn--sm'
                            : 'btn btn--ghost btn--sm'
                        }
                        data-testid={`open-brief-reader-${item.probe_id}`}
                        onClick={() => void openBriefReader(item.probe_id)}
                      >
                        {item.has_approved_brief ? '阅读已核准简报' : '检查简报可见性'}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : activeTab === 'create' ? (
          /* Tab 2: Create Probe */
          <section className="panel-card" data-testid="initiator-create-panel">
            <div className="ix-section-head">
              <div>
                <span className="ix-eyebrow">签发免安装一次性受访短链</span>
                <h1 className="ix-section-title">新建会前探针</h1>
              </div>
            </div>

            <form onSubmit={(e) => void handleCreateProbeSubmit(e)} className="ix-form-stack">
              <div className="field-group">
                <label htmlFor="create-topic" className="field-label">
                  会谈主题（必填，1–{INITIATOR_MAX_TOPIC_CHARS} 字）
                </label>
                <input
                  id="create-topic"
                  data-testid="create-topic-input"
                  type="text"
                  className="text-input"
                  maxLength={INITIATOR_MAX_TOPIC_CHARS}
                  placeholder="例如：下周一对一协作优先级与资源边界对齐"
                  value={topicInput}
                  onChange={(e) => setTopicInput(e.target.value)}
                />
              </div>

              <div className="field-group">
                <label htmlFor="create-opening" className="field-label">
                  开场欢迎语（选填，≤{INITIATOR_MAX_OPENING_PROMPT_CHARS} 字）
                </label>
                <textarea
                  id="create-opening"
                  data-testid="create-opening-input"
                  className="text-input"
                  rows={3}
                  maxLength={INITIATOR_MAX_OPENING_PROMPT_CHARS}
                  placeholder="例如：不用准备标准汇报，先聊聊你眼下最想理清的一件事。"
                  value={openingPromptInput}
                  onChange={(e) => setOpeningPromptInput(e.target.value)}
                />
              </div>

              <div className="ix-two-col">
                <div className="field-group">
                  <label htmlFor="create-flow-mode" className="field-label">
                    流向模式
                  </label>
                  <select
                    id="create-flow-mode"
                    data-testid="create-flow-mode-select"
                    className="text-input"
                    value={flowModeInput}
                    onChange={(e) => setFlowModeInput(e.target.value as InitiatorFlowMode)}
                  >
                    <option value="delegated">委托探针模式 (delegated)</option>
                    <option value="solo">个人深潜模式 (solo)</option>
                  </select>
                </div>

                <div className="field-group">
                  <label htmlFor="create-max-turns" className="field-label">
                    最大对话轮数（整数 {INITIATOR_MIN_TURNS}–{INITIATOR_MAX_TURNS}）
                  </label>
                  <input
                    id="create-max-turns"
                    data-testid="create-max-turns-input"
                    type="number"
                    className="text-input"
                    value={maxTurnsInput}
                    onChange={(e) => setMaxTurnsInput(e.target.value)}
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="create-max-tokens" className="field-label">
                    Token 预算（整数 {INITIATOR_MIN_TOKENS}–{INITIATOR_MAX_TOKENS}）
                  </label>
                  <input
                    id="create-max-tokens"
                    data-testid="create-max-tokens-input"
                    type="number"
                    className="text-input"
                    value={maxTokensInput}
                    onChange={(e) => setMaxTokensInput(e.target.value)}
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="create-expires-hours" className="field-label">
                    有效小时数（(0, {INITIATOR_MAX_EXPIRES_HOURS}]）
                  </label>
                  <input
                    id="create-expires-hours"
                    data-testid="create-expires-hours-input"
                    type="number"
                    step="any"
                    className="text-input"
                    value={expiresHoursInput}
                    onChange={(e) => setExpiresHoursInput(e.target.value)}
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="create-retention-days" className="field-label">
                    交付留存天数（整数 {INITIATOR_MIN_RETENTION_DAYS}–{INITIATOR_MAX_RETENTION_DAYS}，到期物理清理）
                  </label>
                  <input
                    id="create-retention-days"
                    data-testid="create-retention-days-input"
                    type="number"
                    className="text-input"
                    value={retentionDaysInput}
                    onChange={(e) => setRetentionDaysInput(e.target.value)}
                  />
                </div>
              </div>

              <div className="ix-workplace-box">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    data-testid="create-workplace-checkbox"
                    checked={workplaceDelegatedInput}
                    onChange={(e) => {
                      setWorkplaceDelegatedInput(e.target.checked);
                      if (!e.target.checked) setWorkplaceAckChecked(false);
                    }}
                  />
                  <span>
                    <strong>职场委托场景（上级 / 管理者 / HR 发起请勾选）</strong>
                  </span>
                </label>
                <p className="field-hint">
                  职场关系下受访者的“自愿性”天然受限。启用后，受访端将展示显著告知并要求二次确认，且受访者可隐藏任意条目或随时撤回核准（R7）。
                </p>

                {workplaceDelegatedInput && (
                  <label
                    className="consent-checkbox-card consent-checkbox-card--workplace ix-compact-top"
                    data-testid="create-workplace-ack-card"
                  >
                    <input
                      type="checkbox"
                      data-testid="create-workplace-ack-checkbox"
                      checked={workplaceAckChecked}
                      onChange={(e) => setWorkplaceAckChecked(e.target.checked)}
                    />
                    <span>
                      我确认向受访者显著披露职场委托背景，并承诺不将探针参与情况或撤回行为作为人事考评或强制要求。
                    </span>
                  </label>
                )}
              </div>

              {!createProbeValidation.ok && topicInput.length > 0 && (
                <p
                  className="field-error"
                  role="alert"
                  data-testid="create-probe-validation-error"
                >
                  {createProbeValidation.message}
                </p>
              )}

              <button
                type="submit"
                className="btn btn--primary btn--full"
                data-testid="create-probe-submit"
                disabled={!createProbeValidation.ok || isCreatingProbe}
              >
                {isCreatingProbe ? '正在创建探针并签发短链…' : '创建探针并生成一次性短链'}
              </button>
            </form>
          </section>
        ) : activeTab === 'search' ? (
          /* Tab 3: Cross-Probe Approved-Brief Search (strictly list + cursor pagination, ZERO aggregation — §7.4) */
          <section className="panel-card" data-testid="initiator-search-panel">
            <div className="ix-section-head">
              <div>
                <span className="ix-eyebrow">仅检索本人名下未过期之已核准简报</span>
                <h1 className="ix-section-title">跨探针简报检索</h1>
              </div>
            </div>

            <form onSubmit={handleSearchSubmit} className="ix-form-stack">
              <div className="ix-two-col">
                <div className="field-group">
                  <label htmlFor="search-q" className="field-label">
                    关键词（≤{INITIATOR_MAX_SEARCH_QUERY_CHARS} 字）
                  </label>
                  <input
                    id="search-q"
                    data-testid="search-q-input"
                    type="text"
                    maxLength={INITIATOR_MAX_SEARCH_QUERY_CHARS}
                    className="text-input"
                    placeholder="检索主题或已核准简报正文关键词"
                    value={searchQ}
                    onChange={(e) => setSearchQ(e.target.value)}
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="search-probe-select" className="field-label">
                    按自有探针筛选（仅限已有探针列表）
                  </label>
                  <select
                    id="search-probe-select"
                    data-testid="search-probe-select"
                    className="text-input"
                    value={searchProbeFilter}
                    onChange={(e) => setSearchProbeFilter(e.target.value)}
                  >
                    <option value="">全部自有探针</option>
                    {boardProbes.map((p) => (
                      <option key={p.probe_id} value={p.probe_id}>
                        {p.topic} ({p.progress_label})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-group">
                  <label htmlFor="search-from" className="field-label">
                    核准起始时间 (from)
                  </label>
                  <input
                    id="search-from"
                    data-testid="search-from-input"
                    type="datetime-local"
                    className="text-input"
                    value={searchFrom}
                    onChange={(e) => setSearchFrom(e.target.value)}
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="search-to" className="field-label">
                    核准截止时间 (to)
                  </label>
                  <input
                    id="search-to"
                    data-testid="search-to-input"
                    type="datetime-local"
                    className="text-input"
                    value={searchTo}
                    onChange={(e) => setSearchTo(e.target.value)}
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="search-limit" className="field-label">
                    每页条数（整数 {INITIATOR_MIN_SEARCH_LIMIT}–{INITIATOR_MAX_SEARCH_LIMIT}）
                  </label>
                  <input
                    id="search-limit"
                    data-testid="search-limit-input"
                    type="number"
                    className="text-input"
                    value={searchLimitRaw}
                    onChange={(e) => setSearchLimitRaw(e.target.value)}
                  />
                  {isSearchLimitOutOfRange && (
                    <p className="field-error" role="alert" data-testid="search-limit-error">
                      每页条数须为 {INITIATOR_MIN_SEARCH_LIMIT}–{INITIATOR_MAX_SEARCH_LIMIT} 之间的整数。
                    </p>
                  )}
                </div>
              </div>

              <button
                type="submit"
                className="btn btn--primary"
                data-testid="search-submit-button"
                disabled={isSearching}
              >
                {isSearching ? '检索中…' : '执行检索'}
              </button>
            </form>

            {searchError && (
              <div
                className="status-panel status-panel--error"
                role="alert"
                data-testid="search-error-banner"
              >
                {searchError}
              </div>
            )}

            {hasExecutedSearch && !searchError && searchResults.length === 0 && (
              <p className="empty-state" data-testid="search-empty-state">
                未找到匹配的已核准简报。
              </p>
            )}

            {searchResults.length > 0 && (
              <ul className="ix-card-list ix-compact-top" data-testid="search-results-list">
                {searchResults.map((item, idx) => (
                  <li
                    key={`${item.probe_id}-${item.approved_at}-${idx}`}
                    className="ix-item-card"
                    data-testid="search-result-item"
                    data-probe-id={item.probe_id}
                  >
                    <div className="ix-item-head">
                      <h2 className="ix-item-title">{item.topic}</h2>
                      <span className="meta-badge">
                        核准于 {new Date(item.approved_at).toLocaleString('zh-CN')}
                      </span>
                    </div>
                    {item.workplace_delegated && (
                      <div className="ix-workplace-inline" data-testid="search-item-workplace-badge">
                        <strong>【职场委托探针】</strong>
                        受访者逐条核准脱敏版本，有效期内可随时撤回。
                      </div>
                    )}
                    <pre className="ix-snippet-box">{item.brief.markdown}</pre>
                    <div className="ix-item-actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        data-testid={`search-open-brief-${item.probe_id}`}
                        onClick={() => void openBriefReader(item.probe_id)}
                      >
                        打开完整简报页
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {searchHasMore && searchNextCursor && (
              <div className="step-action-row">
                <button
                  type="button"
                  className="btn btn--secondary btn--full"
                  data-testid="search-load-more-button"
                  disabled={isSearching}
                  onClick={() => void executeSearch(searchNextCursor)}
                >
                  {isSearching ? '加载下一页中…' : '加载更多'}
                </button>
              </div>
            )}
          </section>
        ) : activeTab === 'usage' ? (
          /* Tab 4: Usage Summary (`GET /api/usage`) */
          <section className="panel-card" data-testid="initiator-usage-panel">
            <div className="ix-section-head">
              <div>
                <span className="ix-eyebrow">发起人配额与计量视图（自动排除危机熔断会话）</span>
                <h1 className="ix-section-title">API 用量与成本明细</h1>
              </div>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid="refresh-usage-button"
                disabled={isLoadingUsage}
                onClick={() => void loadBoardAndUsage()}
              >
                {isLoadingUsage ? '刷新中…' : '刷新'}
              </button>
            </div>

            {usageSummary ? (
              <dl className="ix-dl" data-testid="usage-summary-list">
                <div>
                  <dt>已记录对话轮数 (total_turns_recorded)</dt>
                  <dd data-testid="usage-turns">{usageSummary.total_turns_recorded}</dd>
                </div>
                <div>
                  <dt>LLM 调用次数 (total_llm_calls)</dt>
                  <dd data-testid="usage-calls">{usageSummary.total_llm_calls}</dd>
                </div>
                <div>
                  <dt>输入 Prompt Tokens</dt>
                  <dd data-testid="usage-prompt-tokens">{usageSummary.prompt_tokens}</dd>
                </div>
                <div>
                  <dt>输出 Completion Tokens</dt>
                  <dd data-testid="usage-completion-tokens">{usageSummary.completion_tokens}</dd>
                </div>
                <div>
                  <dt>累计总 Tokens (total_tokens)</dt>
                  <dd data-testid="usage-total-tokens">{usageSummary.total_tokens}</dd>
                </div>
                <div>
                  <dt>估算累计成本 (USD)</dt>
                  <dd data-testid="usage-cost-usd">${usageSummary.estimated_cost_usd.toFixed(6)}</dd>
                </div>
              </dl>
            ) : (
              <p className="empty-state">正在读取计量数据…</p>
            )}
          </section>
        ) : activeTab === 'xray' ? (
          /* Tab 5: X-Ray Lite Panel */
          <XRayLitePanel
            usage={usageSummary}
            isLoadingUsage={isLoadingUsage}
            onRefreshUsage={() => void loadBoardAndUsage()}
          />
        ) : (
          /* Tab 6: Credentials Rotation & Revocation */
          <section className="panel-card" data-testid="initiator-credentials-panel">
            <div className="ix-section-head">
              <div>
                <span className="ix-eyebrow">Bearer icb_ 密钥轮换与主动吊销</span>
                <h1 className="ix-section-title">发起人凭证管理</h1>
              </div>
            </div>

            {credFeedback && (
              <div
                className="status-panel status-panel--success"
                role="status"
                data-testid="credential-feedback"
              >
                {credFeedback}
              </div>
            )}
            {credError && (
              <div
                className="status-panel status-panel--error"
                role="alert"
                data-testid="credential-error"
              >
                {credError}
              </div>
            )}

            {oneTimeRotatedKey && (
              <div className="notice-banner notice-banner--warning" data-testid="rotated-key-reveal">
                <strong>新凭证一次性明文展示（关闭后无法再次查看）：</strong>
                <div className="field-group">
                  <input
                    type="text"
                    readOnly
                    className="text-input"
                    data-testid="rotated-api-key-value"
                    value={oneTimeRotatedKey.apiKey}
                  />
                </div>
                <p className="field-hint">
                  凭证 ID：<code>{oneTimeRotatedKey.credentialId}</code>
                </p>
                <div className="panel-actions">
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    data-testid="copy-rotated-key-button"
                    onClick={() => {
                      void navigator.clipboard.writeText(oneTimeRotatedKey.apiKey).catch(() => {});
                    }}
                  >
                    复制新 API Key
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    data-testid="dismiss-rotated-key-button"
                    onClick={() => setOneTimeRotatedKey(null)}
                  >
                    我已保存，清除明文展示
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={(e) => void handleRotateCredential(e)} className="ix-form-stack">
              <h2>轮换签发新凭证</h2>
              <div className="ix-two-col">
                <div className="field-group">
                  <label htmlFor="cred-label" className="field-label">
                    凭证备注（选填，≤{INITIATOR_MAX_CREDENTIAL_LABEL_CHARS} 字）
                  </label>
                  <input
                    id="cred-label"
                    data-testid="cred-label-input"
                    type="text"
                    maxLength={INITIATOR_MAX_CREDENTIAL_LABEL_CHARS}
                    className="text-input"
                    placeholder="例如：2026Q4 工作台密钥"
                    value={credLabelInput}
                    onChange={(e) => setCredLabelInput(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="cred-days" className="field-label">
                    有效天数（选填，整数 1–365）
                  </label>
                  <input
                    id="cred-days"
                    data-testid="cred-days-input"
                    type="number"
                    min={1}
                    max={365}
                    className="text-input"
                    value={credDaysInput}
                    onChange={(e) => setCredDaysInput(e.target.value)}
                  />
                  {isCredDaysInvalid && (
                    <p className="field-error" role="alert">
                      有效天数须为 1–365 之间的整数。
                    </p>
                  )}
                </div>
              </div>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  data-testid="cred-revoke-previous-checkbox"
                  checked={revokePrevChecked}
                  onChange={(e) => setRevokePrevChecked(e.target.checked)}
                />
                <span>签发同时立即吊销当前旧凭证（revoke_previous）</span>
              </label>

              <button
                type="submit"
                className="btn btn--primary"
                data-testid="rotate-credential-submit"
                disabled={isMutatingCredential || isCredDaysInvalid}
              >
                {isMutatingCredential ? '处理中…' : '签发新凭证'}
              </button>
            </form>

            <hr className="ix-divider" />

            <div className="ix-form-stack">
              <h2>按凭证 ID 吊销自有凭证</h2>
              <div className="ix-inline-issue-form">
                <input
                  type="text"
                  data-testid="revoke-cred-id-input"
                  className="text-input"
                  placeholder="输入自有凭证 ID（如 cred_...）"
                  value={revokeCredIdInput}
                  onChange={(e) => setRevokeCredIdInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn--danger-subtle"
                  data-testid="revoke-cred-submit"
                  disabled={isMutatingCredential || revokeCredIdInput.trim().length === 0}
                  onClick={() => void handleRevokeCredentialById(revokeCredIdInput)}
                >
                  吊销凭证
                </button>
              </div>

              {issuedCredentials.length > 0 && (
                <ul className="ix-card-list" data-testid="session-issued-credentials-list">
                  {issuedCredentials.map((cred) => (
                    <li key={cred.id} className="ix-item-card" data-testid="issued-credential-row">
                      <div className="ix-item-head">
                        <code>{cred.id}</code>
                        <span className="meta-badge" data-testid={`cred-status-${cred.id}`}>
                          {cred.status}
                        </span>
                      </div>
                      <div className="ix-item-meta">
                        <span>前缀：{cred.key_prefix}…</span>
                        <span>备注：{cred.label}</span>
                        {cred.expires_at && (
                          <span>到期：{new Date(cred.expires_at).toLocaleString('zh-CN')}</span>
                        )}
                      </div>
                      {cred.status === 'active' && (
                        <div className="ix-item-actions">
                          <button
                            type="button"
                            className="btn btn--danger-subtle btn--sm"
                            data-testid={`revoke-cred-btn-${cred.id}`}
                            disabled={isMutatingCredential}
                            onClick={() => void handleRevokeCredentialById(cred.id)}
                          >
                            吊销此凭证
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        )}
      </main>

      {oneTimeLink && (
        <OneTimeLinkModal
          respondentUrl={oneTimeLink.respondentUrl}
          expiresAt={oneTimeLink.expiresAt}
          onDismiss={() => setOneTimeLink(null)}
        />
      )}
    </div>
  );
}
