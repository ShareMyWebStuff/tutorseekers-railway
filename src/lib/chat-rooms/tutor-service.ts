import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getAuthDatabasePool } from "../auth";
import { MessagingError } from "../messaging/types";
import { getChatRoomService } from "./service";
import { createTutorRoomRepository } from "./tutor-repository";
import { chatTutorScope } from "./tutor-scope";
import { createChatRoomTutorApi } from "./tutor-api";
import { ChatRoomError } from "./types";
import type { TutorDashboardIneligibilityReason, TutorRoomStatistics } from "./tutor-types";

export async function getChatRoomTutorService(requestHeaders: Headers) {
  const { actor } = await getChatRoomService(requestHeaders);
  const repository = createTutorRoomRepository(getAuthDatabasePool());
  await repository.assertEligibleTutor(actor);
  return {
    actor,
    repository,
    scope: chatTutorScope(actor, process.env.BETTER_AUTH_SECRET ?? ""),
  };
}

export function getChatRoomTutorApi() {
  return createChatRoomTutorApi({
    getService: getChatRoomTutorService,
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin],
  });
}

/** React deduplicates the page bootstrap within one render request. Every
 * repository operation still independently reloads current authority. */
export const requireChatRoomTutor = cache(async () => {
  try {
    const service = await getChatRoomTutorService(await headers());
    const rate = await service.repository.rateLimit(service.actor, { action: "tutor-read" });
    if (!rate.allowed) throw new Error("Teaching room management is temporarily unavailable.");
    return service;
  } catch (error) {
    if ((error instanceof MessagingError || error instanceof ChatRoomError) && error.code === "AUTHENTICATION_REQUIRED") {
      redirect("/account?returnTo=teaching-rooms");
    }
    if (error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED") notFound();
    throw new Error("Teaching room management is temporarily unavailable. Please try again.");
  }
});

export type TutorDashboardState = Readonly<{ kind: "eligible"; statistics: TutorRoomStatistics }>
  | Readonly<{ kind: "ineligible"; message: string }>
  | Readonly<{ kind: "hidden" }>;

const eligibilityMessages: Readonly<Record<TutorDashboardIneligibilityReason, string>> = {
  TUTOR_NOT_VERIFIED: "You will be able to create teaching rooms once your tutor account has been verified.",
  AGE_NOT_CONFIRMED: "Teaching rooms are available to tutors whose accounts are confirmed as adult.",
  MESSAGING_NOT_ENABLED: "Teaching rooms are unavailable while messaging is not enabled for your account.",
  ACCOUNT_RESTRICTED: "Teaching rooms are unavailable while your account is restricted.",
};

export async function getTutorDashboardState(requestHeaders: Headers): Promise<TutorDashboardState> {
  try {
    const { actor } = await getChatRoomService(requestHeaders);
    const repository = createTutorRoomRepository(getAuthDatabasePool());
    const result = await repository.getTutorDashboardEligibility(actor);
    if (result.kind === "ineligible") return { kind: "ineligible", message: eligibilityMessages[result.reason] };
    return result;
  } catch {
    // No cached session role, guessed eligibility or working actions on failure.
    return { kind: "hidden" };
  }
}
