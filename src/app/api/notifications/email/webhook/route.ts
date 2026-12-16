import { getAuthDatabasePool } from "../../../../../lib/auth";
import { createEmailWebhookHandler } from "../../../../../lib/email-notifications/webhook-api";
import { createEmailOutboxStore } from "../../../../../../shared/server/email-outbox";
import { createEmailWebhookVerifier } from "../../../../../../shared/server/email-webhook";

export async function POST(request: Request): Promise<Response> {
  try {
    const secret = process.env.RESEND_WEBHOOK_SECRET;
    if (!secret) throw new Error("Optional webhook configuration unavailable.");
    return await createEmailWebhookHandler({ verify: createEmailWebhookVerifier(secret), store: createEmailOutboxStore(getAuthDatabasePool()) })(request);
  } catch {
    return Response.json({ error: "Email event temporarily unavailable." }, { status: 503, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }
}
