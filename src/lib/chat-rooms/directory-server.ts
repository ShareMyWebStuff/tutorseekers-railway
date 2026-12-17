import "server-only";
import { createHash } from "node:crypto";
import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuthDatabasePool } from "../auth";
import { getMessagingActorIdentity } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { createRoomDirectoryRepository } from "./directory-repository";
import { getChatRoomService } from "./service";
import { ChatRoomError } from "./types";
import { createRoomMembershipRepository } from "./membership-repository";

/** Request-local bootstrap only. Each repository read independently verifies
 * the current session and permissions; no protected results enter a cache. */
export const requireRoomDirectory = cache(async () => {
  try {
    const { actor } = await getChatRoomService(await headers());
    const repository = createRoomDirectoryRepository(getAuthDatabasePool());
    const membershipRepository = createRoomMembershipRepository(getAuthDatabasePool());
    const access = await repository.getDirectoryAccess(actor);
    const { userId, sessionId } = getMessagingActorIdentity(actor);
    // A browser can compare its existing Better Auth session without receiving
    // protected messaging identities or additional account/session identifiers.
    const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
    return { actor, repository, membershipRepository, access, scope };
  } catch (error) {
    if ((error instanceof MessagingError || error instanceof ChatRoomError) && error.code === "AUTHENTICATION_REQUIRED") {
      redirect("/account?returnTo=chat-rooms");
    }
    throw new Error("Chat rooms are temporarily unavailable. Please try again.");
  }
});
