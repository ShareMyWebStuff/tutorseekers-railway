"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { MessagingUnreadResponse } from "../../../shared/messaging";
import type { MessagingClientIdentity } from "../../lib/messaging/client/api";
import { createMessagingClient } from "../../lib/messaging/client/api";
import { createUnreadCountController, type UnreadCountController } from "../../lib/messaging/client/unread-count-controller";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";
import { createMessagingRecoveryController, type MessagingRecoveryController, type RecoveryDiagnostic } from "../../lib/messaging/client/messaging-recovery-controller";
import { MessagingRecoveryProvider } from "./recovery-bindings";
import type { MessagingSyncResponse } from "../../../shared/messaging-sync";
import { isConversationChangedEvent } from "../../../shared/realtime/messaging-events";

const inactive = createUnreadCountController({ load: async () => { throw new Error("Unauthenticated unread request"); } });
const Context = createContext<UnreadCountController | null>(null);
const key = (identity: MessagingClientIdentity | null) => identity ? JSON.stringify([identity.userId, identity.sessionId]) : "anonymous";
type Props = { identity: MessagingClientIdentity | null; confirmSession(signal: AbortSignal): Promise<MessagingClientIdentity | null>; load?(identity: MessagingClientIdentity, signal: AbortSignal): Promise<MessagingUnreadResponse>; sync?(identity: MessagingClientIdentity, cursor: string | undefined, signal: AbortSignal): Promise<MessagingSyncResponse>; diagnostic?(event: RecoveryDiagnostic): void; children?: ReactNode };

function useCountController(enabled: boolean, load: NonNullable<Props["load"]>, authenticate: (identity: MessagingClientIdentity, resume: () => void) => void) {
  return useMemo(() => enabled ? createUnreadCountController({ load, onAuthenticationRequired: authenticate }) : inactive, [enabled, load, authenticate]);
}
function useRecoveryController(api: ReturnType<typeof createMessagingClient> | null, identity: MessagingClientIdentity | null, sync: Props["sync"], counts: (initial: boolean, signal: AbortSignal) => Promise<void>, authenticate: (resume: () => void) => void, unavailable: () => void, diagnostic: Props["diagnostic"]) {
  const userId = identity?.userId; const sessionId = identity?.sessionId;
  return useMemo(() => api && userId && sessionId ? createMessagingRecoveryController({ load: (cursor, signal) => sync ? sync({ userId, sessionId }, cursor, signal) : api.sync({ cursor, signal }), counts, onAuthenticationRequired: authenticate, onUnavailable: unavailable, diagnostic }) : null, [api, userId, sessionId, sync, counts, authenticate, unavailable, diagnostic]);
}

export function UnreadCountBoundary(props: Props) { return <AuthenticationOwner {...props} />; }

function AuthenticationOwner({ identity, confirmSession, load, sync, diagnostic, children }: Props) {
  const ownerKey = key(identity);
  const [suspendedOwner, setSuspendedOwner] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{ ownerKey: string; identity: MessagingClientIdentity | null; generation: number } | null>(null);
  const suspendedNow = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const request = useRef<AbortController | null>(null);
  const waitingResume = useRef<(() => void) | null>(null);
  const authenticationHandled = useRef(false);
  const freshConfirmation = useRef<string | null>(null);
  const confirmation = useRef(confirmSession);
  useLayoutEffect(() => { confirmation.current = confirmSession; }, [confirmSession]);
  const confirm = useCallback(async (resume?: () => void) => {
    if (resume) waitingResume.current = resume;
    if (request.current && !request.current.signal.aborted) return;
    const expected = ++generation.current;
    const abort = new AbortController(); request.current = abort;
    const timer = setTimeout(() => abort.abort(), 12_000);
    try {
      const fresh = await confirmation.current(abort.signal);
      if (!mounted.current || abort.signal.aborted || generation.current !== expected) return;
      setConfirmed({ ownerKey, identity: fresh, generation: expected }); suspendedNow.current = false; setSuspendedOwner(null);
      if (key(fresh) === ownerKey) { freshConfirmation.current = ownerKey; waitingResume.current?.(); }
    } catch { /* A failed authentication check must keep private counts cleared. */ }
    finally { clearTimeout(timer); if (request.current === abort) { request.current = null; waitingResume.current = null; } }
  }, [ownerKey]);
  const requireAuthentication = useCallback((resume: () => void) => {
    if (!authenticationHandled.current) { authenticationHandled.current = true; void confirm(resume); }
    else if (request.current && !request.current.signal.aborted) waitingResume.current = resume;
    else if (freshConfirmation.current === ownerKey) resume();
  }, [confirm, ownerKey]);
  const current = suspendedOwner === ownerKey ? null : confirmed?.ownerKey === ownerKey ? confirmed.identity : identity;
  const userId = current?.userId;
  const sessionId = current?.sessionId;
  const api = useMemo(() => userId && sessionId ? createMessagingClient({ userId, sessionId }) : null, [userId, sessionId]);
  const countOwner = useRef<UnreadCountController>(inactive);
  const recoveryCounts = useCallback((initial: boolean, signal: AbortSignal) => countOwner.current.refreshAndWait(signal, initial), []);
  const clearCounts = useCallback(() => countOwner.current.clearUnavailable(), []);
  const authenticateRecovery = useCallback((resume: () => void) => { clearCounts(); requireAuthentication(resume); }, [clearCounts, requireAuthentication]);
  const recovery = useRecoveryController(api, current, sync, recoveryCounts, authenticateRecovery, clearCounts, diagnostic);
  const requestCounts = useCallback(async (owner: MessagingClientIdentity, signal: AbortSignal) => { await recovery?.waitForBoundary(signal); return load ? load(owner, signal) : api!.getUnreadCounts(signal); }, [api, load, recovery]);
  const authenticate = useCallback((_owner: MessagingClientIdentity, resume: () => void) => { requireAuthentication(resume); }, [requireAuthentication]);
  const controller = useCountController(!!userId && !!sessionId, requestCounts, authenticate);
  useLayoutEffect(() => { countOwner.current = controller; authenticationHandled.current = false; freshConfirmation.current = null; }, [controller]);
  useLayoutEffect(() => {
    const ownedGeneration = generation;
    const ownedRequest = request;
    const ownedResume = waitingResume;
    mounted.current = true;
    const unsubscribe = subscribeLocalAuthInvalidation((action) => {
      if (action === "suspend") { generation.current++; request.current?.abort(); waitingResume.current = null; suspendedNow.current = true; flushSync(() => { setConfirmed(null); setSuspendedOwner(ownerKey); }); }
      // RealtimeProvider already owns routine session-atom synchronization.
      // Only an actual suspended owner needs another fresh confirmation here.
      else if (suspendedNow.current) void confirm();
      else controller.invalidate("manual");
    });
    const recover = () => { if (suspendedNow.current) void confirm(); };
    window.addEventListener("focus", recover);
    window.addEventListener("online", recover);
    return () => { mounted.current = false; ownedGeneration.current++; ownedRequest.current?.abort(); ownedResume.current = null; unsubscribe(); window.removeEventListener("focus", recover); window.removeEventListener("online", recover); };
  }, [confirm, controller, ownerKey]);
  return <Context.Provider value={controller}><MessagingRecoveryProvider controller={recovery}>{current && recovery && <CountLifecycle key={key(current)} controller={controller} recovery={recovery} identity={current} confirmationGeneration={confirmed?.ownerKey === ownerKey ? confirmed.generation : 0} />}{children}</MessagingRecoveryProvider></Context.Provider>;
}

function CountLifecycle({ controller, recovery, identity, confirmationGeneration }: { controller: UnreadCountController; recovery: MessagingRecoveryController; identity: MessagingClientIdentity; confirmationGeneration: number }) {
  const userId = identity.userId;
  const sessionId = identity.sessionId;
  useLayoutEffect(() => { controller.start(); controller.setIdentity({ userId, sessionId }); recovery.start(); return () => { recovery.stop(); controller.stop(); }; }, [controller, recovery, userId, sessionId]);
  useEffect(() => { if (confirmationGeneration > 0) { controller.resumeAfterAuthentication(); controller.invalidate("manual"); recovery.resumeAfterAuthentication(); recovery.invalidate(); } }, [controller, recovery, confirmationGeneration]);
  useRealtimeEvent("message:unread-count-changed", (payload) => { if (payload?.version === 1) controller.invalidate("event"); });
  useRealtimeEvent("conversation:changed", (payload) => { if (isConversationChangedEvent(payload) && payload.conversationId === null) recovery.invalidate({ access: true }); });
  const realtime = useRealtimeStatus();
  useEffect(() => { if (realtime.isConnected) controller.invalidate("connected"); else controller.disconnected(); recovery.invalidate({ access: true }); }, [controller, recovery, realtime.isConnected, realtime.connectedAt]);
  useEffect(() => {
    const online = () => { controller.invalidate("online"); recovery.environmentChanged(true); };
    const offline = () => { controller.offline(); recovery.environmentChanged(); };
    const visible = () => { if (document.visibilityState === "visible") controller.invalidate("visible"); recovery.environmentChanged(true); };
    const pageshow = () => recovery.invalidate({ access: true });
    const focus = () => recovery.invalidate({ access: true });
    window.addEventListener("online", online); window.addEventListener("offline", offline); window.addEventListener("pageshow", pageshow); window.addEventListener("focus", focus); document.addEventListener("visibilitychange", visible);
    return () => { window.removeEventListener("online", online); window.removeEventListener("offline", offline); window.removeEventListener("pageshow", pageshow); window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", visible); };
  }, [controller, recovery]);
  return null;
}

export function useUnreadMessageCount() {
  const controller = useContext(Context);
  if (!controller) throw new Error("Unread count hooks must be used inside UnreadMessageCountProvider.");
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const refresh = useCallback(() => controller.invalidate("local-read"), [controller]);
  return { ...state, isLoading: state.status === "loading", isRefreshing: state.status === "refreshing", refresh };
}
