import type { createMessagingRepository } from "./repository";
import type { TrustedMessagingActor } from "./actor";
import { getMessagingActorIdentity } from "./actor";
import { createMessagingViews, messagingRateLimits, type MessagingRateAction } from "./views";
import { MessagingError } from "./types";
import { validateUuid } from "./validation";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader, type MessagingApiErrorCode, type MessagingApiErrorResponse, type MessagingCreateInput, type MessagingFolder } from "../../../shared/messaging";
import { messagingSyncCursorHeader, messagingSyncVersionHeader } from "../../../shared/messaging-sync";
import type { createMessagingRecovery } from "./recovery";
import { messagingReceiptsHeader, messagingReceiptsVersion, type MessagingReceiptsInput } from "../../../shared/messaging-receipts";
import { validateReceiptWitnesses, type createMessagingReceipts } from "./receipts";
import type { WebRequestObserver, WebRequestOperation } from "../../../shared/server/web-observability";

export type MessagingApiService = Readonly<{
  actor: TrustedMessagingActor;
  repository: ReturnType<typeof createMessagingRepository>;
  views: ReturnType<typeof createMessagingViews>;
  recovery?: ReturnType<typeof createMessagingRecovery>;
  receipts?: ReturnType<typeof createMessagingReceipts>;
}>;
type Dependencies = Readonly<{
  getService(headers: Headers): Promise<MessagingApiService>;
  trustedOrigins(): readonly string[];
  limits?: Partial<Readonly<Record<MessagingRateAction, number>>>;
  observeRequest?: WebRequestObserver;
}>;

const maximumBodyBytes = 65_536;
const responseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Vary": "Cookie" };
const errorMessages: Readonly<Record<MessagingApiErrorCode, string>> = {
  AUTHENTICATION_REQUIRED: "Please sign in to use messages.",
  UNAVAILABLE: "Messaging is temporarily unavailable. Please try again.",
  INVALID_INPUT: "Check the details and try again.",
  NOT_AVAILABLE: "This conversation or contact is unavailable.",
  IDEMPOTENCY_CONFLICT: "This request could not be completed. Review your message and try again.",
  RATE_LIMITED: "Please wait a moment before trying again.",
  FORBIDDEN: "This request is not permitted.",
  PAYLOAD_TOO_LARGE: "This request is too large.",
};
class HttpError extends Error {
  constructor(readonly status: number, readonly code: MessagingApiErrorCode, readonly retryAfter?: number) { super(errorMessages[code]); }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: responseHeaders });
const invalid = (): never => { throw new HttpError(400, "INVALID_INPUT"); };

function errorResponse(error: unknown): Response {
  const mapped = error instanceof HttpError ? error : error instanceof MessagingError
    ? error.code === "AUTHENTICATION_REQUIRED" ? new HttpError(401, "AUTHENTICATION_REQUIRED")
      : error.code === "INVALID_INPUT" ? new HttpError(400, "INVALID_INPUT")
        : error.code === "NOT_AUTHORIZED" ? new HttpError(404, "NOT_AVAILABLE")
          : error.code === "IDEMPOTENCY_CONFLICT" ? new HttpError(409, "IDEMPOTENCY_CONFLICT")
            : new HttpError(503, "UNAVAILABLE")
    : new HttpError(503, "UNAVAILABLE");
  const body: MessagingApiErrorResponse = { error: { code: mapped.code, message: errorMessages[mapped.code] } };
  const response = json(body, mapped.status);
  if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
  return response;
}

function query(request: Request, allowed: readonly string[]): URLSearchParams {
  const parameters = new URL(request.url).searchParams;
  for (const key of parameters.keys()) if (!allowed.includes(key) || parameters.getAll(key).length !== 1) invalid();
  return parameters;
}
function limit(parameters: URLSearchParams, fallback: number, maximum: number): number {
  const value = parameters.get("limit");
  if (value === null) return fallback;
  if (!/^[0-9]{1,3}$/.test(value)) return invalid();
  const parsed = Number(value);
  if (parsed < 1 || parsed > maximum) return invalid();
  return parsed;
}
function search(request: Request): string {
  const encoded = request.headers.get("X-Messaging-Search") ?? "";
  if (encoded.length > 2_048) return invalid();
  let value: string;
  try { value = decodeURIComponent(encoded).trim(); }
  catch { return invalid(); }
  if ([...value].length > 100 || /\u0000|\p{Cs}/u.test(value)) return invalid();
  return value;
}
function object(value: unknown, allowed: readonly string[], required: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string" || !allowed.includes(key)) || required.some((key) => !Object.hasOwn(value, key))) return invalid();
  return value as Record<string, unknown>;
}
function requiredString(value: unknown): string { return typeof value === "string" ? value : invalid(); }
function negotiatedReceipts(request: Request): boolean {
  const version = request.headers.get(messagingReceiptsHeader);
  if (version !== null && version !== messagingReceiptsVersion) invalid();
  return version === messagingReceiptsVersion;
}

async function readBody(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length");
  if (length !== null) {
    if (!/^[0-9]+$/.test(length)) invalid();
    if (Number(length) > maximumBodyBytes) throw new HttpError(413, "PAYLOAD_TOO_LARGE");
  }
  if (!request.body) return invalid();
  const reader = request.body.getReader();
  let rejectCancellation: (error: HttpError) => void = () => undefined;
  const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
    rejectCancellation(new HttpError(400, "INVALID_INPUT"));
  };
  const timer = setTimeout(cancel, 5_000);
  request.signal.addEventListener("abort", cancel, { once: true });
  if (request.signal.aborted) cancel();
  const receive = async () => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        size += result.value.byteLength;
        if (size > maximumBodyBytes) { void reader.cancel().catch(() => undefined); throw new HttpError(413, "PAYLOAD_TOO_LARGE"); }
        chunks.push(result.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; }
      catch { return invalid(); }
    } finally { reader.releaseLock(); }
  };
  try { return await Promise.race([receive(), cancellation]); }
  finally { clearTimeout(timer); request.signal.removeEventListener("abort", cancel); }
}

export function createMessagingApi(dependencies: Dependencies) {
  const limits = { ...messagingRateLimits, ...dependencies.limits };
  const mutation = (request: Request) => {
    const origin = request.headers.get("origin");
    if (!origin || !dependencies.trustedOrigins().includes(origin) || request.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "FORBIDDEN");
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) throw new HttpError(415, "INVALID_INPUT");
  };
  const authenticated = async (request: Request): Promise<MessagingApiService> => {
    if (request.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "FORBIDDEN");
    const service = await dependencies.getService(request.headers);
    const expectedUser = request.headers.get(messagingExpectedUserHeader);
    const expectedSession = request.headers.get(messagingExpectedSessionHeader);
    const identity = getMessagingActorIdentity(service.actor);
    if ((expectedUser !== null || expectedSession !== null) && (expectedUser !== identity.userId || expectedSession !== identity.sessionId)) throw new HttpError(401, "AUTHENTICATION_REQUIRED");
    return service;
  };
  const rate = async (service: MessagingApiService, action: MessagingRateAction) => {
    const result = await service.views.rateLimit(service.actor, action, limits[action]);
    if (!result.allowed) throw new HttpError(429, "RATE_LIMITED", result.retryAfter);
  };
  const run = (operation: WebRequestOperation, method: string, action: (request: Request) => Promise<Response>) => async (request: Request): Promise<Response> => {
    const began = dependencies.observeRequest ? performance.now() : 0;
    let response: Response;
    try {
      if (request.method !== method) {
        response = json({ error: { code: "INVALID_INPUT", message: "This request is not permitted." } }, 405);
        response.headers.set("Allow", method);
      } else response = await action(request);
    } catch (error) { response = errorResponse(error); }
    try { dependencies.observeRequest?.(operation, response.status, performance.now() - began); }
    catch { /* Operational metrics cannot change an authenticated response. */ }
    return response;
  };

  return Object.freeze({
    sync: run("sync", "GET", async (request) => {
      const parameters = query(request, ["limit"]);
      const cursor = request.headers.get(messagingSyncCursorHeader);
      const version = request.headers.get(messagingSyncVersionHeader);
      if (version !== null && version !== "2") return invalid();
      if (cursor !== null && (cursor.length === 0 || cursor.length > 2048)) return invalid();
      const pageSize = limit(parameters, 100, 200);
      const service = await authenticated(request);
      await rate(service, "sync");
      if (!service.recovery) throw new MessagingError("UNAVAILABLE");
      return json(await service.recovery.read(service.actor, { limit: pageSize, ...(cursor === null ? {} : { cursor }), ...(version === "2" ? { version: 2 } : {}) }));
    }),
    draftAccess: run("draft-access", "POST", async (request) => {
      mutation(request); query(request, []);
      const service = await authenticated(request);
      await rate(service, "draft-access");
      const body = object(await readBody(request), ["conversationIds"], ["conversationIds"]);
      const input = body.conversationIds;
      if (!Array.isArray(input) || input.length > 20) return invalid();
      const ids = [...new Set(input.map(validateUuid))];
      return json(await service.views.draftAccess(service.actor, ids));
    }),
    recipients: run("recipients", "GET", async (request) => {
      const parameters = query(request, ["cursor", "limit", "studentUserId", "guardianUserId"]);
      const term = search(request);
      const service = await authenticated(request);
      await rate(service, "recipients");
      return json(await service.views.searchRecipients(service.actor, { search: term, limit: limit(parameters, 10, 10), cursor: parameters.get("cursor") ?? undefined,
        studentUserId: parameters.get("studentUserId") ?? undefined, guardianUserId: parameters.get("guardianUserId") ?? undefined }));
    }),
    conversations: run("conversations", "GET", async (request) => {
      const includeReceipts = negotiatedReceipts(request);
      const parameters = query(request, ["cursor", "limit", "folder", "direction", "inclusive"]);
      const term = search(request);
      const folder = parameters.get("folder") ?? "all";
      if (!["all", "unread", "archived"].includes(folder)) invalid();
      const direction = parameters.get("direction") ?? "older";
      if (!["older", "newer"].includes(direction) || direction === "newer" && !parameters.get("cursor")) invalid();
      const inclusive = parameters.get("inclusive");
      if (inclusive !== null && !["true", "false"].includes(inclusive) || inclusive === "true" && !parameters.get("cursor")) invalid();
      const service = await authenticated(request);
      await rate(service, "browse");
      return json(await service.views.listConversations(service.actor, { search: term, folder: folder as MessagingFolder, limit: limit(parameters, 30, 100), cursor: parameters.get("cursor") ?? undefined, ...(direction === "newer" ? { direction: "newer" } : {}), ...(inclusive === "true" ? { inclusive: true } : {}), ...(includeReceipts ? { includeReceipts: true } : {}) }));
    }),
    createConversation: run("create-conversation", "POST", async (request) => {
      mutation(request); query(request, []);
      const service = await authenticated(request);
      await rate(service, "create");
      const body = object(await readBody(request), ["tutorUserId", "studentUserId", "guardianUserId", "subject", "initialMessage", "clientMessageId"], ["tutorUserId", "subject", "initialMessage", "clientMessageId"]);
      const input: MessagingCreateInput = { tutorUserId: requiredString(body.tutorUserId), subject: requiredString(body.subject), initialMessage: requiredString(body.initialMessage), clientMessageId: requiredString(body.clientMessageId),
        ...(body.studentUserId === undefined ? {} : { studentUserId: requiredString(body.studentUserId) }), ...(body.guardianUserId === undefined ? {} : { guardianUserId: requiredString(body.guardianUserId) }) };
      const saved = await service.repository.createConversation(service.actor, input);
      const conversation = await service.views.getConversation(service.actor, saved.conversation.id);
      const message = await service.views.savedMessage(service.actor, saved.conversation.id, saved.message.id);
      return json({ conversation, message, idempotent: saved.idempotent }, saved.idempotent ? 200 : 201);
    }),
    conversation: (request: Request, id: string) => run("conversation", "GET", async (incoming) => {
      const includeReceipts = negotiatedReceipts(incoming);
      query(incoming, []); validateUuid(id);
      const service = await authenticated(incoming); await rate(service, "browse");
      return json({ conversation: await service.views.getConversation(service.actor, id, includeReceipts) });
    })(request),
    summary: (request: Request, id: string) => run("summary", "GET", async (incoming) => {
      const includeReceipts = negotiatedReceipts(incoming);
      query(incoming, []); validateUuid(id);
      const term = search(incoming);
      const service = await authenticated(incoming); await rate(service, "browse");
      return json(await service.views.getConversationSummary(service.actor, id, term, includeReceipts));
    })(request),
    messages: (request: Request, id: string) => run("messages", "GET", async (incoming) => {
      const includeReceipts = negotiatedReceipts(incoming);
      const parameters = query(incoming, ["beforeSequence", "afterSequence", "limit"]); validateUuid(id);
      const service = await authenticated(incoming); await rate(service, "browse");
      return json(await service.views.listMessages(service.actor, id, { limit: limit(parameters, 50, 100), beforeSequence: parameters.get("beforeSequence") ?? undefined, afterSequence: parameters.get("afterSequence") ?? undefined, ...(includeReceipts ? { includeReceipts: true } : {}) }));
    })(request),
    sendMessage: (request: Request, id: string) => run("send-message", "POST", async (incoming) => {
      mutation(incoming); query(incoming, []); validateUuid(id);
      const service = await authenticated(incoming); await rate(service, "send");
      const body = object(await readBody(incoming), ["body", "clientMessageId"], ["body", "clientMessageId"]);
      const saved = await service.repository.sendMessage(service.actor, { conversationId: id, body: requiredString(body.body), clientMessageId: requiredString(body.clientMessageId) });
      return json({ message: await service.views.savedMessage(service.actor, id, saved.message.id), idempotent: saved.idempotent }, saved.idempotent ? 200 : 201);
    })(request),
    read: (request: Request, id: string) => run("read", "PATCH", async (incoming) => {
      mutation(incoming); query(incoming, []); validateUuid(id);
      const service = await authenticated(incoming); await rate(service, "read");
      const body = object(await readBody(incoming), ["sequence", "proofs"], ["sequence"]);
      const proofs = body.proofs === undefined ? undefined : validateReceiptWitnesses(body.proofs);
      await service.repository.advanceReadPosition(service.actor, { conversationId: id, sequence: requiredString(body.sequence), ...(proofs ? { proofs } : {}) });
      const conversation = await service.views.getConversation(service.actor, id);
      return json({ lastReadSequence: conversation.lastReadSequence, unreadCount: conversation.unreadCount });
    })(request),
    delivery: (request: Request, id: string) => run("delivery", "PATCH", async (incoming) => {
      mutation(incoming); query(incoming, []); validateUuid(id);
      const service = await authenticated(incoming); await rate(service, "delivery");
      const body = object(await readBody(incoming), ["proofs"], ["proofs"]);
      const proofs = validateReceiptWitnesses(body.proofs);
      if (!service.receipts) throw new MessagingError("UNAVAILABLE");
      return json(await service.receipts.acknowledge(service.actor, id, proofs));
    })(request),
    receipts: run("receipts", "POST", async (request) => {
      mutation(request); query(request, []);
      const service = await authenticated(request); await rate(service, "receipts");
      const body = object(await readBody(request), ["conversationIds", "window"], ["conversationIds"]);
      if (!Array.isArray(body.conversationIds) || body.conversationIds.length > 50 || new Set(body.conversationIds).size !== body.conversationIds.length) return invalid();
      const conversationIds = body.conversationIds.map(validateUuid);
      const window = body.window === undefined ? undefined : object(body.window, ["conversationId", "fromSequence", "toSequence"], ["conversationId", "fromSequence", "toSequence"]);
      const input: MessagingReceiptsInput = { conversationIds, ...(window ? { window: { conversationId: requiredString(window.conversationId), fromSequence: requiredString(window.fromSequence), toSequence: requiredString(window.toSequence) } } : {}) };
      if (!service.receipts) throw new MessagingError("UNAVAILABLE");
      return json(await service.receipts.projection(service.actor, input));
    }),
    archive: (request: Request, id: string) => run("archive", "PATCH", async (incoming) => {
      mutation(incoming); query(incoming, []); validateUuid(id);
      const service = await authenticated(incoming); await rate(service, "archive");
      const body = object(await readBody(incoming), ["archived"], ["archived"]);
      if (typeof body.archived !== "boolean") invalid();
      await service.repository.archiveConversation(service.actor, { conversationId: id, archived: body.archived as boolean });
      return json({ archived: (await service.views.getConversation(service.actor, id)).archived });
    })(request),
    unread: run("unread", "GET", async (request) => {
      query(request, []); const service = await authenticated(request); await rate(service, "unread");
      return json(await service.repository.getUnreadCounts(service.actor));
    }),
  });
}
