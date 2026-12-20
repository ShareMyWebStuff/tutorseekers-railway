"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Dialog } from "radix-ui";
import type { ManagedMemberQuery, ManagedMemberSummary } from "../../../shared/chat-room-member-management";
import { isRoomUnreadChangedEvent } from "../../../shared/realtime/room-unread-events";
import { isRoomModerationChanged } from "../../../shared/realtime/room-moderation-events";
import { createMemberManagementApi } from "../../lib/chat-rooms/client/member-management-api";
import { createMemberManagementController } from "../../lib/chat-rooms/client/member-management-controller";
import { useDirectorySessionActions } from "../chat-directory/membership-context";
import { useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";
import { Button } from "../ui/button";
import { MemberManagementFilters } from "./filters";
import { ManagedMemberList, memberStatusLabels } from "./presentation";
import { MemberModerationControls, memberActionLabels } from "./actions";
import { PostingModerationControls, postingActionLabels } from "./posting-actions";

export type MemberManagementWorkspaceProps = { scope: string; roomId: string; query: ManagedMemberQuery; href: string; backHref: string; backLabel: string };
export function MemberManagementWorkspace(props: MemberManagementWorkspaceProps) { return <MemberManagementOwner key={`${props.scope}:${props.roomId}`} {...props} />; }
function MemberManagementOwner({ scope, roomId, query, href, backHref, backLabel }: MemberManagementWorkspaceProps) {
  const api = useMemo(() => createMemberManagementApi({ roomId, scope }), [roomId, scope]);
  const [controller] = useState(() => createMemberManagementController({ api, query }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const [filters, setFilters] = useState<ManagedMemberQuery>(query);
  const applied = controller.currentQuery();
  const actions = useDirectorySessionActions(), realtime = useRealtimeStatus(), content = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement | null>(null), section = useRef<HTMLElement>(null);
  const lifetime = useRef({ generation: 0 }), permitted = useRef(false), connection = useRef<number | null>(null);
  // Reuse optional existing transport. Disabled installations still verify every
  // HTTP read/focus; an enabled transport losing authority hides the dashboard.
  const transportReady = realtime.isConnected || realtime.status === "disabled";
  const ready = actions.ready && transportReady && state.access === "ready";
  useLayoutEffect(() => {
    const own = lifetime.current, generation = ++own.generation; controller.start();
    return () => { controller.suspend(); queueMicrotask(() => { if (own.generation === generation) controller.stop(); }); };
  }, [controller]);
  useLayoutEffect(() => {
    permitted.current = actions.ready && actions.canAct() && transportReady;
    if (!permitted.current) controller.suspend();
    else { if (connection.current !== realtime.connectedAt) controller.suspend(); connection.current = realtime.connectedAt; controller.resume(); }
  }, [controller, actions, transportReady, realtime.connectedAt]);
  const securityReset = () => { if (permitted.current && actions.canAct()) flushSync(() => controller.invalidate()); };
  useRealtimeEvent("chat:unread-changed", event => { if (isRoomUnreadChangedEvent(event) && event.reset) securityReset(); });
  useRealtimeEvent("chat:moderation-changed", event => { if (isRoomModerationChanged(event) && event.reset) securityReset(); });
  useEffect(() => {
    const hide = () => { if (content.current) { content.current.hidden = true; content.current.inert = true; } flushSync(() => controller.suspend()); };
    const recover = () => { if (permitted.current && actions.canAct() && document.visibilityState === "visible" && document.hasFocus()) controller.resume(); else hide(); };
    window.addEventListener("blur", hide); window.addEventListener("pagehide", hide); window.addEventListener("focus", recover); document.addEventListener("visibilitychange", recover);
    return () => { window.removeEventListener("blur", hide); window.removeEventListener("pagehide", hide); window.removeEventListener("focus", recover); document.removeEventListener("visibilitychange", recover); };
  }, [controller, actions]);
  // Recovery can discard an invalid cursor after the action handler has returned.
  // Keep pagination and the URL tied to the controller's accepted query.
  useEffect(() => {
    const params = new URLSearchParams(); for (const [key, value] of Object.entries(applied)) if (key !== "roomId" && value !== undefined && value !== "") params.set(key, String(value));
    window.history.replaceState(window.history.state, "", `${href}${params.size ? `?${params}` : ""}`);
  }, [applied, href]);
  const update = (next: ManagedMemberQuery) => {
    if (!actions.canAct() || !permitted.current) return;
    controller.query(next);
  };
  const apply = () => { const next = { ...filters, roomId, search: filters.search?.trim(), cursor: undefined }; setFilters(next); update(next); };
  const clear = () => { const next = { roomId, sort: "name_asc" as const }; setFilters(next); update(next); };
  const select = (member: ManagedMemberSummary, element: HTMLButtonElement) => { if (!actions.canAct() || !ready) return; trigger.current = element; void controller.detail(member.memberRef); };
  const saved = () => {
    const next = controller.currentQuery();
    const params = new URLSearchParams(); for (const [key, value] of Object.entries(next)) if (key !== "roomId" && value !== undefined && value !== "") params.set(key, String(value));
    window.history.replaceState(window.history.state, "", `${href}${params.size ? `?${params}` : ""}`);
  };
  const page = state.page;
  return <section ref={section} className="mx-auto w-full max-w-6xl space-y-6 px-4 py-8 text-foreground sm:px-8">
    <a href={backHref} className="inline-flex min-h-11 items-center underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2">{backLabel}</a>
    <div className="space-y-2"><h1 className="text-3xl font-semibold tracking-tight">Manage members</h1><p className="text-sm text-muted-foreground">View permitted membership information and authorised membership actions.</p></div>
    {state.access === "denied" ? <div role="status" className="space-y-3 rounded-xl border border-border bg-card p-5"><h2 className="text-xl font-semibold">Member management is unavailable</h2><p>Your current account or room permissions do not allow this information to be shown. Previously displayed member information has been cleared.</p><a href="/dashboard" className="inline-flex min-h-11 items-center underline">Back to dashboard</a></div> : <>
      <MemberManagementFilters filters={filters} change={setFilters} apply={apply} clear={clear} refresh={() => { if (actions.canAct() && permitted.current) controller.refresh(); }} available={actions.ready && !state.actionPending} loading={state.loading} />
      {state.error && <p role="alert" className="rounded-lg border border-border p-4 text-sm">{state.error}</p>}
      {state.notice && <p role="status" aria-live="polite" className="rounded-lg border border-border p-4 text-sm">{state.notice}</p>}
      {!ready && <p role="status" aria-live="polite">{!transportReady ? "Checking the current connection before loading member information…" : state.loading ? "Loading current member information…" : state.recovery === "scheduled" ? "Member information is temporarily rate limited. An automatic retry is scheduled." : state.access === "temporary" ? "Member information is temporarily unavailable. Use Refresh members to try again." : "Member information is hidden while access is being checked."}</p>}
      <div ref={content} hidden={!ready} inert={!ready} aria-hidden={!ready ? true : undefined} className="space-y-5">
        {ready && page && <>
          <div className="space-y-2"><h2 className="break-words text-2xl font-semibold [overflow-wrap:anywhere]">{page.room.name}</h2><p className="text-sm">Room status: <span className="capitalize">{page.room.status}</span>. Membership capacity: {page.room.maxMembers.toLocaleString("en-GB")}.</p></div>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" aria-label="Filtered visible membership summary">{Object.entries(page.summary).map(([key, value]) => <div key={key} className="rounded-xl border border-border bg-card p-3"><dt className="text-xs font-medium text-muted-foreground">{key === "total" ? "Matching members" : memberStatusLabels[key as keyof typeof memberStatusLabels]}</dt><dd className="mt-1 text-xl font-semibold">{value.toLocaleString("en-GB")}</dd></div>)}</dl>
          <p role="status" aria-live="polite" className="text-sm text-muted-foreground">{page.summary.total.toLocaleString("en-GB")} members match these filters. Showing {page.items.length}. Counts include only members you are permitted to see.</p>
          {!page.items.length ? <p className="rounded-xl border border-dashed border-border p-8 text-center">No members match your current permissions and filters.</p> : <ManagedMemberList items={page.items} select={select} />}
          {(applied.cursor || page.nextCursor) && <nav aria-label="Member pages" className="flex flex-wrap justify-between gap-3">{applied.cursor && <Button type="button" variant="outline" className="min-h-11" onClick={() => update({ ...applied, cursor: undefined })}>First member page</Button>}{page.nextCursor && <Button type="button" variant="outline" className="min-h-11" onClick={() => update({ ...applied, cursor: page.nextCursor ?? undefined })}>Next member page</Button>}</nav>}
        </>}
      </div>
    </>}
    <Dialog.Root open={ready && state.selectedRef !== null} onOpenChange={open => { if (!open) controller.closeDetail(); }}>
      <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-ink-navy/40" /><Dialog.Content aria-describedby="managed-member-description" className="fixed inset-x-0 bottom-0 z-50 mx-auto max-h-[95dvh] w-full overflow-y-auto rounded-t-2xl border border-border bg-background p-5 shadow-xl focus:outline-none sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-[calc(100%-3rem)] sm:max-w-xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-7" onEscapeKeyDown={event => { if (state.actionPending) event.preventDefault(); }} onInteractOutside={event => { if (state.actionPending) event.preventDefault(); }} onCloseAutoFocus={event => { event.preventDefault(); if (actions.canAct() && ready) { if (trigger.current?.isConnected) trigger.current.focus(); else section.current?.querySelector<HTMLButtonElement>("[data-member-refresh]")?.focus(); } }}>
        <Dialog.Title className="text-xl font-semibold">{state.postingConfirmation ? `${postingActionLabels[state.postingConfirmation.capability.action]}?` : state.confirmation ? `${memberActionLabels[state.confirmation.capability.action]}?` : "Member details"}</Dialog.Title><Dialog.Description id="managed-member-description" className="mt-2 text-sm text-muted-foreground">{state.postingConfirmation ? "Review the posting consequence, duration and reason before confirming." : state.confirmation ? "Review the consequence and reason before confirming this membership action." : "Permitted current membership metadata. Membership dates are UTC; posting expiry uses your local time."}</Dialog.Description>
        {state.detailLoading ? <p role="status" className="my-5">Loading current member details…</p> : state.detail ? <><div hidden={!!state.postingConfirmation}><MemberModerationControls state={state} controller={controller} canAct={() => actions.canAct() && permitted.current && ready} saved={saved} /></div>{!state.confirmation && <PostingModerationControls state={state} controller={controller} canAct={() => actions.canAct() && permitted.current && ready} saved={saved} />}</> : <div role="status" className="my-5 space-y-3"><p>Member details could not be loaded.</p>{state.error && <p>{state.error}</p>}<Button type="button" variant="outline" onClick={() => { if (state.selectedRef && actions.canAct()) void controller.detail(state.selectedRef); }}>Retry member details</Button></div>}
        {!state.confirmation && !state.postingConfirmation && <Dialog.Close asChild><Button type="button" variant="outline" className="mt-6 min-h-11" disabled={state.actionPending}>Close member details</Button></Dialog.Close>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </section>;
}
