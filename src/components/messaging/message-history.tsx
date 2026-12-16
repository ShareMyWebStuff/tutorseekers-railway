"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import type { MessagingConversation, MessagingMessage, MessagingReadResponse } from "../../../shared/messaging";
import { compareSequence, dateLabel, exactTimestamp, messageTime } from "../../lib/messaging/client/formatting";
import { contiguousDisplayedSequence } from "../../lib/messaging/client/read-progress";
import { captureHistoryViewport, preserveHistoryViewport, type HistoryViewport } from "../../lib/messaging/client/history-viewport";
import { Button } from "../ui/button";
import { Progress } from "./common";
import { MessageReceiptStatus } from "./message-receipt-status";
import { outgoingReceiptStatus } from "../../lib/messaging/client/receipt-status";
import { boundedObservedRead, observeReadWitness } from "../../lib/messaging/client/receipt-evidence";
import type { MessagingConversationReceipts, MessagingReceiptWitness } from "../../../shared/messaging-receipts";

function visibleBounds(element: HTMLElement | null) {
  if (!element || document.visibilityState !== "visible" || element.closest('[aria-hidden="true"], [inert]')) return null;
  const rectangle = element.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const bounds = { top: Math.max(rectangle.top, viewportTop), bottom: Math.min(rectangle.bottom, viewportTop + (viewport?.height ?? window.innerHeight)), left: Math.max(rectangle.left, viewportLeft), right: Math.min(rectangle.right, viewportLeft + (viewport?.width ?? window.innerWidth)) };
  return bounds.bottom > bounds.top && bounds.right > bounds.left ? bounds : null;
}

export function MessageHistory({ conversation, messages, nextCursor, direction, readReady, loadingPage, pageError, onLoadPage, onRefresh, onRead, hasNewer = false, onJumpToLatest, onFollowingLatestChanged, ownSentMessageId, accessPending = false, receiptProofs, receipts }: {
  conversation: MessagingConversation; messages: readonly MessagingMessage[]; nextCursor: string | null; direction: "older" | "newer"; readReady: boolean; loadingPage: boolean; pageError: string | null;
  onLoadPage(firstUnread?: boolean): void; onRefresh(): void; onRead(sequence: string, proofs?: readonly MessagingReceiptWitness[]): Promise<MessagingReadResponse | null>;
  hasNewer?: boolean; onJumpToLatest?(): Promise<void> | void; onFollowingLatestChanged?(following: boolean): void; ownSentMessageId?: string | null;
  accessPending?: boolean;
  receiptProofs?: ReadonlyMap<string, MessagingReceiptWitness>; receipts?: MessagingConversationReceipts;
}) {
  const root = useRef<HTMLDivElement>(null);
  const seen = useRef(new Set<string>());
  const points = useRef(new Map<string, { start: boolean; end: boolean }>());
  const observedWitnesses = useRef(new Map<string, MessagingReceiptWitness | null>());
  const readTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastRequested = useRef(conversation.lastReadSequence);
  const [firstRead] = useState(conversation.lastReadSequence);
  const [readError, setReadError] = useState(false);
  const [following, setFollowing] = useState(true);
  const [newCount, setNewCount] = useState(0);
  const [jumping, setJumping] = useState(false);
  const jumpingNow = useRef(false);
  const [announcement, setAnnouncement] = useState({ revision: 0, text: "" });
  const pending = useRef(new Map<string, string>());
  const followingCallback = useRef(onFollowingLatestChanged);
  const displayedHighWater = useRef<string | null>(null);
  const forcedJump = useRef(false);
  const localSent = useRef<string | null>(null);
  const frame = useRef<number | null>(null);
  const mounted = useRef(false);
  const newer = useRef(hasNewer);
  const protectedHistory = useRef(accessPending);
  const snapshot = useRef<{ first: string | null; last: string | null; ids: Set<string>; position: HistoryViewport | null; direction: string }>({ first: null, last: null, ids: new Set(), position: null, direction });
  useLayoutEffect(() => { followingCallback.current = onFollowingLatestChanged; newer.current = hasNewer; }, [hasNewer, onFollowingLatestChanged]);
  useLayoutEffect(() => { protectedHistory.current = accessPending; }, [accessPending]);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; if (frame.current !== null) window.cancelAnimationFrame(frame.current); }; }, []);
  const recordPosition = useCallback(() => {
    const element = root.current;
    if (!element || protectedHistory.current) return;
    const position = captureHistoryViewport(element);
    snapshot.current.position = position;
    setFollowing(position.nearBottom);
    followingCallback.current?.(position.nearBottom);
    if (position.nearBottom && visibleBounds(element) && !newer.current && pending.current.size) { pending.current.clear(); setNewCount(0); }
  }, []);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element || accessPending || messages.length === 0) return;
    const previous = snapshot.current;
    const first = messages[0].sequence;
    const last = messages[messages.length - 1].sequence;
    const ids = new Set(messages.map((message) => message.id));
    const prepended = previous.first !== null && compareSequence(first, previous.first) < 0;
    const incoming = displayedHighWater.current === null ? [] : messages.filter((message) => !previous.ids.has(message.id) && !message.sender.isCurrentUser && compareSequence(message.sequence, displayedHighWater.current!) > 0);
    const visible = visibleBounds(element) !== null;
    const sentHere = ownSentMessageId && localSent.current !== ownSentMessageId && ids.has(ownSentMessageId);
    if (visible && forcedJump.current) element.scrollTop = element.scrollHeight;
    else if (previous.first === null || previous.direction !== direction) {
      const marker = element.querySelector<HTMLElement>('[data-first-unread="true"]');
      element.scrollTop = direction === "newer" ? 0 : marker && readReady ? Math.max(0, marker.offsetTop - element.offsetTop - 16) : BigInt(conversation.unreadCount) > BigInt(0) ? 0 : element.scrollHeight;
    } else if (visible && (sentHere || !prepended && previous.position?.nearBottom && compareSequence(last, previous.last!) > 0)) element.scrollTop = element.scrollHeight;
    else if (previous.position) preserveHistoryViewport(element, previous.position);
    if (sentHere) localSent.current = ownSentMessageId;
    if (displayedHighWater.current === null || compareSequence(last, displayedHighWater.current) > 0) displayedHighWater.current = last;
    for (const id of pending.current.keys()) if (!ids.has(id)) pending.current.delete(id);
    for (const message of incoming) pending.current.set(message.id, message.sequence);
    if (incoming.length) setAnnouncement((value) => ({ revision: value.revision + 1, text: incoming.length === 1 ? "New message received." : `${incoming.length} new messages received.` }));
    snapshot.current = { first, last, ids, position: captureHistoryViewport(element), direction };
    setNewCount(pending.current.size);
    recordPosition();
  }, [accessPending, conversation.unreadCount, direction, messages, ownSentMessageId, readReady, recordPosition]);
  const loadPage = (firstUnread?: boolean) => onLoadPage(firstUnread);
  const jumpToLatest = async () => {
    if (jumpingNow.current) return;
    jumpingNow.current = true;
    forcedJump.current = true; setJumping(true); followingCallback.current?.(true);
    try { if (onJumpToLatest) await onJumpToLatest(); else onRefresh(); }
    catch { forcedJump.current = false; }
    finally {
      if (mounted.current) frame.current = window.requestAnimationFrame(() => {
        frame.current = null;
        if (!mounted.current) return;
        if (root.current && !newer.current) { root.current.scrollTop = root.current.scrollHeight; root.current.focus({ preventScroll: true }); }
        forcedJump.current = false; jumpingNow.current = false; setJumping(false); recordPosition();
      });
    }
  };
  const requestRead = useCallback(() => {
    if (protectedHistory.current || !visibleBounds(root.current)) return;
    const displayed = contiguousDisplayedSequence(messages, conversation.lastReadSequence, seen.current, readReady);
    const { sequence, proofs } = boundedObservedRead(messages, observedWitnesses.current, conversation.lastReadSequence, displayed);
    if (compareSequence(sequence, conversation.lastReadSequence) <= 0 || compareSequence(sequence, lastRequested.current) <= 0) return;
    clearTimeout(readTimer.current);
    readTimer.current = setTimeout(() => {
      if (protectedHistory.current || !visibleBounds(root.current)) return;
      lastRequested.current = sequence;
      void onRead(sequence, proofs).then((response) => { if (!response) { lastRequested.current = conversation.lastReadSequence; setReadError(true); } else setReadError(false); });
    }, 450);
  }, [conversation.lastReadSequence, messages, onRead, readReady]);
  useEffect(() => {
    const element = root.current;
    if (!element || accessPending) return;
    const currentSequences = new Set(messages.map((message) => message.sequence));
    for (const sequence of seen.current) if (!currentSequences.has(sequence)) seen.current.delete(sequence);
    for (const sequence of points.current.keys()) if (!currentSequences.has(sequence)) points.current.delete(sequence);
    for (const sequence of observedWitnesses.current.keys()) if (!currentSequences.has(sequence)) observedWitnesses.current.delete(sequence);
    const mark = (point: HTMLElement) => {
      if (protectedHistory.current) return;
      const bounds = visibleBounds(element);
      if (!bounds) return;
      const rectangle = point.getBoundingClientRect();
      if (rectangle.top < bounds.top || rectangle.bottom > bounds.bottom || rectangle.left < bounds.left || rectangle.right > bounds.right) return;
      const sequence = point.dataset.readSequence;
      if (!sequence) return;
      const observedMessage = messages.find((item) => item.sequence === sequence);
      if (observedMessage && !observedMessage.sender.isCurrentUser) observeReadWitness(observedWitnesses.current, sequence, receiptProofs?.get(observedMessage.id));
      const visibility = points.current.get(sequence) ?? { start: false, end: false };
      visibility[point.dataset.readPoint === "start" ? "start" : "end"] = true;
      points.current.set(sequence, visibility);
      if (visibility.start && visibility.end) {
        seen.current.add(sequence);
        const previousPending = pending.current.size;
        for (const [id, pendingSequence] of pending.current) if (pendingSequence === sequence) pending.current.delete(id);
        if (previousPending !== pending.current.size) setNewCount(pending.current.size);
      }
    };
    const measure = () => {
      const bounds = visibleBounds(element);
      if (!bounds) return;
      for (const point of element.querySelectorAll<HTMLElement>("[data-read-point]")) {
        const rectangle = point.getBoundingClientRect();
        if (rectangle.top >= bounds.top && rectangle.bottom <= bounds.bottom && rectangle.left >= bounds.left && rectangle.right <= bounds.right) mark(point);
      }
      requestRead();
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => { for (const entry of entries) if (entry.isIntersecting) mark(entry.target as HTMLElement); requestRead(); }, { root: element, threshold: 1 });
    for (const point of element.querySelectorAll<HTMLElement>("[data-read-point]")) observer?.observe(point);
    const visibility = () => { if (document.visibilityState === "visible") { recordPosition(); measure(); } else clearTimeout(readTimer.current); };
    element.addEventListener("scroll", measure, { passive: true });
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("focusin", measure);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, { passive: true });
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    measure();
    return () => { observer?.disconnect(); element.removeEventListener("scroll", measure); document.removeEventListener("visibilitychange", visibility); document.removeEventListener("focusin", measure); window.removeEventListener("resize", measure); window.removeEventListener("scroll", measure); window.visualViewport?.removeEventListener("resize", measure); window.visualViewport?.removeEventListener("scroll", measure); clearTimeout(readTimer.current); };
  }, [accessPending, messages, receiptProofs, recordPosition, requestRead]);
  const firstUnread = messages.find((message) => compareSequence(message.sequence, firstRead) > 0 && !message.sender.isCurrentUser)?.id;
  return <>
    {!accessPending && !readReady && BigInt(conversation.unreadCount) > BigInt(0) && <div className="shrink-0 border-b border-border bg-soft-honey/15 px-4 py-2.5 text-sm sm:px-6"><p>Earlier unread messages are not loaded yet.</p><button type="button" onClick={() => loadPage(true)} disabled={loadingPage} className="min-h-9 font-semibold underline underline-offset-4">Go to first unread</button></div>}
    <div ref={root} tabIndex={0} aria-label="Message history" data-following-latest={following ? "true" : "false"} className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain bg-warm-ivory/65 px-4 py-5 outline-none [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6" onScroll={recordPosition}>
      {accessPending ? <p role="status" className="text-sm text-muted-foreground">Checking conversation access…</p> : <>
      {direction === "older" && nextCursor && <div className="mb-5 text-center"><Button type="button" variant="outline" onClick={() => loadPage()} disabled={loadingPage} className="min-h-11 bg-white px-4">{loadingPage ? <Progress>Loading earlier messages…</Progress> : "Load earlier messages"}</Button></div>}
      {pageError && <div role="alert" className="mb-4 rounded-lg border border-destructive/25 bg-white p-3 text-sm"><p>{pageError}</p><button type="button" onClick={() => onLoadPage()} className="mt-1 min-h-9 font-medium underline underline-offset-4">Retry loading messages</button></div>}
      <ol className="space-y-3" aria-label="Conversation messages">{messages.map((message, index) => {
        const previous = messages[index - 1];
        const date = dateLabel(message.createdAt);
        const own = message.sender.isCurrentUser;
        const showDate = !previous || dateLabel(previous.createdAt) !== date;
        return <li key={message.id} className="min-w-0" data-message-id={message.id} data-message-sequence={message.sequence} data-first-unread={message.id === firstUnread ? "true" : undefined}>
          {showDate && <div className="my-5 flex items-center gap-3"><span className="h-px flex-1 bg-border/60" /><span className="text-[11px] font-medium text-muted-foreground">{date}</span><span className="h-px flex-1 bg-border/60" /></div>}
          {message.id === firstUnread && BigInt(firstRead) < BigInt(message.sequence) && <p className="my-4 text-center text-[11px] font-semibold uppercase tracking-wide text-ink-navy/70">New messages</p>}
          <article aria-label={`Message from ${own ? "you" : message.sender.name}`} className={`flex min-w-0 flex-col ${own ? "items-end" : "items-start"}`}>
            <div className={`relative max-w-[90%] rounded-xl px-4 py-3 sm:max-w-[78%] ${own ? "rounded-br-sm border border-ink-navy/10 bg-ink-navy/9" : "rounded-bl-sm border border-border/65 bg-white"}`}>
              <span data-read-sequence={message.sequence} data-read-point="start" aria-hidden="true" className="pointer-events-none absolute left-0 top-0 h-px w-px" />
              {!own && (!previous || previous.sender.userId !== message.sender.userId) && <p className="mb-1.5 text-xs font-semibold">{message.sender.name}</p>}
              <p data-message-content className="whitespace-pre-wrap break-words text-[14px] leading-[1.65] [overflow-wrap:anywhere]">{message.body}</p>
              <div className="mt-1.5 flex items-center justify-end gap-2"><time dateTime={message.createdAt} aria-label={exactTimestamp(message.createdAt)} title={exactTimestamp(message.createdAt)} className="text-[10px] text-muted-foreground">{messageTime(message.createdAt)}</time>{own && <MessageReceiptStatus status={outgoingReceiptStatus(message, receipts) ?? "sent"} />}</div>
              <span data-read-sequence={message.sequence} data-read-point="end" aria-hidden="true" className="pointer-events-none absolute bottom-0 left-0 h-px w-px" />
            </div>
          </article>
        </li>;
      })}</ol>
      {direction === "newer" && nextCursor && <div className="mt-5 text-center"><Button type="button" variant="outline" onClick={() => loadPage()} disabled={loadingPage} className="min-h-11 bg-white px-4">{loadingPage ? <Progress>Loading messages…</Progress> : "Load newer messages"}</Button></div>}
      {direction === "newer" && <div className="mt-3 text-center"><button type="button" onClick={() => void jumpToLatest()} disabled={jumping} className="min-h-10 text-xs font-medium underline underline-offset-4">Jump to latest messages</button></div>}
      {readError && <div role="status" className="mt-4 rounded-lg border border-border bg-white p-3 text-xs"><p>We could not save your read position.</p><button type="button" className="min-h-9 font-medium underline underline-offset-4" onClick={requestRead}>Retry saving read position</button></div>}
      </>}
    </div>
    {!accessPending && (hasNewer || newCount > 0) && <div className="flex shrink-0 justify-center border-t border-border bg-warm-ivory px-4 py-2"><Button type="button" onClick={() => void jumpToLatest()} disabled={jumping} className="min-h-10 gap-2 rounded-full px-4 text-sm"><span>{jumping ? "Loading new messages…" : hasNewer ? "New messages" : `${newCount} new ${newCount === 1 ? "message" : "messages"}`}</span><ArrowDown aria-hidden="true" className="size-4" /></Button></div>}
    <p className="sr-only" aria-live="polite" aria-atomic="true" data-testid="new-message-announcement"><span key={announcement.revision}>{accessPending ? "" : announcement.text}</span></p>
  </>;
}
