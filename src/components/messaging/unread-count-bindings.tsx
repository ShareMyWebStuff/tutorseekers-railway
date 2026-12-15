"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { MessagingUnreadResponse } from "../../../shared/messaging";
import type { MessagingClientIdentity } from "../../lib/messaging/client/api";
import { createMessagingClient } from "../../lib/messaging/client/api";
import { createUnreadCountController, type UnreadCountController } from "../../lib/messaging/client/unread-count-controller";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";

const inactive = createUnreadCountController({ load: async () => { throw new Error("Unauthenticated unread request"); } });
const Context = createContext<UnreadCountController | null>(null);
const key = (identity: MessagingClientIdentity | null) => identity ? JSON.stringify([identity.userId, identity.sessionId]) : "anonymous";
type Props = { identity: MessagingClientIdentity | null; confirmSession(signal: AbortSignal): Promise<MessagingClientIdentity | null>; load?(identity: MessagingClientIdentity, signal: AbortSignal): Promise<MessagingUnreadResponse>; children?: ReactNode };

function useCountController(enabled: boolean, load: NonNullable<Props["load"]>, authenticate: (identity: MessagingClientIdentity, resume: () => void) => void) {
  return useMemo(() => enabled ? createUnreadCountController({ load, onAuthenticationRequired: authenticate }) : inactive, [enabled, load, authenticate]);
}

export function UnreadCountBoundary(props: Props) { return <AuthenticationOwner {...props} />; }

function AuthenticationOwner({ identity, confirmSession, load, children }: Props) {
  const ownerKey = key(identity);
  const [suspendedOwner, setSuspendedOwner] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{ ownerKey: string; identity: MessagingClientIdentity | null; generation: number } | null>(null);
  const suspendedNow = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const request = useRef<AbortController | null>(null);
  const waitingResume = useRef<(() => void) | null>(null);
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
      if (key(fresh) === ownerKey) waitingResume.current?.();
    } catch { /* A failed authentication check must keep private counts cleared. */ }
    finally { clearTimeout(timer); if (request.current === abort) { request.current = null; waitingResume.current = null; } }
  }, [ownerKey]);
  const current = suspendedOwner === ownerKey ? null : confirmed?.ownerKey === ownerKey ? confirmed.identity : identity;
  const userId = current?.userId;
  const sessionId = current?.sessionId;
  const api = useMemo(() => userId && sessionId ? createMessagingClient({ userId, sessionId }) : null, [userId, sessionId]);
  const requestCounts = useCallback((owner: MessagingClientIdentity, signal: AbortSignal) => load ? load(owner, signal) : api!.getUnreadCounts(signal), [api, load]);
  const authenticate = useCallback((_owner: MessagingClientIdentity, resume: () => void) => { void confirm(resume); }, [confirm]);
  const controller = useCountController(!!userId && !!sessionId, requestCounts, authenticate);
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
  return <Context.Provider value={controller}>{current && <CountLifecycle key={key(current)} controller={controller} identity={current} confirmationGeneration={confirmed?.ownerKey === ownerKey ? confirmed.generation : 0} />}{children}</Context.Provider>;
}

function CountLifecycle({ controller, identity, confirmationGeneration }: { controller: UnreadCountController; identity: MessagingClientIdentity; confirmationGeneration: number }) {
  const userId = identity.userId;
  const sessionId = identity.sessionId;
  useLayoutEffect(() => { controller.start(); controller.setIdentity({ userId, sessionId }); return () => controller.stop(); }, [controller, userId, sessionId]);
  useEffect(() => { if (confirmationGeneration > 0) controller.invalidate("manual"); }, [controller, confirmationGeneration]);
  useRealtimeEvent("message:unread-count-changed", (payload) => { if (payload?.version === 1) controller.invalidate("event"); });
  const realtime = useRealtimeStatus();
  useEffect(() => { if (realtime.isConnected) controller.invalidate("connected"); else controller.disconnected(); }, [controller, realtime.isConnected, realtime.connectedAt]);
  useEffect(() => {
    const online = () => controller.invalidate("online");
    const offline = () => controller.offline();
    const visible = () => { if (document.visibilityState === "visible") controller.invalidate("visible"); };
    window.addEventListener("online", online); window.addEventListener("offline", offline); document.addEventListener("visibilitychange", visible);
    return () => { window.removeEventListener("online", online); window.removeEventListener("offline", offline); document.removeEventListener("visibilitychange", visible); };
  }, [controller]);
  return null;
}

export function useUnreadMessageCount() {
  const controller = useContext(Context);
  if (!controller) throw new Error("Unread count hooks must be used inside UnreadMessageCountProvider.");
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const refresh = useCallback(() => controller.invalidate("local-read"), [controller]);
  return { ...state, isLoading: state.status === "loading", isRefreshing: state.status === "refreshing", refresh };
}
