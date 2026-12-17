import Link from "next/link";
import { BookOpen, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Availability, RoomDate, StatusBadge, controlClass, linkClass, panelClass, statusLabels, visibilityLabels } from "@/components/chat-rooms/presentation";
import type { TutorRoomPage, TutorRoomQuery, TutorRoomStatistics as TutorRoomStatisticsData } from "@/lib/chat-rooms/tutor-types";
import { tutorRoomSorts } from "@/lib/chat-rooms/tutor-types";
import { tutorRoomSearchMaximum } from "@/lib/chat-rooms/tutor-validation";
import { roomStatuses, roomVisibilities } from "@/lib/chat-rooms/types";

const sortLabels = { updated_desc: "Most recently updated", created_desc: "Newest first", created_asc: "Oldest first", name_asc: "Room name A–Z", name_desc: "Room name Z–A" };

function listHref(query: TutorRoomQuery, cursor?: string): string {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (key !== "cursor" && value !== undefined) parameters.set(key, String(value));
  }
  if (cursor) parameters.set("cursor", cursor);
  return `/tutor/chat-rooms${parameters.size ? `?${parameters}` : ""}`;
}

export function TutorRoomStatistics({ statistics }: { statistics: TutorRoomStatisticsData }) {
  const cards = [["Active rooms", statistics.activeRooms], ["Draft rooms", statistics.draftRooms], ["Archived rooms", statistics.archivedRooms], ["Active memberships", statistics.activeMemberships]] as const;
  return <section aria-labelledby="teaching-room-statistics-heading" className="space-y-3">
    <h2 id="teaching-room-statistics-heading" className="sr-only">Your teaching rooms at a glance</h2>
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">{cards.map(([label, count]) => <div key={label} className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-5"><dt className="text-xs font-medium text-muted-foreground sm:text-sm">{label}</dt><dd className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">{count.toLocaleString("en-GB")}</dd></div>)}</dl>
    <p className="text-xs leading-relaxed text-muted-foreground">Totals cover your rooms before filters. Active room counts follow their saved status; expiry is shown separately. Membership totals cover rooms you can manage, include your owner memberships and are not unique people or online users.</p>
  </section>;
}

export function TutorRoomFilters({ query, invalid }: { query: TutorRoomQuery; invalid: boolean }) {
  return <section className={panelClass} aria-labelledby="teaching-room-search-heading">
    <h2 id="teaching-room-search-heading" className="mb-5 text-lg font-semibold">Find one of your rooms</h2>
    {invalid && <p role="alert" className="mb-5 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">This search link has invalid filters or an invalid page reference. Choose your filters and search again.</p>}
    <form method="get" action="/tutor/chat-rooms" className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]">
        <div className="min-w-0 space-y-2"><label htmlFor="teaching-room-search" className="text-sm font-medium">Search my rooms</label><div className="relative"><Search className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" aria-hidden="true" /><input id="teaching-room-search" name="search" type="search" defaultValue={query.search ?? ""} maxLength={tutorRoomSearchMaximum * 2} placeholder="Room name, subject or level" aria-describedby="teaching-room-search-hint" className={`${controlClass} pl-9`} /></div></div>
        <div className="min-w-0 space-y-2"><label htmlFor="teaching-room-status" className="text-sm font-medium">Status</label><select id="teaching-room-status" name="status" defaultValue={query.status ?? ""} className={controlClass}><option value="">All statuses</option>{roomStatuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}</select></div>
        <div className="min-w-0 space-y-2"><label htmlFor="teaching-room-visibility" className="text-sm font-medium">Visibility</label><select id="teaching-room-visibility" name="visibility" defaultValue={query.visibility ?? ""} className={controlClass}><option value="">All visibility</option>{roomVisibilities.map(visibility => <option key={visibility} value={visibility}>{visibilityLabels[visibility]}</option>)}</select></div>
        <div className="min-w-0 space-y-2"><label htmlFor="teaching-room-sort" className="text-sm font-medium">Sort by</label><select id="teaching-room-sort" name="sort" defaultValue={query.sort ?? "updated_desc"} className={controlClass}>{tutorRoomSorts.map(sort => <option key={sort} value={sort}>{sortLabels[sort]}</option>)}</select></div>
      </div>
      <p id="teaching-room-search-hint" className="text-xs leading-relaxed text-muted-foreground">Search up to {tutorRoomSearchMaximum} characters. Search runs when you select Search rooms. Suspended rooms show limited information and are excluded by a specific visibility filter.</p>
      <div className="flex flex-wrap gap-3"><Button type="submit" className="min-h-11">Search rooms</Button><Button asChild variant="outline" className="min-h-11"><Link href="/tutor/chat-rooms" prefetch={false}>Clear filters</Link></Button></div>
    </form>
  </section>;
}

export function TutorRoomResults({ page, query }: { page: TutorRoomPage; query: TutorRoomQuery }) {
  const filtered = Boolean(query.search || query.status || query.visibility || query.cursor);
  if (page.items.length === 0) return <section className={`${panelClass} py-12 text-center`} aria-labelledby="teaching-room-empty-heading">
    <BookOpen className="mx-auto mb-4 size-9 text-muted-foreground" aria-hidden="true" />
    <h2 id="teaching-room-empty-heading" className="text-xl font-semibold">{filtered ? "No rooms match your search" : "Create your first teaching room"}</h2>
    <p className="mx-auto mb-6 mt-3 max-w-lg text-sm leading-relaxed text-muted-foreground">{filtered ? "Try another room name or change your filters." : "Bring your study group together in a dedicated space for questions, revision and discussion."}</p>
    <Button asChild variant={filtered ? "outline" : "default"} className="min-h-11"><Link href={filtered ? "/tutor/chat-rooms" : "/tutor/chat-rooms/new"} prefetch={false}>{filtered ? "Clear filters" : "Create your first room"}</Link></Button>
  </section>;

  return <section className="space-y-4" aria-labelledby="teaching-room-results-heading">
    <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 id="teaching-room-results-heading" className="text-xl font-semibold">Your rooms</h2><p className="text-xs text-muted-foreground">{page.items.length} {page.items.length === 1 ? "room" : "rooms"} on this page</p></div>
    <div className="grid min-w-0 gap-5 md:grid-cols-2 xl:grid-cols-3">{page.items.map(room => <article key={room.id} className={`${panelClass} flex flex-col`}>
      <div className="mb-4 flex flex-wrap items-start gap-2"><StatusBadge status={room.status} />{room.kind === "manageable" && <span className="rounded-full border border-border px-2.5 py-1 text-xs font-medium">{visibilityLabels[room.visibility]}</span>}</div>
      <h3 className="break-words text-lg font-semibold [overflow-wrap:anywhere]">{room.kind === "manageable" ? <Link href={`/tutor/chat-rooms/${encodeURIComponent(room.id)}`} prefetch={false} className={linkClass}>{room.name}</Link> : room.name}</h3>
      {room.kind === "suspended" ? <p className="my-4 text-sm leading-relaxed text-muted-foreground">This room has been suspended by TutorSeekers and is currently unavailable.</p> : <>
        {(room.subject || room.educationLevel) && <p className="mt-2 break-words text-xs text-muted-foreground">{[room.subject, room.educationLevel].filter(Boolean).join(" · ")}</p>}
        {room.description && <p className="mt-4 line-clamp-3 break-words text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{room.description}</p>}
        <div className="my-4"><Availability value={room.availability} /></div>
        <p className="text-sm font-semibold">{room.activeMembers.toLocaleString("en-GB")} of {room.maxMembers.toLocaleString("en-GB")} members <span className="font-normal text-muted-foreground">including you</span></p>
        <dl className="my-4 space-y-2 text-xs leading-relaxed"><div><dt className="text-muted-foreground">Expiry</dt><dd><RoomDate value={room.expiresAt} /></dd></div><div><dt className="text-muted-foreground">Last updated</dt><dd><RoomDate value={room.updatedAt} /></dd></div></dl>
      </>}
      {room.kind === "manageable" && <div className="mt-auto border-t border-border pt-4"><Button asChild variant="outline" className="min-h-11"><Link href={`/tutor/chat-rooms/${encodeURIComponent(room.id)}`} prefetch={false} aria-label={`Manage ${room.name}`}>Manage room</Link></Button></div>}
    </article>)}</div>
    <nav aria-label="Teaching room pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
      {query.cursor ? <Button asChild variant="outline" className="min-h-11"><Link href={listHref(query)} prefetch={false}>Back to first page</Link></Button> : <p className="text-xs text-muted-foreground">Showing the first page</p>}
      {page.nextCursor && <Button asChild variant="outline" className="min-h-11"><Link href={listHref(query, page.nextCursor)} prefetch={false}>Next page</Link></Button>}
    </nav>
  </section>;
}

export function TutorCreateLink() {
  return <Button asChild className="min-h-11 self-start"><Link href="/tutor/chat-rooms/new" prefetch={false}><Plus className="size-4" aria-hidden="true" />Create room</Link></Button>;
}
