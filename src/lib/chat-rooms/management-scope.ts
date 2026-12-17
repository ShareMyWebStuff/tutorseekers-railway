import { createHmac, timingSafeEqual } from "node:crypto";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";

/** A form/session fence only. Role and ownership are resolved independently by
 * each server entry point; namespaces keep the two management surfaces apart. */
export function roomManagementScope(actor: TrustedMessagingActor, secret: string, namespace: "chat-administration-v1" | "chat-tutor-v1"): string {
  if (secret.length < 32) throw new Error("Room management scope is unavailable.");
  const identity = getMessagingActorIdentity(actor);
  return createHmac("sha256", secret)
    .update(JSON.stringify([namespace, identity.userId, identity.sessionId]))
    .digest("base64url");
}

export function matchesRoomManagementScope(expected: string, provided: unknown): boolean {
  if (typeof provided !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(provided) || !/^[A-Za-z0-9_-]{43}$/.test(expected)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}
