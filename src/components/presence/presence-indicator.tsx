"use client";

import { usePresenceStatus } from "./presence-provider";

export function PresenceIndicator({ conversationId, participantId, name, overlay = false, enabled = true }: { conversationId: string; participantId: string | null; name: string; overlay?: boolean; enabled?: boolean }) {
  const received = usePresenceStatus(conversationId, participantId);
  const status = enabled ? received : null;
  if (!status || !participantId) return overlay ? null : <span aria-hidden="true" className="inline-block w-[3.25rem]" />;
  const label = status === "online" ? "Online" : status === "away" ? "Away" : "Offline";
  const colour = status === "online" ? "bg-green-600" : status === "away" ? "bg-amber-600" : "bg-slate-400";
  return <span data-presence-participant-id={participantId} data-presence-status={status} aria-label={`${name}: ${label}`} className={overlay ? `absolute bottom-0 right-0 size-2.5 rounded-full border-2 border-white ${colour}` : "inline-flex w-[3.25rem] items-center gap-1 pl-1 align-baseline text-[10px] text-muted-foreground"}>
    {overlay ? <span className="sr-only">{label}</span> : <><span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${colour}`} /><span>{label}</span></>}
  </span>;
}
