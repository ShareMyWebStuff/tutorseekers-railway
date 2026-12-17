import Link from "next/link";
import { MessageSquare, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AdminRoomPage, AdminRoomQuery, AdminRoomStatistics, AdminRoomSummary } from "@/lib/chat-rooms/admin-types";
import { adminRoomAvailabilities, adminRoomSorts } from "@/lib/chat-rooms/admin-types";
import { adminRoomSearchMaximum } from "@/lib/chat-rooms/admin-validation";
import { roomAudiences, roomStatuses, roomVisibilities } from "@/lib/chat-rooms/types";
import { AdminDate, Availability, StatusBadge, audienceLabels, availabilityLabels, controlClass, linkClass, panelClass, statusLabels, visibilityLabels } from "./presentation";

const sortLabels = { updated_desc: "Most recently updated", created_desc: "Newest first", created_asc: "Oldest first", name_asc: "Room name A–Z", name_desc: "Room name Z–A" };

export function adminRoomListHref(query: AdminRoomQuery, cursor?: string): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && key !== "cursor") params.set(key, String(value));
  if (cursor) params.set("cursor", cursor);
  return `/admin/chat-rooms${params.size ? `?${params.toString()}` : ""}`;
}

export function RoomStatistics({ statistics }: { statistics: AdminRoomStatistics }) {
  const cards = [["Total rooms", statistics.totalRooms], ["Active rooms", statistics.activeRooms], ["Platform rooms", statistics.platformRooms], ["Tutor rooms", statistics.tutorRooms], ["Suspended rooms", statistics.suspendedRooms], ["Draft rooms", statistics.draftRooms]] as const;
  return <section aria-labelledby="room-statistics-heading" className="space-y-3"><h2 id="room-statistics-heading" className="sr-only">Room statistics</h2><dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">{cards.map(([label, value]) => <div key={label} className="min-w-0 rounded-xl border border-border bg-card px-4 py-4"><dt className="text-xs font-medium text-muted-foreground sm:text-sm">{label}</dt><dd className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">{value.toLocaleString("en-GB")}</dd></div>)}</dl><p className="text-xs leading-relaxed text-muted-foreground">Statistics cover all rooms before filters. Active reflects stored status; effective availability is shown separately for each room.</p></section>;
}

export function RoomFilters({ query, invalid }: { query: AdminRoomQuery; invalid: boolean }) {
  return <section className={panelClass} aria-labelledby="room-filter-heading">
    <h2 id="room-filter-heading" className="mb-5 text-lg font-semibold">Find a room</h2>
    {invalid && <p role="alert" className="mb-5 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">The search link contains invalid filters or an invalid page reference. Choose valid filters and search again.</p>}
    <form method="get" action="/admin/chat-rooms" className="space-y-5">
      <div className="grid gap-4 md:grid-cols-3">
        <div className="space-y-2 md:col-span-2"><label htmlFor="room-search" className="text-sm font-medium">Search rooms</label><div className="relative"><Search className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" aria-hidden="true" /><input id="room-search" name="search" type="search" maxLength={adminRoomSearchMaximum * 2} defaultValue={query.search ?? ""} placeholder="Room name, subject, level or tutor name" className={`${controlClass} pl-9`} aria-describedby="room-search-hint" /></div><p id="room-search-hint" className="text-xs text-muted-foreground">Up to {adminRoomSearchMaximum} characters. Search runs when you select Search rooms.</p></div>
        <div className="space-y-2"><label htmlFor="room-sort" className="text-sm font-medium">Sort by</label><select id="room-sort" name="sort" defaultValue={query.sort ?? "updated_desc"} className={controlClass}>{adminRoomSorts.map(sort => <option key={sort} value={sort}>{sortLabels[sort]}</option>)}</select></div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="min-w-0 space-y-2"><label htmlFor="ownership-filter" className="text-sm font-medium">Ownership</label><select id="ownership-filter" name="ownership" defaultValue={query.ownership ?? ""} className={controlClass}><option value="">All ownership</option><option value="platform">Platform</option><option value="tutor">Tutor</option></select></div>
        <div className="min-w-0 space-y-2"><label htmlFor="status-filter" className="text-sm font-medium">Status</label><select id="status-filter" name="status" defaultValue={query.status ?? ""} className={controlClass}><option value="">All statuses</option>{roomStatuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}</select></div>
        <div className="min-w-0 space-y-2"><label htmlFor="visibility-filter" className="text-sm font-medium">Visibility</label><select id="visibility-filter" name="visibility" defaultValue={query.visibility ?? ""} className={controlClass}><option value="">All visibility</option>{roomVisibilities.map(visibility => <option key={visibility} value={visibility}>{visibilityLabels[visibility]}</option>)}</select></div>
        <div className="min-w-0 space-y-2"><label htmlFor="audience-filter" className="text-sm font-medium">Audience</label><select id="audience-filter" name="audience" defaultValue={query.audience ?? ""} className={controlClass}><option value="">All audiences</option>{roomAudiences.map(audience => <option key={audience} value={audience}>{audienceLabels[audience]}</option>)}</select></div>
        <div className="min-w-0 space-y-2"><label htmlFor="availability-filter" className="text-sm font-medium">Availability</label><select id="availability-filter" name="availability" defaultValue={query.availability ?? ""} className={controlClass}><option value="">All availability</option>{adminRoomAvailabilities.map(availability => <option key={availability} value={availability}>{availabilityLabels[availability]}</option>)}</select></div>
      </div>
      <div className="flex flex-wrap items-center gap-3"><Button type="submit" className="min-h-11">Search rooms</Button><Button asChild variant="outline" className="min-h-11"><Link href="/admin/chat-rooms" prefetch={false}>Clear filters</Link></Button></div>
    </form>
  </section>;
}

function RoomName({ room }: { room: AdminRoomSummary }) {
  return <div className="min-w-0 space-y-1.5"><Link href={`/admin/chat-rooms/${encodeURIComponent(room.id)}`} prefetch={false} className={`${linkClass} break-words font-semibold [overflow-wrap:anywhere]`}>{room.name}</Link>{(room.subject || room.educationLevel) && <p className="break-words text-xs text-muted-foreground">{[room.subject, room.educationLevel].filter(Boolean).join(" · ")}</p>}</div>;
}

function RoomActions({ room }: { room: AdminRoomSummary }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1"><Link href={`/admin/chat-rooms/${encodeURIComponent(room.id)}`} prefetch={false} className={`${linkClass} inline-flex min-h-11 items-center text-sm font-semibold`} aria-label={`Manage ${room.name}`}>Manage</Link><Link href={`/admin/chat-rooms/${encodeURIComponent(room.id)}/edit`} prefetch={false} className={`${linkClass} inline-flex min-h-11 items-center text-sm`} aria-label={`Edit ${room.name}`}>Edit</Link></div>;
}

export function RoomResults({ page, query }: { page: AdminRoomPage; query: AdminRoomQuery }) {
  const filtered = Boolean(query.search || query.ownership || query.status || query.visibility || query.audience || query.availability || query.cursor);
  if (!page.items.length) return <section className={`${panelClass} py-12 text-center`} aria-labelledby="rooms-empty-heading"><MessageSquare className="mx-auto mb-4 size-9 text-muted-foreground" aria-hidden="true" /><h2 id="rooms-empty-heading" className="text-xl font-semibold">{filtered ? "No rooms match your search" : "No chat rooms yet"}</h2><p className="mx-auto mb-6 mt-2 max-w-md text-sm text-muted-foreground">{filtered ? "Try changing your search or clearing the filters." : "Create your first community room to get started."}</p><Button asChild className="min-h-11" variant={filtered ? "outline" : "default"}><Link href={filtered ? "/admin/chat-rooms" : "/admin/chat-rooms/new"} prefetch={false}>{!filtered && <Plus className="size-4" aria-hidden="true" />}{filtered ? "Clear filters" : "Create room"}</Link></Button></section>;

  return <section aria-labelledby="room-results-heading" className="space-y-4">
    <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 id="room-results-heading" className="text-xl font-semibold">Rooms</h2><p className="text-sm text-muted-foreground">{page.items.length} {page.items.length === 1 ? "room" : "rooms"} on this page · active memberships, not online users</p></div>
    <div className="hidden rounded-xl border border-border bg-card xl:block"><table className="w-full table-fixed text-left text-sm"><caption className="sr-only">Chat rooms matching the current search and filters</caption><thead className="border-b border-border bg-muted/60 text-xs"><tr>{[["Room name", "w-[23%]"], ["Ownership", "w-[11%]"], ["Audience", "w-[12%]"], ["Members", "w-[8%]"], ["Visibility", "w-[10%]"], ["Status and availability", "w-[16%]"], ["Last updated", "w-[11%]"], ["Actions", "w-[9%]"]].map(([label, width]) => <th key={label} scope="col" className={`${width} px-3 py-4 font-semibold first:rounded-tl-xl last:rounded-tr-xl`}>{label}</th>)}</tr></thead><tbody className="divide-y divide-border">{page.items.map(room => <tr key={room.id} className="align-top"><td className="px-3 py-5"><RoomName room={room} /></td><td className="break-words px-3 py-5"><p className="font-medium">{room.ownershipType === "platform" ? "Platform" : "Tutor"}</p>{room.ownershipType === "tutor" && <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{room.ownerDisplayName ?? "Former tutor"}</p>}</td><td className="break-words px-3 py-5 text-xs leading-relaxed">{audienceLabels[room.audience]}</td><td className="px-3 py-5 text-xs">{room.activeMembers.toLocaleString("en-GB")} / {room.maxMembers.toLocaleString("en-GB")}</td><td className="px-3 py-5 text-xs">{visibilityLabels[room.visibility]}</td><td className="space-y-2 px-3 py-5"><StatusBadge status={room.status} /><Availability value={room.availability} /></td><td className="px-3 py-5 text-xs leading-relaxed"><AdminDate value={room.updatedAt} /></td><td className="px-3 py-3"><RoomActions room={room} /></td></tr>)}</tbody></table></div>
    <div className="grid gap-4 md:grid-cols-2 xl:hidden">{page.items.map(room => <article key={room.id} className={panelClass}><div className="mb-4 flex min-w-0 items-start justify-between gap-3"><RoomName room={room} /><StatusBadge status={room.status} /></div><Availability value={room.availability} /><dl className="mt-5 grid min-w-0 grid-cols-2 gap-x-4 gap-y-4 text-sm">{[["Ownership", room.ownershipType === "platform" ? "Platform" : `Tutor · ${room.ownerDisplayName ?? "Former tutor"}`], ["Audience", audienceLabels[room.audience]], ["Members", `${room.activeMembers.toLocaleString("en-GB")} / ${room.maxMembers.toLocaleString("en-GB")}`], ["Visibility", visibilityLabels[room.visibility]]].map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-1 break-words font-medium [overflow-wrap:anywhere]">{value}</dd></div>)}<div className="col-span-2"><dt className="text-xs text-muted-foreground">Last updated</dt><dd className="mt-1 text-xs"><AdminDate value={room.updatedAt} /></dd></div></dl><div className="mt-4 border-t border-border pt-2"><RoomActions room={room} /></div></article>)}</div>
    <nav aria-label="Room result pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">{query.cursor ? <Button asChild variant="outline" className="min-h-11"><Link href={adminRoomListHref(query)} prefetch={false}>Back to first page</Link></Button> : <p className="text-xs text-muted-foreground">Showing the first page</p>}{page.nextCursor && <Button asChild variant="outline" className="min-h-11"><Link href={adminRoomListHref(query, page.nextCursor)} prefetch={false}>Next page</Link></Button>}</nav>
  </section>;
}
