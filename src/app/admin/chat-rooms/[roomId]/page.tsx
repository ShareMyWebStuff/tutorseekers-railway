import { Suspense, type ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AdminBackLink, AdminDate, AdminNotice, AdminPage, Availability, StatusBadge, audienceLabels, panelClass, postingLabels, statusLabels, visibilityLabels } from "@/components/chat-admin/presentation";
import { PlatformPins } from "@/components/chat-admin/platform-pins";
import { pinLimit } from "@/lib/chat-rooms/pins";
import { LifecycleControls } from "@/components/chat-admin/lifecycle-controls";
import { AdminSessionBoundary } from "@/components/chat-admin/session-boundary";
import { requireChatRoomAdministrator } from "@/lib/chat-rooms/admin-service";
import type { AdminAuditEvent } from "@/lib/chat-rooms/admin-types";
import { ChatRoomError, type ChatRoomPage, type RoomStatus } from "@/lib/chat-rooms/types";
import Loading from "../loading";
import { RoomWorkflowManagement } from "@/components/chat-directory/workflow-server";

export const metadata = { title: "Manage chat room | TutorSeekers", robots: { index: false, follow: false } };
type Params = Promise<{ roomId: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function DetailItem({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return <div className={`min-w-0 space-y-1.5 ${wide ? "sm:col-span-2" : ""}`}><dt className="text-xs font-medium text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap break-words text-sm leading-relaxed [overflow-wrap:anywhere]">{children}</dd></div>;
}

function auditStatus(value: string): string {
  const labels: Record<string, string> = { ...statusLabels, left: "Left", removed: "Removed", restricted: "Restricted", banned: "Banned" };
  return labels[value] ?? "Updated";
}

function AuditHistory({ page, roomId, invalid, paginated }: { page: ChatRoomPage<AdminAuditEvent>; roomId: string; invalid: boolean; paginated: boolean }) {
  const href = `/admin/chat-rooms/${encodeURIComponent(roomId)}`;
  return <section className={panelClass} aria-labelledby="room-activity-heading" id="administrative-activity"><div className="mb-5 space-y-1"><h2 id="room-activity-heading" className="text-xl font-semibold">Administrative activity</h2><p className="text-sm text-muted-foreground">Room management and membership audit events. All times are UTC.</p></div>
    {invalid ? <div role="alert" className="space-y-3 text-sm"><p>This activity page reference is invalid. Reload the most recent activity.</p><Button asChild variant="outline" className="min-h-11"><Link href={`${href}#administrative-activity`} prefetch={false}>View recent activity</Link></Button></div>
      : page.items.length ? <ol className="divide-y divide-border">{page.items.map(event => <li key={event.id} className="flex flex-col justify-between gap-2 py-4 first:pt-0 sm:flex-row sm:gap-6"><div className="min-w-0 space-y-1"><p className="text-sm font-semibold">{event.description}</p><p className="break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">{event.actorDisplayName}</p>{event.previousStatus && event.status && <p className="text-xs text-muted-foreground">{auditStatus(event.previousStatus)} → {auditStatus(event.status)}</p>}</div><div className="shrink-0 text-xs leading-relaxed text-muted-foreground"><AdminDate value={event.createdAt} /></div></li>)}</ol>
        : <p className="py-3 text-sm text-muted-foreground">No administrative activity has been recorded on this page.</p>}
    {!invalid && (page.nextCursor || paginated) && <nav aria-label="Administrative activity pages" className="mt-4 flex flex-wrap justify-between gap-3 border-t border-border pt-4">{paginated && <Button asChild variant="outline" className="min-h-11"><Link href={`${href}#administrative-activity`} prefetch={false}>Recent activity</Link></Button>}{page.nextCursor && <Button asChild variant="outline" className="min-h-11"><Link href={`${href}?auditCursor=${encodeURIComponent(page.nextCursor)}#administrative-activity`} prefetch={false}>Older activity</Link></Button>}</nav>}
  </section>;
}

async function ManageRoom({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  const { actor, repository, scope } = await requireChatRoomAdministrator();
  const { roomId } = await params;
  let room;
  try { room = await repository.getRoomForManagement(actor, { roomId }); }
  catch (error) { if (error instanceof ChatRoomError && (error.code === "INVALID_INPUT" || (error.code === "UNAVAILABLE" && error.reason === "ROOM_UNAVAILABLE"))) notFound(); throw error; }
  const query = await searchParams;
  let audit: ChatRoomPage<AdminAuditEvent> = { items: [], nextCursor: null };
  let invalidAudit = false;
  const auditCursor = typeof query.auditCursor === "string" ? query.auditCursor : undefined;
  if (Array.isArray(query.auditCursor)) invalidAudit = true;
  else {
    try { audit = await repository.listAudit(actor, { roomId: room.id, ...(auditCursor ? { cursor: auditCursor } : {}) }); }
    catch (error) { if (!(error instanceof ChatRoomError) || error.code !== "INVALID_INPUT") throw error; invalidAudit = true; }
  }
  const success = typeof query.success === "string" && ["created", "updated", "status"].includes(query.success) ? query.success : null;
  return <AdminSessionBoundary scope={scope}><AdminPage>
    <div><AdminBackLink /><div className="mt-3 flex flex-col justify-between gap-5 sm:flex-row sm:items-start"><div className="min-w-0 space-y-3"><div className="flex flex-wrap items-center gap-2"><span className="rounded-full border border-border bg-muted px-2.5 py-1 text-xs font-medium">{room.ownershipType === "platform" ? "Platform room" : "Tutor-owned room"}</span><StatusBadge status={room.status} /></div><h1 className="break-words text-3xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-4xl">{room.name}</h1><Availability value={room.availability} /></div><Button asChild variant="outline" className="min-h-11 self-start"><Link href={`/admin/chat-rooms/${encodeURIComponent(room.id)}/edit`} prefetch={false}><Pencil className="size-4" aria-hidden="true" />Edit room</Link></Button></div></div>
    {success && <AdminNotice>{success === "created" ? `Room created successfully${room.status === "draft" ? " as a draft" : ""}.` : success === "updated" ? "Room settings saved successfully." : `Room status saved: ${statusLabels[room.status as RoomStatus]}.`}</AdminNotice>}
    {room.ownershipType === "tutor" && !room.ownerEligible && <div className="rounded-xl border border-amber-800/30 bg-amber-50 p-4 text-sm leading-relaxed text-amber-950">This room is currently unavailable because its tutor no longer meets the eligibility requirements. Metadata remains available for administrator oversight.</div>}
    <section className={panelClass} aria-labelledby="room-status-heading"><div className="mb-5 space-y-1"><h2 id="room-status-heading" className="text-xl font-semibold">Room status</h2><p className="text-sm text-muted-foreground">Lifecycle changes require confirmation and a fresh permissions check.</p></div><LifecycleControls key={`${room.id}:${room.version}`} room={room} /></section>
    <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <section className={panelClass} aria-labelledby="room-overview-heading"><h2 id="room-overview-heading" className="mb-6 text-xl font-semibold">Overview</h2><dl className="grid gap-x-6 gap-y-6 sm:grid-cols-2"><DetailItem label="Description" wide>{room.description || "No description provided."}</DetailItem><DetailItem label="Subject">{room.subject || "Not specified"}</DetailItem><DetailItem label="Education level">{room.educationLevel || "Not specified"}</DetailItem><DetailItem label="Visibility">{visibilityLabels[room.visibility]}</DetailItem><DetailItem label="Audience">{audienceLabels[room.audience]}</DetailItem><DetailItem label="Posting permissions">{postingLabels[room.postingMode]}</DetailItem><DetailItem label="Membership capacity">{room.maxMembers.toLocaleString("en-GB")} active members</DetailItem><DetailItem label="Room rules" wide>{room.rules || "No additional room rules."}</DetailItem><DetailItem label="Created"><AdminDate value={room.createdAt} /></DetailItem><DetailItem label="Last updated"><AdminDate value={room.updatedAt} /></DetailItem><DetailItem label="Expiry"><AdminDate value={room.expiresAt} /></DetailItem></dl></section>
      <div className="min-w-0 space-y-6"><section className={panelClass} aria-labelledby="room-ownership-heading"><h2 id="room-ownership-heading" className="mb-6 text-xl font-semibold">Ownership</h2><dl className="space-y-5"><DetailItem label="Room ownership">{room.ownershipType === "platform" ? "TutorSeekers platform" : "Tutor-owned"}</DetailItem>{room.ownershipType === "tutor" && <><DetailItem label="Tutor">{room.ownerDisplayName ?? "Former tutor"}</DetailItem><DetailItem label="Owner eligibility">{room.ownerEligible ? "Currently eligible" : "Eligibility requirements not met"}</DetailItem></>}<DetailItem label="Created by">{room.creatorDisplayName}</DetailItem></dl></section><section className={panelClass} aria-labelledby="room-membership-heading"><h2 id="room-membership-heading" className="mb-6 text-xl font-semibold">Membership summary</h2><dl className="space-y-5"><DetailItem label="Active members">{room.membershipSummary.activeMembers.toLocaleString("en-GB")} / {room.membershipSummary.maxMembers.toLocaleString("en-GB")}</DetailItem><DetailItem label="Active moderators">{room.membershipSummary.moderators.toLocaleString("en-GB")}</DetailItem><DetailItem label="Restricted members">{room.membershipSummary.restrictedMembers.toLocaleString("en-GB")}</DetailItem></dl><p className="mt-5 text-xs text-muted-foreground">Counts represent active memberships, not people currently online. Full member moderation is not available here.</p></section></div>
    </div>
    <Button asChild variant="outline" className="min-h-11 self-start"><Link href={`/admin/chat-rooms/${encodeURIComponent(room.id)}/members`} prefetch={false}>Manage members</Link></Button>
    {pinLimit() > 0 && room.ownershipType === "platform" && room.availability === "available" && room.audience !== "supervised" &&
      <PlatformPins key={`${scope}:${room.id}:${room.version}`} roomId={room.id} />}
    <RoomWorkflowManagement roomId={room.id} surface="admin" searchParams={searchParams} />
    <AuditHistory page={audit} roomId={room.id} invalid={invalidAudit} paginated={Boolean(auditCursor)} />
    <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"><ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />Administrator oversight provides room metadata and audit activity. It does not enrol you as a member or grant access to participant chat history.</p>
  </AdminPage></AdminSessionBoundary>;
}

export default function ManageChatRoomPage({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><ManageRoom params={params} searchParams={searchParams} /></Suspense>;
}
