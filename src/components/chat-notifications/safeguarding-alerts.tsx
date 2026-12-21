"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { authClient } from "../../lib/auth-client";
import { createSafeguardingSummaryApi } from "../../lib/chat-rooms/client/moderation-api";
import { createSafeguardingController, type SafeguardingController } from "../../lib/chat-rooms/client/safeguarding-controller";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";
import { isRoomModerationChanged } from "../../../shared/realtime/room-moderation-events";
import { isRoomUnreadChangedEvent } from "../../../shared/realtime/room-unread-events";
import { safeguardingDashboard } from "../../../shared/chat-safeguarding-alerts";
import type { SafeguardingReminderFilter } from "../../../shared/chat-safeguarding-alerts";
import { Button } from "../ui/button";

export const SafeguardingContext = createContext<SafeguardingController | null>(null);
const idle = createSafeguardingController({ load: async () => null, claim: () => false });

/** Called once by the existing notification owner; all consumers share it. */
export function useSafeguardingOwner(owner: string | null, enabled: boolean, uncertain: boolean, claim: (id: string) => boolean, roomId?: string, expiresAt?: number) {
  const controller = useMemo(() => {
    const identity = owner ? JSON.parse(owner) as [string, string] : null;
    const api = identity ? createSafeguardingSummaryApi({ userId: identity[0], sessionId: identity[1] }) : null;
    return createSafeguardingController({ load: signal => api ? api(signal, roomId) : Promise.reject(new Error("Unavailable")), claim: () => false });
  }, [owner, roomId]);
  useLayoutEffect(() => { controller.setClaim(claim); }, [controller, claim]);
  const realtime = useRealtimeStatus();
  useLayoutEffect(() => { controller.start(); return () => controller.stop(); }, [controller]);
  useLayoutEffect(() => {
    if (!owner || !enabled || uncertain || !realtime.isConnected || expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) controller.suspend();
    else if (document.visibilityState === "visible" && document.hasFocus()) controller.recover();
  }, [controller, owner, enabled, uncertain, realtime.isConnected, realtime.connectedAt, expiresAt]);
  useEffect(() => {
    if (!owner || !enabled || expiresAt === undefined) return;
    if (!Number.isFinite(expiresAt)) { controller.suspend(); return; }
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => { const remaining = expiresAt - Date.now(); if (remaining <= 0) controller.suspend(); else timer = globalThis.setTimeout(expire, Math.min(2147483647, remaining)); };
    expire(); return () => globalThis.clearTimeout(timer);
  }, [controller, owner, enabled, expiresAt]);
  useLayoutEffect(() => subscribeLocalAuthInvalidation(action => {
    if (action === "suspend") controller.suspend();
    else if (owner && enabled && !uncertain && realtime.isConnected && (expiresAt === undefined || expiresAt > Date.now()) && document.visibilityState === "visible" && document.hasFocus()) controller.recover();
  }), [controller, owner, enabled, uncertain, realtime.isConnected, expiresAt]);
  useRealtimeEvent("chat:moderation-changed", event => { if (enabled && isRoomModerationChanged(event)) controller.invalidate(event.reset); });
  useRealtimeEvent("chat:unread-changed", event => { if (enabled && isRoomUnreadChangedEvent(event) && event.reset) controller.invalidate(true); });
  useEffect(() => {
    const recover = () => { if (owner && enabled && !uncertain && realtime.isConnected && (expiresAt === undefined || expiresAt > Date.now()) && document.visibilityState === "visible" && document.hasFocus()) controller.recover(); else controller.suspend(); };
    const hide = () => controller.suspend();
    window.addEventListener("focus", recover); window.addEventListener("online", recover); window.addEventListener("pageshow", recover); window.addEventListener("blur", hide); window.addEventListener("pagehide", hide); document.addEventListener("visibilitychange", recover);
    return () => { window.removeEventListener("focus", recover); window.removeEventListener("online", recover); window.removeEventListener("pageshow", recover); window.removeEventListener("blur", hide); window.removeEventListener("pagehide", hide); document.removeEventListener("visibilitychange", recover); };
  }, [controller, owner, enabled, uncertain, realtime.isConnected, expiresAt]);
  return controller;
}

export function useSafeguardingAlerts() {
  const controller = useContext(SafeguardingContext) ?? idle;
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  return { ...state, refresh: controller.refresh, dismiss: controller.dismiss };
}

export function SafeguardingNotificationViewport() {
  const state = useSafeguardingAlerts();
  if (!state.notification && !(state.verified && state.access === "temporary")) return null;
  return <aside aria-label="Safeguarding notifications" className="relative z-30 mx-auto w-full max-w-7xl px-3 py-2 sm:px-6">
    <article className="min-w-0 rounded-xl border border-border border-l-4 border-l-beacon-gold bg-card p-3 text-foreground shadow-sm">
      <p role="status" aria-live="polite" aria-atomic="true" className="text-sm font-semibold">{state.notification?.text ?? "Safeguarding count is temporarily unavailable. Refresh to check current access."}</p>
      <div className="mt-2 flex flex-wrap gap-2"><Button asChild variant="outline" size="sm"><a href={safeguardingDashboard} onClick={state.dismiss}>View safeguarding</a></Button>
        {state.access === "temporary" ? <Button variant="ghost" size="sm" onClick={state.refresh}>Refresh safeguarding</Button> : <Button variant="ghost" size="sm" onClick={state.dismiss}>Dismiss safeguarding notification</Button>}</div>
    </article>
  </aside>;
}

export function SafeguardingAttention({ roomId, select, reminder, queryKey = "", reconcile }: { roomId?: string; select?(filter: SafeguardingReminderFilter): void; reminder?: SafeguardingReminderFilter; queryKey?: string; reconcile?(): void }) {
  const session = authClient.useSession(), global = useSafeguardingAlerts();
  const identity = session.data ? JSON.stringify([session.data.user.id, session.data.session.id]) : null;
  const expiresAt = session.data?.session.expiresAt ? new Date(session.data.session.expiresAt).getTime() : 0;
  const scoped = useSafeguardingOwner(identity, !!roomId && session.data?.user.role === "admin", !!session.error || session.isPending || session.isRefetching, () => false, roomId, expiresAt);
  const local = useSyncExternalStore(scoped.subscribe, scoped.getSnapshot, scoped.getServerSnapshot), state = roomId ? local : global;
  const summary = state.summary;
  const processed = useRef<{ owner: string | null; query: string; revision: number } | null>(null), hasSummary = summary !== null;
  useLayoutEffect(() => {
    if (!reminder || state.access === "denied") { processed.current = null; return; }
    const previous = processed.current;
    // Bind even before the first accepted summary: a later initial recovery
    // revision must reach this queue, but must not replay on a newly bound query.
    if (previous?.owner !== identity || previous.query !== queryKey) processed.current = { owner: identity, query: queryKey, revision: state.reminderRevision };
    if (!hasSummary || !state.verified || state.access !== "ready") return;
    processed.current = { owner: identity, query: queryKey, revision: state.reminderRevision };
    // Initial ownership/query binding establishes a baseline. Subsequent
    // accepted eligibility transitions reconcile only the still-applied queue.
    if (previous?.owner === identity && previous.query === queryKey && previous.revision !== state.reminderRevision) reconcile?.();
  }, [reminder, state.verified, state.access, state.reminderRevision, hasSummary, identity, queryKey, reconcile]);
  if (!summary) return <section aria-label="Safeguarding attention" className="rounded-xl border border-border p-4"><p role="status">{state.access === "temporary" ? "Investigation reminder information is temporarily unavailable." : "Checking investigation reminder settings…"}</p><Button variant="outline" onClick={roomId ? scoped.refresh : global.refresh}>Refresh reminders</Button></section>;
  return <section aria-label="Safeguarding attention" className="space-y-2 rounded-xl border border-border bg-card p-4"><h2 className="text-xl font-semibold">Requires attention</h2>
    {summary.reminderStatus !== "enabled" ? <p>{summary.reminderStatus === "disabled" ? "Investigation reminders are disabled." : "Investigation reminders are unavailable. An administrator must configure valid reminder thresholds."} Outstanding investigation access and counts remain available.</p> : <>
      <p className="text-sm">{summary.attention} distinct outstanding investigations meet configured case-age reminder thresholds in {roomId ? "this room" : "all authorised rooms"}.</p>
      <div className="grid gap-3 sm:grid-cols-3">{([["Urgent unassigned", summary.urgentUnassigned, "urgent_unassigned"], ["High-priority unassigned", summary.highUnassigned, "high_unassigned"], ["Long-running outstanding", summary.longRunning, "long_running"]] as const).map(([label, count, filter]) => <Button key={filter} variant="outline" className="h-auto min-h-20 flex-col items-start gap-2 whitespace-normal text-left" onClick={() => select?.(filter)}><span className="text-sm">{label}</span><span className="text-2xl font-semibold">{count}</span></Button>)}</div>
      <Button variant="outline" onClick={() => select?.("attention")}>View all investigations requiring attention</Button>
      <p className="text-xs text-muted-foreground">Categories overlap; each case counts once in the distinct total. Ages use case creation time at the last server check, not time since assignment or escalation. Thresholds are operational reminders, not safeguarding SLAs.</p>
    </>}
  </section>;
}
