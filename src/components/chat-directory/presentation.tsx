/* eslint-disable @next/next/no-html-link-for-pages -- Protected directory navigation deliberately requests fresh server authority instead of retained route data. */
import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowLeft, ArrowRight, BookOpen, Calculator, Check, FlaskConical, GraduationCap, LockKeyhole, MessagesSquare, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { audienceLabels, postingLabels, visibilityLabels } from "@/components/chat-rooms/presentation";
import type { DirectoryAccess, DirectoryQuery, DirectoryRoomDetail, DirectoryRoomPage, DirectoryRoomSummary, DirectorySection } from "@/lib/chat-rooms/directory-types";
import { changeDirectorySection, directoryQueryParams } from "@/lib/chat-rooms/directory-validation";
import type { RoomDepartureAction, RoomMembershipActions } from "@/lib/chat-rooms/membership-types";
import { JoinRoomButton, LeaveRoomButton, MembershipCursorRecovery } from "./membership-actions";
import { DirectoryMembershipNotice } from "./membership-context";
import type { RoomRequestActions } from "@/lib/chat-rooms/invitation-types";
import { RoomRequestControls } from "./workflow-presentation";
import { RoomUnreadBadge } from "../chat-unread/unread-provider";
import { RoomMutedIndicator } from "../chat-notifications/room-notification-settings";

export const sectionLabels: Readonly<Record<DirectorySection, string>> = {
  "my-rooms": "My Rooms", community: "Community Rooms", tutors: "Tutor Rooms",
};
const focusClass = "focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring";

export function directoryHref(query: DirectoryQuery = {}): string {
  const params = directoryQueryParams(query);
  return "/chat-rooms?" + params.toString();
}

export function roomChatHref(roomId: string, query: DirectoryQuery): string {
  const params = directoryQueryParams(query).toString();
  return `/chat-rooms/${roomId}/chat${params ? `?${params}` : ""}`;
}

export function DirectoryPage({ children }: { children: ReactNode }) {
  return <div className="mx-auto w-full min-w-0 max-w-6xl space-y-7 px-4 py-8 sm:px-8 sm:py-12"><DirectoryMembershipNotice />{children}</div>;
}

export function DirectoryHeading({ access, title = "Chat Rooms" }: { access: DirectoryAccess; title?: "Chat Rooms" | "Invitations" }) {
  return <div className="flex min-w-0 flex-col justify-between gap-5 sm:flex-row sm:items-start">
    <div className="min-w-0 space-y-3"><div className="flex items-center gap-3"><span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-soft-honey/50"><MessagesSquare aria-hidden="true" className="size-6" /></span><h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1></div><p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">{title === "Invitations" ? "Review invitations and track your membership requests." : "Explore learning communities and discover tutor-led study groups."}</p></div>
    <div className="flex shrink-0 flex-wrap gap-3">
      {access.canManageTutorRooms && <Button asChild variant="outline" className="min-h-11"><a href="/tutor/chat-rooms">Manage my rooms</a></Button>}
      {access.canManagePlatformRooms && <Button asChild variant="outline" className="min-h-11"><a href="/admin/chat-rooms">Manage community rooms</a></Button>}
    </div>
  </div>;
}

export function DirectorySections({ tab, query = {}, invitationCount }: { tab: DirectorySection | "invitations"; query?: DirectoryQuery; invitationCount?: number }) {
  return <div className="space-y-3"><nav aria-label="Room sections" className="grid grid-cols-1 gap-1 rounded-xl border border-border bg-secondary p-1.5 min-[375px]:grid-cols-2 sm:w-fit sm:grid-cols-4 sm:gap-2">
    {(Object.entries(sectionLabels) as [DirectorySection, string][]).map(([value, label]) => <a key={value} href={directoryHref(tab === "invitations" && value === (query.tab ?? "my-rooms") ? query : changeDirectorySection(query, value))} aria-current={tab === value ? "page" : undefined} className={`flex min-h-11 items-center justify-center rounded-lg px-3 py-2 text-center text-sm font-semibold ${focusClass} ${tab === value ? "bg-ink-navy text-warm-ivory shadow-sm" : "text-muted-foreground hover:bg-background hover:text-foreground"}`}>{label}</a>)}
    <a href={`/chat-rooms/invitations?${directoryQueryParams(query).toString()}`} aria-current={tab === "invitations" ? "page" : undefined} aria-label={invitationCount === undefined ? undefined : `Invitations, ${invitationCount} actionable invitations`} className={`flex min-h-11 items-center justify-center gap-2 rounded-lg px-3 py-2 text-center text-sm font-semibold ${focusClass} ${tab === "invitations" ? "bg-ink-navy text-warm-ivory shadow-sm" : "text-muted-foreground hover:bg-background hover:text-foreground"}`}>Invitations{invitationCount !== undefined && <span aria-hidden="true" className="rounded-full border border-current/30 px-2 py-0.5 text-xs">{invitationCount}</span>}</a>
  </nav><a href="/chat-rooms/unread" className={`inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4 ${focusClass}`}>Rooms with unread messages</a></div>;
}

function SubjectIcon({ subject }: { subject: string | null }) {
  const value = subject?.toLowerCase() ?? "";
  const Icon = /math|numeracy|algebra/.test(value) ? Calculator
    : /science|physics|chemistry|biology/.test(value) ? FlaskConical
      : /english|literature|language/.test(value) ? BookOpen
        : /exam|revision/.test(value) ? GraduationCap : MessagesSquare;
  return <Icon aria-hidden="true" className="size-6" />;
}

function Badge({ children, joined = false }: { children: ReactNode; joined?: boolean }) {
  return <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-semibold ${joined ? "border-emerald-800/20 bg-emerald-50 text-emerald-950" : "border-border bg-background text-foreground"}`}>{children}</span>;
}

export function RoomBadges({ room }: { room: DirectoryRoomSummary }) {
  return <div className="flex flex-wrap gap-2">
    {room.joined && <Badge joined><Check className="size-3.5" aria-hidden="true" />Joined</Badge>}
    {room.joined && <RoomUnreadBadge roomId={room.id} />}
    {room.joined && <RoomMutedIndicator roomId={room.id} />}
    <Badge>{visibilityLabels[room.visibility]}</Badge>
    {room.status === "locked" && <Badge><LockKeyhole className="size-3.5" aria-hidden="true" />Locked</Badge>}
    {room.activeMembers >= room.maxMembers && <Badge>Full</Badge>}
    {room.availability === "available" && !room.joined && <Badge>Available</Badge>}
  </div>;
}

export function RoomCard({ room, query, actions, requestActions }: { room: DirectoryRoomSummary; query: DirectoryQuery; actions?: RoomMembershipActions; requestActions?: RoomRequestActions }) {
  const labelId = `room-${room.id}-name`;
  const params = directoryQueryParams(query);
  return <article aria-labelledby={labelId} className="flex min-w-0 flex-col rounded-2xl border border-border bg-card p-5 shadow-sm sm:p-6">
    <div className="mb-4 flex size-12 items-center justify-center rounded-xl bg-soft-honey/45"><SubjectIcon subject={room.subject} /></div>
    <h3 id={labelId} className="break-words text-xl leading-snug font-semibold [overflow-wrap:anywhere]">{room.name}</h3>
    {(room.subject || room.educationLevel) && <p className="mt-2 break-words text-sm font-medium text-muted-foreground [overflow-wrap:anywhere]">{[room.subject, room.educationLevel].filter(Boolean).join(" · ")}</p>}
    {room.description && <p className="mt-3 line-clamp-3 break-words text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{room.description}</p>}
    <p className="mt-4 break-words text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{room.ownershipType === "platform" ? "TutorSeekers Community" : `Hosted by ${room.hostName}`}</p>
    <div className="mt-auto space-y-4 pt-5"><p className="flex items-center gap-2 text-sm"><Users className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span>{room.activeMembers.toLocaleString("en-GB")} of {room.maxMembers.toLocaleString("en-GB")} members</span></p><RoomBadges room={room} />
      <RoomMembershipInformation room={room} />
      {room.joined && <Button asChild className="min-h-11 w-full"><Link prefetch={false} href={roomChatHref(room.id, query)}>Open chat</Link></Button>}
      {query.tab !== "my-rooms" && actions?.joinToken && <JoinRoomButton key={actions.joinToken} roomId={room.id} roomName={room.name} token={actions.joinToken} chatHref={roomChatHref(room.id, query)} />}
      {requestActions && <RoomRequestControls roomId={room.id} actions={requestActions} />}
      {actions?.owner && <Button asChild variant="outline" className="min-h-11 w-full"><a href={`/tutor/chat-rooms/${room.id}`}>Manage room</a></Button>}
      <Button asChild variant="outline" className="min-h-11 w-full justify-between"><a href={`/chat-rooms/${room.id}?${params.toString()}`} aria-label={`View ${room.name} room`}>View room<ArrowRight className="size-4" aria-hidden="true" /></a></Button>
    </div>
  </article>;
}

const emptyCopy: Readonly<Record<DirectorySection, { heading: string; description: string }>> = {
  "my-rooms": { heading: "You haven't joined any rooms yet.", description: "Explore community and tutor rooms to find a group that interests you." },
  community: { heading: "No community rooms are available right now.", description: "Check back soon to discover learning communities for your account." },
  tutors: { heading: "There are no tutor rooms available to you at the moment.", description: "Check back soon or explore our community rooms." },
};

export function DirectoryResults({ page, query, actions = {}, requestActions = {} }: { page: DirectoryRoomPage; query: DirectoryQuery; actions?: Readonly<Record<string, RoomMembershipActions>>; requestActions?: Readonly<Record<string, RoomRequestActions>> }) {
  const tab = query.tab ?? "my-rooms";
  const filtered = !!(query.q || query.subject || query.level || query.visibility || query.availability || query.membership);
  return <section aria-labelledby="directory-results-heading" className="space-y-5">
    <div className="space-y-2"><h2 id="directory-results-heading" className="text-xl font-semibold">{sectionLabels[tab]}</h2><p className="text-sm text-muted-foreground">{tab === "my-rooms" ? "Your current memberships, including private rooms you can access." : tab === "community" ? "Learning communities hosted by TutorSeekers." : "Study groups and discussions hosted by eligible tutors."}</p><p role="status" aria-live="polite" className="text-sm text-muted-foreground">Showing {page.items.length} {page.items.length === 1 ? "room" : "rooms"} on this page.{page.nextCursor ? " More results are available." : ""}</p></div>
    {page.items.length ? <div className="grid items-stretch gap-5 md:grid-cols-2 lg:grid-cols-3">{page.items.map(room => <RoomCard key={room.id} room={room} query={query} actions={actions[room.id]} requestActions={requestActions[room.id]} />)}</div>
      : <div className="rounded-2xl border border-dashed border-border bg-secondary/40 px-5 py-10 text-center sm:px-8"><MessagesSquare className="mx-auto mb-4 size-8 text-muted-foreground" aria-hidden="true" /><h3 className="text-lg font-semibold">{query.cursor ? "There are no more rooms on this page." : filtered ? "No rooms match your search" : emptyCopy[tab].heading}</h3><p className="mx-auto mt-2 max-w-lg text-sm leading-relaxed text-muted-foreground">{query.cursor ? "Room availability may have changed. Return to the first page to see current rooms." : filtered ? "Try another keyword or remove some filters." : emptyCopy[tab].description}</p>{!query.cursor && filtered ? <Button asChild variant="outline" className="mt-5 min-h-11"><a href={directoryHref({ tab })}>Clear search and filters</a></Button> : !query.cursor && tab !== "community" && <Button asChild variant="outline" className="mt-5 min-h-11"><a href={directoryHref({ tab: "community" })}>Explore community rooms</a></Button>}</div>}
    {(query.cursor || page.nextCursor) && <nav aria-label="Room pages" className="flex flex-wrap justify-between gap-3 border-t border-border pt-5">
      {query.cursor && <Button asChild variant="outline" className="min-h-11"><a href={directoryHref({ ...query, cursor: undefined })}><ArrowLeft className="size-4" aria-hidden="true" />First page</a></Button>}
      {page.nextCursor && <Button asChild variant="outline" className="ml-auto min-h-11"><a href={directoryHref({ ...query, cursor: page.nextCursor })}>Next page<ArrowRight className="size-4" aria-hidden="true" /></a></Button>}
    </nav>}
    <p className="text-xs leading-relaxed text-muted-foreground">Membership counts show active memberships, including the tutor host where applicable. Eligible members can join public rooms or request approval where permitted. Invitations require your acceptance. Joined members can open the room chat.</p>
  </section>;
}

export function DirectoryIneligible() {
  return <section className="space-y-4 rounded-2xl border border-border bg-secondary/40 p-6 sm:p-8" aria-labelledby="directory-unavailable-heading"><h2 id="directory-unavailable-heading" className="text-xl font-semibold">Chat rooms are currently unavailable for your account.</h2><p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">Chat rooms are available to eligible adults with messaging enabled. Tutor accounts also need current verification. You can review your existing account information.</p><Button asChild variant="outline" className="min-h-11"><a href="/account">Manage account</a></Button></section>;
}

export function InvalidDirectoryQuery({ tab, query = { tab } }: { tab: DirectorySection; query?: DirectoryQuery }) {
  return <section role="status" className="space-y-4 rounded-xl border border-border bg-secondary/40 p-6"><MembershipCursorRecovery href={directoryHref({ ...query, cursor: undefined })} /><h2 className="text-xl font-semibold">This room page could not be opened</h2><p className="text-sm leading-relaxed text-muted-foreground">The section or page link is invalid, has expired, or no longer applies to your current access. Restart with the current search and filters.</p><Button asChild variant="outline" className="min-h-11"><a href={directoryHref({ ...query, cursor: undefined })}>Return to {sectionLabels[tab]}</a></Button></section>;
}

export function ChangedDirectoryResults({ query }: { query: DirectoryQuery }) {
  return <section role="status" className="space-y-4 rounded-xl border border-border bg-secondary/40 p-6"><MembershipCursorRecovery href={directoryHref({ ...query, cursor: undefined })} /><h2 className="text-xl font-semibold">Results have changed</h2><p className="text-sm text-muted-foreground">Room availability or your access has changed. Refresh these results to check your current search and filters.</p><Button asChild variant="outline" className="min-h-11"><a href={directoryHref({ ...query, cursor: undefined })}>Refresh these results</a></Button></section>;
}

function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return <div className="min-w-0 space-y-1.5"><dt className="text-sm text-muted-foreground">{label}</dt><dd className="break-words text-sm leading-relaxed font-medium [overflow-wrap:anywhere]">{children}</dd></div>;
}

export function RoomDetails({ room, query, actions, requestActions, invitationCount }: { room: DirectoryRoomDetail; query: DirectoryQuery; actions?: RoomMembershipActions; requestActions?: RoomRequestActions; invitationCount?: number }) {
  const availability = room.status === "locked" ? "Locked — read only" : room.activeMembers >= room.maxMembers ? "Full" : room.joined ? "Joined" : room.visibility === "approval_required" ? "Approval required" : room.visibility === "private" ? "Private" : "Available";
  return <DirectoryPage>
    <a href={directoryHref(query)} className={`inline-flex min-h-11 items-center gap-2 rounded-md text-sm font-medium hover:underline ${focusClass}`}><ArrowLeft aria-hidden="true" className="size-4" />Back to Chat Rooms</a>
    <DirectorySections tab={query.tab ?? "my-rooms"} query={query} invitationCount={invitationCount} />
    <div className="flex min-w-0 flex-col justify-between gap-5 sm:flex-row sm:items-start"><div className="min-w-0 space-y-3"><p className="break-words text-sm font-medium text-muted-foreground [overflow-wrap:anywhere]">{room.ownershipType === "platform" ? "TutorSeekers Community" : `Hosted by ${room.hostName}`}</p><h1 className="break-words text-3xl leading-tight font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-4xl">{room.name}</h1><RoomBadges room={room} /></div>{room.canManage && <Button asChild variant="outline" className="min-h-11 shrink-0 self-start"><a href={`/tutor/chat-rooms/${room.id}`}>Manage room</a></Button>}</div>
    {room.description && <p className="max-w-3xl break-words text-base leading-relaxed whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{room.description}</p>}
    <div className="max-w-sm space-y-4"><RoomMembershipInformation room={room} />{room.joined && <Button asChild className="min-h-11 w-full"><Link prefetch={false} href={roomChatHref(room.id, query)}>Open chat</Link></Button>}{actions?.joinToken && <JoinRoomButton key={actions.joinToken} roomId={room.id} roomName={room.name} token={actions.joinToken} chatHref={roomChatHref(room.id, query)} />}{requestActions && <RoomRequestControls roomId={room.id} actions={requestActions} />}{actions?.leaveToken && !actions.owner && <LeaveRoomButton key={actions.leaveToken} roomId={room.id} roomName={room.name} token={actions.leaveToken} moderator={actions.moderator} requiresInvitation={actions.requiresInvitation} returnHref={directoryHref({ ...query, cursor: undefined })} />}</div>
    <section className="rounded-2xl border border-border bg-card p-5 sm:p-7" aria-labelledby="room-information-heading"><h2 id="room-information-heading" className="mb-6 text-xl font-semibold">About this room</h2><dl className="grid gap-x-8 gap-y-6 sm:grid-cols-2 lg:grid-cols-3">
      <DetailField label="Subject">{room.subject || "General discussion"}</DetailField><DetailField label="Education level">{room.educationLevel || "All levels"}</DetailField><DetailField label="Audience">{audienceLabels[room.audience]}</DetailField>
      <DetailField label="Visibility">{visibilityLabels[room.visibility]}</DetailField><DetailField label="Availability">{availability}</DetailField><DetailField label="Your membership">{room.joined ? "Joined" : "Not a member"}</DetailField>
      <DetailField label="Membership count">{room.activeMembers.toLocaleString("en-GB")} active {room.activeMembers === 1 ? "membership" : "memberships"}</DetailField><DetailField label="Maximum membership">{room.maxMembers.toLocaleString("en-GB")} members</DetailField><DetailField label="Posting permissions">{room.status === "locked" ? "Read only while this room is locked" : postingLabels[room.postingMode]}</DetailField>
      <DetailField label="Expiry">{room.expiresAt ? <time dateTime={room.expiresAt}>{new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London", timeZoneName: "short" }).format(new Date(room.expiresAt))}</time> : "No expiry"}</DetailField>
    </dl></section>
    <section className="space-y-4 rounded-2xl border border-border bg-secondary/35 p-5 sm:p-7" aria-labelledby="room-rules-heading"><h2 id="room-rules-heading" className="text-xl font-semibold">Room rules</h2><p className="break-words text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{room.rules || "No additional room rules have been provided."}</p></section>
    <p className="text-sm leading-relaxed text-muted-foreground">This page provides room information and authorised membership actions. Joined members can use Open chat to read and send messages according to their current room permissions.</p>
  </DirectoryPage>;
}

function RoomMembershipInformation({ room }: { room: DirectoryRoomSummary }) {
  return room.status === "locked" ? <p className="text-sm leading-relaxed text-muted-foreground">This room is currently locked. New members cannot join.</p>
    : !room.joined && room.activeMembers >= room.maxMembers ? <p className="text-sm leading-relaxed text-muted-foreground">Room full</p>
      : !room.joined && room.visibility === "approval_required" ? <p className="text-sm leading-relaxed text-muted-foreground">Tutor or moderator approval is required to join this room.</p> : null;
}

export function SelfDeparturePage({ roomId, action, query }: { roomId: string; action: RoomDepartureAction; query: DirectoryQuery }) {
  return <DirectoryPage><h1 className="text-3xl font-semibold">Leave a room</h1><p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">You can leave your own active membership even when room information is unavailable. No room information or messages are shown here.</p><LeaveRoomButton key={action.leaveToken} roomId={roomId} token={action.leaveToken} moderator={action.moderator} returnHref={directoryHref({ ...query, cursor: undefined })} /><a href={directoryHref({ ...query, cursor: undefined })} className={`inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4 ${focusClass}`}>Back to Chat Rooms</a></DirectoryPage>;
}

export function UnavailableWithDeparture({ roomId, query }: { roomId: string; query: DirectoryQuery }) {
  return <DirectoryPage><h1 className="text-2xl font-semibold">This room is unavailable</h1><p className="text-sm text-muted-foreground">This room is unavailable or you no longer have access.</p><div className="flex flex-wrap gap-3"><Button asChild variant="outline" className="min-h-11"><a href={directoryHref({ ...query, cursor: undefined })}>Back to Chat Rooms</a></Button><Button asChild variant="outline" className="min-h-11"><a href={`/chat-rooms/${roomId}/leave?${directoryQueryParams(query).toString()}`}>Manage my departure</a></Button></div></DirectoryPage>;
}
