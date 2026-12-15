import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { MessagingActorIdentity } from "./types";

type Position = Readonly<{ position: bigint; upper: bigint | null; recheckAt?: bigint }>;
const maximum = BigInt("9223372036854775807");
const decimal = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= maximum;
const context = "tutorseekers/messaging-sync/v1";

export function createMessagingSyncCursorCodec(secret: string) {
  if (secret.length < 32) throw new Error("Configure the existing authentication secret before using messaging recovery.");
  const key = createHash("sha256").update(context).update("\0").update(secret).digest();
  const owner = (identity: MessagingActorIdentity) => createHmac("sha256", key).update(JSON.stringify([identity.userId, identity.sessionId])).digest();
  return Object.freeze({
    encode(identity: MessagingActorIdentity, value: Position): string {
      if (value.position < BigInt(0) || value.position > maximum || value.upper !== null && (value.upper < value.position || value.upper > maximum) || value.recheckAt !== undefined && (value.recheckAt < BigInt(0) || value.recheckAt > maximum)) throw new Error("Invalid internal recovery position.");
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(context));
      const plain = JSON.stringify({ v: 1, p: String(value.position), u: value.upper === null ? null : String(value.upper), o: owner(identity).toString("base64url"), t: value.recheckAt === undefined ? null : String(value.recheckAt) });
      const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
    },
    decode(identity: MessagingActorIdentity, token: string): Position | null {
      try {
        if (!/^v1\.[A-Za-z0-9_-]{40,2000}$/.test(token)) return null;
        const encoded = token.slice(3);
        const bytes = Buffer.from(encoded, "base64url");
        if (bytes.toString("base64url") !== encoded || bytes.length < 29) return null;
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(bytes.subarray(12, 28));
        const parsed: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const value = parsed as Record<string, unknown>;
        if (Object.keys(value).length !== 5 || value.v !== 1 || !decimal(value.p) || value.u !== null && !decimal(value.u) || typeof value.o !== "string" || value.t !== null && !decimal(value.t)) return null;
        const actualOwner = Buffer.from(value.o, "base64url");
        const expectedOwner = owner(identity);
        if (actualOwner.length !== expectedOwner.length || !timingSafeEqual(actualOwner, expectedOwner)) return null;
        const position = BigInt(value.p);
        const upper = value.u === null ? null : BigInt(value.u as string);
        if (upper !== null && upper < position) return null;
        return { position, upper, ...(value.t === null ? {} : { recheckAt: BigInt(value.t as string) }) };
      } catch { return null; }
    },
  });
}
