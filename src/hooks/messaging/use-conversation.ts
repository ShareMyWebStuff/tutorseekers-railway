"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MessagingConversation, MessagingMessage, MessagingReadResponse } from "../../../shared/messaging";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { compareSequence, mergeMessages } from "../../lib/messaging/client/formatting";
import { useRequestScope } from "./use-request-scope";

type State = { id: string | null; conversation: MessagingConversation | null; messages: readonly MessagingMessage[]; nextCursor: string | null; direction: "older" | "newer"; anchoredUnread: boolean; loading: boolean; loadingPage: boolean; error: string | null; pageError: string | null; unavailable: boolean };
const empty = (id: string | null): State => ({ id, conversation: null, messages: [], nextCursor: null, direction: "older", anchoredUnread: false, loading: !!id, loadingPage: false, error: null, pageError: null, unavailable: false });
export function useConversation(api: MessagingClient, id: string | null, onError: (error: unknown) => void, onLostAccess: (id: string) => void) {
  const { request, cancel } = useRequestScope();
  const currentId = useRef(id);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<State>(() => empty(id));
  useLayoutEffect(() => { currentId.current = id; return () => { cancel("conversation"); cancel("history-page"); cancel("read"); }; }, [cancel, id]);
  const fail = useCallback((error: unknown, expected: string, page = false) => {
    if (isAbort(error) || currentId.current !== expected) return;
    onError(error);
    if (unavailableError(error)) { onLostAccess(expected); setState({ ...empty(expected), loading: false, unavailable: true }); }
    else setState((value) => ({ ...value, loading: false, loadingPage: false, ...(page ? { pageError: safeErrorMessage(error) } : { error: safeErrorMessage(error) }) }));
  }, [onError, onLostAccess]);
  const refresh = useCallback(() => { cancel("history-page"); setState((current) => ({ ...current, loading: true, error: null })); setRevision((value) => value + 1); }, [cancel]);
  useEffect(() => {
    if (!id) return;
    void request("conversation", async (signal) => {
      const [detail, history] = await Promise.all([api.conversation(id, signal), api.messages(id, { signal })]);
      return { detail, history };
    }).then(({ detail, history }) => {
      if (currentId.current !== id) return;
      setState((current) => {
        const newerRead = current.id === id && current.conversation && compareSequence(current.conversation.lastReadSequence, detail.conversation.lastReadSequence) > 0 ? current.conversation : null;
        return { ...empty(id), conversation: newerRead ? { ...detail.conversation, lastReadSequence: newerRead.lastReadSequence, unreadCount: newerRead.unreadCount } : detail.conversation, messages: mergeMessages([], history.items), nextCursor: history.nextCursor, loading: false };
      });
    }).catch((error: unknown) => fail(error, id));
    return () => cancel("conversation");
  }, [api, cancel, fail, id, request, revision]);
  const loadPage = useCallback(async (firstUnread = false) => {
    if (!id || state.loading || state.loadingPage || !state.conversation || (!state.nextCursor && !firstUnread)) return;
    const direction = firstUnread ? "newer" : state.direction;
    const afterSequence = firstUnread ? state.conversation.lastReadSequence : direction === "newer" ? state.nextCursor! : undefined;
    setState((current) => ({ ...current, loadingPage: true, pageError: null }));
    try {
      const response = await request("history-page", (signal) => api.messages(id, { signal, ...(afterSequence === undefined ? { beforeSequence: state.nextCursor! } : { afterSequence }) }));
      if (currentId.current !== id) return;
      setState((current) => {
        const merged = firstUnread ? mergeMessages([], response.items) : mergeMessages(current.messages, response.items);
        const trimmed = direction === "older" ? merged.slice(0, 300) : merged.slice(-300);
        const droppedUnread = merged.slice(0, Math.max(0, merged.length - 300)).some((message) => compareSequence(message.sequence, current.conversation!.lastReadSequence) > 0);
        return { ...current, messages: trimmed, nextCursor: response.nextCursor, direction, anchoredUnread: direction === "newer" && !droppedUnread, loadingPage: false };
      });
    } catch (error) { fail(error, id, true); }
  }, [api, fail, id, request, state.conversation, state.direction, state.loading, state.loadingPage, state.nextCursor]);
  const updateRead = useCallback((response: MessagingReadResponse) => setState((current) => current.id === id && current.conversation && compareSequence(response.lastReadSequence, current.conversation.lastReadSequence) >= 0 ? { ...current, conversation: { ...current.conversation, lastReadSequence: response.lastReadSequence, unreadCount: response.unreadCount } } : current), [id]);
  const append = useCallback((message: MessagingMessage) => setState((current) => current.id === message.conversationId ? { ...current, messages: mergeMessages(current.messages, [message]).slice(-300) } : current), []);
  const revoke = useCallback((expected: string) => {
    if (currentId.current !== expected) return;
    cancel("conversation"); cancel("history-page"); cancel("read");
    setState({ ...empty(expected), loading: false, unavailable: true });
  }, [cancel]);
  const effective = state.id === id ? state : empty(id);
  const first = effective.messages[0];
  const readReady = effective.anchoredUnread || effective.direction === "older" && (!effective.nextCursor || !!first && compareSequence(first.sequence, String(BigInt(effective.conversation?.lastReadSequence ?? "0") + BigInt(1))) <= 0);
  return { ...effective, refresh, loadPage, updateRead, append, revoke, readReady };
}
