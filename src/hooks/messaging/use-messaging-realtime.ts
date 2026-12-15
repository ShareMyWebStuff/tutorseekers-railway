"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isConversationChangedEvent, isConversationReadPositionChangedEvent, isMessageCreatedEvent } from "../../../shared/realtime/messaging-events";
import { useRealtimeEvent } from "../use-realtime-event";
import { useRealtimeStatus } from "../use-realtime-status";
import { createMessagingRealtimeController } from "../../lib/messaging/client/messaging-realtime-controller";
import { isAbort, unavailableError } from "../../lib/messaging/client/errors";
import type { MessagingClient } from "../../lib/messaging/client/api";
import type { useConversations } from "./use-conversations";
import type { useConversation } from "./use-conversation";
import type { useMessageDrafts } from "./use-message-drafts";
import { createDraftAccessRevalidation } from "../../lib/messaging/client/draft-access-revalidation";
import { createSelectedDraftAccessGate } from "../../lib/messaging/client/selected-draft-access-gate";

type Props = { api: MessagingClient; selectedId: string | null; inbox: ReturnType<typeof useConversations>; history: ReturnType<typeof useConversation>; drafts?: ReturnType<typeof useMessageDrafts>; onBeforeDraftCheck?(ids: readonly string[]): void; onDraftDiscarded?(id: string): void; onError(error: unknown): void; onLostAccess?(id: string): void };
type SelectionScope = { controller: AbortController };
type PermissionRefresh = { id: string; api: MessagingClient; signal: AbortSignal; pending: boolean; promise: Promise<void> };
function useOwnedCoordinator(conversation: Parameters<typeof createMessagingRealtimeController>[0]["conversation"], workspace: Parameters<typeof createMessagingRealtimeController>[0]["workspace"], selectedId: () => string | null, draftAccess: (signal: AbortSignal) => Promise<void>) {
  return useState(() => createMessagingRealtimeController({ conversation, workspace, selectedId, draftAccess }))[0];
}
function useOwnedDraftValidation(options: Parameters<typeof createDraftAccessRevalidation>[0]) {
  return useState(() => createDraftAccessRevalidation(options))[0];
}

// Race cancellation as well as forwarding its signal: an obsolete adapter that
// ignores abort must not hold the single coordinator request open indefinitely.
async function ownedRequest<Result>(signals: readonly AbortSignal[], operation: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
  const owner = new AbortController();
  let rejectAbort!: (error: DOMException) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const abort = () => { owner.abort(); rejectAbort(new DOMException("Request cancelled", "AbortError")); };
  for (const signal of signals) signal.addEventListener("abort", abort, { once: true });
  try {
    if (signals.some((signal) => signal.aborted)) throw new DOMException("Request cancelled", "AbortError");
    return await Promise.race([operation(owner.signal), aborted]);
  } finally { for (const signal of signals) signal.removeEventListener("abort", abort); }
}

export function useMessagingRealtime(props: Props) {
  const latest = useRef(props);
  const selectedScope = useRef<SelectionScope | null>(null);
  const inboxScope = useRef<AbortController | null>(null);
  const permissionRefresh = useRef<PermissionRefresh | null>(null);
  const selectedReadRevision = useRef(0);
  const [draftGate] = useState(createSelectedDraftAccessGate);
  const pendingSelectedDraftAccess = useSyncExternalStore(draftGate.subscribe, useCallback(() => draftGate.isPending(props.api, props.selectedId), [draftGate, props.api, props.selectedId]), () => false);
  const historyAccessMasked = useSyncExternalStore(draftGate.subscribe, useCallback(() => draftGate.isHistoryMasked(props.api, props.selectedId), [draftGate, props.api, props.selectedId]), () => false);
  const markSelectedReadPending = useCallback((id?: string) => {
    const owner = latest.current;
    if (!owner.drafts || !owner.selectedId || id && id !== owner.selectedId) return;
    if (!draftGate.isPending(owner.api, owner.selectedId)) owner.onBeforeDraftCheck?.([owner.selectedId]);
    draftGate.mark(owner.api, owner.selectedId, ++selectedReadRevision.current);
  }, [draftGate]);
  const releaseSelectedRead = useCallback((id: string, api: MessagingClient, revision: number) => {
    draftGate.release(api, id, revision);
  }, [draftGate]);
  const draftOwner = useCallback(() => ({ api: latest.current.api, drafts: latest.current.drafts }), []);
  const beforeDraftCheck = useCallback((ids: readonly string[]) => latest.current.onBeforeDraftCheck?.(ids), []);
  const completedDraftCheck = useCallback<NonNullable<Parameters<typeof createDraftAccessRevalidation>[0]["completed"]>>((result, items) => {
      const applied = new Set([...result.verified, ...result.discarded]);
      for (const item of items) if (applied.has(item.conversationId) && item.canRead && item.readAccessGeneration !== null) latest.current.history.updateReadAccessGeneration(item.conversationId, item.readAccessGeneration);
      for (const id of result.discarded) latest.current.onDraftDiscarded?.(id);
      for (const id of result.denied) latest.current.onLostAccess?.(id);
  }, []);
  const draftValidation = useOwnedDraftValidation({ owner: draftOwner, beforePending: beforeDraftCheck, completed: completedDraftCheck });
  useLayoutEffect(() => { latest.current = props; }, [props]);
  useLayoutEffect(() => { const scope = { controller: new AbortController() }; selectedScope.current = scope; permissionRefresh.current = null; selectedReadRevision.current++; draftGate.reset(); return () => { scope.controller.abort(); draftGate.reset(); }; }, [draftGate, props.api, props.selectedId, props.history.unavailable]);
  useLayoutEffect(() => { const scope = new AbortController(); inboxScope.current = scope; return () => scope.abort(); }, [props.api, props.inbox.key]);
  const filteredConversation = useCallback(async (id: string, signal: AbortSignal) => {
    const owner = latest.current; const scope = inboxScope.current!;
    try { await ownedRequest([signal, scope.signal], (ownedSignal) => owner.inbox.reconcileConversation(id, ownedSignal)); }
    catch (error) {
      if (!signal.aborted && !scope.signal.aborted && latest.current.api === owner.api && unavailableError(error)) latest.current.onLostAccess?.(id);
      throw error;
    }
  }, []);
  const selectedConversation = useCallback(async (id: string, work: { sequence?: string; history: boolean }, signal: AbortSignal, permissionsOnly = false) => {
    const owner = latest.current;
    if (owner.selectedId !== id) { await filteredConversation(id, signal); return false; }
    if (owner.history.unavailable) return false;
    const scope = selectedScope.current!;
    const selectedSignal = scope.controller.signal;
    const accessVersion = owner.history.getAccessVersion();
    const readRevision = selectedReadRevision.current;
    const projectionVersion = owner.inbox.getProjectionVersion();
    const current = () => !signal.aborted && !selectedSignal.aborted && latest.current.api === owner.api && latest.current.selectedId === id && selectedScope.current === scope && scope.controller.signal === selectedSignal && latest.current.history.getAccessVersion() === accessVersion && selectedReadRevision.current === readRevision;
    try {
      const result = await ownedRequest([signal, selectedSignal], (ownedSignal) => owner.api.summary(id, { search: owner.inbox.search, signal: ownedSignal })).catch((error: unknown) => { if (current()) latest.current.onError(error); throw error; });
      if (!current()) throw new DOMException("Request cancelled", "AbortError");
      latest.current.history.applyConversation(result.conversation, result.latestSequence);
      releaseSelectedRead(id, owner.api, readRevision);
      latest.current.inbox.applySummary(result, owner.inbox.key, projectionVersion);
      const continuation = work.history ? await ownedRequest([signal, selectedSignal], (ownedSignal) => latest.current.history.reconcile(result.latestSequence, ownedSignal)) : false;
      if (!current()) throw new DOMException("Request cancelled", "AbortError");
      // A changed inbox filter needs its own projection. It does not own or
      // cancel the selected summary, permission result, or history catch-up.
      if (!permissionsOnly && latest.current.inbox.key !== owner.inbox.key) await filteredConversation(id, signal);
      return continuation;
    } catch (error) {
      if (current() && unavailableError(error)) {
        latest.current.history.revoke(id);
        latest.current.inbox.remove(id);
        latest.current.onLostAccess?.(id);
      } else if (current() && !isAbort(error)) draftGate.protect(owner.api, id, readRevision);
      throw error;
    }
  }, [draftGate, filteredConversation, releaseSelectedRead]);
  const conversation = useCallback(async (id: string, work: { sequence?: string; history: boolean }, signal: AbortSignal) => {
    const owner = latest.current; const scope = selectedScope.current; const originalSignal = scope?.controller.signal;
    const joinPermissionRefresh = async (refresh: PermissionRefresh) => {
      await ownedRequest([signal, refresh.signal], () => refresh.promise);
      if (signal.aborted || refresh.signal.aborted || latest.current.api !== owner.api || latest.current.selectedId !== id || selectedScope.current !== scope) throw new DOMException("Request cancelled", "AbortError");
      return work.history && !latest.current.history.unavailable ? latest.current.history.reconcile(undefined, signal) : false;
    };
    const pending = permissionRefresh.current;
    if (pending?.pending && pending.id === id && pending.api === owner.api && owner.selectedId === id) return joinPermissionRefresh(pending);
    try { return await selectedConversation(id, work, signal); }
    catch (error) {
      const refresh = permissionRefresh.current;
      if (isAbort(error) && refresh?.id === id && refresh.api === owner.api && refresh.signal !== originalSignal && selectedScope.current === scope && scope?.controller.signal === refresh.signal) return joinPermissionRefresh(refresh);
      throw error;
    }
  }, [selectedConversation]);
  const refreshConversationPermissions = useCallback(async (id: string) => {
    const owner = latest.current;
    if (owner.selectedId !== id || owner.history.unavailable) return;
    const pending = permissionRefresh.current;
    if (pending?.pending && pending.id === id && pending.api === owner.api) return pending.promise;
    const scope = selectedScope.current!;
    scope.controller.abort(); scope.controller = new AbortController();
    const refresh: PermissionRefresh = { id, api: owner.api, signal: scope.controller.signal, pending: true, promise: Promise.resolve() };
    permissionRefresh.current = refresh;
    refresh.promise = selectedConversation(id, { history: false }, refresh.signal, true).then(() => undefined).finally(() => { refresh.pending = false; });
    return refresh.promise;
  }, [selectedConversation]);
  const workspace = useCallback(async (signal: AbortSignal) => {
    const owner = latest.current;
    owner.inbox.refresh();
    if (owner.selectedId && await conversation(owner.selectedId, { history: true }, signal)) return owner.selectedId;
  }, [conversation]);
  const selected = useCallback(() => latest.current.selectedId, []);
  const draftAccess = useCallback(async (signal: AbortSignal) => {
    const owner = latest.current;
    try { await draftValidation.check(signal); }
    catch (error) { if (!signal.aborted && latest.current.api === owner.api) latest.current.onError(error); throw error; }
  }, [draftValidation]);
  const controller = useOwnedCoordinator(conversation, workspace, selected, draftAccess);
  useLayoutEffect(() => { draftValidation.start(); controller.start(); return () => { controller.stop(); draftValidation.stop(); }; }, [controller, draftValidation, props.api]);
  const revalidateDrafts = useCallback((ids?: readonly string[]) => { if (draftValidation.invalidate(ids)) controller.invalidateDraftAccess(); }, [controller, draftValidation]);
  useRealtimeEvent("message:created", (payload) => { if (isMessageCreatedEvent(payload)) controller.invalidateConversation(payload.conversationId, payload.sequence, true); });
  useRealtimeEvent("conversation:read-position-changed", (payload) => { if (isConversationReadPositionChangedEvent(payload)) controller.invalidateConversation(payload.conversationId, undefined, false); });
  useRealtimeEvent("conversation:changed", (payload) => { if (isConversationChangedEvent(payload)) { markSelectedReadPending(payload.conversationId ?? undefined); revalidateDrafts(payload.conversationId === null ? undefined : [payload.conversationId]); if (payload.conversationId === null) controller.reconcile(); else controller.invalidateConversation(payload.conversationId, undefined, false); } });
  const realtime = useRealtimeStatus();
  const wasConnected = useRef(false);
  useEffect(() => { if (realtime.isConnected || wasConnected.current) { markSelectedReadPending(); revalidateDrafts(); controller.reconcile(); } wasConnected.current = realtime.isConnected; }, [controller, realtime.isConnected, realtime.connectedAt, markSelectedReadPending, revalidateDrafts]);
  return useMemo(() => ({ pendingDraftAccess: pendingSelectedDraftAccess, historyAccessMasked, invalidateConversation: (id: string) => controller.invalidateConversation(id), reconcile: () => { markSelectedReadPending(); revalidateDrafts(); controller.reconcile(); }, revalidateDrafts, refreshConversationPermissions }), [controller, historyAccessMasked, pendingSelectedDraftAccess, markSelectedReadPending, refreshConversationPermissions, revalidateDrafts]);
}
