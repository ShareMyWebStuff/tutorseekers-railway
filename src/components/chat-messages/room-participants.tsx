"use client";

import { useSyncExternalStore, type RefObject } from "react";
import { X } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import type { useRoomOccupancy } from "./use-room-occupancy";

type Occupancy = ReturnType<typeof useRoomOccupancy>;
const desktopSnapshot = () => typeof window !== "undefined" && !!window.matchMedia?.("(min-width: 1280px)").matches;
const subscribeDesktop = (listener: () => void) => {
  const query = window.matchMedia?.("(min-width: 1280px)"); query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
};
export const roomOccupancyExplanation = "Online figures include permitted members who choose to share when they are viewing this room.";
export function roomOccupancyLabel(occupancy: Pick<Occupancy, "status" | "summary">): string {
  return occupancy.status === "available" && occupancy.summary ? `${occupancy.summary.onlineCount} online`
    : occupancy.status === "checking" ? "Checking who's online…" : occupancy.status === "reconnecting" ? "Updating online information…" : "Online information is temporarily unavailable.";
}
export function RoomOnlineButton({ occupancy, open, onClick, trigger }: { occupancy: Occupancy; open: boolean; onClick(): void; trigger: RefObject<HTMLButtonElement | null> }) {
  return <div className="min-w-0"><Button ref={trigger} type="button" variant="ghost" className="min-h-11 max-w-full justify-start gap-2 px-2 text-left text-xs" aria-expanded={open} aria-controls="room-online-participants" aria-describedby="room-online-explanation" onClick={onClick}>
    {occupancy.status === "available" && <span className="size-2 shrink-0 rounded-full bg-emerald-700" aria-hidden="true" />}<span className="min-w-0 whitespace-normal">{roomOccupancyLabel(occupancy)}</span>
  </Button><span id="room-online-explanation" className="sr-only">{roomOccupancyExplanation}</span></div>;
}
function People({ occupancy }: { occupancy: Occupancy }) {
  const summary = occupancy.summary;
  return <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain">
    <p className="text-xs leading-relaxed text-muted-foreground">{roomOccupancyExplanation}</p>
    {summary && !summary.sharing && <p className="rounded-lg bg-secondary p-3 text-xs leading-relaxed">You’re not sharing your presence in chat rooms. <a href="/account#privacy-settings" className="font-semibold underline underline-offset-4">Privacy settings</a></p>}
    {!summary ? <p role="status" className="text-sm">{roomOccupancyLabel(occupancy)}</p>
      : summary.onlineCount === 0 ? <p className="text-sm leading-relaxed">No one is currently sharing their presence in this room.</p>
        : <>
          {summary.onlineCount === 1 && summary.sharing && <p className="text-xs leading-relaxed">You’re the only person currently sharing your presence.</p>}
          {occupancy.participants.length > 0 && <><p className="text-xs text-muted-foreground">Showing {occupancy.offset + 1}–{occupancy.offset + occupancy.participants.length} of {summary.onlineCount}</p><ul aria-label="People currently sharing room presence" className="space-y-3">{occupancy.participants.map(person => <li key={person.participantId} className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold" aria-hidden="true">{person.displayName.trim().split(/\s+/u).slice(0, 2).map(word => [...word][0]).join("").toLocaleUpperCase()}</span>
            <div className="min-w-0"><p className="break-words text-sm font-medium [overflow-wrap:anywhere]">{person.displayName}{person.isSelf && <span className="ml-1 text-xs font-normal text-muted-foreground">(You)</span>}</p>{person.roomRole !== "member" && <p className="text-xs text-muted-foreground">{person.roomRole === "owner" ? "Owner" : "Moderator"}</p>}</div>
          </li>)}</ul></>}
          {occupancy.loading && <p role="status" className="text-xs">Updating online information…</p>}
          {occupancy.error && <div className="space-y-2"><p role="status" className="text-xs">{occupancy.error}</p><Button type="button" variant="outline" disabled={occupancy.loading} className="min-h-11" onClick={occupancy.retry}>Try online information again</Button></div>}
          <div className="flex flex-wrap gap-2">{occupancy.offset > 0 && <Button type="button" variant="ghost" disabled={occupancy.loading} className="min-h-11" onClick={occupancy.first}>Start of list</Button>}{occupancy.nextCursor && <Button type="button" variant="outline" disabled={occupancy.loading} className="min-h-11" onClick={occupancy.next}>Next 50 people</Button>}</div>
        </>}
  </div>;
}
export function RoomParticipantsPanel({ occupancy, open, ready, changeOpen, trigger }: { occupancy: Occupancy; open: boolean; ready: boolean; changeOpen(value: boolean): void; trigger: RefObject<HTMLButtonElement | null> }) {
  const desktop = useSyncExternalStore(subscribeDesktop, desktopSnapshot, () => false);
  const close = () => { changeOpen(false); trigger.current?.focus({ preventScroll: true }); };
  const title = occupancy.summary ? `People online (${occupancy.summary.onlineCount})` : "People online";
  if (desktop) return open && ready ? <aside id="room-online-participants" aria-labelledby="room-online-title" className="flex min-h-0 w-[280px] shrink-0 flex-col gap-4 rounded-2xl border border-border bg-card p-4"><div className="flex items-center justify-between gap-2"><h2 id="room-online-title" className="font-semibold">{title}</h2><Button type="button" variant="ghost" aria-label="Close people online" className="size-11 shrink-0 p-0" onClick={close}><X className="size-4" aria-hidden="true" /></Button></div><People occupancy={occupancy} /></aside> : null;
  return <Dialog open={open && ready} onOpenChange={changeOpen}><DialogContent id="room-online-participants" className="inset-y-0 left-auto right-0 ml-auto mr-0 h-[100dvh] max-h-[100dvh] w-[min(100vw,380px)] rounded-none pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:inset-y-0 sm:left-auto sm:right-0 sm:top-0 sm:w-[380px] sm:max-w-[380px] sm:translate-x-0 sm:translate-y-0 sm:rounded-none" onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus({ preventScroll: true }); }}>
    <div className="flex items-start justify-between gap-2"><DialogTitle>{title}</DialogTitle><Button type="button" variant="ghost" aria-label="Close people online" className="size-11 shrink-0 p-0" onClick={close}><X className="size-5" aria-hidden="true" /></Button></div>
    <DialogDescription>Permitted members currently sharing their room presence.</DialogDescription><People occupancy={occupancy} />
  </DialogContent></Dialog>;
}
