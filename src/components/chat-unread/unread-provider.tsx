"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useSyncExternalStore, useCallback, type ReactNode } from "react";
import { authClient } from "../../lib/auth-client";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";
import { isRoomUnreadChangedEvent } from "../../../shared/realtime/room-unread-events";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { createUnreadSummaryController, groupUnreadBadge, UnreadSummaryError, type UnreadSummaryController, type UnreadSummaryClock } from "../../lib/chat-rooms/client/unread-summary";

const idle = createUnreadSummaryController({ load: async () => { throw new Error("Unauthenticated unread load"); } });
const Context = createContext<UnreadSummaryController>(idle);

export function ChatUnreadProvider({ children }: { children: ReactNode }) {
  const session = authClient.useSession();
  const userId = session.data?.user.id, sessionId = session.data?.session.id;
  const denied = session.error?.status === 401 || session.error?.status === 403;
  const owner = !denied && !session.isPending && userId && sessionId ? JSON.stringify([userId, sessionId]) : null;
  return <ChatUnreadBoundary owner={owner}>{children}</ChatUnreadBoundary>;
}

type BoundaryProps = Readonly<{ owner: string | null; children?: ReactNode; load?: Parameters<typeof createUnreadSummaryController>[0]["load"]; clock?: UnreadSummaryClock }>;
/** The account/session boundary is also usable by the existing deterministic
 * provider fixtures without replacing authentication or transport globally. */
export function ChatUnreadBoundary(props: BoundaryProps) { return <Owner key={props.owner ?? "anonymous"} {...props} />; }

function Owner({ owner, load, clock, children }: BoundaryProps) {
  const enabled = owner !== null;
  const controller = useMemo(() => enabled ? createUnreadSummaryController({
    clock,
    load: load ?? (async (rooms, signal) => {
      const [userId, sessionId] = JSON.parse(owner!) as [string, string];
      const query = rooms.length ? `?rooms=${encodeURIComponent(rooms.join(","))}` : "";
      const response = await fetch(`/api/chat-rooms/unread${query}`, { signal, credentials: "same-origin", cache: "no-store", headers: { [messagingExpectedUserHeader]: userId, [messagingExpectedSessionHeader]: sessionId } });
      if (!response.ok) {
        const delay = Number(response.headers.get("Retry-After"));
        throw new UnreadSummaryError(response.status, Number.isFinite(delay) ? Math.max(0, delay * 1000) : 0);
      }
      const payload = await response.json();
      if (payload?.ok !== true) throw new UnreadSummaryError(503);
      return payload.summary;
    }),
  }) : idle, [enabled, owner, load, clock]);
  useLayoutEffect(() => { if (enabled) controller.start(); return () => { if (enabled) controller.stop(); }; }, [controller, enabled]);
  useLayoutEffect(() => subscribeLocalAuthInvalidation(action => {
    if (action === "suspend") controller.suspend();
    // Current HTTP authentication is independently rechecked by the endpoint.
    else if (enabled) controller.recover();
  }), [controller, enabled]);
  useRealtimeEvent("chat:unread-changed", payload => {
    if (isRoomUnreadChangedEvent(payload)) controller.invalidate(payload.reset);
  });
  const realtime = useRealtimeStatus();
  useLayoutEffect(() => {
    if (realtime.status === "authentication-required" || realtime.errorCode === "AUTH_REQUIRED" || realtime.errorCode === "SESSION_REVOKED") controller.suspend();
  }, [controller, realtime.status, realtime.errorCode]);
  useEffect(() => { if (enabled && realtime.isConnected) controller.recover(); }, [controller, enabled, realtime.isConnected, realtime.connectedAt]);
  useEffect(() => {
    if (!enabled) return;
    const recover = () => { if (document.visibilityState === "visible") controller.recover(); };
    const visible = () => { if (document.visibilityState === "hidden") controller.invalidate(true); else recover(); };
    window.addEventListener("online", recover); window.addEventListener("focus", recover);
    window.addEventListener("pageshow", recover); document.addEventListener("visibilitychange", visible);
    // A bounded integrity check recovers a missed final hint on an otherwise
    // healthy connection. It runs only for a visible online authenticated page.
    const timer = setInterval(recover, 60_000 + Math.floor(Math.random() * 10_000));
    return () => { clearInterval(timer); window.removeEventListener("online", recover); window.removeEventListener("focus", recover); window.removeEventListener("pageshow", recover); document.removeEventListener("visibilitychange", visible); };
  }, [controller, enabled]);
  return <Context.Provider value={controller}>{children}</Context.Provider>;
}

export function useChatUnread() {
  const controller = useContext(Context);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const refresh = useCallback(() => controller.invalidate(), [controller]);
  return { ...state, refresh };
}

export function GroupUnreadBadge({ count }: { count: string | null }) {
  const badge = groupUnreadBadge(count);
  return <span aria-hidden="true" className={`inline-flex h-5 w-7 shrink-0 items-center justify-center rounded-full bg-ink-navy px-1 text-[11px] font-semibold leading-none text-white tabular-nums ${badge.positive ? "" : "invisible"}`}>{badge.text || "0"}</span>;
}

export function useRoomUnreadCount(roomId: string): string | null {
  const controller = useContext(Context);
  useEffect(() => controller.watch(roomId), [controller, roomId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  return state.rooms.find(room => room.roomId === roomId)?.count ?? null;
}

export function RoomUnreadBadge({ roomId }: { roomId: string }) {
  const count = useRoomUnreadCount(roomId), badge = groupUnreadBadge(count);
  return <span data-room-unread={roomId} data-count={count ?? ""} className="inline-flex min-h-7 items-center">
    {badge.positive && <span role="status" aria-label={`${count} unread messages`} className="rounded-full bg-ink-navy px-2.5 py-1 text-xs font-semibold text-white"><span aria-hidden="true">{badge.text} unread</span></span>}
  </span>;
}
