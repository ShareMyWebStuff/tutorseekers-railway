import { ArrowLeft, ArrowRight, MailPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { roleLabels } from "@/lib/roles";
import type { InvitationRecipient, RoomInvitationSummary, RoomRequestActions, RoomRequestSummary, RoomWorkflowPage } from "@/lib/chat-rooms/invitation-types";
import { WorkflowActionButton, WorkflowFeedbackProvider } from "./workflow-actions";
import { directoryQueryFields } from "@/lib/chat-rooms/directory-validation";

const statusLabels: Readonly<Record<string, string>> = { pending: "Pending", approved: "Approved", declined: "Declined", cancelled: "Cancelled", accepted: "Accepted", revoked: "Revoked", expired: "Expired", resolved: "Resolved" };
const panelClass = "min-w-0 space-y-5 rounded-xl border border-border bg-card p-5 sm:p-7";
const inputClass = "min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring";
export type WorkflowQuery = Readonly<Partial<Record<"invitationCursor" | "requestCursor" | "recipientSearch" | "recipientCursor" | "auditCursor" | typeof directoryQueryFields[number], string>>>;

export function workflowHref(base: string, query: WorkflowQuery, patch: WorkflowQuery = {}): string {
  const values = { ...query, ...patch }, params = new URLSearchParams();
  for (const key of [...directoryQueryFields, "invitationCursor", "requestCursor", "recipientSearch", "recipientCursor", "auditCursor"] as const) if (values[key]) params.set(key, values[key]!);
  return base + (params.size ? "?" + params.toString() : "");
}

export function WorkflowDate({ value }: { value: string | null }) {
  if (!value) return <>Not recorded</>;
  return <time dateTime={value}>{new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London", timeZoneName: "short" }).format(new Date(value))}</time>;
}

function WorkflowStatus({ status }: { status: string }) {
  return <span className="inline-flex w-fit rounded-full border border-border bg-secondary px-2.5 py-1 text-xs font-semibold">{statusLabels[status] ?? "Unavailable"}</span>;
}

export function RoomRequestControls({ roomId, actions }: { roomId: string; actions: RoomRequestActions }) {
  return <div className="space-y-3">
    {actions.pendingRequest?.status === "pending" && <p className="text-sm font-semibold">Request pending</p>}
    {actions.pendingRequest?.status === "pending" && actions.pendingRequest.cancelToken && <WorkflowActionButton key={actions.pendingRequest.cancelToken} roomId={roomId} token={actions.pendingRequest.cancelToken} action="cancel-request" label="Cancel request" successMessage="Your membership request has been cancelled." />}
    {!actions.pendingRequest && actions.requestToken && <WorkflowActionButton key={actions.requestToken} roomId={roomId} token={actions.requestToken} action="request" label="Request to join" successMessage="Your request has been sent to the room manager." primary />}
    {!actions.requestToken && !actions.pendingRequest && actions.cooldownUntil && <p className="text-xs leading-relaxed text-muted-foreground">You can request membership again after <WorkflowDate value={actions.cooldownUntil} />.</p>}
  </div>;
}

function WorkflowPages({ base, query, field, nextCursor, anchor }: { base: string; query: WorkflowQuery; field: "invitationCursor" | "requestCursor" | "recipientCursor"; nextCursor: string | null; anchor: string }) {
  return nextCursor || query[field] ? <nav aria-label={`${anchor} pages`} className="flex flex-wrap justify-between gap-3 border-t border-border pt-4">
    {query[field] && <Button asChild variant="outline" className="min-h-11"><a href={workflowHref(base, query, { [field]: undefined }) + "#" + anchor}><ArrowLeft className="size-4" aria-hidden="true" />First page</a></Button>}
    {nextCursor && <Button asChild variant="outline" className="ml-auto min-h-11"><a href={workflowHref(base, query, { [field]: nextCursor }) + "#" + anchor}>Next page<ArrowRight className="size-4" aria-hidden="true" /></a></Button>}
  </nav> : null;
}

function InvalidWorkflowPage({ base, query, field }: { base: string; query: WorkflowQuery; field: "invitationCursor" | "requestCursor" | "recipientCursor" }) {
  return <div role="status" className="space-y-3"><p className="text-sm text-muted-foreground">This page is no longer available. Refresh to check the current records.</p><Button asChild variant="outline" className="min-h-11"><a href={workflowHref(base, query, { [field]: undefined })}>Refresh this section</a></Button></div>;
}

export function MemberWorkflowSections({ invitations, requests, query, invalidInvitations = false, invalidRequests = false }: {
  invitations: RoomWorkflowPage<RoomInvitationSummary>; requests: RoomWorkflowPage<RoomRequestSummary>; query: WorkflowQuery; invalidInvitations?: boolean; invalidRequests?: boolean;
}) {
  const base = "/chat-rooms/invitations";
  return <div className="space-y-7">
    <section className={panelClass} aria-labelledby="received-invitations-heading" id="received-invitations"><div className="space-y-2"><h2 id="received-invitations-heading" className="text-xl font-semibold">Received invitations</h2><p className="text-sm text-muted-foreground">{invitations.pendingCount} current actionable {invitations.pendingCount === 1 ? "invitation" : "invitations"}. An invitation does not enrol you until you accept.</p></div>
      {invalidInvitations ? <InvalidWorkflowPage base={base} query={query} field="invitationCursor" /> : invitations.items.length ? <div className="space-y-4">{invitations.items.map(invitation => <article key={invitation.id} aria-labelledby={`invitation-${invitation.id}-title`} className="min-w-0 space-y-4 rounded-xl border border-border bg-secondary/25 p-4 sm:p-5"><div className="flex flex-wrap items-start justify-between gap-3"><h3 id={`invitation-${invitation.id}-title`} className="min-w-0 break-words text-lg font-semibold [overflow-wrap:anywhere]">{invitation.room?.name ?? "Room unavailable"}</h3><WorkflowStatus status={invitation.status} /></div>
        {invitation.room && <><p className="break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">{invitation.room.hostName}</p>{(invitation.room.subject || invitation.room.educationLevel) && <p className="break-words text-sm [overflow-wrap:anywhere]">{[invitation.room.subject, invitation.room.educationLevel].filter(Boolean).join(" · ")}</p>}{invitation.room.description && <p className="break-words text-sm leading-relaxed whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{invitation.room.description}</p>}</>}
        <dl className="grid gap-3 text-xs sm:grid-cols-2"><div><dt className="text-muted-foreground">Invited</dt><dd className="mt-1"><WorkflowDate value={invitation.createdAt} /></dd></div><div><dt className="text-muted-foreground">Expires</dt><dd className="mt-1"><WorkflowDate value={invitation.expiresAt} /></dd></div></dl>
        <div className="flex flex-wrap gap-3">{invitation.status === "pending" && invitation.room && invitation.acceptToken && <WorkflowActionButton key={invitation.acceptToken} roomId={invitation.roomId} token={invitation.acceptToken} action="accept-invitation" label="Accept invitation" successMessage={`You have joined ${invitation.room.name}.`} primary />}{invitation.status === "pending" && invitation.declineToken && <WorkflowActionButton key={invitation.declineToken} roomId={invitation.roomId} token={invitation.declineToken} action="decline-invitation" label="Decline invitation" successMessage="The invitation has been declined." />}</div>
      </article>)}</div> : <p className="text-sm text-muted-foreground">You have no invitations at the moment.</p>}
      {!invalidInvitations && <WorkflowPages base={base} query={query} field="invitationCursor" nextCursor={invitations.nextCursor} anchor="received-invitations" />}
    </section>
    <section className={panelClass} aria-labelledby="my-requests-heading" id="my-requests"><div className="space-y-2"><h2 id="my-requests-heading" className="text-xl font-semibold">My membership requests</h2><p className="text-sm text-muted-foreground">{requests.pendingCount} pending {requests.pendingCount === 1 ? "request" : "requests"}. A pending request gives no member access.</p></div>
      {invalidRequests ? <InvalidWorkflowPage base={base} query={query} field="requestCursor" /> : requests.items.length ? <div className="space-y-4">{requests.items.map(request => <article key={request.id} aria-labelledby={`my-request-${request.id}-title`} className="min-w-0 space-y-3 rounded-xl border border-border bg-secondary/25 p-4 sm:p-5"><div className="flex flex-wrap items-start justify-between gap-3"><h3 id={`my-request-${request.id}-title`} className="min-w-0 break-words text-lg font-semibold [overflow-wrap:anywhere]">{request.room?.name ?? "Room unavailable"}</h3><WorkflowStatus status={request.status} /></div><p className="text-xs text-muted-foreground">Requested <WorkflowDate value={request.requestedAt} /></p>{request.status === "pending" && request.cancelToken && <WorkflowActionButton key={request.cancelToken} roomId={request.roomId} token={request.cancelToken} action="cancel-request" label="Cancel request" successMessage="Your membership request has been cancelled." />}</article>)}</div> : <p className="text-sm text-muted-foreground">You have no membership requests at the moment.</p>}
      {!invalidRequests && <WorkflowPages base={base} query={query} field="requestCursor" nextCursor={requests.nextCursor} anchor="my-requests" />}
    </section>
  </div>;
}

export function ManagerWorkflowSections({ roomId, base, query, requests, invitations, recipients, invalidRequests = false, invalidInvitations = false, invalidRecipients = false, recipientFull = false }: {
  roomId: string; base: string; query: WorkflowQuery; requests: RoomWorkflowPage<RoomRequestSummary>; invitations: RoomWorkflowPage<RoomInvitationSummary>;
  recipients: { items: readonly InvitationRecipient[]; nextCursor: string | null }; invalidRequests?: boolean; invalidInvitations?: boolean; invalidRecipients?: boolean; recipientFull?: boolean;
}) {
  return <WorkflowFeedbackProvider>
    <section className={panelClass} aria-labelledby="membership-requests-heading" id="membership-requests"><div className="space-y-2"><h2 id="membership-requests-heading" className="text-xl font-semibold">Membership requests</h2><p className="text-sm text-muted-foreground">{requests.pendingCount} pending {requests.pendingCount === 1 ? "request" : "requests"}. Approval rechecks eligibility and available capacity.</p></div>
      {invalidRequests ? <InvalidWorkflowPage base={base} query={query} field="requestCursor" /> : <>{requests.pendingCount === 0 && <p className="text-sm text-muted-foreground">There are no pending membership requests.</p>}{requests.items.length > 0 && <div className="space-y-4">{requests.items.map(request => <article key={request.id} aria-labelledby={`manager-request-${request.id}-title`} className="min-w-0 space-y-3 rounded-xl border border-border p-4"><div className="flex flex-wrap items-start justify-between gap-3"><h3 id={`manager-request-${request.id}-title`} className="min-w-0 break-words font-semibold [overflow-wrap:anywhere]">{request.applicantName ?? "Member unavailable"}</h3><WorkflowStatus status={request.status} /></div>{request.accountType && <p className="text-sm text-muted-foreground">{roleLabels[request.accountType]}</p>}<p className="text-xs text-muted-foreground">Requested <WorkflowDate value={request.requestedAt} /></p><div className="flex flex-wrap gap-3">
        {request.status === "pending" && request.approveToken && <WorkflowActionButton key={request.approveToken} manager roomId={roomId} token={request.approveToken} action="approve-request" label="Approve" confirmLabel="Approve request" successMessage="The membership request has been approved." primary confirmation={{ title: "Approve this request?", description: "This member will join with ordinary member permissions and access starting from their new membership. Eligibility and capacity will be checked again." }} />}
        {request.status === "pending" && request.declineToken && <WorkflowActionButton key={request.declineToken} manager roomId={roomId} token={request.declineToken} action="decline-request" label="Decline" confirmLabel="Decline request" successMessage="The membership request has been declined." destructive confirmation={{ title: "Decline this request?", description: "No membership will be created. The applicant may need to wait before requesting again." }} />}
      </div></article>)}</div>}</>}
      {!invalidRequests && <WorkflowPages base={base} query={query} field="requestCursor" nextCursor={requests.nextCursor} anchor="membership-requests" />}
    </section>
    <section className={panelClass} aria-labelledby="manager-invitations-heading" id="invitations"><h2 id="manager-invitations-heading" className="text-xl font-semibold">Invitations</h2><p className="text-sm text-muted-foreground">{invitations.pendingCount} pending {invitations.pendingCount === 1 ? "invitation" : "invitations"}. Invitations do not reserve places or enrol recipients.</p>
      <details open={!!query.recipientSearch} className="rounded-xl border border-border bg-secondary/25"><summary className="flex min-h-12 cursor-pointer items-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring"><MailPlus className="size-4" aria-hidden="true" />Invite members</summary><div className="space-y-4 border-t border-border p-4">
        <form method="get" action={base} aria-label="Invite members" className="space-y-3">{Object.entries(query).filter(([key, value]) => key !== "recipientSearch" && key !== "recipientCursor" && value).map(([key, value]) => <input key={key} type="hidden" name={key} value={value} />)}<label htmlFor="invitation-recipient-search" className="text-sm font-medium">Find eligible members</label><div className="flex flex-col gap-3 sm:flex-row"><input id="invitation-recipient-search" name="recipientSearch" type="search" defaultValue={query.recipientSearch ?? ""} minLength={2} maxLength={200} placeholder="Search by display name" className={inputClass} /><Button type="submit" className="min-h-11">Search members</Button></div><p className="text-xs leading-relaxed text-muted-foreground">Search eligible members from your authorised relationships. Use a name of 2–100 characters. Sending an invitation does not add the member to the room.</p></form>
        {recipientFull ? <p role="status" className="text-sm text-muted-foreground">This room is currently full. No invitation has been sent.</p> : invalidRecipients ? <p role="alert" className="text-sm text-destructive">This recipient search could not be opened. Try another name or refresh the page.</p> : query.recipientSearch && (recipients.items.length ? <div className="space-y-3">{recipients.items.map(recipient => <article key={recipient.inviteToken} className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border bg-background p-4 sm:flex-row sm:items-center"><div className="min-w-0"><h3 className="break-words font-semibold [overflow-wrap:anywhere]">{recipient.displayName}</h3><p className="mt-1 text-sm text-muted-foreground">{roleLabels[recipient.accountType]}</p></div><WorkflowActionButton key={recipient.inviteToken} manager roomId={roomId} token={recipient.inviteToken} action="invite" label="Send invitation" successMessage="Invitation sent." primary /></article>)}</div> : <p className="text-sm text-muted-foreground">No eligible members found for this search.</p>)}
        {!invalidRecipients && !recipientFull && <WorkflowPages base={base} query={query} field="recipientCursor" nextCursor={recipients.nextCursor} anchor="invitations" />}
      </div></details>
      {invalidInvitations ? <InvalidWorkflowPage base={base} query={query} field="invitationCursor" /> : invitations.items.length ? <div className="space-y-4">{invitations.items.map(invitation => <article key={invitation.id} aria-labelledby={`manager-invitation-${invitation.id}-title`} className="min-w-0 space-y-3 rounded-xl border border-border p-4"><div className="flex flex-wrap items-start justify-between gap-3"><h3 id={`manager-invitation-${invitation.id}-title`} className="min-w-0 break-words font-semibold [overflow-wrap:anywhere]">{invitation.recipientName ?? "Member unavailable"}</h3><WorkflowStatus status={invitation.status} /></div>{invitation.accountType && <p className="text-sm text-muted-foreground">{roleLabels[invitation.accountType]}</p>}<dl className="grid gap-3 text-xs sm:grid-cols-2"><div><dt className="text-muted-foreground">Invited</dt><dd className="mt-1"><WorkflowDate value={invitation.createdAt} /></dd></div><div><dt className="text-muted-foreground">Expires</dt><dd className="mt-1"><WorkflowDate value={invitation.expiresAt} /></dd></div></dl>{invitation.status === "pending" && invitation.revokeToken && <WorkflowActionButton key={invitation.revokeToken} manager roomId={roomId} token={invitation.revokeToken} action="revoke-invitation" label="Revoke invitation" successMessage="The invitation has been revoked." destructive confirmation={{ title: "Revoke this invitation?", description: "The recipient will no longer be able to accept this invitation." }} />}</article>)}</div> : <p className="text-sm text-muted-foreground">There are no invitations for this room.</p>}
      {!invalidInvitations && <WorkflowPages base={base} query={query} field="invitationCursor" nextCursor={invitations.nextCursor} anchor="invitations" />}
    </section>
  </WorkflowFeedbackProvider>;
}
