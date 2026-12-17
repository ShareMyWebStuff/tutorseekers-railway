import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { ChatRoomError } from "./types";

export type WorkflowTokenData = Readonly<Record<string, string | null>>;
const domain = "tutorseekers/room-admission-workflow/v1";
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
export function createRoomWorkflowTokenCodec(secret: string) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("Configure the existing authentication secret before using room invitations.");
  const key = createHash("sha256").update(domain).update("\0").update(secret).digest();
  const aad = (actor: TrustedMessagingActor, scope: string, action: string) => Buffer.from(JSON.stringify([domain, getMessagingActorIdentity(actor), scope, action]));
  return Object.freeze({
    encode(actor: TrustedMessagingActor, scope: string, action: string, data: WorkflowTokenData): string {
      const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce); cipher.setAAD(aad(actor, scope, action));
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
      return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
    },
    decode(actor: TrustedMessagingActor, scope: string, action: string, token: unknown): WorkflowTokenData {
      try {
        if (typeof token !== "string" || !/^v1\.[A-Za-z0-9_-]{40,3000}$/.test(token)) return conflict();
        const bytes = Buffer.from(token.slice(3), "base64url"); if (bytes.toString("base64url") !== token.slice(3)) return conflict();
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12)); decipher.setAAD(aad(actor, scope, action)); decipher.setAuthTag(bytes.subarray(12, 28));
        const value: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 16 || Object.entries(value).some(([key, item]) => !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(key) || item !== null && (typeof item !== "string" || item.length > 500))) return conflict();
        return value as WorkflowTokenData;
      } catch { return conflict(); }
    },
  });
}
