import { Resend } from "resend";

export type EmailRequest = Readonly<{
  to: string; from: string; subject: string; html: string; text: string; idempotencyKey: string;
}>;
export type EmailResult =
  | Readonly<{ kind: "accepted"; providerMessageId: string }>
  | Readonly<{ kind: "captured" }>
  | Readonly<{ kind: "cancelled" }>
  | Readonly<{ kind: "retry"; category: "temporary" | "rate_limit" | "configuration"; retryAfter?: string }>
  | Readonly<{ kind: "failed"; category: "recipient" | "permanent" | "configuration" }>;
export type EmailProvider = Readonly<{
  send(request: EmailRequest, signal: AbortSignal, beforeSend: () => Promise<boolean>): Promise<EmailResult>;
}>;
export type EmailProviderLogger = Readonly<{
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
}>;
const RESEND_API_ORIGIN = "https://api.resend.com";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const messageId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const retry = (category: "temporary" | "rate_limit" | "configuration", retryAfter?: string): EmailResult => ({ kind: "retry", category, ...(retryAfter ? { retryAfter } : {}) });

function classify(response: unknown): EmailResult {
  if (!object(response)) return retry("temporary");
  if (response.error === null && object(response.data) && messageId(response.data.id)) return { kind: "accepted", providerMessageId: response.data.id };
  const error = object(response.error) ? response.error : {};
  const name = typeof error.name === "string" ? error.name : "";
  const status = typeof error.statusCode === "number" ? error.statusCode : null;
  const headers = object(response.headers) ? response.headers : {};
  const rawRetry = headers["retry-after"];
  const retryAfter = typeof rawRetry === "string" && rawRetry.length <= 128 && /^[\x20-\x7E]+$/.test(rawRetry) ? rawRetry : undefined;
  if (name === "concurrent_idempotent_requests") return retry("temporary", retryAfter);
  if (name === "invalid_idempotent_request" || name === "invalid_idempotency_key") return { kind: "failed", category: "configuration" };
  if (status === 401 || status === 403 || ["missing_api_key", "invalid_api_key", "restricted_api_key", "suspended_api_key", "invalid_from_address", "invalid_region", "invalid_access"].includes(name)) return retry("configuration", retryAfter);
  if (status === 429 || ["rate_limit_exceeded", "daily_quota_exceeded", "monthly_quota_exceeded"].includes(name)) return retry("rate_limit", retryAfter);
  if (status === null || status === 408 || status === 425 || status >= 500) return retry("temporary", retryAfter);
  // Do not parse provider messages to infer which address failed: they may
  // contain personal information and a validation failure can concern sender
  // configuration. Explicit recipient suppression belongs to verified events.
  if (status >= 400 && status < 500) return { kind: "failed", category: "permanent" };
  return retry("temporary");
}

function validRequest(request: EmailRequest): boolean {
  return typeof request.idempotencyKey === "string" && /^[A-Za-z0-9_/-]{1,256}$/.test(request.idempotencyKey) &&
    typeof request.to === "string" && request.to.length <= 320 && !/[\p{C}]/u.test(request.to) && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(request.to) &&
    typeof request.from === "string" && request.from.length > 0 && request.from.length <= 512 && !/[\r\n\p{C}]/u.test(request.from) &&
    typeof request.subject === "string" && request.subject.length > 0 && request.subject.length <= 998 && !/[\r\n\p{C}]/u.test(request.subject) &&
    typeof request.html === "string" && request.html.length > 0 && Buffer.byteLength(request.html, "utf8") <= 65_536 &&
    typeof request.text === "string" && request.text.length > 0 && Buffer.byteLength(request.text, "utf8") <= 16_384;
}

async function authorised(signal: AbortSignal, beforeSend: () => Promise<boolean>): Promise<boolean> {
  if (signal.aborted) return false;
  let abort!: () => void;
  const cancelled = new Promise<boolean>((resolve) => { abort = () => resolve(false); signal.addEventListener("abort", abort, { once: true }); });
  try {
    const permitted = await Promise.race([Promise.resolve().then(() => signal.aborted ? false : beforeSend()), cancelled]);
    return permitted && !signal.aborted;
  } finally { signal.removeEventListener("abort", abort); }
}

function record(logger: EmailProviderLogger | undefined, event: string, fields: Readonly<Record<string, unknown>>) {
  try { logger?.info(event, fields); } catch { /* Logging must not change a known delivery outcome. */ }
}

export function createResendEmailProvider(options: Readonly<{ apiKey: string; logger?: EmailProviderLogger }>): EmailProvider {
  if (!options.apiKey || options.apiKey.length > 512 || /[\s\p{C}]/u.test(options.apiKey) || process.env.RESEND_DEBUG === "true") throw new Error("Invalid optional email provider configuration.");
  // Explicit origin avoids the SDK's ambient RESEND_BASE_URL override. Debug
  // is rejected above because the SDK otherwise prints raw provider errors.
  const client = new Resend(options.apiKey, { baseUrl: RESEND_API_ORIGIN, userAgent: "TutorSeekers-message-notifications" });
  return Object.freeze({
    async send(request: EmailRequest, signal: AbortSignal, beforeSend: () => Promise<boolean>): Promise<EmailResult> {
      if (!validRequest(request)) return { kind: "failed", category: "permanent" };
      if (signal.aborted) return retry("temporary");
      try {
        if (!await authorised(signal, beforeSend)) return signal.aborted ? retry("temporary") : { kind: "cancelled" };
        let abort!: () => void;
        const cancelled = new Promise<EmailResult>((resolve) => { abort = () => resolve(retry("temporary")); signal.addEventListener("abort", abort, { once: true }); });
        if (signal.aborted) { signal.removeEventListener("abort", abort); return retry("temporary"); }
        try {
          const sent = client.emails.send({ from: request.from, to: [request.to], subject: request.subject, html: request.html, text: request.text }, { idempotencyKey: request.idempotencyKey, signal }).then(classify, () => retry("temporary"));
          const result = await Promise.race([sent, cancelled]);
          record(options.logger, "email_provider_result", { category: result.kind === "retry" || result.kind === "failed" ? result.category : result.kind });
          return result;
        } finally { signal.removeEventListener("abort", abort); }
      } catch { return retry("temporary"); }
    },
  });
}

export function createLogEmailProvider(options: Readonly<{ logger?: EmailProviderLogger }> = {}): EmailProvider {
  return Object.freeze({
    async send(request: EmailRequest, signal: AbortSignal, beforeSend: () => Promise<boolean>): Promise<EmailResult> {
      if (!validRequest(request)) return { kind: "failed", category: "permanent" };
      if (signal.aborted) return retry("temporary");
      try {
        if (!await authorised(signal, beforeSend)) return signal.aborted ? retry("temporary") : { kind: "cancelled" };
        record(options.logger, "email_notification_captured", { count: 1, delivered: false });
        return { kind: "captured" };
      } catch { return retry("temporary"); }
    },
  });
}
