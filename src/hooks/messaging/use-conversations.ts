"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MessagingCapabilities, MessagingConversationSummary, MessagingFolder } from "../../../shared/messaging";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { compareSequence } from "../../lib/messaging/client/formatting";
import { useRequestScope } from "./use-request-scope";

type LocalChange = { readRevision?: number; lastReadSequence?: string; unreadCount?: string; removedRevision?: number };

export function useConversations(api: MessagingClient, folder: MessagingFolder, search: string, onError: (error: unknown) => void, onUnavailable?: () => void) {
  const { request, cancel } = useRequestScope();
  const key = JSON.stringify([folder, search]);
  const keyRef = useRef(key);
  const invalidation = useRef(0);
  const hadAvailableCapabilities = useRef(false);
  const active = useRef(false);
  const changes = useRef(new Map<string, LocalChange>());
  const changeRevision = useRef(0);
  useLayoutEffect(() => { const owned = changes.current; active.current = true; return () => { active.current = false; owned.clear(); }; }, []);
  useLayoutEffect(() => { keyRef.current = key; }, [key]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ key: string; folder: MessagingFolder; items: readonly MessagingConversationSummary[]; capabilities: MessagingCapabilities | null; nextCursor: string | null; loading: boolean; loadingMore: boolean; error: string | null }>({ key, folder, items: [], capabilities: null, nextCursor: null, loading: true, loadingMore: false, error: null });
  const remember = useCallback((id: string, change: LocalChange) => {
    changes.current.delete(id); changes.current.set(id, change);
    if (changes.current.size > 300) {
      // Fence pending snapshots before dropping data they may need to reconcile.
      invalidation.current++; cancel("list"); cancel("more-list");
      changes.current.delete(changes.current.keys().next().value!);
      setState((current) => ({ ...current, loading: false, loadingMore: false }));
    }
  }, [cancel]);
  const reconcile = useCallback((items: readonly MessagingConversationSummary[], requestFolder: MessagingFolder, startedAt: number) => items.flatMap((item) => {
    const change = changes.current.get(item.id);
    if (change?.removedRevision !== undefined && change.removedRevision > startedAt) return [];
    // Only requests already in flight need an overlay. A later authoritative
    // refresh may contain a genuinely new incoming message for this member.
    const current = change?.readRevision !== undefined && change.readRevision > startedAt ? { ...item, unreadCount: change.unreadCount! } : item;
    return requestFolder === "unread" && current.unreadCount === "0" ? [] : [current];
  }), []);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const invalidate = useCallback((error?: unknown) => {
    invalidation.current++;
    changes.current.clear();
    hadAvailableCapabilities.current = false;
    cancel("list"); cancel("more-list");
    setState({ key, folder, items: [], capabilities: null, nextCursor: null, loading: false, loadingMore: false, error: error ? safeErrorMessage(error) : "Messaging is currently unavailable." });
  }, [cancel, folder, key]);
  const unavailable = useCallback((error?: unknown) => {
    invalidate(error);
    onUnavailable?.();
  }, [invalidate, onUnavailable]);
  useEffect(() => {
    const expected = invalidation.current;
    const startedAt = changeRevision.current;
    setState((current) => ({ ...current, key, folder, items: current.key === key ? current.items : [], nextCursor: current.key === key ? current.nextCursor : null, loading: true, loadingMore: false, error: null }));
    void request("list", (signal) => api.conversations({ folder, search, signal })).then((response) => {
      if (keyRef.current !== key || invalidation.current !== expected) return;
      if (response.capabilities.mode === "unavailable") {
        if (hadAvailableCapabilities.current) unavailable();
        else setState({ key, folder, items: [], capabilities: response.capabilities, nextCursor: null, loading: false, loadingMore: false, error: null });
        return;
      }
      hadAvailableCapabilities.current = true;
      setState({ key, folder, ...response, items: reconcile(response.items, folder, startedAt), loading: false, loadingMore: false, error: null });
    }).catch((error: unknown) => {
      if (isAbort(error) || keyRef.current !== key || invalidation.current !== expected) return;
      onError(error); if (unavailableError(error)) { unavailable(error); return; } setState((current) => ({ ...current, loading: false, error: safeErrorMessage(error) }));
    });
    return () => { cancel("list"); cancel("more-list"); };
  }, [api, cancel, folder, key, onError, reconcile, request, revision, search, unavailable]);
  const loadMore = useCallback(async () => {
    if (!state.nextCursor || state.loading || state.loadingMore) return;
    const cursor = state.nextCursor;
    const expected = invalidation.current;
    const startedAt = changeRevision.current;
    setState((current) => ({ ...current, loadingMore: true, error: null }));
    try {
      const response = await request("more-list", (signal) => api.conversations({ folder, search, cursor, signal }));
      if (keyRef.current !== key || invalidation.current !== expected) return;
      if (response.capabilities.mode === "unavailable") { unavailable(); return; }
      setState((current) => ({ ...current, items: [...new Map([...current.items, ...reconcile(response.items, folder, startedAt)].map((item) => [item.id, item])).values()].slice(-300), capabilities: response.capabilities, nextCursor: response.nextCursor, loadingMore: false }));
    } catch (error) { if (!isAbort(error) && keyRef.current === key && invalidation.current === expected) { onError(error); if (unavailableError(error)) { unavailable(error); return; } setState((current) => ({ ...current, loadingMore: false, error: safeErrorMessage(error) })); } }
  }, [api, folder, key, onError, reconcile, request, search, state.loading, state.loadingMore, state.nextCursor, unavailable]);
  const remove = useCallback((id: string) => {
    if (!active.current) return;
    remember(id, { ...changes.current.get(id), removedRevision: ++changeRevision.current });
    setState((current) => ({ ...current, items: current.items.filter((item) => item.id !== id) }));
  }, [remember]);
  const updateRead = useCallback((id: string, unreadCount: string, lastReadSequence: string) => {
    if (!active.current) return;
    const previous = changes.current.get(id);
    if (previous?.lastReadSequence !== undefined && compareSequence(lastReadSequence, previous.lastReadSequence) < 0) return;
    remember(id, { ...previous, lastReadSequence, unreadCount, readRevision: ++changeRevision.current });
    setState((current) => ({ ...current, items: current.items.flatMap((item) => item.id !== id ? [item] : current.folder === "unread" && unreadCount === "0" ? [] : [{ ...item, unreadCount }]) }));
  }, [remember]);
  return { ...state, items: state.key === key ? state.items : [], loading: state.key !== key || state.loading, refresh, loadMore, remove, updateRead, invalidate };
}
