"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MessagingCapabilities, MessagingConversationSummary, MessagingFolder } from "../../../shared/messaging";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { useRequestScope } from "./use-request-scope";

export function useConversations(api: MessagingClient, folder: MessagingFolder, search: string, onError: (error: unknown) => void, onUnavailable?: () => void) {
  const { request, cancel } = useRequestScope();
  const key = JSON.stringify([folder, search]);
  const keyRef = useRef(key);
  const invalidation = useRef(0);
  const hadAvailableCapabilities = useRef(false);
  useLayoutEffect(() => { keyRef.current = key; }, [key]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ key: string; items: readonly MessagingConversationSummary[]; capabilities: MessagingCapabilities | null; nextCursor: string | null; loading: boolean; loadingMore: boolean; error: string | null }>({ key, items: [], capabilities: null, nextCursor: null, loading: true, loadingMore: false, error: null });
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const invalidate = useCallback((error?: unknown) => {
    invalidation.current++;
    hadAvailableCapabilities.current = false;
    cancel("list"); cancel("more-list");
    setState({ key, items: [], capabilities: null, nextCursor: null, loading: false, loadingMore: false, error: error ? safeErrorMessage(error) : "Messaging is currently unavailable." });
  }, [cancel, key]);
  const unavailable = useCallback((error?: unknown) => {
    invalidate(error);
    onUnavailable?.();
  }, [invalidate, onUnavailable]);
  useEffect(() => {
    const expected = invalidation.current;
    setState((current) => ({ ...current, key, items: current.key === key ? current.items : [], nextCursor: current.key === key ? current.nextCursor : null, loading: true, loadingMore: false, error: null }));
    void request("list", (signal) => api.conversations({ folder, search, signal })).then((response) => {
      if (keyRef.current !== key || invalidation.current !== expected) return;
      if (response.capabilities.mode === "unavailable") {
        if (hadAvailableCapabilities.current) unavailable();
        else setState({ key, items: [], capabilities: response.capabilities, nextCursor: null, loading: false, loadingMore: false, error: null });
        return;
      }
      hadAvailableCapabilities.current = true;
      setState({ key, ...response, loading: false, loadingMore: false, error: null });
    }).catch((error: unknown) => {
      if (isAbort(error) || keyRef.current !== key || invalidation.current !== expected) return;
      onError(error); if (unavailableError(error)) { unavailable(error); return; } setState((current) => ({ ...current, loading: false, error: safeErrorMessage(error) }));
    });
    return () => { cancel("list"); cancel("more-list"); };
  }, [api, cancel, folder, key, onError, request, revision, search, unavailable]);
  const loadMore = useCallback(async () => {
    if (!state.nextCursor || state.loading || state.loadingMore) return;
    const cursor = state.nextCursor;
    const expected = invalidation.current;
    setState((current) => ({ ...current, loadingMore: true, error: null }));
    try {
      const response = await request("more-list", (signal) => api.conversations({ folder, search, cursor, signal }));
      if (keyRef.current !== key || invalidation.current !== expected) return;
      if (response.capabilities.mode === "unavailable") { unavailable(); return; }
      setState((current) => ({ ...current, items: [...new Map([...current.items, ...response.items].map((item) => [item.id, item])).values()].slice(-300), capabilities: response.capabilities, nextCursor: response.nextCursor, loadingMore: false }));
    } catch (error) { if (!isAbort(error) && keyRef.current === key && invalidation.current === expected) { onError(error); if (unavailableError(error)) { unavailable(error); return; } setState((current) => ({ ...current, loadingMore: false, error: safeErrorMessage(error) })); } }
  }, [api, folder, key, onError, request, search, state.loading, state.loadingMore, state.nextCursor, unavailable]);
  const remove = useCallback((id: string) => setState((current) => ({ ...current, items: current.items.filter((item) => item.id !== id) })), []);
  const updateRead = useCallback((id: string, unreadCount: string) => setState((current) => ({ ...current, items: current.items.map((item) => item.id === id ? { ...item, unreadCount } : item) })), []);
  return { ...state, items: state.key === key ? state.items : [], loading: state.key !== key || state.loading, refresh, loadMore, remove, updateRead, invalidate };
}
