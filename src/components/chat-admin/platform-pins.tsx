"use client";

import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { pinRequests } from "../chat-messages/pin-controller";
import { useRoomManagementPresentationReady } from "../chat-rooms/session-boundary";
import { Button } from "../ui/button";
import { useChatAdminScope } from "./session-boundary";
import { panelClass } from "./presentation";

type Choice = { preview: string; pinned: boolean; createdAt: string; selection: string };
type Review = { items: Choice[]; expires: number };

function parseReview(data: unknown): Review | undefined {
  if (!data || typeof data !== "object" || !("expires" in data) || typeof data.expires !== "number" ||
      !Number.isSafeInteger(data.expires) || data.expires <= Date.now() || !("items" in data) ||
      !Array.isArray(data.items) || data.items.length > 30) return;
  const items: Choice[] = [];
  for (const item of data.items) {
    if (!item || typeof item.preview !== "string" || [...item.preview].length > 160 || typeof item.pinned !== "boolean" ||
        typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt)) ||
        typeof item.selection !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(item.selection)) return;
    items.push({ preview: item.preview, createdAt: item.createdAt, pinned: item.pinned, selection: item.selection });
  }
  return { items, expires: data.expires };
}

export function PlatformPins({ roomId }: { roomId: string }) {
  const scope = useChatAdminScope();
  const ready = useRoomManagementPresentationReady();
  const [controller] = useState(() => pinRequests<Review, Choice>({
    empty: { items: [], expires: 0 }, scope: "admin-pins:" + scope, manualReview: true,
    send: (signal, choice) => fetch(`/api/admin/chat-rooms/${roomId}/pins`, {
      method: choice ? "PATCH" : "POST", cache: "no-store", credentials: "same-origin", redirect: "error", signal,
      headers: { "Content-Type": "application/json", "X-Chat-Administration-Scope": scope },
      body: JSON.stringify(choice ? { selection: choice.selection } : { purpose: "platform_pin_review" })
    }),
    parse: parseReview,
    accepts: (review, choice) => review.expires > Date.now() && review.items.includes(choice),
    success: choice => choice.pinned ? "Message unpinned." : "Message pinned.",
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => {
    if (!ready) return;
    controller.start(() => window.location.reload());
    return controller.stop;
  }, [controller, ready]);
  useLayoutEffect(() => {
    if (!state.expires) return;
    const timer = setTimeout(controller.retire, Math.max(0, state.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [controller, state.expires]);

  return <section aria-labelledby="platform-pins" className={panelClass + " space-y-3"}>
    <h2 id="platform-pins" className="text-xl font-semibold">Pinned messages</h2>
    <p className="text-sm">Review eligible pins and previews from the last ten messages sent within 24 hours.
      Only use this review to manage platform pins. Each review is logged and closes within two minutes.</p>
    {state.expires && ready ? <>
      {["Current pins", "Recent messages"].map((label, index) => {
        const items = state.items.filter(item => item.pinned === (index === 0));
        return <div key={label}>
          <h3 className="font-semibold">{label}</h3>
          {!items.length && <p className="text-sm">No eligible messages.</p>}
          <ul className="divide-y">{items.map(item => <li key={item.selection} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="min-w-0 flex-1 text-sm">
              <time dateTime={item.createdAt} className="text-xs text-muted-foreground">{new Date(item.createdAt).toUTCString()}</time>
              <p dir="auto" className="[overflow-wrap:anywhere]">{item.preview}</p>
            </div>
            <Button type="button" variant="outline" disabled={state.busy || state.sendBlocked}
              onClick={() => void controller.submit(item)}>{item.pinned ? "Unpin message" : "Pin message"}</Button>
          </li>)}</ul>
        </div>;
      })}
      <Button variant="outline" type="button" onClick={controller.retire}>Close review</Button>
    </> : <Button type="button" disabled={!ready || state.busy || state.readBlocked} onClick={controller.retry}>Review messages to manage pins</Button>}
    <p role="status" className="text-sm">{state.feedback || (state.failed && "Review unavailable.")}
      {state.readBlocked && " Please wait before reviewing messages again."}
      {state.sendBlocked && " Please wait before changing pins again."}</p>
  </section>;
}
