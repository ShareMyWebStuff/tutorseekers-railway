"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { authClient } from "../../lib/auth-client";
import { useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { isRoomNotificationEvent, isRoomNotificationsReset, type RoomNotificationEvent } from "../../../shared/realtime/room-notification-events";
import { isRoomNotificationWithdrawn } from "../../../shared/realtime/room-moderation-events";
import type { RoomNotificationPreference } from "../../../shared/chat-room-notification-preferences";
import { createGroupNotificationApi } from "../../lib/chat-rooms/client/notification-api";
import { createNotificationServerClock } from "../../lib/chat-rooms/client/notification-clock";
import { createNotificationHandoff } from "../../lib/chat-rooms/client/notification-handoff";
import { createGroupNotificationPresentation, type GroupNotificationCard, type GroupNotificationPresentation } from "../../lib/chat-rooms/client/notification-presentation";
import { createNotificationTabCoordinator, type NotificationTabCoordinator } from "../../lib/chat-rooms/client/notification-tabs";
import { Button } from "../ui/button";
import { SafeguardingContext, SafeguardingNotificationViewport, useSafeguardingOwner } from "./safeguarding-alerts";

type ActiveRoom = { roomId: string; ready: boolean; latest: boolean };
type NotificationContext = { active(value: ActiveRoom | null): void; watch(roomId: string): () => void; rooms: Readonly<Record<string, RoomNotificationPreference>>; refresh(): void };
const emptyContext: NotificationContext = { active() {}, watch: () => () => undefined, rooms: {}, refresh() {} };
const Context = createContext<NotificationContext>(emptyContext);
const PresentationContext = createContext<GroupNotificationPresentation | null>(null);
const emptyCards: readonly GroupNotificationCard[] = Object.freeze([]);
const noSubscription = () => () => undefined;
const emptySnapshot = () => emptyCards;

export function GroupNotificationsProvider({ children }: { children: ReactNode }) {
  const session = authClient.useSession();
  const denied = session.error?.status === 401 || session.error?.status === 403;
  const userId = denied ? undefined : session.data?.user.id, sessionId = denied ? undefined : session.data?.session.id;
  const [confirmed, setConfirmed] = useState<{ owner: string | null; expiry: number }>({ owner: null, expiry: 0 });
  const freshOwner = userId && sessionId ? JSON.stringify([userId, sessionId]) : null;
  const freshExpiry = session.data?.session.expiresAt ? new Date(session.data.session.expiresAt).getTime() : 0;
  const uncertain = !denied && (!!session.error || session.isPending || session.isRefetching && !session.data);
  const owner = uncertain ? freshOwner ?? confirmed.owner : freshOwner;
  const expiry = uncertain ? freshExpiry || confirmed.expiry : freshExpiry;
  if (!uncertain && (confirmed.owner !== freshOwner || confirmed.expiry !== freshExpiry)) setConfirmed({ owner: freshOwner, expiry: freshExpiry });
  return <GroupNotificationOwner key={owner ?? "anonymous"} owner={owner} expiresAt={expiry} uncertain={uncertain} administratorHint={session.data?.user.role === "admin"}>{children}</GroupNotificationOwner>;
}

function GroupNotificationOwner({ owner, expiresAt, uncertain, administratorHint, children }: { owner: string | null; expiresAt: number; uncertain: boolean; administratorHint: boolean; children: ReactNode }) {
  const identity = useMemo(() => owner ? JSON.parse(owner) as [string, string] : null, [owner]);
  const api = useMemo(() => identity ? createGroupNotificationApi({ userId: identity[0], sessionId: identity[1] }) : null, [identity]);
  const coordinator = useRef<NotificationTabCoordinator | null>(null), activeRoom = useRef<ActiveRoom | null>(null), suspended = useRef(false), connected = useRef(false);
  const safeguarding = useSafeguardingOwner(owner, administratorHint, uncertain, id => coordinator.current?.isOwner() === true && coordinator.current.claim(id), undefined, expiresAt);
  const [serverClock] = useState(() => createNotificationServerClock());
  const audio = useRef<AudioContext | null>(null);
  const sound = useCallback(() => {
    if (!audio.current || audio.current.state !== "running" || !coordinator.current?.claimSound()) return false;
    let oscillator: OscillatorNode | null = null, gain: GainNode | null = null;
    const release = () => {
      const source = oscillator, volume = gain; oscillator = null; gain = null;
      if (source) { source.onended = null; try { source.disconnect(); } catch {} }
      try { volume?.disconnect(); } catch {}
    };
    try {
      const context = audio.current; oscillator = context.createOscillator(); gain = context.createGain();
      oscillator.frequency.value = 660; gain.gain.setValueAtTime(0.035, context.currentTime); gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.12);
      oscillator.connect(gain); gain.connect(context.destination); oscillator.onended = release; oscillator.start(); oscillator.stop(context.currentTime + 0.14);
      return true;
    } catch { try { oscillator?.stop(); } catch {} release(); return false; /* Optional audio failures never retain a partial graph. */ }
  }, []);
  const [presentation] = useState(() => createGroupNotificationPresentation({ sound }));
  const [handoff] = useState(() => createNotificationHandoff(undefined, presentation.invalidateExactCounts));
  const [rooms, setRooms] = useState<Readonly<Record<string, RoomNotificationPreference>>>({});
  const interests = useRef(new Map<string, number>()), refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null), muteTimer = useRef<ReturnType<typeof setTimeout> | null>(null), request = useRef<AbortController | null>(null), pending = useRef(false), mounted = useRef(false), epoch = useRef(0);
  const deliver = useCallback((event: RoomNotificationEvent) => {
    const serverNow = serverClock.now();
    if (!mounted.current || serverNow === null || suspended.current || !connected.current || document.visibilityState !== "visible" || !document.hasFocus() || !coordinator.current?.isOwner()) return;
    if (activeRoom.current?.ready && activeRoom.current.roomId === event.roomId) return;
    if (!coordinator.current.claim(`${event.roomId}:${event.messageId}`)) return;
    presentation.receive(event, serverNow);
  }, [presentation, serverClock]);
  const fresh = useCallback(function refreshPreferences() {
    if (!api || !mounted.current || suspended.current) return;
    pending.current = true;
    if (request.current || refreshTimer.current !== null) return;
    refreshTimer.current = globalThis.setTimeout(() => {
      refreshTimer.current = null;
      if (!mounted.current || suspended.current || !pending.current) return;
      pending.current = false;
      const abort = new AbortController(), generation = epoch.current, requestStarted = serverClock.requestStarted(); request.current = abort;
      const current = () => mounted.current && !abort.signal.aborted && generation === epoch.current;
      void Promise.all([api.get(abort.signal), interests.current.size ? api.rooms([...interests.current.keys()].slice(0, 100), abort.signal) : Promise.resolve([])]).then(([preferences, values]) => {
        if (!current()) return;
        serverClock.sample(preferences.serverNow, requestStarted);
        if (!preferences.enabled) presentation.clear();
        const result: Record<string, RoomNotificationPreference> = {}; for (const value of values) { result[value.roomId] = value; if (value.muted) presentation.clear(value.roomId); }
        setRooms(result);
        if (muteTimer.current !== null) globalThis.clearTimeout(muteTimer.current);
        muteTimer.current = null;
        const next = Math.min(...values.filter(value => value.muted && value.muteUntil).map(value => new Date(value.muteUntil!).getTime() - new Date(value.serverNow).getTime()));
        if (Number.isFinite(next) && next > 0) muteTimer.current = globalThis.setTimeout(() => { muteTimer.current = null; refreshPreferences(); }, Math.min(2147483647, next));
      }).catch(() => { if (current()) presentation.clear(); }).finally(() => { if (request.current === abort) { request.current = null; if (pending.current) refreshPreferences(); } });
    }, 100);
  }, [api, presentation, serverClock]);
  const clear = useCallback(() => { epoch.current++; const generation = epoch.current; pending.current = false; request.current?.abort(); request.current = null; if (refreshTimer.current !== null) globalThis.clearTimeout(refreshTimer.current); refreshTimer.current = null; if (muteTimer.current !== null) globalThis.clearTimeout(muteTimer.current); muteTimer.current = null; handoff.clear(); presentation.clear(); queueMicrotask(() => { if (mounted.current && epoch.current === generation) setRooms({}); }); }, [presentation, handoff]);
  useLayoutEffect(() => {
    mounted.current = true; suspended.current = false;
    return () => { mounted.current = false;
      // The live authority counter must advance on cleanup, including a second
      // StrictMode setup; a captured counter would not fence outstanding work.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      epoch.current++;
      request.current?.abort(); request.current = null; if (refreshTimer.current !== null) globalThis.clearTimeout(refreshTimer.current); refreshTimer.current = null; if (muteTimer.current !== null) globalThis.clearTimeout(muteTimer.current); muteTimer.current = null; handoff.clear(); presentation.reset(); };
  }, [presentation, handoff]);
  useEffect(() => { if (!api || !identity) return; fresh();
    const eligible = () => !suspended.current && connected.current && document.visibilityState === "visible" && document.hasFocus();
    const owned = createNotificationTabCoordinator({ accountId: identity[0], eligible, ownership: value => {
      if (!value) presentation.clear();
      else queueMicrotask(() => { if (mounted.current && coordinator.current?.isOwner()) for (const event of handoff.drain()) deliver(event); });
    } }); coordinator.current = owned;
    const unlock = () => { if (!eligible()) return; try { audio.current ??= new AudioContext(); void audio.current.resume().catch(() => undefined); } catch {} };
    const hide = () => handoff.clear();
    const recover = () => { if (document.visibilityState === "visible" && document.hasFocus()) fresh(); else hide(); owned.refresh(); };
    window.addEventListener("pointerdown", unlock); window.addEventListener("keydown", unlock); window.addEventListener("focus", recover); window.addEventListener("blur", hide); window.addEventListener("pagehide", hide); window.addEventListener("online", recover); document.addEventListener("visibilitychange", recover);
    const unsubscribe = subscribeLocalAuthInvalidation(action => { if (action === "suspend") { suspended.current = true; clear(); owned.refresh(); } else { suspended.current = false; fresh(); owned.refresh(); } });
    return () => { unsubscribe(); owned.close(); coordinator.current = null; handoff.clear(); window.removeEventListener("pointerdown", unlock); window.removeEventListener("keydown", unlock); window.removeEventListener("focus", recover); window.removeEventListener("blur", hide); window.removeEventListener("pagehide", hide); window.removeEventListener("online", recover); document.removeEventListener("visibilitychange", recover); if (audio.current) { void audio.current.close().catch(() => undefined); audio.current = null; } };
  }, [api, identity, presentation, fresh, clear, deliver, handoff]);
  const realtime = useRealtimeStatus();
  useLayoutEffect(() => { suspended.current = uncertain; if (uncertain) clear(); else fresh(); coordinator.current?.refresh(); }, [uncertain, clear, fresh]);
  useLayoutEffect(() => { connected.current = realtime.isConnected; if (!realtime.isConnected) clear(); else fresh(); coordinator.current?.refresh(); }, [clear, fresh, realtime.isConnected, realtime.connectedAt]);
  useEffect(() => { if (!owner || !Number.isFinite(expiresAt)) return; const timer = globalThis.setTimeout(() => { suspended.current = true; clear(); coordinator.current?.refresh(); }, Math.max(0, Math.min(2147483647, expiresAt - Date.now()))); return () => globalThis.clearTimeout(timer); }, [owner, expiresAt, clear]);
  useRealtimeEvent("chat:notification", event => {
    const serverNow = serverClock.now();
    if (!isRoomNotificationEvent(event) || serverNow === null || suspended.current || !connected.current || document.visibilityState !== "visible" || !document.hasFocus() || !coordinator.current || event.expiresAt <= serverNow || event.authorityExpiresAt <= serverNow) return;
    if (activeRoom.current?.ready && activeRoom.current.roomId === event.roomId) return;
    if (coordinator.current.isOwner()) deliver(event);
    else if (coordinator.current.diagnostics().supported) handoff.push(event);
  });
  useRealtimeEvent("chat:notifications-reset", event => { if (isRoomNotificationsReset(event)) { epoch.current++; request.current?.abort(); request.current = null; handoff.clear(event.roomId); presentation.clear(event.roomId); fresh(); } });
  useRealtimeEvent("chat:notification-withdrawn", event => { if (isRoomNotificationWithdrawn(event)) { handoff.withdraw(event.roomId, event.messageId); presentation.withdraw(event.roomId, event.messageId); } });
  const active = useCallback((room: ActiveRoom | null) => { activeRoom.current = room; if (room?.ready) presentation.clear(room.roomId); }, [presentation]);
  const watch = useCallback((roomId: string) => {
    const watched = interests.current; if (!watched.has(roomId) && watched.size >= 100) return () => undefined;
    watched.set(roomId, (watched.get(roomId) ?? 0) + 1); fresh();
    return () => { const count = watched.get(roomId) ?? 0; if (count <= 1) watched.delete(roomId); else watched.set(roomId, count - 1); };
  }, [fresh]);
  const value = useMemo<NotificationContext>(() => ({ rooms, refresh: fresh, active, watch }), [rooms, fresh, active, watch]);
  return <SafeguardingContext.Provider value={safeguarding}><Context.Provider value={value}><PresentationContext.Provider value={presentation}>{children}</PresentationContext.Provider></Context.Provider></SafeguardingContext.Provider>;
}

/** The root layout reserves document space between navigation and main. A
 * supplementary alert therefore never overlays a conversation's controls. */
export function GroupNotificationViewport() {
  const presentation = useContext(PresentationContext);
  const cards = useSyncExternalStore(presentation?.subscribe ?? noSubscription, presentation?.getSnapshot ?? emptySnapshot, presentation?.getServerSnapshot ?? emptySnapshot);
  if (!presentation) return null;
  return <><GroupNotificationStack cards={cards} dismiss={presentation.dismiss} pause={presentation.pause} resume={presentation.resume} /><SafeguardingNotificationViewport /></>;
}

function GroupNotificationStack({ cards, dismiss, pause, resume }: { cards: readonly GroupNotificationCard[]; dismiss(id: string): void; pause(id: string): void; resume(id: string): void }) {
  if (!cards.length) return null;
  return <aside aria-label="Group chat notifications" className="relative z-30 mx-auto w-full max-w-7xl shrink-0 px-3 py-2 sm:px-6">
    <div className="grid max-h-[45dvh] grid-cols-1 gap-2 overflow-y-auto overscroll-contain sm:grid-cols-2 lg:grid-cols-3">
    {cards.map(card => <article key={card.id} data-group-notification={card.roomId ?? "summary"} className="min-w-0 rounded-xl border border-border border-l-4 border-l-beacon-gold bg-card p-3 text-foreground shadow-sm motion-reduce:transition-none" onPointerEnter={() => pause(card.id)} onPointerLeave={event => { if (!event.currentTarget.contains(document.activeElement)) resume(card.id); }} onFocus={() => pause(card.id)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(":hover")) resume(card.id); }}>
      <p role="status" aria-live="polite" aria-atomic="true" className="break-words text-sm font-semibold [overflow-wrap:anywhere]">{card.announcement}</p>
      {card.roomName && card.count !== null && card.count > 1 && <p aria-hidden="true" className="mt-1 text-xs text-muted-foreground">{card.count} new messages observed</p>}
      <div className="mt-2 flex flex-wrap gap-2"><Button asChild variant="outline" size="sm" className="min-h-9"><a href={card.roomId ? `/chat-rooms/${card.roomId}/chat` : "/chat-rooms/unread"} onClick={() => dismiss(card.id)}>Open chat</a></Button><Button type="button" variant="ghost" size="sm" className="min-h-9" aria-label="Dismiss notification" onClick={() => dismiss(card.id)}>Dismiss</Button></div>
    </article>)}</div>
  </aside>;
}

export function useGroupNotifications() { return useContext(Context); }
export function useActiveNotificationRoom(roomId: string, ready: boolean, latest: boolean) {
  const { active } = useGroupNotifications();
  useLayoutEffect(() => { active({ roomId, ready, latest }); return () => active(null); }, [active, roomId, ready, latest]);
}
