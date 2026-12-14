"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MessagingConversation, MessagingMessage, MessagingReadResponse } from "../../../shared/messaging";
import { compareSequence, dateLabel, exactTimestamp, messageTime } from "../../lib/messaging/client/formatting";
import { contiguousDisplayedSequence } from "../../lib/messaging/client/read-progress";
import { Button } from "../ui/button";
import { Progress } from "./common";

function visibleBounds(element: HTMLElement | null) {
  if (!element || document.visibilityState !== "visible" || element.closest('[aria-hidden="true"], [inert]')) return null;
  const rectangle = element.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const bounds = { top: Math.max(rectangle.top, viewportTop), bottom: Math.min(rectangle.bottom, viewportTop + (viewport?.height ?? window.innerHeight)), left: Math.max(rectangle.left, viewportLeft), right: Math.min(rectangle.right, viewportLeft + (viewport?.width ?? window.innerWidth)) };
  return bounds.bottom > bounds.top && bounds.right > bounds.left ? bounds : null;
}

export function MessageHistory({ conversation, messages, nextCursor, direction, readReady, loadingPage, pageError, onLoadPage, onRefresh, onRead }: {
  conversation: MessagingConversation; messages: readonly MessagingMessage[]; nextCursor: string | null; direction: "older" | "newer"; readReady: boolean; loadingPage: boolean; pageError: string | null;
  onLoadPage(firstUnread?: boolean): void; onRefresh(): void; onRead(sequence: string): Promise<MessagingReadResponse | null>;
}) {
  const root = useRef<HTMLDivElement>(null);
  const seen = useRef(new Set<string>());
  const points = useRef(new Map<string, { start: boolean; end: boolean }>());
  const readTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastRequested = useRef(conversation.lastReadSequence);
  const [firstRead] = useState(conversation.lastReadSequence);
  const [readError, setReadError] = useState(false);
  const snapshot = useRef<{ first: string | null; last: string | null; height: number; top: number; direction: string }>({ first: null, last: null, height: 0, top: 0, direction });
  useLayoutEffect(() => {
    const element = root.current;
    if (!element || messages.length === 0) return;
    const previous = snapshot.current;
    const first = messages[0].sequence;
    const last = messages[messages.length - 1].sequence;
    if (previous.first === null || previous.direction !== direction) {
      const marker = element.querySelector<HTMLElement>('[data-first-unread="true"]');
      element.scrollTop = direction === "newer" ? 0 : marker && readReady ? Math.max(0, marker.offsetTop - element.offsetTop - 16) : BigInt(conversation.unreadCount) > BigInt(0) ? 0 : element.scrollHeight;
    } else if (compareSequence(first, previous.first) < 0) element.scrollTop = previous.top + element.scrollHeight - previous.height;
    else if (previous.last && compareSequence(last, previous.last) > 0 && messages[messages.length - 1].sender.isCurrentUser) element.scrollTop = element.scrollHeight;
    snapshot.current = { first, last, height: element.scrollHeight, top: element.scrollTop, direction };
  }, [conversation.unreadCount, direction, messages, readReady]);
  const requestRead = useCallback(() => {
    if (!visibleBounds(root.current)) return;
    const sequence = contiguousDisplayedSequence(messages, conversation.lastReadSequence, seen.current, readReady);
    if (compareSequence(sequence, conversation.lastReadSequence) <= 0 || compareSequence(sequence, lastRequested.current) <= 0) return;
    clearTimeout(readTimer.current);
    readTimer.current = setTimeout(() => {
      if (!visibleBounds(root.current)) return;
      lastRequested.current = sequence;
      void onRead(sequence).then((response) => { if (!response) { lastRequested.current = conversation.lastReadSequence; setReadError(true); } else setReadError(false); });
    }, 450);
  }, [conversation.lastReadSequence, messages, onRead, readReady]);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const currentSequences = new Set(messages.map((message) => message.sequence));
    for (const sequence of seen.current) if (!currentSequences.has(sequence)) seen.current.delete(sequence);
    for (const sequence of points.current.keys()) if (!currentSequences.has(sequence)) points.current.delete(sequence);
    const mark = (point: HTMLElement) => {
      const bounds = visibleBounds(element);
      if (!bounds) return;
      const rectangle = point.getBoundingClientRect();
      if (rectangle.top < bounds.top || rectangle.bottom > bounds.bottom || rectangle.left < bounds.left || rectangle.right > bounds.right) return;
      const sequence = point.dataset.readSequence;
      if (!sequence) return;
      const visibility = points.current.get(sequence) ?? { start: false, end: false };
      visibility[point.dataset.readPoint === "start" ? "start" : "end"] = true;
      points.current.set(sequence, visibility);
      if (visibility.start && visibility.end) seen.current.add(sequence);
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
    const visibility = () => { if (document.visibilityState === "visible") measure(); else clearTimeout(readTimer.current); };
    element.addEventListener("scroll", measure, { passive: true });
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("focusin", measure);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, { passive: true });
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    measure();
    return () => { observer?.disconnect(); element.removeEventListener("scroll", measure); document.removeEventListener("visibilitychange", visibility); document.removeEventListener("focusin", measure); window.removeEventListener("resize", measure); window.removeEventListener("scroll", measure); window.visualViewport?.removeEventListener("resize", measure); window.visualViewport?.removeEventListener("scroll", measure); clearTimeout(readTimer.current); };
  }, [messages, requestRead]);
  const firstUnread = messages.find((message) => compareSequence(message.sequence, firstRead) > 0 && !message.sender.isCurrentUser)?.id;
  return <>
    {!readReady && BigInt(conversation.unreadCount) > BigInt(0) && <div className="shrink-0 border-b border-border bg-soft-honey/15 px-4 py-2.5 text-sm sm:px-6"><p>Earlier unread messages are not loaded yet.</p><button type="button" onClick={() => onLoadPage(true)} disabled={loadingPage} className="min-h-9 font-semibold underline underline-offset-4">Go to first unread</button></div>}
    <div ref={root} tabIndex={0} aria-label="Message history" className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain bg-warm-ivory/65 px-4 py-5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6" onScroll={() => { if (root.current) snapshot.current = { ...snapshot.current, top: root.current.scrollTop, height: root.current.scrollHeight }; }}>
      {direction === "older" && nextCursor && <div className="mb-5 text-center"><Button type="button" variant="outline" onClick={() => onLoadPage()} disabled={loadingPage} className="min-h-11 bg-white px-4">{loadingPage ? <Progress>Loading earlier messages…</Progress> : "Load earlier messages"}</Button></div>}
      {pageError && <div role="alert" className="mb-4 rounded-lg border border-destructive/25 bg-white p-3 text-sm"><p>{pageError}</p><button type="button" onClick={() => onLoadPage()} className="mt-1 min-h-9 font-medium underline underline-offset-4">Retry loading messages</button></div>}
      <ol className="space-y-3" aria-label="Conversation messages">{messages.map((message, index) => {
        const previous = messages[index - 1];
        const date = dateLabel(message.createdAt);
        const own = message.sender.isCurrentUser;
        const showDate = !previous || dateLabel(previous.createdAt) !== date;
        return <li key={message.id} className="min-w-0" data-first-unread={message.id === firstUnread ? "true" : undefined}>
          {showDate && <div className="my-5 flex items-center gap-3"><span className="h-px flex-1 bg-border/60" /><span className="text-[11px] font-medium text-muted-foreground">{date}</span><span className="h-px flex-1 bg-border/60" /></div>}
          {message.id === firstUnread && BigInt(firstRead) < BigInt(message.sequence) && <p className="my-4 text-center text-[11px] font-semibold uppercase tracking-wide text-ink-navy/70">New messages</p>}
          <article aria-label={`Message from ${own ? "you" : message.sender.name}`} className={`flex min-w-0 flex-col ${own ? "items-end" : "items-start"}`}>
            <div className={`relative max-w-[90%] rounded-xl px-4 py-3 sm:max-w-[78%] ${own ? "rounded-br-sm border border-ink-navy/10 bg-ink-navy/9" : "rounded-bl-sm border border-border/65 bg-white"}`}>
              <span data-read-sequence={message.sequence} data-read-point="start" aria-hidden="true" className="pointer-events-none absolute left-0 top-0 h-px w-px" />
              {!own && (!previous || previous.sender.userId !== message.sender.userId) && <p className="mb-1.5 text-xs font-semibold">{message.sender.name}</p>}
              <p className="whitespace-pre-wrap break-words text-[14px] leading-[1.65] [overflow-wrap:anywhere]">{message.body}</p>
              <time dateTime={message.createdAt} aria-label={exactTimestamp(message.createdAt)} title={exactTimestamp(message.createdAt)} className="mt-1.5 block text-right text-[10px] text-muted-foreground">{messageTime(message.createdAt)}</time>
              <span data-read-sequence={message.sequence} data-read-point="end" aria-hidden="true" className="pointer-events-none absolute bottom-0 left-0 h-px w-px" />
            </div>
          </article>
        </li>;
      })}</ol>
      {direction === "newer" && nextCursor && <div className="mt-5 text-center"><Button type="button" variant="outline" onClick={() => onLoadPage()} disabled={loadingPage} className="min-h-11 bg-white px-4">{loadingPage ? <Progress>Loading messages…</Progress> : "Load newer messages"}</Button></div>}
      {direction === "newer" && <div className="mt-3 text-center"><button type="button" onClick={onRefresh} className="min-h-10 text-xs font-medium underline underline-offset-4">Jump to latest messages</button></div>}
      {readError && <div role="status" className="mt-4 rounded-lg border border-border bg-white p-3 text-xs"><p>We could not save your read position.</p><button type="button" className="min-h-9 font-medium underline underline-offset-4" onClick={requestRead}>Retry saving read position</button></div>}
    </div>
  </>;
}
