import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getAuthDatabasePool } from "../auth";
import { MessagingError } from "../messaging/types";
import { getChatRoomService } from "./service";
import { createChatRoomAdminRepository } from "./admin-repository";
import { chatAdministratorScope } from "./admin-scope";
import { createChatRoomAdminApi } from "./admin-api";
import { ChatRoomError } from "./types";

export async function getChatRoomAdministratorService(requestHeaders: Headers) {
  const { actor } = await getChatRoomService(requestHeaders);
  const repository = createChatRoomAdminRepository(getAuthDatabasePool());
  await repository.assertAdministrator(actor);
  return { actor, repository, scope: chatAdministratorScope(actor, process.env.BETTER_AUTH_SECRET ?? "") };
}

export function getChatRoomAdminApi() {
  return createChatRoomAdminApi({
    getService: getChatRoomAdministratorService,
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin],
  });
}

/** Each page calls this itself. React cache deduplicates only this render
 * request's bootstrap/rate charge; it is not a public or persistent Next cache.
 * Every repository operation still reloads current authority independently. */
export const requireChatRoomAdministrator = cache(async () => {
  let service;
  try {
    service = await getChatRoomAdministratorService(await headers());
    const rate = await service.repository.rateLimit(service.actor, { action: "admin-read" });
    if (!rate.allowed) throw new Error("Administration is temporarily unavailable. Please try again.");
  } catch (error) {
    if ((error instanceof MessagingError || error instanceof ChatRoomError) && error.code === "AUTHENTICATION_REQUIRED") {
      redirect("/account?returnTo=chat-administration");
    }
    if (error instanceof ChatRoomError && (error.code === "NOT_AUTHORIZED" || error.reason === "ADMINISTRATION_REQUIRED" || error.reason === "ACCOUNT_RESTRICTED")) notFound();
    throw new Error("Administration is temporarily unavailable. Please try again.");
  }
  return service;
});

export async function isCurrentChatAdministrator(requestHeaders: Headers): Promise<boolean> {
  try { await getChatRoomAdministratorService(requestHeaders); return true; }
  catch { return false; }
}
