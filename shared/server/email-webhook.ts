import { Resend } from "resend";

export type VerifiedEmailWebhook = Readonly<{ eventId: string; providerMessageId: string; kind: "bounced" | "complained" }>;
export class EmailWebhookVerificationError extends Error {
  constructor() { super("Invalid email webhook."); this.name = "EmailWebhookVerificationError"; }
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function createEmailWebhookVerifier(secret: string): (raw: string, headers: Headers) => VerifiedEmailWebhook | null {
  if (!/^whsec_[A-Za-z0-9+/=_-]{20,256}$/.test(secret)) throw new EmailWebhookVerificationError();
  // Signature verification is local; this inert value is never used to send
  // a request and the web application needs no sending API key.
  const client = new Resend("local-webhook-verification-only", { baseUrl: "https://api.resend.com", userAgent: "TutorSeekers-webhook-verification" });
  return (raw, headers) => {
    const eventId = headers.get("svix-id") ?? "", timestamp = headers.get("svix-timestamp") ?? "", signature = headers.get("svix-signature") ?? "";
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 65_536 || !/^[A-Za-z0-9_-]{1,256}$/.test(eventId) || !/^\d{1,12}$/.test(timestamp) || signature.length === 0 || signature.length > 1024) throw new EmailWebhookVerificationError();
    let event: unknown;
    try { event = client.webhooks.verify({ payload: raw, headers: { id: eventId, timestamp, signature }, webhookSecret: secret }); }
    catch { throw new EmailWebhookVerificationError(); }
    if (!object(event) || !object(event.data)) throw new EmailWebhookVerificationError();
    const kind = event.type === "email.complained" ? "complained" : event.type === "email.bounced" && object(event.data.bounce) && event.data.bounce.type === "Permanent" ? "bounced" : null;
    if (!kind) return null;
    const id = event.data.email_id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new EmailWebhookVerificationError();
    return Object.freeze({ eventId, providerMessageId: id, kind });
  };
}

export function verifyEmailWebhook(raw: string, headers: Headers, secret: string): VerifiedEmailWebhook | null {
  return createEmailWebhookVerifier(secret)(raw, headers);
}
