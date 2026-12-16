import type { VerifiedEmailWebhook } from "../../../shared/server/email-webhook";
import type { EmailOutboxStore } from "../../../shared/server/email-outbox";

class WebhookBodyError extends Error { constructor(readonly status: number) { super("Invalid email event body."); } }
async function readWebhookBody(request: Request): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^[0-9]+$/.test(declared) || Number(declared) > 65_536)) throw new WebhookBodyError(413);
  if (!request.body) throw new WebhookBodyError(400);
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let total = 0, expired = false;
  const timer = setTimeout(() => { expired = true; void reader.cancel().catch(() => undefined); }, 2000);
  try {
    while (true) {
      const result = await reader.read(); if (expired) throw new WebhookBodyError(408); if (result.done) break;
      total += result.value.byteLength; if (total > 65_536) { void reader.cancel().catch(() => undefined); throw new WebhookBodyError(413); } chunks.push(result.value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new WebhookBodyError(400); }
  } finally { clearTimeout(timer); reader.releaseLock(); }
}
const response = (status: number, value: Readonly<Record<string, unknown>>) => Response.json(value, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
export function createEmailWebhookHandler(options: Readonly<{ verify: (raw: string, headers: Headers) => VerifiedEmailWebhook | null; store: Pick<EmailOutboxStore, "recordWebhook"> }>) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return response(405, { error: "Method unavailable." });
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return response(415, { error: "JSON required." });
    if (["svix-id", "svix-timestamp", "svix-signature"].some((header) => !request.headers.get(header) || request.headers.get(header)!.length > 2048)) return response(401, { error: "Invalid email event." });
    let raw: string;
    try { raw = await readWebhookBody(request); } catch (error) { return response(error instanceof WebhookBodyError ? error.status : 400, { error: "Invalid email event." }); }
    let event: VerifiedEmailWebhook | null;
    try { event = options.verify(raw, request.headers); } catch { return response(401, { error: "Invalid email event." }); }
    if (!event) return response(200, { accepted: true });
    try { await options.store.recordWebhook(event); return response(200, { accepted: true }); }
    catch { return response(503, { error: "Email event temporarily unavailable." }); }
  };
}
