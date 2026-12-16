"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { useConversation } from "./use-conversation";
import type { useConversations } from "./use-conversations";
import type { MessagingClient } from "../../lib/messaging/client/api";
import type { MessagingReceiptWitness } from "../../../shared/messaging-receipts";
import { createReceiptProjections } from "../../lib/messaging/client/receipt-projections";
import { createDeliveryReceipts } from "../../lib/messaging/client/delivery-receipts";
import { useMessagingRecovery } from "../../components/messaging/recovery-bindings";
import { useRealtimeEvent, useRealtimeStatus } from "../../components/realtime/realtime-bindings";
import { isConversationReceiptsChanged } from "../../../shared/realtime/receipt-events";
import { isConversationChangedEvent } from "../../../shared/realtime/messaging-events";
import { subscribeLocalAuthInvalidation } from "../../components/realtime/auth-invalidation";

type Props = { api: MessagingClient; selectedId: string | null; inbox: ReturnType<typeof useConversations>; history: ReturnType<typeof useConversation>; onError(error: unknown): void };
function useOwnedReceipts(options: Parameters<typeof createReceiptProjections>[0], acknowledge: Parameters<typeof createDeliveryReceipts>[0]["acknowledge"], onError: (error: unknown) => void) {
  return useState(() => ({ projection: createReceiptProjections(options), delivery: createDeliveryReceipts({ acknowledge, onError }) }))[0];
}

export function useMessageReceipts(props: Props) {
  const recovery = useMessagingRecovery();
  const realtime = useRealtimeStatus();
  const latest = useRef({ ...props, recovery });
  useLayoutEffect(() => { latest.current = { ...props, recovery }; }, [props, recovery]);
  const current = useCallback(() => {
      const owner = latest.current;
      const window = owner.history.getReceiptWindow();
      return { ids: [...new Set([...(window ? [window.conversationId] : []), ...owner.inbox.getReceiptConversationIds()])].slice(0, 300), ...(window ? { window } : {}) };
  }, []);
  const load = useCallback<Parameters<typeof createReceiptProjections>[0]["load"]>(async (input, signal) => { await latest.current.recovery.waitForBoundary(signal); return latest.current.api.receipts(input, signal); }, []);
  const acknowledge = useCallback<Parameters<typeof createDeliveryReceipts>[0]["acknowledge"]>((id, proofs, signal) => latest.current.api.delivery(id, proofs, signal), []);
  const onError = useCallback((error: unknown) => latest.current.onError(error), []);
  const state = useOwnedReceipts({ current, load, onError }, acknowledge, onError);
  const revision = useSyncExternalStore(state.projection.subscribe, state.projection.getSnapshot, () => 0);
  useLayoutEffect(() => { state.projection.start(); state.delivery.start(); return () => { state.delivery.stop(); state.projection.stop(); }; }, [state, props.api]);
  useLayoutEffect(() => { state.delivery.select(props.selectedId); }, [state, props.api, props.selectedId]);
  const idsKey = props.inbox.items.map((item) => item.id).join("|");
  const windowKey = JSON.stringify([props.history.id, props.history.messages[0]?.sequence, props.history.messages.at(-1)?.sequence, props.history.loading]);
  useLayoutEffect(() => { state.projection.update(); }, [state, props.api, idsKey, windowKey]);
  useLayoutEffect(() => {
    const unsubscribe = subscribeLocalAuthInvalidation((action) => { if (action === "suspend") { state.delivery.stop(); state.projection.stop(); } });
    return unsubscribe;
  }, [state]);
  useLayoutEffect(() => { state.projection.invalidate(undefined, true); }, [state, realtime.isConnected, realtime.connectedAt]);
  useRealtimeEvent("conversation:receipts-changed", (value) => { if (isConversationReceiptsChanged(value)) state.projection.invalidate(value.conversationId ? [value.conversationId] : undefined, value.reset); });
  useRealtimeEvent("conversation:changed", (value) => {
    if (!isConversationChangedEvent(value)) return;
    state.projection.invalidate(value.conversationId ? [value.conversationId] : undefined, true);
    if (value.conversationId === null || value.conversationId === latest.current.selectedId) state.delivery.invalidate();
  });
  const reconcile = useCallback((ids?: readonly string[], signal?: AbortSignal) => state.projection.reconcile(ids, signal), [state]);
  const applied = useCallback((proofs: readonly MessagingReceiptWitness[]) => state.delivery.applied(proofs), [state]);
  const get = useCallback((id: string) => state.projection.get(id), [state]);
  const invalidate = useCallback((ids?: readonly string[], reset = true) => state.projection.invalidate(ids, reset), [state]);
  return useMemo(() => ({ revision, reconcile, applied, get, invalidate }), [revision, reconcile, applied, get, invalidate]);
}

export function useAppliedMessageReceipts(receipts: ReturnType<typeof useMessageReceipts>, history: ReturnType<typeof useConversation>, selectedId: string | null, blocked: boolean) {
  const applied = receipts.applied;
  useLayoutEffect(() => {
    if (!blocked && history.conversation?.canReply === true && !history.unavailable && !history.loading && history.id === selectedId) applied(history.receiptEvidence.applied);
  }, [applied, blocked, history.conversation, history.id, history.loading, history.receiptEvidence, history.unavailable, selectedId]);
}
