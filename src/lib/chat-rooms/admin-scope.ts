import { createHmac, timingSafeEqual } from "node:crypto";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";

/** A render/session fence, never an authentication token or source of role authority. */
export function chatAdministratorScope(actor: TrustedMessagingActor, secret: string): string {
  if (secret.length < 32) throw new Error("Administration scope is unavailable.");
  const identity = getMessagingActorIdentity(actor);
  return createHmac("sha256", secret).update(JSON.stringify(["chat-administration-v1", identity.userId, identity.sessionId])).digest("base64url");
}

export function matchesChatAdministratorScope(expected: string, provided: unknown): boolean {
  if (typeof provided !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(provided) || !/^[A-Za-z0-9_-]{43}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}
