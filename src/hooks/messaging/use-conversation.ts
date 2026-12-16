"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MessagingConversation, MessagingMessage, MessagingReadResponse } from "../../../shared/messaging";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, MessagingClientError, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { compareSequence, mergeMessages } from "../../lib/messaging/client/formatting";
import { advanceLoadedBoundary, historyWindowLimit, mergeHistoryWindow } from "../../lib/messaging/client/live-state";
import { useRequestScope } from "./use-request-scope";
import { waitForOwnedPromise } from "../../lib/messaging/client/request-ownership";
import { emptyReceiptEvidence, retainReceiptEvidence, type ReceiptEvidence } from "../../lib/messaging/client/receipt-evidence";
import type { MessagingReceiptWitness } from "../../../shared/messaging-receipts";

type State = { id: string | null; conversation: MessagingConversation | null; messages: readonly MessagingMessage[]; receiptEvidence: ReceiptEvidence; nextCursor: string | null; direction: "older" | "newer"; anchoredUnread: boolean; loading: boolean; loadingPage: boolean; error: string | null; pageError: string | null; unavailable: boolean; boundary: string; latestKnown: string; hasNewer: boolean; windowVersion: number };
const empty = (id: string | null): State => ({ id, conversation: null, messages: [], receiptEvidence: emptyReceiptEvidence(), nextCursor: null, direction: "older", anchoredUnread: false, loading: !!id, loadingPage: false, error: null, pageError: null, unavailable: false, boundary: "0", latestKnown: "0", hasNewer: false, windowVersion: 0 });
const greater = (first: string, second: string) => compareSequence(first, second) >= 0 ? first : second;

export function useConversation(api: MessagingClient, id: string | null, onError: (error: unknown) => void, onLostAccess: (id: string) => void, enabled = true) {
  const { request, cancel } = useRequestScope();
  const currentId = useRef(id);
  const generation = useRef(0);
  const accessVersion = useRef(0);
  const busy = useRef<"initial" | "page" | "live" | null>(null);
  const idle = useRef<{ promise: Promise<void>; resolve(): void } | null>(null);
  const followingLatest = useRef(true);
  const latestWindow = useRef(true);
  const initialRequest = useRef<Promise<void> | null>(null);
  const metadataVersion = useRef(0);
  const locals = useRef(new Map<string, MessagingMessage>());
  const [state, setState] = useState<State>(() => empty(id));
  const current = useRef(state);
  const commit = useCallback((update: (value: State) => State, page?: { items: readonly MessagingMessage[]; receiptProof?: MessagingReceiptWitness | null }) => { let next = update(current.current); if (page || next.messages !== current.current.messages) next = { ...next, receiptEvidence: retainReceiptEvidence(next.receiptEvidence, next.messages, page) }; current.current = next; setState(next); }, []);
  const releaseIdle = useCallback(() => { const waiting = idle.current; idle.current = null; waiting?.resolve(); }, []);
  const waitForIdle = useCallback(async (signal?: AbortSignal) => {
    if (!idle.current) { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); idle.current = { promise, resolve }; }
    const waiting = idle.current;
    let abort: () => void = () => undefined;
    try { await new Promise<void>((resolve, reject) => { abort = () => reject(new DOMException("Request cancelled", "AbortError")); waiting.promise.then(resolve); if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true }); }); }
    finally { signal?.removeEventListener("abort", abort); }
  }, []);
  const cancelHistory = useCallback(() => { cancel("conversation"); cancel("history-page"); cancel("live-history"); }, [cancel]);
  useLayoutEffect(() => {
    const localMessages = locals.current;
    const ownedGeneration = generation;
    const ownedAccessVersion = accessVersion;
    currentId.current = id; generation.current++; accessVersion.current++; busy.current = null; releaseIdle(); followingLatest.current = true; latestWindow.current = true; initialRequest.current = null; localMessages.clear();
    return () => { ownedGeneration.current++; ownedAccessVersion.current++; busy.current = null; releaseIdle(); localMessages.clear(); cancelHistory(); };
  }, [cancelHistory, id, releaseIdle]);
  const fail = useCallback((error: unknown, expectedId: string, page = false) => {
    if (isAbort(error) || currentId.current !== expectedId) return;
    onError(error);
    if (unavailableError(error)) { generation.current++; accessVersion.current++; cancelHistory(); busy.current = null; releaseIdle(); locals.current.clear(); onLostAccess(expectedId); commit(() => ({ ...empty(expectedId), loading: false, unavailable: true })); }
    else commit((value) => ({ ...value, loading: false, loadingPage: false, ...(page ? { pageError: safeErrorMessage(error) } : { error: safeErrorMessage(error) }) }));
  }, [cancelHistory, commit, onError, onLostAccess, releaseIdle]);
  const confirmLocals = useCallback((messages: readonly MessagingMessage[]) => { const last = messages.at(-1); if (last) for (const [key, message] of locals.current) if (compareSequence(message.sequence, last.sequence) <= 0) locals.current.delete(key); }, []);
  const loadInitial = useCallback(async () => {
    if (!id || currentId.current !== id) return;
    const expected = ++generation.current; cancelHistory(); busy.current = "initial"; releaseIdle();
    const metadataAtStart = metadataVersion.current;
    commit((value) => value.id === id ? { ...value, loading: true, error: null, unavailable: false } : empty(id));
    try {
      const { detail, history } = await request("conversation", async (signal) => { const [detail, history] = await Promise.all([api.conversation(id, signal), api.messages(id, { signal })]); return { detail, history }; });
      if (generation.current !== expected || currentId.current !== id) return;
      const loaded = mergeMessages([], history.items);
      const boundary = loaded.at(-1)?.sequence ?? "0";
      if (loaded.length && advanceLoadedBoundary(String(BigInt(loaded[0].sequence) - BigInt(1)), loaded) !== boundary) throw new MessagingClientError(503);
      confirmLocals(loaded);
      latestWindow.current = true;
      commit((value) => {
        const previous = value.id === id ? value.conversation : null;
        const metadata = previous && (metadataVersion.current > metadataAtStart || compareSequence(previous.readAccessGeneration, detail.conversation.readAccessGeneration) > 0) ? previous : detail.conversation;
        const read = previous && compareSequence(previous.lastReadSequence, detail.conversation.lastReadSequence) > 0 ? previous : compareSequence(detail.conversation.lastReadSequence, metadata.lastReadSequence) > 0 ? detail.conversation : metadata;
        const conversation = { ...metadata, lastReadSequence: read.lastReadSequence, unreadCount: read.unreadCount };
        return { ...empty(id), conversation, messages: mergeMessages(loaded, [...locals.current.values()]).slice(-historyWindowLimit), nextCursor: history.nextCursor, loading: false, boundary, latestKnown: greater(boundary, value.id === id ? value.latestKnown : "0"), hasNewer: compareSequence(value.id === id ? value.latestKnown : "0", boundary) > 0, windowVersion: value.windowVersion + 1 };
      }, history);
    } catch (error) { if (generation.current === expected) fail(error, id); throw error; }
    finally { if (generation.current === expected) { busy.current = null; releaseIdle(); } }
  }, [api, cancelHistory, commit, confirmLocals, fail, id, releaseIdle, request]);
  const initial = useCallback((signal?: AbortSignal, join = false): Promise<void> => {
    if (join && initialRequest.current) return waitForOwnedPromise(initialRequest.current, signal);
    const promise = loadInitial(); initialRequest.current = promise;
    const complete = () => { if (initialRequest.current === promise) initialRequest.current = null; };
    void promise.then(complete, complete); return waitForOwnedPromise(promise, signal);
  }, [loadInitial]);
  useEffect(() => { if (!enabled) return; void initial(undefined, true).catch(() => undefined); return () => { initialRequest.current = null; cancelHistory(); }; }, [cancelHistory, enabled, initial]);
  const refresh = useCallback(() => { void initial().catch(() => undefined); }, [initial]);
  const jumpToLatest = useCallback(async () => { followingLatest.current = true; await initial().catch(() => undefined); }, [initial]);
  const ensureSnapshot = useCallback((signal?: AbortSignal) => !id || current.current.id === id && current.current.conversation && !current.current.loading && !current.current.error ? Promise.resolve() : initial(signal, true), [id, initial]);
  const reconcile = useCallback(async function reconcileHistory(latestSequence?: string, signal?: AbortSignal): Promise<boolean> {
    if (!id || currentId.current !== id || signal?.aborted || current.current.unavailable) return false;
    if (latestSequence) commit((value) => value.id === id ? { ...value, latestKnown: greater(value.latestKnown, latestSequence), hasNewer: compareSequence(latestSequence, value.boundary) > 0 || value.hasNewer } : value);
    if (latestSequence && compareSequence(latestSequence, current.current.boundary) <= 0) return false;
    if (busy.current) { const owner = generation.current; await waitForIdle(signal); if (owner !== generation.current || currentId.current !== id || signal?.aborted) return false; return reconcileHistory(undefined, signal); }
    if (current.current.id !== id || !current.current.conversation) return false;
    const expected = generation.current;
    busy.current = "live";
    let continuation = false;
    let deferred = false;
    const abort = () => cancel("live-history"); signal?.addEventListener("abort", abort, { once: true });
    try {
      for (let page = 0; page < 3; page++) {
        const snapshot = current.current;
        if (snapshot.messages.length >= historyWindowLimit && !followingLatest.current) { deferred = true; commit((value) => ({ ...value, hasNewer: true })); break; }
        const response = await request("live-history", (ownedSignal) => api.messages(id, { afterSequence: snapshot.boundary, signal: ownedSignal }));
        if (currentId.current !== id || generation.current !== expected || signal?.aborted) return false;
        const loaded = mergeMessages([], response.items);
        const boundary = advanceLoadedBoundary(snapshot.boundary, loaded);
        if (loaded.length && boundary !== loaded.at(-1)!.sequence) throw new MessagingClientError(503);
        const result = mergeHistoryWindow(current.current.messages, loaded, followingLatest.current, current.current.conversation!.lastReadSequence, current.current.direction === "newer");
        if (result.deferred) { deferred = true; commit((value) => ({ ...value, hasNewer: true })); break; }
        confirmLocals(loaded);
        commit((value) => {
          const trimmed = result.messages[0]?.sequence !== value.messages[0]?.sequence && result.messages.length >= historyWindowLimit;
          return { ...value, messages: result.messages, boundary, latestKnown: greater(value.latestKnown, boundary), nextCursor: value.direction === "newer" ? response.nextCursor : trimmed ? result.messages[0]?.sequence ?? value.nextCursor : value.nextCursor, hasNewer: response.nextCursor !== null || compareSequence(value.latestKnown, boundary) > 0, pageError: null };
        }, response);
        continuation = loaded.length > 0 && (response.nextCursor !== null || compareSequence(current.current.latestKnown, boundary) > 0);
        if (!response.nextCursor || !loaded.length) break;
      }
      return followingLatest.current && continuation && !deferred;
    } catch (error) { if (generation.current === expected) fail(error, id, true); throw error; }
    finally { signal?.removeEventListener("abort", abort); if (generation.current === expected) { busy.current = null; releaseIdle(); } }
  }, [api, cancel, commit, confirmLocals, fail, id, releaseIdle, request, waitForIdle]);
  const reconcileRecovery = useCallback(async (latestSequence: string | undefined, signal: AbortSignal): Promise<boolean> => {
    if (latestSequence && latestWindow.current && followingLatest.current && BigInt(latestSequence) - BigInt(current.current.boundary) > BigInt(historyWindowLimit)) {
      await initial(signal, true);
      return compareSequence(current.current.latestKnown, current.current.boundary) > 0;
    }
    return reconcile(latestSequence, signal);
  }, [initial, reconcile]);
  const loadPage = useCallback(async (firstUnread = false) => {
    const snapshot = current.current;
    if (!id || currentId.current !== id || busy.current || snapshot.loading || !snapshot.conversation || (!snapshot.nextCursor && !firstUnread)) return;
    const expected = generation.current; busy.current = "page";
    const direction = firstUnread ? "newer" : snapshot.direction;
    const afterSequence = firstUnread ? snapshot.conversation.lastReadSequence : direction === "newer" ? snapshot.nextCursor! : undefined;
    commit((value) => ({ ...value, loadingPage: true, pageError: null }));
    try {
      const response = await request("history-page", (signal) => api.messages(id, { signal, ...(afterSequence === undefined ? { beforeSequence: snapshot.nextCursor! } : { afterSequence }) }));
      if (generation.current !== expected || currentId.current !== id) return;
      confirmLocals(response.items);
      commit((value) => {
        const merged = firstUnread ? mergeMessages([], response.items) : mergeMessages(value.messages, response.items);
        const messages = direction === "older" ? merged.slice(0, historyWindowLimit) : merged.slice(-historyWindowLimit);
        const boundary = firstUnread ? response.items.at(-1)?.sequence ?? afterSequence! : direction === "newer" ? advanceLoadedBoundary(value.boundary, response.items) : messages.filter((message) => compareSequence(message.sequence, value.boundary) <= 0).at(-1)?.sequence ?? value.boundary;
        const droppedUnread = direction === "newer" && merged.slice(0, Math.max(0, merged.length - historyWindowLimit)).some((message) => compareSequence(message.sequence, value.conversation!.lastReadSequence) > 0);
        latestWindow.current = !firstUnread && latestWindow.current && compareSequence(boundary, value.boundary) >= 0;
        return { ...value, messages, boundary, nextCursor: response.nextCursor, direction, anchoredUnread: direction === "newer" && !droppedUnread, loadingPage: false, hasNewer: direction === "newer" && response.nextCursor !== null || compareSequence(value.latestKnown, boundary) > 0 };
      }, response);
    } catch (error) { if (generation.current === expected) fail(error, id, true); }
    finally { if (generation.current === expected) { busy.current = null; releaseIdle(); } }
  }, [api, commit, confirmLocals, fail, id, releaseIdle, request]);
  const updateRead = useCallback((response: MessagingReadResponse) => {
    commit((value) => {
      if (value.id !== id || !value.conversation || compareSequence(response.lastReadSequence, value.conversation.lastReadSequence) <= 0) return value;
      metadataVersion.current++;
      return { ...value, conversation: { ...value.conversation, lastReadSequence: response.lastReadSequence, unreadCount: response.unreadCount } };
    });
  }, [commit, id]);
  const applyConversation = useCallback((conversation: MessagingConversation, latestSequence?: string) => {
    if (currentId.current !== conversation.id) return;
    commit((value) => {
      if (value.id !== conversation.id || value.unavailable) return value;
      if (latestSequence && compareSequence(latestSequence, value.latestKnown) < 0) return value;
      metadataVersion.current++;
      const previous = value.conversation;
      if (previous && compareSequence(conversation.readAccessGeneration, previous.readAccessGeneration) < 0) return value;
      const metadata = previous && compareSequence(previous.lastReadSequence, conversation.lastReadSequence) > 0 ? { ...conversation, lastReadSequence: previous.lastReadSequence, unreadCount: previous.unreadCount } : conversation;
      return { ...value, conversation: metadata, latestKnown: latestSequence ? greater(value.latestKnown, latestSequence) : value.latestKnown, hasNewer: value.hasNewer || !!latestSequence && compareSequence(latestSequence, value.boundary) > 0 };
    });
  }, [commit]);
  const append = useCallback((message: MessagingMessage) => {
    if (currentId.current !== message.conversationId) return;
    locals.current.set(message.id, message); if (locals.current.size > 50) locals.current.delete(locals.current.keys().next().value!);
    commit((value) => {
      if (value.id !== message.conversationId || value.unavailable) return value;
      const merged = mergeHistoryWindow(value.messages, [message], followingLatest.current, value.conversation?.lastReadSequence ?? "0", value.direction === "newer");
      return { ...value, messages: merged.messages, latestKnown: greater(value.latestKnown, message.sequence), hasNewer: value.hasNewer || merged.deferred };
    });
  }, [commit]);
  const revoke = useCallback((expected: string) => { if (currentId.current !== expected) return; generation.current++; accessVersion.current++; cancelHistory(); busy.current = null; releaseIdle(); locals.current.clear(); commit(() => ({ ...empty(expected), loading: false, unavailable: true })); }, [cancelHistory, commit, releaseIdle]);
  const getAccessVersion = useCallback(() => accessVersion.current, []);
  const updateReadAccessGeneration = useCallback((expectedId: string, readAccessGeneration: string) => {
    if (currentId.current !== expectedId) return;
    commit((value) => {
      if (!value.conversation || value.id !== expectedId || value.unavailable || compareSequence(readAccessGeneration, value.conversation.readAccessGeneration) <= 0) return value;
      metadataVersion.current++;
      return { ...value, conversation: { ...value.conversation, readAccessGeneration } };
    });
  }, [commit]);
  const setFollowingLatest = useCallback((value: boolean) => { followingLatest.current = value; }, []);
  const getReceiptWindow = useCallback(() => {
    const value = current.current;
    if (value.id !== currentId.current || !value.conversation || value.conversation.conversationType !== "direct" || value.unavailable || value.loading || !value.messages.length) return undefined;
    const first = BigInt(value.messages[0].sequence), last = BigInt(value.messages.at(-1)!.sequence);
    const from = last - first < BigInt(300) ? first : followingLatest.current ? last - BigInt(299) : first;
    return { conversationId: value.conversation.id, fromSequence: String(from), toSequence: String(last - from < BigInt(300) ? last : from + BigInt(299)) };
  }, []);
  const effective = state.id === id ? state : empty(id);
  const first = effective.messages[0];
  const readReady = effective.anchoredUnread || effective.direction === "older" && (!effective.nextCursor || !!first && compareSequence(first.sequence, String(BigInt(effective.conversation?.lastReadSequence ?? "0") + BigInt(1))) <= 0);
  return { ...effective, refresh, jumpToLatest, reconcile, reconcileRecovery, ensureSnapshot, applyConversation, setFollowingLatest, loadPage, updateRead, append, revoke, getAccessVersion, updateReadAccessGeneration, readReady, getReceiptWindow };
}
