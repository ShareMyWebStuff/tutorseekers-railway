"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MessagingCapabilities, MessagingConversationSummary, MessagingConversationSummaryResponse, MessagingConversationsResponse, MessagingFolder } from "../../../shared/messaging";
import { readMessagingConversationCursor } from "../../../shared/messaging-cursor";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { compareSequence } from "../../lib/messaging/client/formatting";
import { belongsToFolder, boundConversationPage, compareConversationPosition, conversationBoundary, orderConversations } from "../../lib/messaging/client/live-state";
import { useRequestScope } from "./use-request-scope";
import { waitForOwnedPromise } from "../../lib/messaging/client/request-ownership";

type LocalChange = { readRevision?: number; lastReadSequence?: string; unreadCount?: string; removedRevision?: number; summaryRevision?: number; summaryKey?: string; summary?: MessagingConversationSummaryResponse };
type State = { key: string; folder: MessagingFolder; items: readonly MessagingConversationSummary[]; capabilities: MessagingCapabilities | null; nextCursor: string | null; previousCursor: string | null; loading: boolean; loadingMore: boolean; loadingNewer: boolean; error: string | null };
const empty = (key: string, folder: MessagingFolder): State => ({ key, folder, items: [], capabilities: null, nextCursor: null, previousCursor: null, loading: true, loadingMore: false, loadingNewer: false, error: null });

function insideWindow(item: MessagingConversationSummary, window: State): boolean {
  const upper = readMessagingConversationCursor(window.previousCursor) ?? window.items[0];
  const lower = readMessagingConversationCursor(window.nextCursor) ?? window.items.at(-1);
  return (!window.previousCursor || !upper || compareConversationPosition(item, upper) >= 0) &&
    (!window.nextCursor || !lower || compareConversationPosition(item, lower) <= 0);
}

function boundedWindow(window: State, items: readonly MessagingConversationSummary[], direction: "older" | "newer", older = window.nextCursor !== null, newer = window.previousCursor !== null): State {
  const ordered = orderConversations(items);
  const retained = boundConversationPage(ordered, direction);
  const hasOlder = older || direction === "newer" && ordered.length > 300;
  const hasNewer = newer || direction === "older" && ordered.length > 300;
  // A server cursor covers the fetched range, including rows subsequently
  // removed by read/access changes. Move it only when evicting that edge.
  let nextCursor = hasOlder ? window.nextCursor : null;
  let previousCursor = hasNewer ? window.previousCursor : null;
  if (direction === "newer" && ordered.length > 300) nextCursor = conversationBoundary(retained.at(-1)) ?? nextCursor;
  if (direction === "older" && ordered.length > 300) previousCursor = conversationBoundary(retained[0]) ?? previousCursor;
  return { ...window, items: retained, nextCursor, previousCursor };
}

export function useConversations(api: MessagingClient, folder: MessagingFolder, search: string, onError: (error: unknown) => void, onUnavailable?: () => void, enabled = true) {
  const { request, cancel } = useRequestScope();
  const key = JSON.stringify([folder, search]);
  const keyRef = useRef(key);
  const invalidation = useRef(0);
  const hadAvailableCapabilities = useRef(false);
  const active = useRef(false);
  const paging = useRef(false);
  const windowRevision = useRef(0);
  const changes = useRef(new Map<string, LocalChange>());
  const changeRevision = useRef(0);
  const projectionFloor = useRef(0);
  const listAppliedRevision = useRef(0);
  const summaries = useRef(new Set<string>());
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<State>(() => empty(key, folder));
  const windowRequest = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const current = useRef(state);
  const commit = useCallback((update: (value: State) => State) => { const next = update(current.current); current.current = next; setState(next); }, []);
  useLayoutEffect(() => { const owned = changes.current; active.current = true; return () => { active.current = false; owned.clear(); }; }, []);
  useLayoutEffect(() => {
    keyRef.current = key; paging.current = false; const owned = summaries.current;
    return () => { cancel("list"); cancel("more-list"); cancel("newer-list"); for (const id of owned) cancel("summary:" + id); owned.clear(); };
  }, [cancel, key]);
  const remember = useCallback((id: string, change: LocalChange) => {
    changes.current.delete(id); changes.current.set(id, change);
    if (changes.current.size > 300) {
      invalidation.current++; paging.current = false; cancel("list"); cancel("more-list"); cancel("newer-list");
      projectionFloor.current = changeRevision.current;
      for (const id of summaries.current) cancel("summary:" + id);
      changes.current.delete(changes.current.keys().next().value!);
      commit((value) => ({ ...value, loading: false, loadingMore: false, loadingNewer: false }));
    }
  }, [cancel, commit]);
  const project = useCallback((items: readonly MessagingConversationSummary[], requestFolder: MessagingFolder, startedAt: number) => {
    const projected = (item: MessagingConversationSummary) => {
      const change = changes.current.get(item.id);
      const replacement = change?.summaryRevision !== undefined && change.summaryRevision > startedAt && change.summaryKey === keyRef.current ? change.summary : undefined;
      if (change?.removedRevision !== undefined && change.removedRevision > startedAt && (!replacement || change.removedRevision > change.summaryRevision!)) return [];
      if (replacement && !replacement.matchesSearch) return [];
      const source = replacement?.conversation ?? item;
      const value = change?.readRevision !== undefined && change.readRevision > startedAt && (!replacement || change.readRevision > change.summaryRevision!) ? { ...source, unreadCount: change.unreadCount! } : source;
      return belongsToFolder(value, requestFolder) ? [value] : [];
    };
    const values = items.flatMap(projected);
    const ids = new Set(items.map((item) => item.id));
    for (const [id, change] of changes.current) if (!ids.has(id) && change.summary && change.summaryRevision! > startedAt && change.summaryKey === keyRef.current) values.push(...projected(change.summary.conversation));
    return orderConversations(values);
  }, []);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const invalidate = useCallback((error?: unknown) => {
    invalidation.current++; projectionFloor.current = ++changeRevision.current; changes.current.clear(); hadAvailableCapabilities.current = false; paging.current = false;
    cancel("list"); cancel("more-list"); cancel("newer-list"); for (const id of summaries.current) cancel("summary:" + id); summaries.current.clear();
    commit(() => ({ ...empty(keyRef.current, current.current.folder), loading: false, error: error ? safeErrorMessage(error) : "Messaging is currently unavailable." }));
  }, [cancel, commit]);
  const unavailable = useCallback((error?: unknown) => { invalidate(error); onUnavailable?.(); }, [invalidate, onUnavailable]);
  const loadWindow = useCallback((signal?: AbortSignal, join = false): Promise<void> => {
    if (!active.current || signal?.aborted) return Promise.reject(new DOMException("List cancelled", "AbortError"));
    if (join && windowRequest.current?.key === key) return waitForOwnedPromise(windowRequest.current.promise, signal);
    // A refresh owns a new window. A page from its predecessor must neither
    // append at an obsolete cursor nor release a newer page's busy guard.
    windowRevision.current++; cancel("more-list"); cancel("newer-list"); paging.current = false;
    const expected = invalidation.current;
    const startedAt = changeRevision.current;
    const previous = current.current;
    const sameWindow = previous.key === key;
    const preserveOlder = sameWindow && previous.previousCursor !== null;
    const anchor = preserveOlder ? previous.previousCursor : null;
    const wanted = sameWindow ? Math.max(30, previous.items.length) : 30;
    commit((value) => ({ ...(value.key === key ? value : empty(key, folder)), key, folder, loading: true, loadingMore: false, loadingNewer: false, error: null }));
    const promise = request("list", async (signal) => {
      let items: MessagingConversationSummary[] = [];
      let cursor = anchor ?? undefined;
      let response: MessagingConversationsResponse | undefined;
      let previousCursor: string | null = null;
      for (let page = 0; page < 3; page++) {
        const count = Math.min(100, wanted - items.length);
        response = await api.conversations({ folder, search, signal, limit: count, ...(cursor ? { cursor, ...(page === 0 && preserveOlder ? { inclusive: true } : {}) } : {}) });
        if (page === 0) previousCursor = response.previousCursor ?? (preserveOlder ? anchor : null);
        items = orderConversations([...items, ...response.items]);
        if (response.capabilities.mode === "unavailable" || !response.nextCursor || response.items.length < count || items.length >= wanted) break;
        cursor = response.nextCursor;
      }
      if (!response) throw new Error("Conversation list unavailable");
      return { ...response, items, previousCursor };
    }).then((response) => {
      if (!active.current || keyRef.current !== key || invalidation.current !== expected) throw new DOMException("List cancelled", "AbortError");
      if (response.capabilities.mode === "unavailable") {
        if (hadAvailableCapabilities.current) unavailable();
        else commit(() => ({ ...empty(key, folder), capabilities: response.capabilities, loading: false }));
        return;
      }
      hadAvailableCapabilities.current = true; listAppliedRevision.current++;
      let items = project(response.items, folder, startedAt);
      const upper = readMessagingConversationCursor(anchor);
      if (preserveOlder && upper) items = items.filter((item) => compareConversationPosition(item, upper) >= 0);
      commit(() => boundedWindow({ ...empty(key, folder), capabilities: response.capabilities, nextCursor: response.nextCursor, previousCursor: response.previousCursor, loading: false }, items, preserveOlder ? "older" : "newer"));
    }).catch((error: unknown) => {
      if (!isAbort(error) && active.current && keyRef.current === key && invalidation.current === expected) {
        onError(error); if (unavailableError(error)) unavailable(error); else commit((value) => ({ ...value, loading: false, error: safeErrorMessage(error) }));
      }
      throw error;
    });
    const owned = { key, promise }; windowRequest.current = owned;
    const complete = () => { if (windowRequest.current === owned) windowRequest.current = null; };
    void promise.then(complete, complete);
    return waitForOwnedPromise(promise, signal);
  }, [api, cancel, commit, folder, key, onError, project, request, search, unavailable]);
  useEffect(() => {
    if (!enabled) return;
    void loadWindow(undefined, true).catch(() => undefined);
    return () => { windowRequest.current = null; cancel("list"); };
  }, [cancel, enabled, loadWindow, revision]);
  const ensureSnapshot = useCallback((signal?: AbortSignal) => current.current.key === key && !current.current.loading && !current.current.error && current.current.capabilities ? Promise.resolve() : loadWindow(signal, true), [key, loadWindow]);
  const reconcileWindow = useCallback((signal?: AbortSignal) => loadWindow(signal), [loadWindow]);
  const hasAvailableSnapshot = useCallback(() => current.current.key === keyRef.current && !current.current.loading && !current.current.error && !!current.current.capabilities && current.current.capabilities.mode !== "unavailable", []);
  const load = useCallback(async (direction: "older" | "newer") => {
    const snapshot = current.current;
    const cursor = direction === "older" ? snapshot.nextCursor : snapshot.previousCursor;
    if (!active.current || snapshot.key !== key || !cursor || snapshot.loading || paging.current) return;
    paging.current = true;
    const expected = invalidation.current; const windowVersion = windowRevision.current; const startedAt = changeRevision.current;
    commit((value) => ({ ...value, loadingMore: direction === "older", loadingNewer: direction === "newer", error: null }));
    try {
      const response = await request(direction === "older" ? "more-list" : "newer-list", (signal) => api.conversations({ folder, search, cursor, direction, signal }));
      if (!active.current || keyRef.current !== key || invalidation.current !== expected || windowRevision.current !== windowVersion) return;
      if (response.capabilities.mode === "unavailable") { unavailable(); return; }
      listAppliedRevision.current++;
      commit((value) => {
        // Keep the fetched cursor's bounded source window until this page
        // settles: a live insertion may already have evicted its boundary.
        const projected = project([...snapshot.items, ...value.items, ...response.items], folder, startedAt);
        const upper = value.items[0] ?? readMessagingConversationCursor(value.previousCursor);
        const lower = value.items.at(-1) ?? readMessagingConversationCursor(value.nextCursor);
        const permitted = projected.filter((item) => direction === "older" ? !value.previousCursor || !upper || compareConversationPosition(item, upper) >= 0 : !value.nextCursor || !lower || compareConversationPosition(item, lower) <= 0);
        return boundedWindow({ ...value, capabilities: response.capabilities, loadingMore: false, loadingNewer: false, nextCursor: direction === "older" ? response.nextCursor : value.nextCursor, previousCursor: direction === "newer" ? response.previousCursor ?? null : value.previousCursor }, permitted, direction,
          direction === "older" ? response.nextCursor !== null : value.nextCursor !== null,
          direction === "newer" ? response.previousCursor != null : value.previousCursor !== null);
      });
    } catch (error) {
      if (!isAbort(error) && active.current && keyRef.current === key && invalidation.current === expected && windowRevision.current === windowVersion) { onError(error); if (unavailableError(error)) { unavailable(error); return; } commit((value) => ({ ...value, loadingMore: false, loadingNewer: false, error: safeErrorMessage(error) })); }
    } finally { if (keyRef.current === key && invalidation.current === expected && windowRevision.current === windowVersion) paging.current = false; }
  }, [api, commit, folder, key, onError, project, request, search, unavailable]);
  const loadMore = useCallback(() => load("older"), [load]);
  const loadNewer = useCallback(() => load("newer"), [load]);
  const remove = useCallback((id: string) => {
    if (!active.current) return;
    const previous = changes.current.get(id);
    // Keep only numeric read fences and the removal marker. A revoked preview,
    // subject or participant DTO must not remain in the reconciliation cache.
    remember(id, { readRevision: previous?.readRevision, lastReadSequence: previous?.lastReadSequence, unreadCount: previous?.unreadCount, removedRevision: ++changeRevision.current });
    commit((value) => boundedWindow(value, value.items.filter((item) => item.id !== id), value.previousCursor ? "older" : "newer"));
  }, [commit, remember]);
  const updateRead = useCallback((id: string, unreadCount: string, lastReadSequence: string) => {
    if (!active.current) return;
    const previous = changes.current.get(id);
    if (previous?.lastReadSequence !== undefined && compareSequence(lastReadSequence, previous.lastReadSequence) < 0) return;
    if (previous?.summary && compareSequence(lastReadSequence, previous.summary.conversation.lastReadSequence) <= 0) {
      // The selected summary can learn a committed read before its delayed
      // acknowledgement. Reapply that authority to a stale inbox row, keeping
      // any newer incoming unread count already known by the summary.
      lastReadSequence = previous.summary.conversation.lastReadSequence;
      unreadCount = previous.summary.conversation.unreadCount;
    }
    const summary = previous?.summary ? { ...previous.summary, latestSequence: compareSequence(lastReadSequence, previous.summary.latestSequence) > 0 ? lastReadSequence : previous.summary.latestSequence, conversation: { ...previous.summary.conversation, lastReadSequence, unreadCount } } : undefined;
    remember(id, { ...previous, ...(summary ? { summary } : {}), lastReadSequence, unreadCount, readRevision: ++changeRevision.current });
    commit((value) => boundedWindow(value, value.items.flatMap((item) => item.id !== id ? [item] : value.folder === "unread" && unreadCount === "0" ? [] : [{ ...item, unreadCount }]), value.previousCursor ? "older" : "newer"));
  }, [commit, remember]);
  const getProjectionVersion = useCallback(() => changeRevision.current, []);
  const getReceiptConversationIds = useCallback(() => active.current ? current.current.items.filter((item) => item.conversationType === "direct" && item.preview?.isOwn).map((item) => item.id) : [], []);
  const applySummary = useCallback((incoming: MessagingConversationSummaryResponse, expectedKey: string, startedAt = changeRevision.current): boolean => {
    if (!active.current || keyRef.current !== expectedKey || current.current.key !== expectedKey || startedAt < projectionFloor.current) return false;
    const id = incoming.conversation.id; const previous = changes.current.get(id);
    if ((previous?.removedRevision ?? -1) > startedAt || (previous?.summaryRevision ?? -1) > startedAt) return false;
    if (previous?.summary && compareSequence(incoming.latestSequence, previous.summary.latestSequence) < 0) return false;
    const response = previous?.lastReadSequence && compareSequence(incoming.conversation.lastReadSequence, previous.lastReadSequence) < 0
      ? { ...incoming, conversation: { ...incoming.conversation, lastReadSequence: previous.lastReadSequence, unreadCount: previous.unreadCount! } } : incoming;
    remember(id, { ...previous, summary: response, summaryKey: expectedKey, summaryRevision: ++changeRevision.current, lastReadSequence: response.conversation.lastReadSequence, unreadCount: response.conversation.unreadCount });
    commit((value) => {
      const include = response.matchesSearch && belongsToFolder(response.conversation, value.folder) && insideWindow(response.conversation, value);
      return boundedWindow(value, [...value.items.filter((item) => item.id !== id), ...(include ? [response.conversation] : [])], value.previousCursor ? "older" : "newer");
    });
    return true;
  }, [commit, remember]);
  const reconcileConversation = useCallback(async (id: string, signal?: AbortSignal): Promise<MessagingConversationSummaryResponse | null> => {
    if (!active.current || signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const expected = invalidation.current; const requestKey = "summary:" + id; summaries.current.add(id);
    const abort = () => cancel(requestKey); signal?.addEventListener("abort", abort, { once: true });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const version = listAppliedRevision.current;
        const startedAt = changeRevision.current;
        const response = await request(requestKey, (ownedSignal) => api.summary(id, { search, signal: ownedSignal }));
        if (!active.current || keyRef.current !== key || invalidation.current !== expected || signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
        if (listAppliedRevision.current !== version) continue;
        applySummary(response, key, startedAt); return response;
      }
      throw new Error("Conversation snapshot changed");
    } catch (error) { if (!isAbort(error) && active.current && keyRef.current === key && invalidation.current === expected) { onError(error); if (unavailableError(error)) remove(id); } throw error; }
    finally { summaries.current.delete(id); signal?.removeEventListener("abort", abort); }
  }, [api, applySummary, cancel, key, onError, remove, request, search]);
  return { ...state, key, search, items: state.key === key ? state.items : [], loading: state.key !== key || state.loading, refresh, loadMore, loadNewer, remove, updateRead, invalidate, reconcileConversation, applySummary, getProjectionVersion, getReceiptConversationIds, ensureSnapshot, reconcileWindow, hasAvailableSnapshot };
}
