import type { ReactNode } from "react";
import Link from "next/link";
import { CircleAlert, Pencil, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Availability, RoomBackLink, RoomDate, RoomNotice, StatusBadge, audienceLabels, panelClass, postingLabels, statusLabels, visibilityLabels } from "@/components/chat-rooms/presentation";
import type { TutorRoomDetail, TutorSuspendedRoomSummary } from "@/lib/chat-rooms/tutor-types";
import { TutorLifecycleControls } from "./lifecycle-controls";

function RoomDetailItem({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return <div className={`min-w-0 space-y-1.5 ${wide ? "sm:col-span-2" : ""}`}><dt className="text-xs font-medium text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap break-words text-sm leading-relaxed [overflow-wrap:anywhere]">{children}</dd></div>;
}

export function SuspendedTutorRoom({ room }: { room: TutorSuspendedRoomSummary }) {
  return <div className="mx-auto max-w-3xl space-y-6">
    <div className="flex flex-wrap items-center gap-3">
      <RoomBackLink href="/tutor/chat-rooms">Back to My Teaching Rooms</RoomBackLink>
      <StatusBadge status="suspended" />
    </div>
    <h1 className="break-words text-3xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-4xl">{room.name}</h1>
    <section className={panelClass} aria-labelledby="teaching-room-suspended-heading">
      <CircleAlert className="mb-4 size-7 text-destructive" aria-hidden="true" />
      <h2 id="teaching-room-suspended-heading" className="text-xl font-semibold">Room suspended</h2>
      <p className="mt-3 text-sm leading-relaxed text-muted-foreground">This room has been suspended by TutorSeekers and is currently unavailable.</p>
    </section>
  </div>;
}

export function TutorRoomDetails({ room, success }: { room: TutorRoomDetail; success: "created" | "updated" | "status" | null }) {
  return <>
    {room.availability === "available" && <a href={`/tutor/chat-rooms/${room.id}/members`} className="inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4">Manage members</a>}
    {room.status === "active" && room.availability !== "expired" && <a href={`/chat-rooms/${room.id}/moderation`} className="inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4">Review message reports</a>}
    <div>
      <RoomBackLink href="/tutor/chat-rooms">Back to My Teaching Rooms</RoomBackLink>
      <div className="mt-3 flex flex-col justify-between gap-5 sm:flex-row sm:items-start">
        <div className="min-w-0 space-y-3"><div className="flex flex-wrap gap-2"><StatusBadge status={room.status} /><span className="rounded-full border border-border px-2.5 py-1 text-xs font-medium">{visibilityLabels[room.visibility]}</span></div><h1 className="break-words text-3xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-4xl">{room.name}</h1>{(room.subject || room.educationLevel) && <p className="break-words text-sm text-muted-foreground">{[room.subject, room.educationLevel].filter(Boolean).join(" · ")}</p>}<Availability value={room.availability} /></div>
        <Button asChild variant="outline" className="min-h-11 self-start"><Link href={`/tutor/chat-rooms/${encodeURIComponent(room.id)}/edit`} prefetch={false}><Pencil className="size-4" aria-hidden="true" />Edit room</Link></Button>
      </div>
    </div>
    {success && <RoomNotice>{success === "created" ? `Teaching room created successfully${room.status === "draft" ? " as a draft" : ""}.` : success === "updated" ? "Your room settings have been saved." : `Room status saved: ${statusLabels[room.status]}.`}</RoomNotice>}
    {room.availability === "expired" && <div className="rounded-xl border border-amber-800/30 bg-amber-50 p-4 text-sm leading-relaxed text-amber-950">This room has expired and is unavailable to members. You can edit its expiry; other eligibility requirements will still apply.</div>}
    <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <section className={panelClass} aria-labelledby="teaching-room-overview-heading">
        <h2 id="teaching-room-overview-heading" className="mb-6 text-xl font-semibold">Room overview</h2>
        <dl className="grid gap-x-6 gap-y-6 sm:grid-cols-2">
          <RoomDetailItem label="Description" wide>{room.description || "No description provided."}</RoomDetailItem>
          <RoomDetailItem label="Subject">{room.subject || "Not specified"}</RoomDetailItem>
          <RoomDetailItem label="Education level">{room.educationLevel || "Not specified"}</RoomDetailItem>
          <RoomDetailItem label="Visibility">{visibilityLabels[room.visibility]}</RoomDetailItem>
          <RoomDetailItem label="Audience">{audienceLabels[room.audience]}</RoomDetailItem>
          <RoomDetailItem label="Posting permissions">{postingLabels[room.postingMode]}</RoomDetailItem>
          <RoomDetailItem label="Expiry"><RoomDate value={room.expiresAt} /></RoomDetailItem>
          <RoomDetailItem label="Room rules" wide>{room.rules || "No additional room rules."}</RoomDetailItem>
          <RoomDetailItem label="Created"><RoomDate value={room.createdAt} /></RoomDetailItem>
          <RoomDetailItem label="Last updated"><RoomDate value={room.updatedAt} /></RoomDetailItem>
        </dl>
      </section>
      <section className={panelClass} aria-labelledby="teaching-room-membership-heading">
        <Users className="mb-4 size-6 text-muted-foreground" aria-hidden="true" />
        <h2 id="teaching-room-membership-heading" className="text-xl font-semibold">Membership</h2>
        <p className="mt-5 text-xl font-semibold">{room.membershipSummary.activeMembers.toLocaleString("en-GB")} of {room.membershipSummary.maxMembers.toLocaleString("en-GB")} members</p>
        <p className="mt-2 text-sm text-muted-foreground">{room.membershipSummary.remainingPlaces.toLocaleString("en-GB")} {room.membershipSummary.remainingPlaces === 1 ? "place" : "places"} available</p>
        <p className="mt-5 text-sm">{room.membershipSummary.moderators.toLocaleString("en-GB")} active {room.membershipSummary.moderators === 1 ? "moderator" : "moderators"}</p>
        <p className="mt-5 text-xs leading-relaxed text-muted-foreground">You take one membership place as the room owner. Counts describe active memberships, not people currently online.</p>
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">Requests and invitations can be managed below when this room is available. Full member moderation is planned for a later update.</p>
      </section>
    </div>
    <section className={panelClass} aria-labelledby="teaching-room-management-heading"><h2 id="teaching-room-management-heading" className="text-xl font-semibold">Room management</h2><p className="mb-5 mt-2 text-sm leading-relaxed text-muted-foreground">Choose a status change below. Each change needs your confirmation and checks that the room is still eligible.</p><TutorLifecycleControls key={`${room.id}:${room.version}`} room={room} /></section>
    <p className="text-xs leading-relaxed text-muted-foreground">This page manages your room settings. The live group messaging workspace will be available in a later update.</p>
  </>;
}
