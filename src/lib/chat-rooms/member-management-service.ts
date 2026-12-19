import "server-only";
import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getAuthDatabasePool } from "../auth";
import { getMessagingActorIdentity } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { createMemberManagementApi } from "./member-management-api";
import { createMemberManagementRepository } from "./member-management-repository";
import { createRoomInvitationRepository } from "./invitation-repository";
import { getChatRoomService } from "./service";
import { ChatRoomError } from "./types";

export async function getMemberManagementService(requestHeaders: Headers) {
  const { actor } = await getChatRoomService(requestHeaders);
  const pool = getAuthDatabasePool();
  const repository = createMemberManagementRepository(pool, { cursorSecret: process.env.BETTER_AUTH_SECRET ?? "" });
  const workflowRepository = createRoomInvitationRepository(pool);
  const { userId, sessionId } = getMessagingActorIdentity(actor);
  // Match the existing directory boundary without extra raw identity/session
  // identifiers in server-rendered page props.
  const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
  return { actor, repository, scope, rateLimit: (write = false) => workflowRepository.rateLimit(actor, { action: write ? "workflow-write" : "workflow-read" }) };
}
export function getMemberManagementApi() {
  return createMemberManagementApi({ getService: getMemberManagementService,
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin] });
}
export async function getMemberManagementPageContext(roomId: string, surface: "admin" | "tutor" | "room") {
  try {
    const service = await getMemberManagementService(new Headers(await headers()));
    const access = await service.repository.getMemberManagementAccess(service.actor, { roomId });
    if (surface === "admin" && access.authority !== "platform_admin"
      || surface === "tutor" && access.authority !== "room_owner") throw new ChatRoomError("NOT_AUTHORIZED", "MANAGEMENT_REQUIRED");
    const rate = await service.rateLimit();
    if (!rate.allowed) throw new Error("Member management is temporarily unavailable. Please try again.");
    return { scope: service.scope, roomId: access.id };
  } catch (error) {
    if ((error instanceof MessagingError || error instanceof ChatRoomError) && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
    if (error instanceof ChatRoomError && (error.code === "NOT_AUTHORIZED" || error.code === "INVALID_INPUT" || error.reason !== undefined)) notFound();
    throw new Error("Member management is temporarily unavailable. Please try again.");
  }
}
