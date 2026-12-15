"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isConversationChangedEvent, isConversationReadPositionChangedEvent, isMessageCreatedEvent } from "../../../shared/realtime/messaging-events";
import { useRealtimeEvent } from "../use-realtime-event";
import { useRealtimeStatus } from "../use-realtime-status";
import { createMessagingRealtimeController } from "../../lib/messaging/client/messaging-realtime-controller";
import { unavailableError } from "../../lib/messaging/client/errors";
import type { useConversations } from "./use-conversations";
import type { useConversation } from "./use-conversation";

type Props = { selectedId: string | null; inbox: ReturnType<typeof useConversations>; history: ReturnType<typeof useConversation>; onLostAccess?(id: string): void };
function useOwnedCoordinator(conversation: Parameters<typeof createMessagingRealtimeController>[0]["conversation"], workspace: Parameters<typeof createMessagingRealtimeController>[0]["workspace"], selectedId: () => string | null) {
  return useState(() => createMessagingRealtimeController({ conversation, workspace, selectedId }))[0];
}

export function useMessagingRealtime(props: Props) {
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; }, [props]);
  const conversation = useCallback(async (id: string, work: { sequence?: string; history: boolean }, signal: AbortSignal) => {
    const owner = latest.current;
    try {
      const result = await owner.inbox.reconcileConversation(id, signal);
      if (signal.aborted || !result || latest.current.inbox.key !== owner.inbox.key) return false;
      if (latest.current.selectedId === id) {
        latest.current.history.applyConversation(result.conversation, result.latestSequence);
        if (work.history) return await latest.current.history.reconcile(result.latestSequence, signal);
      }
      return false;
    } catch (error) {
      if (!signal.aborted && unavailableError(error)) latest.current.onLostAccess?.(id);
      throw error;
    }
  }, []);
  const workspace = useCallback(async (signal: AbortSignal) => {
    const owner = latest.current;
    owner.inbox.refresh();
    if (owner.selectedId && await conversation(owner.selectedId, { history: true }, signal)) return owner.selectedId;
  }, [conversation]);
  const selected = useCallback(() => latest.current.selectedId, []);
  const controller = useOwnedCoordinator(conversation, workspace, selected);
  useLayoutEffect(() => { controller.start(); return () => controller.stop(); }, [controller, props.inbox.key]);
  useRealtimeEvent("message:created", (payload) => { if (isMessageCreatedEvent(payload)) controller.invalidateConversation(payload.conversationId, payload.sequence, true); });
  useRealtimeEvent("conversation:read-position-changed", (payload) => { if (isConversationReadPositionChangedEvent(payload)) controller.invalidateConversation(payload.conversationId, undefined, false); });
  useRealtimeEvent("conversation:changed", (payload) => { if (isConversationChangedEvent(payload)) { if (payload.conversationId === null) controller.reconcile(); else controller.invalidateConversation(payload.conversationId, undefined, false); } });
  const realtime = useRealtimeStatus();
  const wasConnected = useRef(false);
  useEffect(() => { if (realtime.isConnected || wasConnected.current) controller.reconcile(); wasConnected.current = realtime.isConnected; }, [controller, realtime.isConnected, realtime.connectedAt]);
  return useMemo(() => ({ invalidateConversation: (id: string) => controller.invalidateConversation(id), reconcile: () => controller.reconcile() }), [controller]);
}
