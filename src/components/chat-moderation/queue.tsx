"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { roomModerationPriorities, roomModerationStatuses, roomModerationStatusLabels, roomReportCategories, roomReportCategoryLabels, safeguardingStatuses, safeguardingAssignments, type RoomModerationQueueInput } from "../../../shared/chat-room-moderation";
import { moderationAssigneeLabel, moderationQueryString, safeguardingCaseAge } from "../../../shared/chat-safeguarding";
import type { ModerationController } from "../../lib/chat-rooms/client/moderation-controller";
import { Button } from "../ui/button";
import { SafeguardingAttention } from "../chat-notifications/safeguarding-alerts";

const field = "min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base";
const statusLabels = { ...roomModerationStatusLabels, outstanding: "All outstanding", resolved: "Resolved", all: "All protected cases" };
const assignmentLabels = { all: "All assignments", unassigned: "Unassigned", assigned: "Assigned", mine: "Assigned to me" };
const localDate = (value: string) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

export function ModerationQueue({ controller, query, roomId, baseHref, administrator, onInteraction }: { controller: ModerationController; query: RoomModerationQueueInput; roomId?: string; baseHref: string; administrator?: boolean; onInteraction?: () => void }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const [filters, setFilters] = useState<RoomModerationQueueInput>({ ...query, ...(roomId ? { roomId } : {}) });
  const applied = controller.getQuery(), page = state.queue, safeguarding = applied.view === "safeguarding";
  const rooms = new Map(page?.items.map(item => [item.roomId, item.roomName]) ?? []), appliedSearch = moderationQueryString(applied);
  const apply = (value = filters) => {
    const next = { ...value, cursor: undefined }; onInteraction?.(); setFilters(next); controller.query(next);
    window.history.replaceState(null, "", `${baseHref}${moderationQueryString(next) ? `?${moderationQueryString(next)}` : ""}`);
  };
  useEffect(() => {
    if (state.access === "ready" && page) window.history.replaceState(null, "", `${baseHref}${appliedSearch ? `?${appliedSearch}` : ""}`);
  }, [appliedSearch, baseHref, page, state.access]);
  const card = (selection: Partial<RoomModerationQueueInput>) => apply({ view: "safeguarding", roomId: applied.roomId, status: "outstanding", assignment: "all", sort: "priority", ...selection });
  const overview = page?.safeguarding;
  return <>
    {safeguarding && <SafeguardingAttention roomId={applied.roomId} reminder={applied.reminder} queryKey={appliedSearch} reconcile={controller.reconcileReminders} select={reminder => apply({ ...applied, status: "outstanding", reminder })} />}
    {applied.reminder && <p className="text-sm">Case-age reminder filter: {applied.reminder.replaceAll("_", " ")}. <Button variant="ghost" onClick={() => apply({ ...filters, reminder: undefined })}>Clear reminder filter</Button></p>}
    {administrator && <nav aria-label="Report views" className="flex flex-wrap gap-3"><a className="inline-flex min-h-11 items-center rounded-lg border px-4 font-medium underline focus-visible:outline-2 aria-[current=page]:bg-muted aria-[current=page]:font-semibold" aria-current={!safeguarding ? "page" : undefined} href={baseHref}>All reports</a><a className="inline-flex min-h-11 items-center rounded-lg border px-4 font-medium underline focus-visible:outline-2" aria-current={safeguarding ? "page" : undefined} href={`${baseHref}?view=safeguarding`}>Safeguarding</a></nav>}
    {safeguarding && overview && <section aria-label="Safeguarding summary" className="space-y-3">
      <h2 className="text-xl font-semibold">Outstanding protected investigations</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {([{ label: "Outstanding protected cases", count: overview.outstanding, filter: {} }, { label: "Unassigned outstanding cases", count: overview.unassigned, filter: { assignment: "unassigned" } },
          { label: "Urgent outstanding cases", count: overview.urgent, filter: { priority: "urgent" } }, { label: "Protected cases under review", count: overview.underReview, filter: { status: "under_review" } }] as const).map(item =>
          <Button key={item.label} type="button" variant="outline" className="h-auto min-h-24 min-w-0 flex-col items-start gap-2 whitespace-normal p-4 text-left" disabled={!!state.busy} onClick={() => card(item.filter)}><span className="text-sm">{item.label}</span><span className="text-3xl font-semibold text-ink-navy">{item.count}</span></Button>)}
      </div>
      <p className="text-sm">Oldest outstanding case: <strong>{safeguardingCaseAge(overview.oldestCreatedAt, overview.asOf)}</strong>.</p>
      <p className="text-xs text-muted-foreground">Age is measured from case creation at the last refresh, not time since escalation. Counts overlap and cover all authorised outstanding protected cases in the selected room scope, including later pages. List filters do not redefine these totals.</p>
    </section>}
    <form className="grid gap-3 rounded-xl border border-border bg-card p-4 sm:grid-cols-2 lg:grid-cols-3" onSubmit={event => { event.preventDefault(); apply(); }}>
      <label className="space-y-1 text-sm font-medium"><span>Report status</span><select aria-label="Report status" className={field} value={filters.status ?? (safeguarding ? "outstanding" : "")} onChange={event => setFilters(current => ({ ...current, status: (event.target.value || undefined) as RoomModerationQueueInput["status"] }))}>{!safeguarding && <option value="">All statuses</option>}{(safeguarding ? safeguardingStatuses : roomModerationStatuses).map(value => <option key={value} value={value}>{statusLabels[value]}</option>)}</select></label>
      {safeguarding && <label className="space-y-1 text-sm font-medium"><span>Assignment</span><select aria-label="Assignment" className={field} value={filters.assignment ?? "all"} onChange={event => setFilters(current => ({ ...current, assignment: event.target.value as RoomModerationQueueInput["assignment"] }))}>{safeguardingAssignments.map(value => <option key={value} value={value}>{assignmentLabels[value]}</option>)}</select></label>}
      <label className="space-y-1 text-sm font-medium"><span>Report category</span><select aria-label="Report category" className={field} value={filters.category ?? ""} onChange={event => setFilters(current => ({ ...current, category: (event.target.value || undefined) as RoomModerationQueueInput["category"] }))}><option value="">All categories</option>{roomReportCategories.map(value => <option key={value} value={value}>{roomReportCategoryLabels[value]}</option>)}</select></label>
      <label className="space-y-1 text-sm font-medium"><span>Report priority</span><select aria-label="Report priority" className={field} value={filters.priority ?? ""} onChange={event => setFilters(current => ({ ...current, priority: (event.target.value || undefined) as RoomModerationQueueInput["priority"] }))}><option value="">All priorities</option>{roomModerationPriorities.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
      <label className="space-y-1 text-sm font-medium"><span>Room filter</span><select aria-label="Room filter" className={field} disabled={!!roomId} value={filters.roomId ?? ""} onChange={event => setFilters(current => ({ ...current, roomId: event.target.value || undefined }))}><option value="">All authorised rooms</option>{filters.roomId && !rooms.has(filters.roomId) && <option value={filters.roomId}>Selected room</option>}{[...rooms].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
      <label className="space-y-1 text-sm font-medium"><span>Sort reports</span><select aria-label="Sort reports" className={field} value={filters.sort ?? (safeguarding ? "priority" : "newest")} onChange={event => setFilters(current => ({ ...current, sort: event.target.value as RoomModerationQueueInput["sort"] }))}>{safeguarding && <option value="priority">Priority, then oldest first</option>}<option value="newest">Newest first</option><option value="oldest">Oldest first</option></select></label>
      <div className="flex flex-wrap items-end gap-2"><Button type="submit" className="min-h-11" disabled={!!state.busy}>Apply report filters</Button><Button type="button" variant="outline" className="min-h-11" disabled={!!state.busy} onClick={() => { onInteraction?.(); controller.refresh(); }}>Refresh reports</Button></div>
    </form>
    {page && <><p role="status" className="text-sm text-muted-foreground">{page.outstanding} outstanding {page.outstanding === "1" ? "case" : "cases"}. {page.total} {page.total === "1" ? "case matches" : "cases match"} these filters.</p>
      {!page.items.length ? <p className="rounded-xl border border-dashed border-border p-8 text-center text-sm">{safeguarding ? overview?.outstanding === "0" && (applied.status ?? "outstanding") === "outstanding" && !applied.category && !applied.priority && (applied.assignment === undefined || applied.assignment === "all") ? "There are no outstanding safeguarding cases." : "No safeguarding cases match the selected filters." : "No reports are available for your current permissions and filters."}</p>
        : <div className="grid gap-4 md:grid-cols-2">{page.items.map(item => <article key={item.id} data-moderation-case={item.id} data-message-id={item.messageId} className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4">
          <h2 className="break-words text-lg font-semibold [overflow-wrap:anywhere]">{item.roomName}</h2><p className="text-xs text-muted-foreground">Reference {item.id}</p>
          {item.protected && <p className="text-sm font-medium">Protected platform investigation</p>}
          <dl className="grid gap-2 text-sm"><div><dt className="font-medium">Category</dt><dd>{roomReportCategoryLabels[item.category]}</dd></div><div><dt className="font-medium">Status</dt><dd>{roomModerationStatusLabels[item.status]}</dd></div><div><dt className="font-medium">Priority</dt><dd className="capitalize">{item.priority}</dd></div><div><dt className="font-medium">Reports</dt><dd>{item.reportCount}</dd></div><div><dt className="font-medium">Submitted</dt><dd><time dateTime={item.createdAt}>{localDate(item.createdAt)}</time></dd></div><div><dt className="font-medium">Assigned investigator</dt><dd>{moderationAssigneeLabel(item.assigneeIdentityId, item.assigneeName)}</dd></div>{overview && <div><dt className="font-medium">Age since case creation</dt><dd>{safeguardingCaseAge(item.createdAt, overview.asOf)}</dd></div>}</dl>
          <Button asChild variant="outline" className="min-h-11"><a href={`${baseHref}/${item.id}${moderationQueryString(applied, false) ? `?${moderationQueryString(applied, false)}` : ""}`}>Review case</a></Button>
        </article>)}</div>}
      {page.nextCursor && <Button asChild variant="outline" className="min-h-11"><a href={`${baseHref}?${moderationQueryString({ ...applied, cursor: page.nextCursor })}`}>Next report page</a></Button>}</>}
  </>;
}
