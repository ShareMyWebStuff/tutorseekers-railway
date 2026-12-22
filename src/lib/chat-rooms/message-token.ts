import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { ChatRoomError } from "./types";
import { validateMembershipGeneration, validateRoomSequence } from "./validation";

export type RoomMessageFence = Readonly<{ generation: string; history: string; revision: string; admission?: string }>;
type Token = RoomMessageFence & Readonly<{ position?: string; visibility?: string }>;
type MessageKind = "context" | "before" | "after" | "read" | "pins" | "reactions";
type PlatformSelection = Readonly<{ messageId: string; version: string; position: string; pinned: boolean; expires: number }>;
const domain = "tutorseekers/room-message-workspace/v1";
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
export function createRoomMessageTokenCodec(secret: string) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("Configure the existing authentication secret before using room messages.");
  const key = createHash("sha256").update(domain).update("\0").update(secret).digest();
  type Kind = MessageKind | "platform-pin";
  const aad = (actor: TrustedMessagingActor, roomId: string, kind: Kind) => Buffer.from(JSON.stringify([domain, getMessagingActorIdentity(actor), roomId, kind]));
  function seal(actor: TrustedMessagingActor, roomId: string, kind: Kind, value: Token | PlatformSelection) {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce); cipher.setAAD(aad(actor, roomId, kind));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
  }
  function open(actor: TrustedMessagingActor, roomId: string, kind: Kind, token: unknown) {
    try {
      if (typeof token !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(token)) return conflict();
      const bytes = Buffer.from(token.slice(3), "base64url"); if (bytes.toString("base64url") !== token.slice(3)) return conflict();
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12)); decipher.setAAD(aad(actor, roomId, kind)); decipher.setAuthTag(bytes.subarray(12, 28));
      const value: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) return conflict();
      return value as Record<string, unknown>;
    } catch { return conflict(); }
  }
  return Object.freeze({
    platformSelection(actor: TrustedMessagingActor, roomId: string, value: PlatformSelection) {
      return seal(actor, roomId, "platform-pin", value);
    },
    readPlatformSelection(actor: TrustedMessagingActor, roomId: string, token: unknown): PlatformSelection {
      const data = open(actor, roomId, "platform-pin", token);
      if (typeof data.messageId !== "string" || typeof data.version !== "string" || typeof data.position !== "string" ||
          typeof data.pinned !== "boolean" || typeof data.expires !== "number" || !Number.isSafeInteger(data.expires)) return conflict();
      return { messageId: data.messageId, version: data.version, position: data.position, pinned: data.pinned, expires: data.expires };
    },
    encode(actor: TrustedMessagingActor, roomId: string, kind: MessageKind, value: Token): string {
      return seal(actor, roomId, kind, value);
    },
    decode(actor: TrustedMessagingActor, roomId: string, kind: MessageKind, token: unknown): Token {
      try {
        const data = open(actor, roomId, kind, token);
        const fields = ["generation", "history", "revision", ...(kind === "context" ? [] : ["position"]), ...(kind === "read" ? ["visibility"] : []), ...(Object.hasOwn(data, "admission") ? ["admission"] : [])].sort().join(",");
        if (Object.keys(data).sort().join(",") !== fields) return conflict();
        if (Object.hasOwn(data, "admission") && (typeof data.admission !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(data.admission) || !Number.isFinite(Date.parse(data.admission)))) return conflict();
        if (kind === "read" && (typeof data.visibility !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(data.visibility))) return conflict();
        return { generation: validateMembershipGeneration(data.generation), history: validateRoomSequence(data.history, false), revision: validateMembershipGeneration(data.revision),
          ...(kind === "context" ? {} : { position: validateRoomSequence(data.position, kind === "after") }),
          ...(kind === "read" ? { visibility: data.visibility as string } : {}),
          ...(typeof data.admission === "string" ? { admission: data.admission } : {}) };
      } catch { return conflict(); }
    },
  });
}
