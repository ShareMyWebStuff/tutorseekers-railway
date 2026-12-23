"use client";

import type { RoomChatMessage } from "@/lib/chat-rooms/message-types";
import {Bookmark,Pin} from "lucide-react";
import type { ReactNode } from "react";

function MessageBody({message}:{message:RoomChatMessage}){
  if(!message.mentions?.length)return message.body;
  const parts:ReactNode[]=[];
  let offset=0;
  for(const item of message.mentions){
    parts.push(message.body.slice(offset,item.start));
    parts.push(<mark key={item.start} className={item.isCurrentUser
      ?"rounded bg-beacon-gold px-1 font-bold text-ink-navy underline":"rounded bg-secondary px-1 font-semibold text-foreground"}>
      <bdi>@{item.label}</bdi>{item.isCurrentUser&&<span className="sr-only"> mentioned you</span>}
    </mark>);
    offset=item.end;
  }
  return <>{parts}{message.body.slice(offset)}</>;
}
export type ChatClock = Readonly<{ now: number; timeZone: string }> | null;
const dayFormatter = (zone: string) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: zone });
const dayKey = (value: string | number, zone: string) => dayFormatter(zone).format(new Date(value));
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

export function RoomMessageHistory({ messages, clock, provisional = false,provisionalIds, firstUnreadId, actions,ownActions,viewOriginal,pinnedIds,savedIds,reactions,files }: { files?(message:RoomChatMessage):ReactNode; savedIds?:ReadonlySet<string>; reactions?(message:RoomChatMessage):ReactNode; pinnedIds?:ReadonlySet<string>; messages: readonly RoomChatMessage[]; clock: ChatClock; provisional?: boolean;provisionalIds?:ReadonlySet<string>; firstUnreadId?: string | null; actions?(message: RoomChatMessage): ReactNode;ownActions?(message:RoomChatMessage):ReactNode;viewOriginal?(id:string):void }) {
  const zone = clock?.timeZone ?? "UTC";
  const full = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: zone, timeZoneName: "short" });
  const short = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: zone });
  const day = dayFormatter(zone);
  const days = messages.map(message => day.format(new Date(message.createdAt)));
  return <>{messages.map((message, index) => {
    const pending=provisional||provisionalIds?.has(message.id)===true;
    const initials = message.displayName.trim().split(/\s+/u).filter(Boolean).slice(0, 2).map(part => [...part][0]).join("").toLocaleUpperCase("en-GB") || "M";
    const date = new Date(message.createdAt);
    const fullTime = full.format(date);
    const shortTime = short.format(date);
    const separator = index === 0 || days[index - 1] !== days[index];
    return <div key={message.id} className="min-w-0 space-y-3">
      {separator && !pending && <p className="my-4 text-center text-xs font-medium text-muted-foreground">{roomMessageDate(message.createdAt, clock)}</p>}
      {!pending && !message.removed && !message.isOwnMessage && message.id === firstUnreadId && <div role="separator" aria-label="New messages" data-unread-divider={message.id} className="my-3 flex items-center gap-3 text-xs font-semibold text-ink-navy"><span aria-hidden="true" className="h-px flex-1 bg-beacon-gold" /><span>New messages</span><span aria-hidden="true" className="h-px flex-1 bg-beacon-gold" /></div>}
      <article data-message-id={message.id} data-own={message.isOwnMessage ? "true" : "false"} data-removed={message.removed ? "true" : "false"} aria-label={message.removed ? "Removed message" : `Message from ${message.displayName}`} className={`flex min-w-0 items-end gap-2 ${message.isOwnMessage ? "justify-end" : "justify-start"}`}>
        {!message.isOwnMessage && !message.removed && <span aria-hidden="true" className="mb-1 flex size-8 shrink-0 items-center justify-center rounded-full bg-soft-honey/70 text-xs font-semibold text-ink-navy">{initials}</span>}
        <div className={`min-w-0 max-w-[85%] space-y-2 rounded-2xl px-3 py-2.5 shadow-sm sm:max-w-[75%] sm:px-4 ${message.isOwnMessage ? "rounded-br-sm bg-beacon-gold text-ink-navy" : "rounded-bl-sm border border-border bg-secondary/65 text-foreground"}`}>
          {!message.removed && <p className="break-words text-xs font-semibold [overflow-wrap:anywhere]">{message.displayName}{message.isOwnMessage ? " · You" : ""}</p>}
          {!message.removed&&savedIds?.has(message.id)&&<span className="inline-flex items-center gap-1 text-xs font-medium"><Bookmark aria-hidden="true" className="size-4 fill-beacon-gold"/>Saved</span>}
          {!message.removed&&pinnedIds?.has(message.id)&&<span className="inline-flex items-center gap-1 text-xs font-medium"><Pin className="size-3" aria-hidden="true"/>Pinned message</span>}
          {!message.removed&&message.replyTo&&<div data-message-quote className="min-w-0 rounded-lg border-l-4 border-ink-navy/40 bg-background/65 text-foreground">
            {message.replyTo.status==="available"?<button type="button" className="min-h-11 w-full min-w-0 rounded-lg p-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2" aria-label={`View original message from ${message.replyTo.displayName}`} disabled={!viewOriginal} onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()} onClick={()=>{if(message.replyTo?.status==="available")viewOriginal?.(message.replyTo.id);}}><span className="block break-words text-xs font-semibold [overflow-wrap:anywhere]">Reply to {message.replyTo.displayName}</span><span className="block break-words text-xs [overflow-wrap:anywhere]">{message.replyTo.preview}</span></button>:<p className="p-2 text-xs">Original message unavailable</p>}
          </div>}
          <p className="break-words text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{message.removed ? "This message has been removed by a moderator." : <MessageBody message={message}/>}</p>
          {!message.removed&&files?.(message)}
          {!pending&&!message.removed&&reactions?.(message)}
          <p className="text-right text-[11px] text-ink-navy/75">{!!message.editRevision&&!message.removed&&<span>Edited · </span>}<time dateTime={message.createdAt} title={fullTime} aria-label={fullTime}>{shortTime}{clock ? "" : " UTC"}</time>{pending ? " · Sent; checking history" : ""}</p>
        </div>
        {!message.removed&&(message.isOwnMessage?ownActions?.(message):!pending&&actions?.(message))}
      </article>
    </div>;
  })}</>;
}
