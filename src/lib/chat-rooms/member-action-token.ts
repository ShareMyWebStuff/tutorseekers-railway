import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import type { MemberActionFence, RoomMembershipAction } from "./membership-types";
import { ChatRoomError } from "./types";
import { validateMembershipGeneration, validateRoomVersion } from "./validation";

const domain = "tutorseekers/member-room-action/v1";
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };

/** Opaque state fence and CSRF token, never a substitute for live server
 * authority. A token cannot be moved to another account/session/room/action. */
export function createRoomMemberActionCodec(secret: string) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("Configure the existing authentication secret before using room membership.");
  const key = createHash("sha256").update(domain).update("\0").update(secret).digest();
  const aad = (actor: TrustedMessagingActor, roomId: string, action: RoomMembershipAction) => {
    const { userId, sessionId } = getMessagingActorIdentity(actor);
    return Buffer.from(JSON.stringify([domain, userId, sessionId, roomId, action]));
  };
  return Object.freeze({
    encode(actor: TrustedMessagingActor, roomId: string, action: RoomMembershipAction, fence: MemberActionFence): string {
      const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad(actor, roomId, action));
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(fence), "utf8"), cipher.final()]);
      return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
    },
    decode(actor: TrustedMessagingActor, roomId: string, action: RoomMembershipAction, token: unknown): MemberActionFence {
      try {
        if (typeof token !== "string" || !/^v1\.[A-Za-z0-9_-]{40,700}$/.test(token)) return conflict();
        const bytes = Buffer.from(token.slice(3), "base64url");
        if (bytes.toString("base64url") !== token.slice(3) || bytes.length < 29) return conflict();
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(aad(actor, roomId, action)); decipher.setAuthTag(bytes.subarray(12, 28));
        const value: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
        if (value === null) return null;
        if (!value || typeof value !== "object" || Array.isArray(value)) return conflict();
        const data = value as Record<string, unknown>;
        if (Object.keys(data).sort().join(",") !== "generation,status,version" || !["active", "left"].includes(String(data.status))) return conflict();
        return { status: data.status as "active" | "left", generation: validateMembershipGeneration(data.generation), version: validateRoomVersion(data.version) };
      } catch { return conflict(); }
    },
  });
}
