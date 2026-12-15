"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MessagingCapabilities, MessagingConversationSummary, MessagingConversationSummaryResponse, MessagingFolder } from "../../../shared/messaging";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { compareSequence } from "../../lib/messaging/client/formatting";
import { belongsToFolder, boundConversationPage, orderConversations } from "../../lib/messaging/client/live-state";
import { useRequestScope } from "./use-request-scope";

type LocalChange = { readRevision?: number; lastReadSequence?: string; unreadCount?: string; removedRevision?: number; summaryRevision?: number; summaryKey?: string; summary?: MessagingConversationSummaryResponse };

export function useConversations(api: MessagingClient, folder: MessagingFolder, search: string, onError: (error: unknown) => void, onUnavailable?: () => void) {
  const { request, cancel } = useRequestScope();
  const key = JSON.stringify([folder, search]);
  const keyRef = useRef(key);
  const invalidation = useRef(0);
  const hadAvailableCapabilities = useRef(false);
  const active = useRef(false);
  const changes = useRef(new Map<string, LocalChange>());
  const changeRevision = useRef(0);
  const listAppliedRevision = useRef(0);
  const summaries = useRef(new Set<string>());
  useLayoutEffect(() => { const owned = changes.current; active.current = true; return () => { active.current = false; owned.clear(); }; }, []);
  useLayoutEffect(() => { keyRef.current = key; const owned = summaries.current; return () => { for (const id of owned) cancel(`summary:${id}`); owned.clear(); }; }, [cancel, key]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ key: string; folder: MessagingFolder; items: readonly MessagingConversationSummary[]; capabilities: MessagingCapabilities | null; nextCursor: string | null; loading: boolean; loadingMore: boolean; error: string | null }>({ key, folder, items: [], capabilities: null, nextCursor: null, loading: true, loadingMore: false, error: null });
  const remember = useCallback((id: string, change: LocalChange) => {
    changes.current.delete(id); changes.current.set(id, change);
    if (changes.current.size > 300) {
      // Fence pending snapshots before dropping data they may need to reconcile.
      invalidation.current++; cancel("list"); cancel("more-list"); for (const id of summaries.current) cancel(`summary:${id}`);
      changes.current.delete(changes.current.keys().next().value!);
      setState((current) => ({ ...current, loading: false, loadingMore: false }));
    }
  }, [cancel]);
  const reconcile = useCallback((items: readonly MessagingConversationSummary[], requestFolder: MessagingFolder, startedAt: number) => {
    const project = (item: MessagingConversationSummary) => {
      const change = changes.current.get(item.id);
      const replacement = change?.summaryRevision !== undefined && change.summaryRevision > startedAt && change.summaryKey === keyRef.current ? change.summary : undefined;
      if (change?.removedRevision !== undefined && change.removedRevision > startedAt && (!replacement || change.removedRevision > change.summaryRevision!)) return [];
      if (replacement && !replacement.matchesSearch) return [];
      const source = replacement?.conversation ?? item;
      const current = change?.readRevision !== undefined && change.readRevision > startedAt && (!replacement || change.readRevision > change.summaryRevision!) ? { ...source, unreadCount: change.unreadCount! } : source;
      return belongsToFolder(current, requestFolder) ? [current] : [];
    };
    const current = items.flatMap(project);
    const ids = new Set(items.map((item) => item.id));
    for (const [id, change] of changes.current) if (!ids.has(id) && change.summary && change.summaryRevision! > startedAt && change.summaryKey === keyRef.current) current.push(...project(change.summary.conversation));
    return orderConversations(current).slice(0, 300);
  }, []);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const invalidate = useCallback((error?: unknown) => {
    invalidation.current++;
    changes.current.clear();
    hadAvailableCapabilities.current = false;
    cancel("list"); cancel("more-list"); for (const id of summaries.current) cancel(`summary:${id}`); summaries.current.clear();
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
      listAppliedRevision.current++;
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
      listAppliedRevision.current++;
      setState((current) => ({ ...current, items: boundConversationPage([...current.items, ...reconcile(response.items, folder, startedAt)]), capabilities: response.capabilities, nextCursor: response.nextCursor, loadingMore: false }));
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
    if (previous?.summary && compareSequence(lastReadSequence, previous.summary.conversation.lastReadSequence) <= 0) return;
    const summary = previous?.summary ? { ...previous.summary, latestSequence: compareSequence(lastReadSequence, previous.summary.latestSequence) > 0 ? lastReadSequence : previous.summary.latestSequence, conversation: { ...previous.summary.conversation, lastReadSequence, unreadCount } } : undefined;
    remember(id, { ...previous, ...(summary ? { summary } : {}), lastReadSequence, unreadCount, readRevision: ++changeRevision.current });
    setState((current) => ({ ...current, items: current.items.flatMap((item) => item.id !== id ? [item] : current.folder === "unread" && unreadCount === "0" ? [] : [{ ...item, unreadCount }]) }));
  }, [remember]);
  const reconcileConversation = useCallback(async (id: string, signal?: AbortSignal): Promise<MessagingConversationSummaryResponse | null> => {
    if (!active.current || signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const expected = invalidation.current;
    const requestKey = `summary:${id}`;
    summaries.current.add(id);
    const abort = () => cancel(requestKey);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      let response: MessagingConversationSummaryResponse | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const listVersion = listAppliedRevision.current;
        response = await request(requestKey, (ownedSignal) => api.summary(id, { search, signal: ownedSignal }));
        if (!active.current || keyRef.current !== key || invalidation.current !== expected || signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
        if (listAppliedRevision.current === listVersion) break;
        response = undefined;
      }
      if (!response) throw new Error("Conversation snapshot changed");
      const previous = changes.current.get(id);
      if (previous?.summary && compareSequence(response.latestSequence, previous.summary.latestSequence) < 0) return previous.summary;
      if (previous?.lastReadSequence && compareSequence(response.conversation.lastReadSequence, previous.lastReadSequence) < 0) response = { ...response, conversation: { ...response.conversation, lastReadSequence: previous.lastReadSequence, unreadCount: previous.unreadCount! } };
      remember(id, { ...previous, summary: response, summaryKey: key, summaryRevision: ++changeRevision.current, lastReadSequence: response.conversation.lastReadSequence, unreadCount: response.conversation.unreadCount });
      const current = response;
      setState((value) => ({ ...value, items: orderConversations([...value.items.filter((item) => item.id !== id), ...(current.matchesSearch && belongsToFolder(current.conversation, value.folder) ? [current.conversation] : [])]).slice(0, 300) }));
      return response;
    } catch (error) {
      if (!isAbort(error) && active.current && keyRef.current === key && invalidation.current === expected) { onError(error); if (unavailableError(error)) remove(id); }
      throw error;
    } finally { summaries.current.delete(id); signal?.removeEventListener("abort", abort); }
  }, [api, cancel, key, onError, remember, remove, request, search]);
  return { ...state, items: state.key === key ? state.items : [], loading: state.key !== key || state.loading, refresh, loadMore, remove, updateRead, invalidate, reconcileConversation };
}
