"use client";
/* eslint-disable @next/next/no-html-link-for-pages -- Protected unread navigation obtains fresh server authority. */

import type { RoomUnreadRoom, RoomUnreadRoomPage } from "../../../shared/chat-room-unread";
import { GroupUnreadBadge, useChatUnread, useRoomUnreadCount } from "./unread-provider";

function UnreadRoom({ room }: { room: RoomUnreadRoom }) {
  const count = useRoomUnreadCount(room.roomId);
  // A currently authorised global projection grants the title/link's display.
  // A reset or absent membership conceals it while authority is rechecked.
  if (count === null || BigInt(count) === BigInt(0)) return null;
  return <article data-unread-room={room.roomId} className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-5" aria-labelledby={`unread-room-${room.roomId}`}>
    <h2 id={`unread-room-${room.roomId}`} className="break-words text-lg font-semibold [overflow-wrap:anywhere]">{room.name}</h2>
    <p className="flex items-center gap-2 text-sm" aria-label={`${count} unread messages`}><GroupUnreadBadge count={count} /><span>{count} unread {count === "1" ? "message" : "messages"}</span></p>
    {room.status !== "active" && <p className="text-sm text-muted-foreground">{room.status === "archived" ? "Archived · read only" : "Locked · read only"}</p>}
    <a className="mt-auto inline-flex min-h-11 items-center justify-center rounded-lg bg-ink-navy px-4 py-2 text-sm font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring" aria-label={`Open ${room.name} chat`} href={`/chat-rooms/${room.roomId}/chat`}>Open chat</a>
  </article>;
}

/** Twelve cards register interests in the existing one-request summary owner;
 * rendering another card never creates an individual HTTP/database request. */
export function UnreadRoomList({ page, hasCursor }: { page: RoomUnreadRoomPage; hasCursor: boolean }) {
  const state = useChatUnread(), ids = new Set(page.items.map(room => room.roomId));
  const visible = state.rooms.filter(room => ids.has(room.roomId) && BigInt(room.count) > BigInt(0));
  return <section className="space-y-5" aria-label="Your unread room conversations">
    <p role="status" aria-live="polite" className="text-sm text-muted-foreground">{state.total === null ? "Checking current unread rooms…"
      : page.items.length === 0 ? "There are no unread rooms on this page."
        : visible.length === 0 ? "These rooms have been read or their availability has changed. Refresh to check other unread rooms."
          : `Showing ${visible.length} ${visible.length === 1 ? "room" : "rooms"} on this page.`}</p>
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{page.items.map(room => <UnreadRoom key={room.roomId} room={room} />)}</div>
    <nav aria-label="Unread room pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
      <a href="/chat-rooms/unread" className="inline-flex min-h-11 items-center rounded-lg px-3 py-2 text-sm font-medium underline underline-offset-4">{hasCursor ? "First page" : "Refresh unread rooms"}</a>
      {page.nextCursor && <a href={`/chat-rooms/unread?cursor=${encodeURIComponent(page.nextCursor)}`} className="inline-flex min-h-11 items-center rounded-lg px-3 py-2 text-sm font-medium underline underline-offset-4">Next page</a>}
    </nav>
  </section>;
}
