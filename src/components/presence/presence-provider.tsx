"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { authClient } from "../../lib/auth-client";
import { usePresencePublisher, useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { isConversationChangedEvent } from "../../../shared/realtime/messaging-events";
import { createPresenceClientController, type PresenceClientController } from "../../lib/presence/client/controller";

const Context = createContext<PresenceClientController | null>(null);
const noopSubscribe = () => () => undefined;
const unknown = () => null;
const unknownPreference = Object.freeze({ value: null, verified: false });
const preferenceServerSnapshot = () => unknownPreference;

export function PresenceProvider({ children }: { children: ReactNode }) {
  const session = authClient.useSession();
  const publish = usePresencePublisher();
  const realtime = useRealtimeStatus();
  const userId = session.data?.user.id;
  const sessionId = session.data?.session.id;
  const controller = useMemo(() => createPresenceClientController(userId && sessionId ? { userId, sessionId } : null, publish), [publish, userId, sessionId]);
  useLayoutEffect(() => { controller.start(); return () => controller.dispose(); }, [controller]);
  useLayoutEffect(() => { controller.connect(realtime.isConnected); }, [controller, realtime.isConnected]);
  useLayoutEffect(() => {
    const visibility = () => controller.visibility(document.visibilityState === "visible");
    const hide = () => controller.visibility(false);
    visibility(); document.addEventListener("visibilitychange", visibility); window.addEventListener("pageshow", visibility); window.addEventListener("pagehide", hide);
    const stop = subscribeLocalAuthInvalidation((action) => { if (action === "suspend") controller.suspend(); });
    return () => { stop(); document.removeEventListener("visibilitychange", visibility); window.removeEventListener("pageshow", visibility); window.removeEventListener("pagehide", hide); };
  }, [controller]);
  useRealtimeEvent("presence:preference", controller.ownPreference);
  useRealtimeEvent("presence:snapshot", controller.receive);
  useRealtimeEvent("presence:changed", controller.receive);
  useRealtimeEvent("presence:removed", controller.receive);
  useRealtimeEvent("conversation:changed", (value) => { if (isConversationChangedEvent(value)) controller.invalidate(value.conversationId ?? undefined); });
  return <PresenceControllerProvider controller={controller}>{children}</PresenceControllerProvider>;
}

export function PresenceControllerProvider({ controller, children }: { controller: PresenceClientController; children?: ReactNode }) {
  return <Context.Provider value={controller}><PresenceActivity controller={controller} />{children}</Context.Provider>;
}

function PresenceActivity({ controller }: { controller: PresenceClientController }) {
  const sharing = useSyncExternalStore(controller.subscribe, controller.isSharing, () => false);
  useEffect(() => {
    if (!sharing) return;
    const input = (event: Event) => { if (event.isTrusted) controller.input(); };
    const options = { passive: true };
    const events = ["keydown", "pointerdown", "pointermove", "touchstart", "touchmove", "wheel"];
    for (const event of events) document.addEventListener(event, input, options);
    window.addEventListener("focus", input, options);
    return () => { for (const event of events) document.removeEventListener(event, input); window.removeEventListener("focus", input); };
  }, [controller, sharing]);
  return null;
}

export function usePresenceController() { return useContext(Context); }
export function usePresencePreference() {
  const controller = usePresenceController();
  const snapshot = useSyncExternalStore(controller?.subscribe ?? noopSubscribe, controller?.getPreferenceSnapshot ?? preferenceServerSnapshot, preferenceServerSnapshot);
  return { controller, value: snapshot.value, verified: snapshot.verified };
}
export function usePresenceStatus(conversationId: string, participantId: string | null) {
  const controller = usePresenceController();
  const snapshot = useCallback(() => participantId ? controller?.status(conversationId, participantId) ?? null : null, [controller, conversationId, participantId]);
  return useSyncExternalStore(controller?.subscribe ?? noopSubscribe, snapshot, unknown);
}
