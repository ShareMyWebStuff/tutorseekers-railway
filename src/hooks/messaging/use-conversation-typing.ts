"use client";

import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { isConversationChangedEvent } from "../../../shared/realtime/messaging-events";
import { useRealtimeEvent, useRealtimeStatus, useTypingPublisher } from "../../components/realtime/realtime-bindings";
import { subscribeLocalAuthInvalidation } from "../../components/realtime/auth-invalidation";
import { createConversationTypingState, type TypingParticipant } from "../../lib/messaging/client/typing-state";

export function useConversationTyping({ owner, conversationId, participants, permitted }: { owner: object; conversationId: string | null; participants: readonly TypingParticipant[]; permitted: boolean }) {
  const publish = useTypingPublisher();
  const realtime = useRealtimeStatus();
  const state = useMemo(() => ({
    owner,
    session: createConversationTypingState(conversationId ?? "", (active) => conversationId ? publish(conversationId, active) : false),
  }), [owner, conversationId, publish]);
  const wording = useSyncExternalStore(state.session.subscribe, state.session.getSnapshot, () => "");
  useLayoutEffect(() => {
    state.session.configure({ participants, permitted, connected: realtime.isConnected, visible: document.visibilityState === "visible" });
  }, [state, permitted, realtime.isConnected, participants]);
  useLayoutEffect(() => {
    const update = () => state.session.visibility(document.visibilityState === "visible");
    const hide = () => state.session.visibility(false);
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", update);
    const unsubscribe = subscribeLocalAuthInvalidation((action) => { if (action === "suspend") state.session.suspend(); });
    return () => { document.removeEventListener("visibilitychange", update); window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", update); unsubscribe(); state.session.visibility(false); };
  }, [state]);
  useLayoutEffect(() => () => state.session.dispose(), [state]);
  useRealtimeEvent("conversation:typing-changed", (payload) => state.session.receive(payload));
  useRealtimeEvent("conversation:changed", (payload) => {
    if (isConversationChangedEvent(payload) && (payload.conversationId === null || payload.conversationId === conversationId)) {
      state.session.invalidatePermission();
    }
  });
  return {
    wording: permitted && realtime.isConnected ? wording : "",
    input: state.session.input,
    stop: state.session.stop,
  };
}
