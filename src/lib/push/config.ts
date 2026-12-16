import { ECDH } from "node:crypto";
import { createPushCredentialCodec } from "../../../shared/server/push-subscription-security";
import type { PushRepositoryConfiguration } from "./repository";

// Website configuration deliberately never reads the processor's VAPID private
// key or contact subject. Optional misconfiguration disables only this feature.
export function getWebPushConfiguration(environment: Readonly<Record<string, string | undefined>> = process.env): PushRepositoryConfiguration {
  if (environment.WEB_PUSH_ENABLED !== "true") return { configured: false, vapidPublicKey: null };
  try {
    const publicKey = environment.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY ?? "", bytes = Buffer.from(publicKey, "base64url");
    const converted = ECDH.convertKey(bytes, "prime256v1", undefined, undefined, "uncompressed");
    if (!/^[A-Za-z0-9_-]{87}$/.test(publicKey) || bytes.length !== 65 || bytes[0] !== 4 || bytes.toString("base64url") !== publicKey || typeof converted === "string" || !converted.equals(bytes)) throw new Error();
    return { configured: true, vapidPublicKey: publicKey, codec: createPushCredentialCodec(environment.WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY ?? "") };
  } catch { return { configured: false, vapidPublicKey: null }; }
}
