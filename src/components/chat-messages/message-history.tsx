"use client";

import type { RoomChatMessage } from "@/lib/chat-rooms/message-types";
import type { ReactNode } from "react";

export type ChatClock = Readonly<{ now: number; timeZone: string }> | null;
const dayKey = (value: string | number, zone: string) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: zone }).format(new Date(value));
const dayOrdinal = (value: string | number, zone: string) => {
  const parts = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "numeric", year: "numeric", timeZone: zone }).formatToParts(new Date(value));
  const part = (name: string) => Number(parts.find(value => value.type === name)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
};

export function roomMessageDate(value: string, clock: ChatClock): string {
  const zone = clock?.timeZone ?? "UTC", key = dayKey(value, zone);
  if (clock && key === dayKey(clock.now, zone)) return "Today";
  if (clock && dayOrdinal(value, zone) === dayOrdinal(clock.now, zone) - 86_400_000) return "Yesterday";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: zone }).format(new Date(value));
}

export function RoomMessageHistory({ messages, clock, provisional = false, firstUnreadId, actions }: { messages: readonly RoomChatMessage[]; clock: ChatClock; provisional?: boolean; firstUnreadId?: string | null; actions?(message: RoomChatMessage): ReactNode }) {
  const zone = clock?.timeZone ?? "UTC";
  return <>{messages.map((message, index) => {
    const initials = message.displayName.trim().split(/\s+/u).filter(Boolean).slice(0, 2).map(part => [...part][0]).join("").toLocaleUpperCase("en-GB") || "M";
    const fullTime = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: zone, timeZoneName: "short" }).format(new Date(message.createdAt));
    const shortTime = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: zone }).format(new Date(message.createdAt));
    const separator = index === 0 || dayKey(messages[index - 1].createdAt, zone) !== dayKey(message.createdAt, zone);
    return <div key={message.id} className="min-w-0 space-y-3">
      {separator && !provisional && <p className="my-4 text-center text-xs font-medium text-muted-foreground">{roomMessageDate(message.createdAt, clock)}</p>}
      {!provisional && !message.removed && !message.isOwnMessage && message.id === firstUnreadId && <div role="separator" aria-label="New messages" data-unread-divider={message.id} className="my-3 flex items-center gap-3 text-xs font-semibold text-ink-navy"><span aria-hidden="true" className="h-px flex-1 bg-beacon-gold" /><span>New messages</span><span aria-hidden="true" className="h-px flex-1 bg-beacon-gold" /></div>}
      <article data-message-id={message.id} data-own={message.isOwnMessage ? "true" : "false"} data-removed={message.removed ? "true" : "false"} aria-label={message.removed ? "Removed message" : `Message from ${message.displayName}`} className={`flex min-w-0 items-end gap-2 ${message.isOwnMessage ? "justify-end" : "justify-start"}`}>
        {!message.isOwnMessage && !message.removed && <span aria-hidden="true" className="mb-1 flex size-8 shrink-0 items-center justify-center rounded-full bg-soft-honey/70 text-xs font-semibold text-ink-navy">{initials}</span>}
        <div className={`min-w-0 max-w-[85%] space-y-2 rounded-2xl px-3 py-2.5 shadow-sm sm:max-w-[75%] sm:px-4 ${message.isOwnMessage ? "rounded-br-sm bg-beacon-gold text-ink-navy" : "rounded-bl-sm border border-border bg-secondary/65 text-foreground"}`}>
          {!message.removed && <p className="break-words text-xs font-semibold [overflow-wrap:anywhere]">{message.displayName}{message.isOwnMessage ? " · You" : ""}</p>}
          <p className="break-words text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{message.removed ? "This message has been removed by a moderator." : message.body}</p>
          <p className="text-right text-[11px] text-ink-navy/75"><time dateTime={message.createdAt} title={fullTime} aria-label={fullTime}>{shortTime}{clock ? "" : " UTC"}</time>{provisional ? " · Sent; checking history" : ""}</p>
        </div>
        {!provisional && !message.isOwnMessage && !message.removed && actions?.(message)}
      </article>
    </div>;
  })}</>;
}
