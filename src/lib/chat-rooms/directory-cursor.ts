import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { DirectorySection } from "./directory-types";
import { ChatRoomError } from "./types";
import { validateRoomUuid } from "./validation";

const domain = "tutorseekers/member-room-directory/v1";
type Cursor = Readonly<{ id: string; revision: string }>;
const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };

/** Authenticated encryption conceals even the formerly authorised anchor UUID.
 * Current SQL permissions are still checked for both the anchor and results. */
export function createDirectoryCursorCodec(secret: string) {
  if (secret.length < 32) throw new Error("Configure the existing authentication secret before using chat rooms.");
  const key = createHash("sha256").update(domain).update("\0").update(secret).digest();
  const aad = (scope: string, tab: DirectorySection, criteria: string) => Buffer.from(JSON.stringify([domain, scope, tab, criteria]));
  return Object.freeze({
    encode(scope: string, tab: DirectorySection, value: Cursor, criteria = ""): string {
      const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad(scope, tab, criteria));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")}`;
    },
    decode(scope: string, tab: DirectorySection, token: string, criteria = ""): Cursor {
      try {
        if (!/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(token)) return invalid();
        const bytes = Buffer.from(token.slice(3), "base64url");
        if (bytes.toString("base64url") !== token.slice(3) || bytes.length < 29) return invalid();
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(aad(scope, tab, criteria));
        decipher.setAuthTag(bytes.subarray(12, 28));
        const value: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
        const data = value as Record<string, unknown>;
        if (Object.keys(data).sort().join(",") !== "id,revision" || typeof data.revision !== "string" || !/^[a-f0-9]{32}$/.test(data.revision)) return invalid();
        return { id: validateRoomUuid(data.id), revision: data.revision };
      } catch { return invalid(); }
    },
  });
}
