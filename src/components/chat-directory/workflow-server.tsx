import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { TrustedMessagingActor } from "@/lib/messaging/actor";
import { getRoomInvitationService, roomInvitationServiceForActor } from "@/lib/chat-rooms/invitation-service";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import { MessagingError } from "@/lib/messaging/types";
import { ManagerWorkflowSections, workflowHref } from "./workflow-presentation";
import { directoryQueryFields, parseDirectorySearchParams } from "@/lib/chat-rooms/directory-validation";

type ReturnToken = "chat-rooms" | "teaching-rooms" | "chat-administration";

/** Request-local only: the domain independently rechecks each operation. */
export const requireRoomWorkflow = cache(async (returnTo: ReturnToken = "chat-rooms", directoryActor?: TrustedMessagingActor) => {
  try {
    const service = directoryActor ? roomInvitationServiceForActor(directoryActor) : await getRoomInvitationService(await headers());
    const budget = await service.repository.rateLimit(service.actor, { action: "workflow-read" });
    if (!budget.allowed) throw new Error("Requests and invitations are temporarily unavailable. Please try again shortly.");
    return service;
  } catch (error) {
    if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") redirect(`/account?returnTo=${returnTo}`);
    throw new Error("Requests and invitations are temporarily unavailable. Please try again shortly.");
  }
});

export async function readRoomWorkflow<T>(operation: Promise<T>, returnTo: ReturnToken = "chat-rooms") {
  try { return { kind: "ready", value: await operation } as const; }
  catch (error) {
    if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") redirect(`/account?returnTo=${returnTo}`);
    if (error instanceof ChatRoomError && error.code === "INVALID_INPUT") return { kind: "invalid" } as const;
    if (error instanceof ChatRoomError && error.code === "CAPACITY_EXCEEDED") return { kind: "full" } as const;
    if (error instanceof ChatRoomError && (error.code === "NOT_AUTHORIZED" || (error.code === "UNAVAILABLE" && error.reason !== undefined))) return { kind: "denied" } as const;
    throw new Error("Requests and invitations are temporarily unavailable. Please try again shortly.");
  }
}

export function workflowPageQuery(raw: Readonly<Record<string, string | string[] | undefined>>) {
  const query: Partial<Record<"invitationCursor" | "requestCursor" | "recipientSearch" | "recipientCursor" | "auditCursor", string>> = {};
  let invalid = false;
  for (const key of ["invitationCursor", "requestCursor", "recipientSearch", "recipientCursor", "auditCursor"] as const) {
    const value = raw[key];
    if (Array.isArray(value) || (value !== undefined && value.length > (key === "recipientSearch" ? 1000 : 1500))) invalid = true;
    else if (value) query[key] = value;
  }
  return { query, invalid };
}

export function workflowReturnQuery(raw: Readonly<Record<string, string | string[] | undefined>>) {
  try { return parseDirectorySearchParams(Object.fromEntries(Object.entries(raw).filter(([key]) => directoryQueryFields.includes(key as typeof directoryQueryFields[number])))); }
  catch { return { tab: "my-rooms" as const }; }
}

export async function RoomWorkflowManagement({ roomId, surface, searchParams }: { roomId: string; surface: "tutor" | "admin"; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const returnTo = surface === "tutor" ? "teaching-rooms" : "chat-administration";
  const { actor, repository } = await requireRoomWorkflow(returnTo);
  const { query, invalid } = workflowPageQuery(await searchParams);
  const base = `/${surface}/chat-rooms/${roomId}`;
  if (invalid) return <section className="space-y-3 rounded-xl border border-border p-5" role="status"><h2 className="text-xl font-semibold">Requests and invitations</h2><p>This page reference is invalid.</p><a href={base} className="inline-flex min-h-11 items-center rounded-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring">Refresh requests and invitations</a></section>;
  const [requestResult, invitationResult, recipientResult] = await Promise.all([
    readRoomWorkflow(repository.listRoomRequests(actor, { roomId, ...(query.requestCursor ? { cursor: query.requestCursor } : {}) }), returnTo),
    readRoomWorkflow(repository.listRoomInvitations(actor, { roomId, ...(query.invitationCursor ? { cursor: query.invitationCursor } : {}) }), returnTo),
    query.recipientSearch ? readRoomWorkflow(repository.searchRecipients(actor, { roomId, search: query.recipientSearch, ...(query.recipientCursor ? { cursor: query.recipientCursor } : {}) }), returnTo) : Promise.resolve(null),
  ]);
  if (requestResult.kind === "denied" || invitationResult.kind === "denied" || recipientResult?.kind === "denied") {
    return <section className="space-y-3 rounded-xl border border-border p-5" aria-labelledby="workflow-unavailable-heading"><h2 id="workflow-unavailable-heading" className="text-xl font-semibold">Requests and invitations</h2><p className="text-sm text-muted-foreground">Requests and invitations are currently unavailable for this room.</p><a href={workflowHref(base, {}, {})} className="inline-flex min-h-11 items-center rounded-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring">Refresh room access</a></section>;
  }
  return <ManagerWorkflowSections roomId={roomId} base={base} query={query}
    requests={requestResult.kind === "ready" ? requestResult.value : { items: [], nextCursor: null, pendingCount: 0 }}
    invitations={invitationResult.kind === "ready" ? invitationResult.value : { items: [], nextCursor: null, pendingCount: 0 }}
    recipients={recipientResult?.kind === "ready" ? recipientResult.value : { items: [], nextCursor: null }}
    invalidRequests={requestResult.kind === "invalid"} invalidInvitations={invitationResult.kind === "invalid"} invalidRecipients={recipientResult?.kind === "invalid"} recipientFull={recipientResult?.kind === "full"} />;
}
