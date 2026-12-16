"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { RefreshCw, Search, ShieldCheck, X } from "lucide-react";
import type { MessagingConversationSummary, MessagingFolder } from "../../../shared/messaging";
import { Button } from "../ui/button";
import { exactTimestamp, listTimestamp, participantNames, roleLabel } from "../../lib/messaging/client/formatting";
import { EmptyState, fieldClass, MemberAvatar, MessagingSkeleton, Progress } from "./common";
import { useVisiblePresenceRows } from "../../hooks/messaging/use-visible-presence-rows";
import { PresenceIndicator } from "../presence/presence-indicator";
import { MessageReceiptStatus } from "./message-receipt-status";
import { latestOutgoingReceiptStatus } from "../../lib/messaging/client/receipt-status";
import type { MessagingConversationReceipts } from "../../../shared/messaging-receipts";

export function ConversationList({ items, selectedId, folder, search, onFolder, onSearch, onSelect, onRefresh, loading, loadingMore, nextCursor, onLoadMore, error, previousCursor = null, loadingNewer = false, onLoadNewer, onVisiblePresence, receiptFor }: {
  items: readonly MessagingConversationSummary[]; selectedId: string | null; folder: MessagingFolder; search: string;
  onFolder(folder: MessagingFolder): void; onSearch(search: string): void; onSelect(id: string): void; onRefresh(): void;
  loading: boolean; loadingMore: boolean; nextCursor: string | null; onLoadMore(): void; error: string | null;
  previousCursor?: string | null; loadingNewer?: boolean; onLoadNewer?(): void;
  onVisiblePresence?(ids: readonly string[]): void;
  receiptFor?(id: string): MessagingConversationReceipts | undefined;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  useVisiblePresenceRows(viewport, items, onVisiblePresence);
  const anchor = useRef<{ id: string; offset: number; top: number } | null>(null);
  const filter = JSON.stringify([folder, search]);
  const previousFilter = useRef(filter);
  const recordAnchor = useCallback(() => {
    const element = viewport.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const row = Array.from(element.querySelectorAll<HTMLElement>("[data-conversation-id]")).find((item) => { const box = item.getBoundingClientRect(); return box.bottom > bounds.top && box.top < bounds.bottom; });
    anchor.current = row?.dataset.conversationId ? { id: row.dataset.conversationId, offset: row.getBoundingClientRect().top - bounds.top, top: element.scrollTop } : null;
  }, []);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    if (previousFilter.current !== filter) { element.scrollTop = 0; previousFilter.current = filter; }
    else if (anchor.current) {
      const previous = anchor.current;
      const row = Array.from(element.querySelectorAll<HTMLElement>("[data-conversation-id]")).find((item) => item.dataset.conversationId === previous.id);
      element.scrollTop = row ? element.scrollTop + row.getBoundingClientRect().top - element.getBoundingClientRect().top - previous.offset : previous.top;
    }
    recordAnchor();
  }, [filter, items, previousCursor, recordAnchor]);
  const emptyTitle = search.trim() ? "No matching conversations found." : folder === "unread" ? "You're all caught up." : folder === "archived" ? "You have no archived conversations." : "No messages yet";
  return <section aria-label="Conversation inbox" className="flex min-h-0 min-w-0 flex-1 flex-col">
    <div className="shrink-0 border-b border-border/70 px-4 pb-3 pt-4">
      <div className="flex gap-2"><div className="relative min-w-0 flex-1"><label htmlFor="conversation-search" className="sr-only">Search messages</label><Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" /><input id="conversation-search" type="search" value={search} onChange={(event) => onSearch(event.target.value)} placeholder="Search messages" className={`${fieldClass} pl-9 pr-10`} maxLength={100} autoComplete="off" />{search && <button type="button" aria-label="Clear conversation search" onClick={() => onSearch("")} className="absolute right-0 top-0 flex size-11 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-ring"><X aria-hidden="true" className="size-4" /></button>}</div><Button type="button" variant="ghost" onClick={onRefresh} disabled={loading} aria-label="Refresh messages" className="size-11 border border-border bg-white"><RefreshCw aria-hidden="true" className={loading ? "animate-spin motion-reduce:animate-none" : ""} /></Button></div>
      <div role="group" aria-label="Conversation filters" className="mt-3 flex gap-1 rounded-lg bg-ink-navy/5 p-1">{(["all", "unread", "archived"] as const).map((value) => <button key={value} type="button" aria-pressed={folder === value} onClick={() => onFolder(value)} className={`min-h-10 flex-1 rounded-md px-3 text-sm font-medium capitalize outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 ${folder === value ? "bg-white text-ink-navy shadow-sm" : "text-muted-foreground hover:bg-white/60"}`}>{value === "all" ? "All" : value === "unread" ? "Unread" : "Archived"}</button>)}</div>
    </div>
    {error && <div className="border-b border-border bg-warm-ivory px-4 py-3 text-sm" role="alert"><p>{error}</p><button type="button" onClick={onRefresh} className="mt-1 min-h-9 font-medium underline underline-offset-4">Retry loading messages</button></div>}
    <div ref={viewport} tabIndex={0} aria-label="Conversation list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]" data-testid="conversation-scroll" onScroll={recordAnchor}>
      {previousCursor && <div className="p-4 text-center"><Button type="button" variant="outline" onClick={onLoadNewer} disabled={loading || loadingMore || loadingNewer} className="min-h-11 w-full">{loadingNewer ? <Progress>Loading newer conversations…</Progress> : "Load newer conversations"}</Button></div>}
      {loading && items.length === 0 ? <MessagingSkeleton /> : items.length === 0 && nextCursor ? <p role="status" className="px-5 py-8 text-center text-sm text-muted-foreground">More conversations are available. Load more to continue.</p> : items.length === 0 ? <EmptyState title={emptyTitle}>{!search && folder === "all" ? "Your conversations will appear here." : undefined}</EmptyState> : <ul aria-label="Conversations" className="divide-y divide-border/55">{items.map((item) => {
        const name = participantNames(item.participants);
        const unread = BigInt(item.unreadCount) > BigInt(0);
        const others = item.participants.filter((participant) => !participant.isCurrentUser);
        return <li key={item.id}><button type="button" data-conversation-id={item.id} aria-current={selectedId === item.id ? "true" : undefined} onClick={() => onSelect(item.id)} className={`flex w-full min-w-0 gap-3 px-4 py-4 text-left outline-none transition-colors focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${selectedId === item.id ? "bg-ink-navy/7 shadow-[inset_3px_0_0_var(--ink-navy)]" : "bg-white hover:bg-warm-ivory"}`}>
          <span className="relative h-11 shrink-0"><MemberAvatar name={name} />{item.conversationType === "direct" && others[0] && <PresenceIndicator conversationId={item.id} participantId={others[0].userId} name={others[0].name} overlay />}</span><span className="min-w-0 flex-1"><span className="flex items-start justify-between gap-2"><span className={`truncate text-sm ${unread ? "font-bold" : "font-semibold"}`}>{name}</span>{item.lastMessageAt && <time dateTime={item.lastMessageAt} aria-label={exactTimestamp(item.lastMessageAt)} className="shrink-0 pt-0.5 text-[11px] text-muted-foreground">{listTimestamp(item.lastMessageAt)}</time>}</span><span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{item.conversationType === "supervised" ? <span className="inline-flex items-center gap-1"><ShieldCheck aria-hidden="true" className="size-3" />Supervised conversation</span> : roleLabel(others[0]?.role ?? null)}</span><span className={`mt-1 block truncate text-sm ${unread ? "font-semibold" : "font-medium"}`}>{item.subject}</span><span className="mt-1 flex items-start gap-2">{item.preview?.isOwn && <span className="inline-flex w-16 shrink-0 pt-0.5"><MessageReceiptStatus status={item.conversationType === "direct" ? latestOutgoingReceiptStatus(receiptFor?.(item.id), item.preview.messageId, item.preview.sequence) : "sent"} /></span>}<span className="line-clamp-2 min-w-0 flex-1 break-words text-xs leading-relaxed text-muted-foreground">{item.preview?.isOwn ? "You: " : ""}{item.preview?.body ?? "Open conversation"}</span>{unread && <span aria-label={`${item.unreadCount} unread messages`} className="mt-0.5 flex min-w-5 shrink-0 items-center justify-center rounded-full bg-ink-navy px-1.5 py-0.5 text-[10px] font-bold text-white">{BigInt(item.unreadCount) > BigInt(99) ? "99+" : item.unreadCount}</span>}</span></span>
        </button></li>;
      })}</ul>}
      {nextCursor && <div className="p-4 text-center"><Button type="button" variant="outline" onClick={onLoadMore} disabled={loading || loadingMore || loadingNewer} className="min-h-11 w-full">{loadingMore ? <Progress>Loading conversations…</Progress> : "Load more conversations"}</Button></div>}
    </div>
  </section>;
}
