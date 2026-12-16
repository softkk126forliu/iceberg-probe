import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RespondentApiClient,
  RespondentApiError,
  GENERIC_SERVER_ERROR_MESSAGE,
} from './api/client.js';
import {
  NON_MEDICAL_DISCLAIMER,
  type ApprovalPreviewInput,
  type ApprovalStatus,
  type ApprovalSubmitInput,
  type ApprovedBriefPayload,
  type ClosureReason,
  type PIIFinding,
  type RedeemShortLinkResponse,
  type RespondentApprovalPreviewResponse,
  type RespondentApprovalStateResponse,
  type RespondentDeliverablesView,
  type RespondentHotline,
  type RespondentProbeView,
  type SessionPhase,
} from './api/types.js';
import { ApprovalShareView } from './components/ApprovalShareView.js';
import { CrisisHaltView } from './components/CrisisHaltView.js';
import { DialogueView, type DialogueMessage } from './components/DialogueView.js';
import { IcebergCapsuleBar } from './components/IcebergCapsuleBar.js';
import { LandingView } from './components/LandingView.js';
import { NodeDrawer } from './components/NodeDrawer.js';
import { SelfInsightCard } from './components/SelfInsightCard.js';
import { SettingsSheet } from './components/SettingsSheet.js';
import {
  computeEffectiveNodes,
  countLockedNodes,
  type StagedNodeEdit,
} from './state/sessionStore.js';
import {
  clearVolatileBrowserStorage,
  extractShortLinkTokenFromLocation,
  scrubTokenFromBrowserUrl,
} from './state/urlToken.js';

type ActiveStageTab = 'dialogue' | 'insight' | 'approval';

/**
 * Deduplicate initial one-time short-link redemption across React 19 StrictMode double-effects,
 * and promptly release the entry so no token reference stays in memory.
 */
const initialRedeemDedupe = new Map<string, Promise<RedeemShortLinkResponse>>();

function redeemOnce(
  client: RespondentApiClient,
  token: string,
  signal?: AbortSignal,
): Promise<RedeemShortLinkResponse> {
  const existing = initialRedeemDedupe.get(token);
  if (existing) return existing;
  const req = client.redeemShortLink(token, signal).finally(() => {
    setTimeout(() => {
      initialRedeemDedupe.delete(token);
    }, 500);
  });
  initialRedeemDedupe.set(token, req);
  return req;
}

export function App() {
  const apiClient = useMemo(
    () =>
      new RespondentApiClient({
        apiBase: import.meta.env.VITE_API_BASE as string | undefined,
      }),
    [],
  );

  // `sessionToken` (`ics_...`) lives strictly in memory ref/state — NEVER in Web Storage or URL (§5.1).
  const sessionTokenRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);

  // PR #9 Review Defect #2: Monotonic session generation + AbortController to prevent stale
  // in-flight async responses from mutating a cleared or newly redeemed session.
  const generationRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const [sessionGeneration, setSessionGeneration] = useState(0);

  const rotateSessionGeneration = useCallback((): {
    generation: number;
    signal: AbortSignal;
  } => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const nextGen = generationRef.current + 1;
    generationRef.current = nextGen;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setSessionGeneration(nextGen);
    return { generation: nextGen, signal: controller.signal };
  }, []);

  // Abort any in-flight request when root App unmounts.
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const [hasActiveSession, setHasActiveSession] = useState(false);
  const [isRedeeming, setIsRedeeming] = useState(false);
  const [isStartingSolo, setIsStartingSolo] = useState(false);
  const [soloAccessCodeRequired, setSoloAccessCodeRequired] = useState(false);
  const [soloError, setSoloError] = useState<string | null>(null);
  const [landingError, setLandingError] = useState<string | null>(null);

  const [probe, setProbe] = useState<RespondentProbeView | null>(null);
  const [phase, setPhase] = useState<SessionPhase>('exploring');
  const [approvalStatus, setApprovalStatus] = useState<ApprovalStatus>('unapproved');
  const [sessionExpiresAt, setSessionExpiresAt] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);

  const [turnNumber, setTurnNumber] = useState(0);
  const [maxTurns, setMaxTurns] = useState(8);
  const [derivedDepth, setDerivedDepth] = useState(1);
  const [messages, setMessages] = useState<DialogueMessage[]>([]);
  const [candidateChips, setCandidateChips] = useState<string[]>([]);
  const [closureReason, setClosureReason] = useState<ClosureReason | null>(null);
  const [closingMessage, setClosingMessage] = useState<string | null>(null);
  const [deliverables, setDeliverables] = useState<RespondentDeliverablesView | null>(null);

  const [approvalState, setApprovalState] = useState<RespondentApprovalStateResponse | null>(null);
  const [isLoadingApproval, setIsLoadingApproval] = useState(false);
  const [stagedNodeEdits, setStagedNodeEdits] = useState<Record<string, StagedNodeEdit>>({});

  const [activeTab, setActiveTab] = useState<ActiveStageTab>('dialogue');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [isSendingTurn, setIsSendingTurn] = useState(false);
  const [isEscaping, setIsEscaping] = useState(false);
  const [isWithdrawingTop, setIsWithdrawingTop] = useState(false);
  const [turnError, setTurnError] = useState<string | null>(null);

  const [crisisState, setCrisisState] = useState<{
    hotlines: RespondentHotline[];
    disclaimer: string;
  } | null>(null);

  const wipeSessionAndReturnToLanding = useCallback(
    (errorMsg: string | null = null) => {
      rotateSessionGeneration();
      sessionTokenRef.current = null;
      sessionIdRef.current = null;
      clearVolatileBrowserStorage();
      scrubTokenFromBrowserUrl();

      setIsRedeeming(false);
      setIsStartingSolo(false);
      setIsSendingTurn(false);
      setIsEscaping(false);
      setIsWithdrawingTop(false);
      setIsLoadingApproval(false);
      setHasActiveSession(false);
      setProbe(null);
      setPhase('exploring');
      setApprovalStatus('unapproved');
      setSessionExpiresAt(null);
      setSessionExpired(false);
      setTurnNumber(0);
      setDerivedDepth(1);
      setMessages([]);
      setCandidateChips([]);
      setClosureReason(null);
      setClosingMessage(null);
      setDeliverables(null);
      setApprovalState(null);
      setStagedNodeEdits({});
      setDrawerOpen(false);
      setSettingsOpen(false);
      setTurnError(null);
      setCrisisState(null);
      setActiveTab('dialogue');
      setSoloError(null);
      setLandingError(errorMsg);
    },
    [rotateSessionGeneration],
  );

  const enterCrisisHalt = useCallback(
    (payload: { hotlines: RespondentHotline[]; disclaimer: string }) => {
      // R8 (§5.4) + Defect #2: Abort in-flight requests and purge all local session data in memory.
      rotateSessionGeneration();
      sessionTokenRef.current = null;
      sessionIdRef.current = null;
      clearVolatileBrowserStorage();
      setIsSendingTurn(false);
      setIsEscaping(false);
      setIsWithdrawingTop(false);
      setIsLoadingApproval(false);
      setMessages([]);
      setCandidateChips([]);
      setDeliverables(null);
      setApprovalState(null);
      setStagedNodeEdits({});
      setDrawerOpen(false);
      setSettingsOpen(false);
      setPhase('crisis_halted');
      setApprovalStatus('withheld_crisis');
      setCrisisState({
        hotlines: payload.hotlines,
        disclaimer: payload.disclaimer || NON_MEDICAL_DISCLAIMER,
      });
    },
    [rotateSessionGeneration],
  );

  const refreshApprovalState = useCallback(
    async (boundGeneration?: number) => {
      const capturedGeneration = boundGeneration ?? generationRef.current;
      const signal = abortControllerRef.current?.signal;
      const sid = sessionIdRef.current;
      const token = sessionTokenRef.current;
      if (!sid || !token || generationRef.current !== capturedGeneration) return;

      setIsLoadingApproval(true);
      try {
        const state = await apiClient.getApprovalState(sid, token, signal);
        if (generationRef.current !== capturedGeneration) return;
        setApprovalState(state);
        setApprovalStatus(state.approval_status);
        setPhase(state.phase);
      } catch (err) {
        if (generationRef.current !== capturedGeneration) return;
        if (err instanceof RespondentApiError) {
          if (err.kind === 'aborted') return;
          if (err.sessionInvalidated) {
            wipeSessionAndReturnToLanding(err.message);
            return;
          }
          if (err.kind === 'crisis_halted' && err.crisisPayload) {
            enterCrisisHalt(err.crisisPayload);
            return;
          }
          if (err.kind === 'session_expired') {
            setSessionExpired(true);
          }
        }
      } finally {
        if (generationRef.current === capturedGeneration) {
          setIsLoadingApproval(false);
        }
      }
    },
    [apiClient, enterCrisisHalt, wipeSessionAndReturnToLanding],
  );

  const hydrateActivatedSession = useCallback(
    async (activated: RedeemShortLinkResponse, capturedGeneration: number) => {
      sessionIdRef.current = activated.session_id;
      sessionTokenRef.current = activated.session_token;

      const openingGreeting =
        activated.probe.opening_prompt?.trim() ||
        (activated.probe.flow_mode === 'solo'
          ? `你好，我们围绕「${activated.probe.topic}」聊几轮。不用组织完美语言，直接说说你眼下最卡住或最在意的地方就行。`
          : `你好，本次会前梳理围绕「${activated.probe.topic}」展开。不用准备标准答案，直接说说你眼下最在意的一点即可。`);

      setProbe(activated.probe);
      setPhase(activated.phase);
      setApprovalStatus(activated.approval_status);
      setSessionExpiresAt(activated.session_expires_at);
      setSessionExpired(false);
      setTurnNumber(0);
      setMaxTurns(activated.probe.max_turns);
      setDerivedDepth(1);
      setMessages([
        {
          id: 'opening-0',
          role: 'assistant',
          text: openingGreeting,
        },
      ]);
      setCandidateChips([]);
      setClosureReason(null);
      setClosingMessage(null);
      setDeliverables(null);
      setApprovalState(null);
      setStagedNodeEdits({});
      setTurnError(null);
      setCrisisState(null);
      setSoloError(null);
      setLandingError(null);
      setActiveTab('dialogue');
      setHasActiveSession(true);

      await refreshApprovalState(capturedGeneration);
    },
    [refreshApprovalState],
  );

  const performRedeem = useCallback(
    async (token: string, useInitialDedupe = false) => {
      const { generation: capturedGeneration, signal } = rotateSessionGeneration();
      sessionTokenRef.current = null;
      sessionIdRef.current = null;

      setIsRedeeming(true);
      setLandingError(null);
      setSoloError(null);
      // Scrub URL immediately BEFORE awaiting network so the short-link token never lingers (§5.1).
      scrubTokenFromBrowserUrl();

      try {
        const redeemed = useInitialDedupe
          ? await redeemOnce(apiClient, token)
          : await apiClient.redeemShortLink(token, signal);

        if (generationRef.current !== capturedGeneration) return;
        await hydrateActivatedSession(redeemed, capturedGeneration);
      } catch (err) {
        if (generationRef.current !== capturedGeneration) return;
        if (err instanceof RespondentApiError && err.kind === 'aborted') return;
        const msg =
          err instanceof RespondentApiError ? err.message : GENERIC_SERVER_ERROR_MESSAGE;
        wipeSessionAndReturnToLanding(msg);
      } finally {
        if (generationRef.current === capturedGeneration) {
          setIsRedeeming(false);
        }
      }
    },
    [apiClient, hydrateActivatedSession, rotateSessionGeneration, wipeSessionAndReturnToLanding],
  );

  const performSoloStart = useCallback(
    async (topic: string, accessCode?: string) => {
      const { generation: capturedGeneration, signal } = rotateSessionGeneration();
      sessionTokenRef.current = null;
      sessionIdRef.current = null;

      setIsStartingSolo(true);
      setSoloError(null);
      setLandingError(null);

      try {
        const created = await apiClient.createSoloSession(
          { topic, access_code: accessCode },
          signal,
        );
        if (generationRef.current !== capturedGeneration) return;
        await hydrateActivatedSession(created, capturedGeneration);
      } catch (err) {
        if (generationRef.current !== capturedGeneration) return;
        if (err instanceof RespondentApiError && err.kind === 'aborted') return;
        if (err instanceof RespondentApiError && err.kind === 'solo_access_code_invalid') {
          setSoloAccessCodeRequired(true);
          setSoloError(err.message);
          return;
        }
        const msg =
          err instanceof RespondentApiError ? err.message : GENERIC_SERVER_ERROR_MESSAGE;
        setSoloError(msg);
      } finally {
        if (generationRef.current === capturedGeneration) {
          setIsStartingSolo(false);
        }
      }
    },
    [apiClient, hydrateActivatedSession, rotateSessionGeneration],
  );

  // Auto-redeem if opened via `/s/:token` or `/?t=:token`.
  useEffect(() => {
    const token = extractShortLinkTokenFromLocation(
      window.location.pathname,
      window.location.search,
    );
    scrubTokenFromBrowserUrl();
    if (token) {
      void performRedeem(token, true);
    }
  }, [performRedeem]);

  // Query Solo capability config while on landing screen (determines whether to show access code input).
  useEffect(() => {
    if (hasActiveSession) return;
    const controller = new AbortController();
    void apiClient
      .getSoloConfig(controller.signal)
      .then((cfg) => {
        if (!controller.signal.aborted) {
          setSoloAccessCodeRequired(Boolean(cfg.access_code_required));
        }
      })
      .catch(() => {
        // Non-fatal: landing remains usable and 403 solo_access_code_invalid auto-reveals the input if needed.
      });
    return () => controller.abort();
  }, [apiClient, hasActiveSession]);

  const handleSendTurn = async (text: string) => {
    const capturedGeneration = generationRef.current;
    const signal = abortControllerRef.current?.signal;
    const sid = sessionIdRef.current;
    const token = sessionTokenRef.current;
    if (!sid || !token || isSendingTurn || sessionExpired) return;

    setTurnError(null);
    setIsSendingTurn(true);
    const optimisticUserMsgId = `user-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      {
        id: optimisticUserMsgId,
        role: 'user',
        text,
      },
    ]);

    try {
      const res = await apiClient.submitTurn(sid, token, text, signal);
      if (generationRef.current !== capturedGeneration) return;

      if (res.crisis_halted || res.phase === 'crisis_halted') {
        enterCrisisHalt({
          hotlines: res.hotlines,
          disclaimer: res.disclaimer,
        });
        return;
      }

      setTurnNumber(res.turn_number);
      setMaxTurns(res.max_turns);
      setPhase(res.phase);
      setDerivedDepth(res.derived_depth);
      setCandidateChips(res.candidate_chips);

      if (res.reply_text) {
        setMessages((prev) => [
          ...prev,
          {
            id: `assistant-${res.turn_number}`,
            role: 'assistant',
            text: res.reply_text,
            serviceDegraded: res.service_degraded,
            turnNumber: res.turn_number,
          },
        ]);
      }

      if (res.closure_reason) {
        setClosureReason(res.closure_reason);
      }
      if (res.closing_message) {
        setClosingMessage(res.closing_message);
      }
      if (res.deliverables) {
        setDeliverables(res.deliverables);
      }

      await refreshApprovalState(capturedGeneration);
      if (generationRef.current !== capturedGeneration) return;

      if (res.converged || res.phase === 'completed') {
        setDrawerOpen(false);
        setActiveTab('insight');
      }
    } catch (err) {
      if (generationRef.current !== capturedGeneration) return;
      if (err instanceof RespondentApiError) {
        if (err.kind === 'aborted') return;
        if (err.sessionInvalidated) {
          wipeSessionAndReturnToLanding(err.message);
          return;
        }
        if (err.kind === 'crisis_halted' && err.crisisPayload) {
          enterCrisisHalt(err.crisisPayload);
          return;
        }
        if (err.kind === 'session_completed' && err.completedPayload) {
          setPhase('completed');
          if (err.completedPayload.deliverables) {
            setDeliverables(err.completedPayload.deliverables);
          }
          await refreshApprovalState(capturedGeneration);
          if (generationRef.current !== capturedGeneration) return;
          setActiveTab('insight');
          return;
        }
        if (err.kind === 'session_expired') {
          setSessionExpired(true);
          setClosureReason('session_expired');
          setCandidateChips([]);
          setDrawerOpen(false);
          if (err.expiredPayload?.deliverables) {
            setDeliverables(err.expiredPayload.deliverables);
          }
          setTurnError(err.message);
          return;
        }
        setTurnError(err.message);
      } else {
        setTurnError(GENERIC_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === capturedGeneration) {
        setIsSendingTurn(false);
      }
    }
  };

  const handleEscape = async () => {
    const capturedGeneration = generationRef.current;
    const signal = abortControllerRef.current?.signal;
    const sid = sessionIdRef.current;
    const token = sessionTokenRef.current;
    if (!sid || !token || isEscaping || sessionExpired) return;

    setTurnError(null);
    setIsEscaping(true);
    try {
      const res = await apiClient.escapeToBrief(sid, token, signal);
      if (generationRef.current !== capturedGeneration) return;

      setPhase(res.phase);
      setClosureReason(res.closure_reason);
      setClosingMessage(res.closing_message);
      setDeliverables(res.deliverables);
      setCandidateChips([]);
      setDrawerOpen(false);
      await refreshApprovalState(capturedGeneration);
      if (generationRef.current !== capturedGeneration) return;
      setActiveTab('insight');
    } catch (err) {
      if (generationRef.current !== capturedGeneration) return;
      if (err instanceof RespondentApiError) {
        if (err.kind === 'aborted') return;
        if (err.sessionInvalidated) {
          wipeSessionAndReturnToLanding(err.message);
          return;
        }
        if (err.kind === 'crisis_halted' && err.crisisPayload) {
          enterCrisisHalt(err.crisisPayload);
          return;
        }
        if (err.kind === 'session_completed' && err.completedPayload) {
          setPhase('completed');
          if (err.completedPayload.deliverables) {
            setDeliverables(err.completedPayload.deliverables);
          }
          await refreshApprovalState(capturedGeneration);
          if (generationRef.current !== capturedGeneration) return;
          setActiveTab('insight');
          return;
        }
        // PR #9 Review Defect #5: Handle 410 `session_expired` identically to turn/approval flows!
        if (err.kind === 'session_expired') {
          setSessionExpired(true);
          setClosureReason('session_expired');
          setCandidateChips([]);
          setDrawerOpen(false);
          if (err.expiredPayload?.deliverables) {
            setDeliverables(err.expiredPayload.deliverables);
          }
          setTurnError(err.message);
          return;
        }
        setTurnError(err.message);
      } else {
        setTurnError(GENERIC_SERVER_ERROR_MESSAGE);
      }
    } finally {
      if (generationRef.current === capturedGeneration) {
        setIsEscaping(false);
      }
    }
  };

  const handleEditNodeLabel = useCallback((nodeKey: string, nextLabel: string) => {
    setStagedNodeEdits((prev) => ({
      ...prev,
      [nodeKey]: {
        ...prev[nodeKey],
        editedLabel: nextLabel,
      },
    }));
  }, []);

  const handleToggleDeleteNode = useCallback((nodeKey: string, deleted: boolean) => {
    setStagedNodeEdits((prev) => ({
      ...prev,
      [nodeKey]: {
        ...prev[nodeKey],
        deleted,
      },
    }));
  }, []);

  const handleRequestPreview = useCallback(
    async (
      input: ApprovalPreviewInput,
    ): Promise<
      | { ok: true; response: RespondentApprovalPreviewResponse }
      | { ok: false; message: string | null }
    > => {
      const capturedGeneration = generationRef.current;
      const signal = abortControllerRef.current?.signal;
      const sid = sessionIdRef.current;
      const token = sessionTokenRef.current;
      if (!sid || !token) {
        return { ok: false, message: GENERIC_SERVER_ERROR_MESSAGE };
      }

      try {
        const response = await apiClient.previewApproval(sid, token, input, signal);
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, message: null };
        }
        return { ok: true, response };
      } catch (err) {
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, message: null };
        }
        if (err instanceof RespondentApiError) {
          if (err.kind === 'aborted') {
            return { ok: false, message: null };
          }
          if (err.sessionInvalidated) {
            wipeSessionAndReturnToLanding(err.message);
            return { ok: false, message: null };
          }
          if (err.kind === 'crisis_halted' && err.crisisPayload) {
            enterCrisisHalt(err.crisisPayload);
            return { ok: false, message: null };
          }
          if (err.kind === 'session_expired') {
            setSessionExpired(true);
          }
          return { ok: false, message: err.message };
        }
        return { ok: false, message: GENERIC_SERVER_ERROR_MESSAGE };
      }
    },
    [apiClient, enterCrisisHalt, wipeSessionAndReturnToLanding],
  );

  const handleSubmitApproval = useCallback(
    async (
      input: ApprovalSubmitInput,
    ): Promise<
      | { ok: true; brief: ApprovedBriefPayload }
      | {
          ok: false;
          kind:
            | 'aborted'
            | 'approval_conflict'
            | 'pii_review_required'
            | 'workplace_double_confirm_required'
            | 'guardrail_rejected'
            | 'other';
          message: string;
          piiStateVersion?: number;
          piiFindings?: PIIFinding[];
          piiPreview?: ApprovedBriefPayload;
          guardrailViolations?: Array<{ code: string; message: string }>;
        }
    > => {
      const capturedGeneration = generationRef.current;
      const signal = abortControllerRef.current?.signal;
      const sid = sessionIdRef.current;
      const token = sessionTokenRef.current;
      if (!sid || !token) {
        return { ok: false, kind: 'other', message: GENERIC_SERVER_ERROR_MESSAGE };
      }

      try {
        const res = await apiClient.submitApproval(sid, token, input, signal);
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, kind: 'aborted', message: '' };
        }

        setApprovalStatus(res.approval_status);
        setStagedNodeEdits((prev) => {
          const next: Record<string, StagedNodeEdit> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (v.deleted) {
              next[k] = {
                deleted: v.deleted,
              };
            }
          }
          return next;
        });
        await refreshApprovalState(capturedGeneration);
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, kind: 'aborted', message: '' };
        }
        return { ok: true, brief: res.approved_brief };
      } catch (err) {
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, kind: 'aborted', message: '' };
        }
        if (err instanceof RespondentApiError) {
          if (err.kind === 'aborted') {
            return { ok: false, kind: 'aborted', message: '' };
          }
          if (err.sessionInvalidated) {
            wipeSessionAndReturnToLanding(err.message);
            return { ok: false, kind: 'other', message: err.message };
          }
          if (err.kind === 'crisis_halted' && err.crisisPayload) {
            enterCrisisHalt(err.crisisPayload);
            return { ok: false, kind: 'other', message: err.message };
          }
          if (err.kind === 'session_expired') {
            setSessionExpired(true);
            return { ok: false, kind: 'other', message: err.message };
          }
          if (err.kind === 'approval_conflict') {
            return { ok: false, kind: 'approval_conflict', message: err.message };
          }
          if (err.kind === 'pii_review_required' && err.piiReviewPayload) {
            setApprovalStatus('pending_pii_review');
            return {
              ok: false,
              kind: 'pii_review_required',
              message: err.message,
              piiStateVersion: err.piiReviewPayload.state_version,
              piiFindings: err.piiReviewPayload.pii_findings,
              piiPreview: err.piiReviewPayload.preview,
            };
          }
          if (err.kind === 'workplace_double_confirm_required') {
            return {
              ok: false,
              kind: 'workplace_double_confirm_required',
              message: err.message,
            };
          }
          if (err.kind === 'guardrail_rejected') {
            setApprovalStatus('pending_pii_review');
            return {
              ok: false,
              kind: 'guardrail_rejected',
              message: err.message,
              guardrailViolations: err.guardrailPayload?.violations ?? [],
            };
          }
          return { ok: false, kind: 'other', message: err.message };
        }
        return { ok: false, kind: 'other', message: GENERIC_SERVER_ERROR_MESSAGE };
      }
    },
    [apiClient, enterCrisisHalt, refreshApprovalState, wipeSessionAndReturnToLanding],
  );

  const handleWithdrawApproval = useCallback(
    async (): Promise<{ ok: true } | { ok: false; message: string | null }> => {
      const capturedGeneration = generationRef.current;
      const signal = abortControllerRef.current?.signal;
      const sid = sessionIdRef.current;
      const token = sessionTokenRef.current;
      if (!sid || !token) {
        return { ok: false, message: GENERIC_SERVER_ERROR_MESSAGE };
      }

      setIsWithdrawingTop(true);
      try {
        const res = await apiClient.withdrawApproval(sid, token, signal);
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, message: null };
        }
        setApprovalStatus(res.approval_status);
        await refreshApprovalState(capturedGeneration);
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, message: null };
        }
        return { ok: true };
      } catch (err) {
        if (generationRef.current !== capturedGeneration) {
          return { ok: false, message: null };
        }
        if (err instanceof RespondentApiError) {
          if (err.kind === 'aborted') {
            return { ok: false, message: null };
          }
          if (err.sessionInvalidated) {
            wipeSessionAndReturnToLanding(err.message);
            return { ok: false, message: null };
          }
          if (err.kind === 'crisis_halted' && err.crisisPayload) {
            enterCrisisHalt(err.crisisPayload);
            return { ok: false, message: null };
          }
          if (err.kind === 'session_expired') {
            setSessionExpired(true);
          }
          return { ok: false, message: err.message };
        }
        return { ok: false, message: GENERIC_SERVER_ERROR_MESSAGE };
      } finally {
        if (generationRef.current === capturedGeneration) {
          setIsWithdrawingTop(false);
        }
      }
    },
    [apiClient, enterCrisisHalt, refreshApprovalState, wipeSessionAndReturnToLanding],
  );

  const effectiveNodes = useMemo(
    () => computeEffectiveNodes(approvalState?.nodes ?? [], stagedNodeEdits),
    [approvalState?.nodes, stagedNodeEdits],
  );

  const lockedNodeCount = useMemo(() => countLockedNodes(effectiveNodes), [effectiveNodes]);
  const activeNodeCount = useMemo(
    () => effectiveNodes.filter((n) => !n.is_deleted).length,
    [effectiveNodes],
  );

  // R8 Crisis Halt View: hard-blocks all insight/brief/approval UI (§5.4).
  if (crisisState || phase === 'crisis_halted') {
    return (
      <CrisisHaltView
        hotlines={crisisState?.hotlines ?? []}
        disclaimer={crisisState?.disclaimer ?? NON_MEDICAL_DISCLAIMER}
        onExit={() => wipeSessionAndReturnToLanding(null)}
      />
    );
  }

  if (!hasActiveSession || !probe) {
    return (
      <LandingView
        isRedeeming={isRedeeming}
        isStartingSolo={isStartingSolo}
        soloAccessCodeRequired={soloAccessCodeRequired}
        soloErrorMessage={soloError}
        errorMessage={landingError}
        onStartSolo={(topic, accessCode) => void performSoloStart(topic, accessCode)}
        onManualRedeem={(token) => void performRedeem(token, false)}
      />
    );
  }

  const isCompleted = phase === 'completed';
  const isSolo = probe.flow_mode === 'solo';

  return (
    <div
      className="app-viewport"
      data-testid="respondent-session-shell"
      data-session-expired={sessionExpired ? 'true' : 'false'}
      data-flow-mode={probe.flow_mode}
    >
      <IcebergCapsuleBar
        derivedDepth={derivedDepth}
        lockedNodeCount={lockedNodeCount}
        activeNodeCount={activeNodeCount}
        drawerOpen={drawerOpen}
        phase={phase}
        approvalStatus={approvalStatus}
        isSolo={isSolo}
        sessionExpired={sessionExpired}
        isEscaping={isEscaping}
        isWithdrawing={isWithdrawingTop}
        onToggleDrawer={() => setDrawerOpen((prev) => !prev)}
        onEscape={() => void handleEscape()}
        onWithdrawQuick={() => {
          setActiveTab('approval');
          void handleWithdrawApproval();
        }}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <NodeDrawer
        open={drawerOpen}
        nodes={effectiveNodes}
        onEditLabel={handleEditNodeLabel}
        onToggleDelete={handleToggleDeleteNode}
        onClose={() => setDrawerOpen(false)}
      />

      <nav className="stage-tabs" aria-label="梳理阶段切换" data-testid="stage-tabs">
        <button
          type="button"
          className={`stage-tab ${activeTab === 'dialogue' ? 'stage-tab--active' : ''}`}
          data-testid="tab-dialogue"
          onClick={() => setActiveTab('dialogue')}
        >
          1. 对话梳理
        </button>
        <button
          type="button"
          className={`stage-tab ${activeTab === 'insight' ? 'stage-tab--active' : ''}`}
          data-testid="tab-insight"
          onClick={() => setActiveTab('insight')}
        >
          2. 自我洞察卡{deliverables ? ' ●' : ''}
        </button>
        {!isSolo && (
          <button
            type="button"
            className={`stage-tab ${activeTab === 'approval' ? 'stage-tab--active' : ''}`}
            data-testid="tab-approval"
            onClick={() => {
              setActiveTab('approval');
              void refreshApprovalState();
            }}
          >
            3. 核准与分享{approvalStatus === 'approved' ? ' ✓' : ''}
          </button>
        )}
      </nav>

      {closingMessage && activeTab !== 'dialogue' && (
        <div className="closing-summary-banner" role="status" data-testid="global-closing-banner">
          {closingMessage}
        </div>
      )}

      <main className="stage-content">
        {activeTab === 'dialogue' && (
          <DialogueView
            probe={probe}
            messages={messages}
            candidateChips={candidateChips}
            turnNumber={turnNumber}
            maxTurns={maxTurns}
            isSending={isSendingTurn}
            isCompleted={isCompleted}
            sessionExpired={sessionExpired}
            closureReason={closureReason}
            closingMessage={closingMessage}
            complianceNotice={approvalState?.compliance_notice ?? null}
            turnError={turnError}
            onSendTurn={(text) => void handleSendTurn(text)}
            onGoToInsight={() => setActiveTab('insight')}
            onGoToApproval={() => {
              setActiveTab('approval');
              void refreshApprovalState();
            }}
          />
        )}

        {activeTab === 'insight' && (
          <SelfInsightCard
            deliverables={deliverables}
            flowMode={probe.flow_mode}
            messages={messages}
            onGoToApproval={() => {
              setActiveTab('approval');
              void refreshApprovalState();
            }}
            onBackToDialogue={() => setActiveTab('dialogue')}
            onStartNewSolo={() => wipeSessionAndReturnToLanding(null)}
          />
        )}

        {!isSolo && activeTab === 'approval' && (
          <ApprovalShareView
            key={sessionGeneration}
            approvalState={approvalState}
            effectiveNodes={effectiveNodes}
            isLoadingState={isLoadingApproval}
            sessionExpired={sessionExpired}
            onRefreshState={() => refreshApprovalState()}
            onEditNodeLabel={handleEditNodeLabel}
            onToggleDeleteNode={handleToggleDeleteNode}
            onRequestPreview={handleRequestPreview}
            onSubmitApproval={handleSubmitApproval}
            onWithdrawApproval={handleWithdrawApproval}
            onBackToInsight={() => setActiveTab('insight')}
          />
        )}
      </main>

      <SettingsSheet
        open={settingsOpen}
        complianceNotice={approvalState?.compliance_notice ?? null}
        disclaimer={probe.disclaimer || NON_MEDICAL_DISCLAIMER}
        sessionExpiresAt={sessionExpiresAt}
        onClose={() => setSettingsOpen(false)}
        onClearAndExit={() => wipeSessionAndReturnToLanding(null)}
      />
    </div>
  );
}
