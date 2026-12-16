import type { MessagingCapabilities, MessagingConversation, MessagingConversationsResponse, MessagingCreateInput, MessagingCreateResponse, MessagingMessage, MessagingPage, MessagingParticipant, MessagingReadResponse, MessagingRecipientsResponse, MessagingSendResponse, MessagingFolder } from "../../../../shared/messaging";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../../shared/messaging";
import { MessagingClientError } from "./errors";
import { parseRetryAfterMs } from "../../realtime/retry";
import { isUnreadResponse } from "./unread-count";
import type { MessagingUnreadResponse } from "../../../../shared/messaging";
import type { MessagingConversationSummaryResponse, MessagingDraftAccessResponse } from "../../../../shared/messaging";
import { isUnreadCount } from "./unread-count";
import { isMessagingSyncResponse, messagingSyncVersionHeader, type MessagingSyncResponse } from "../../../../shared/messaging-sync";
import { isMessagingDeliveryResponse, isMessagingReceiptSequence, isMessagingReceiptWitness, isMessagingReceiptsResponse, messagingReceiptsHeader, messagingReceiptsVersion, type MessagingDeliveryResponse, type MessagingReceiptWitness, type MessagingReceiptsInput, type MessagingReceiptsResponse } from "../../../../shared/messaging-receipts";

export type MessagingClientIdentity = Readonly<{ userId: string; sessionId: string }>;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const nullableText = (value: unknown) => value === null || text(value);
const decimal = (value: unknown) => text(value) && /^(0|[1-9][0-9]*)$/.test(value) && value.length <= 19;
const timestamp = (value: unknown) => text(value) && Number.isFinite(Date.parse(value));
const participant = (value: unknown): value is MessagingParticipant => object(value) && nullableText(value.userId) && text(value.name) && (value.role === null || ["student", "tutor", "parent_guardian", "admin"].includes(String(value.role))) && typeof value.isCurrentUser === "boolean";
const capabilities = (value: unknown): value is MessagingCapabilities => object(value) && typeof value.canStart === "boolean" && ["adult", "guardian", "minor", "reply-only", "unavailable"].includes(String(value.mode)) && Array.isArray(value.linkedStudents) && value.linkedStudents.every((item) => object(item) && text(item.userId) && text(item.name)) && Array.isArray(value.guardians) && value.guardians.every((item) => object(item) && text(item.userId) && text(item.name)) && nullableText(value.message);
const summary = (value: unknown): boolean => object(value) && text(value.id) && text(value.subject) && ["direct", "supervised"].includes(String(value.conversationType)) && ["active", "closed", "restricted"].includes(String(value.status)) && Array.isArray(value.participants) && value.participants.every(participant) && (value.preview === null || object(value.preview) && text(value.preview.body) && typeof value.preview.isOwn === "boolean" && timestamp(value.preview.createdAt)) && (value.lastMessageAt === null || timestamp(value.lastMessageAt)) && decimal(value.unreadCount) && typeof value.archived === "boolean";
const conversation = (value: unknown): value is MessagingConversation => summary(value) && object(value) && typeof value.canReply === "boolean" && decimal(value.lastReadSequence) && isUnreadCount(value.readAccessGeneration);
const message = (value: unknown): value is MessagingMessage => object(value) && text(value.id) && text(value.conversationId) && isUnreadCount(value.sequence) && value.sequence !== "0" && text(value.body) && timestamp(value.createdAt) && participant(value.sender) && (value.clientMessageId === undefined || value.sender.isCurrentUser && text(value.clientMessageId) && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.clientMessageId));
const page = (value: unknown, validator: (item: unknown) => boolean): boolean => object(value) && Array.isArray(value.items) && value.items.length <= 101 && value.items.every(validator) && nullableText(value.nextCursor);

function retryAfter(value: string | null): number {
  return parseRetryAfterMs(value);
}
export function createMessagingClient(identity: MessagingClientIdentity) {
  type Action = "browse" | "unread" | "recipients" | "create" | "send" | "read" | "archive" | "draft-access" | "sync" | "delivery" | "receipts";
  const retryDeadlines = new Map<Action, number>();
  async function request<Result>(path: string, validate: (value: unknown) => boolean, options: { signal?: AbortSignal; method?: "GET" | "POST" | "PATCH"; body?: unknown; search?: string; syncCursor?: string } = {}): Promise<Result> {
    if (options.signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const action: Action = path.startsWith("sync?") ? "sync" : path === "receipts" ? "receipts" : path.endsWith("/delivery") ? "delivery" : path === "draft-access" ? "draft-access" : path === "unread-count" ? "unread" : path.startsWith("recipients?") ? "recipients" : options.method === "POST" ? path === "conversations" ? "create" : "send" : options.method === "PATCH" ? path.endsWith("/read") ? "read" : "archive" : "browse";
    const remaining = (retryDeadlines.get(action) ?? 0) - Date.now();
    if (remaining > 0) throw new MessagingClientError(429, remaining);
    retryDeadlines.delete(action);
    const controller = new AbortController();
    const signal = controller.signal;
    let rejectCancellation: (reason: Error) => void = () => undefined;
    const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
    const abort = () => { controller.abort(); rejectCancellation(options.signal?.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 12_000);
    if (options.signal?.aborted) abort();
    const receive = async (): Promise<Result> => {
      if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      const response = await fetch(`/api/messaging/${path}`, { method: options.method ?? "GET", credentials: "same-origin", cache: "no-store", signal,
        headers: { [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId, [messagingReceiptsHeader]: messagingReceiptsVersion, ...(path.startsWith("sync?") ? { [messagingSyncVersionHeader]: "2" } : {}), ...(options.body === undefined ? {} : { "Content-Type": "application/json" }), ...(options.search ? { "X-Messaging-Search": encodeURIComponent(options.search) } : {}), ...(options.syncCursor ? { "X-Messaging-Sync-Cursor": options.syncCursor } : {}) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
      if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) {
        const delay = response.status === 429 ? retryAfter(response.headers.get("retry-after")) : 0;
        if (response.status === 429) retryDeadlines.set(action, Math.max(retryDeadlines.get(action) ?? 0, Date.now() + delay));
        try { await response.body?.cancel(); } catch { /* Preserve the HTTP error if its unread transport has already failed. */ }
        if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
        throw new MessagingClientError(response.status, delay);
      }
      const data: unknown = await response.json();
      if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!validate(data)) throw new MessagingClientError(503);
      return data as Result;
    };
    try { return await Promise.race([receive(), cancellation]); }
    catch (error) { if (options.signal?.aborted) throw new DOMException("Request cancelled", "AbortError"); if (error instanceof MessagingClientError) throw error; throw new MessagingClientError(503); }
    finally { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); }
  }
  return {
    sync: (options: { cursor?: string; limit?: number; signal?: AbortSignal } = {}) => {
      const limit = options.limit ?? 100;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || options.cursor !== undefined && (typeof options.cursor !== "string" || options.cursor.length < 1 || options.cursor.length > 2048 || !/^[\x21-\x7e]+$/.test(options.cursor))) return Promise.reject(new MessagingClientError(400));
      return request<MessagingSyncResponse>(`sync?limit=${limit}`, isMessagingSyncResponse, { signal: options.signal, syncCursor: options.cursor });
    },
    draftAccess: (conversationIds: readonly string[], signal?: AbortSignal) => {
      if (!Array.isArray(conversationIds) || conversationIds.length > 20 || conversationIds.some((id) => typeof id !== "string")) return Promise.reject(new MessagingClientError(400));
      const ids = [...new Set(conversationIds.map((id) => id.toLowerCase()))];
      if (ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))) return Promise.reject(new MessagingClientError(400));
      return request<MessagingDraftAccessResponse>("draft-access", (value) => {
        if (!object(value) || Object.keys(value).length !== 1 || !Array.isArray(value.items) || value.items.length !== ids.length) return false;
        const seen = new Set<string>();
        return value.items.every((item) => {
          if (!object(item) || Object.keys(item).length !== 3 || typeof item.conversationId !== "string" || !ids.includes(item.conversationId) || seen.has(item.conversationId) || typeof item.canRead !== "boolean" || (item.canRead ? !isUnreadCount(item.readAccessGeneration) : item.readAccessGeneration !== null)) return false;
          seen.add(item.conversationId); return true;
        });
      }, { method: "POST", body: { conversationIds: ids }, signal });
    },
    getUnreadCounts: (signal?: AbortSignal) => request<MessagingUnreadResponse>("unread-count", isUnreadResponse, { signal }),
    conversations: (options: { folder: MessagingFolder; search: string; cursor?: string; direction?: "older" | "newer"; inclusive?: boolean; limit?: number; signal?: AbortSignal }) => {
      const query = new URLSearchParams({ folder: options.folder, limit: String(options.limit ?? 30), ...(options.cursor ? { cursor: options.cursor } : {}), ...(options.direction === "newer" ? { direction: "newer" } : {}), ...(options.inclusive ? { inclusive: "true" } : {}) });
      return request<MessagingConversationsResponse>(`conversations?${query}`, (value) => page(value, summary) && object(value) && capabilities(value.capabilities) && (value.previousCursor === undefined || nullableText(value.previousCursor)), { signal: options.signal, search: options.search });
    },
    conversation: (id: string, signal?: AbortSignal) => request<{ conversation: MessagingConversation }>(`conversations/${encodeURIComponent(id)}`, (value) => object(value) && conversation(value.conversation), { signal }),
    summary: (id: string, options: { search: string; signal?: AbortSignal }) => request<MessagingConversationSummaryResponse>(`conversations/${encodeURIComponent(id)}/summary`, (value) => object(value) && conversation(value.conversation) && value.conversation.id === id && typeof value.matchesSearch === "boolean" && isUnreadCount(value.latestSequence), { signal: options.signal, search: options.search }),
    messages: (id: string, options: { beforeSequence?: string; afterSequence?: string; signal?: AbortSignal } = {}) => {
      const query = new URLSearchParams({ limit: "50", ...(options.beforeSequence ? { beforeSequence: options.beforeSequence } : {}), ...(options.afterSequence === undefined ? {} : { afterSequence: options.afterSequence }) });
      return request<MessagingPage<MessagingMessage> & { receiptProof?: MessagingReceiptWitness | null }>(`conversations/${encodeURIComponent(id)}/messages?${query}`, (value) => page(value, message) && object(value) && Array.isArray(value.items) && value.items.every((item) => message(item) && item.conversationId === id) && (value.receiptProof === undefined || value.receiptProof === null || isMessagingReceiptWitness(value.receiptProof)), { signal: options.signal });
    },
    recipients: (options: { search: string; studentUserId?: string; guardianUserId?: string; cursor?: string; signal?: AbortSignal }) => {
      const query = new URLSearchParams({ limit: "10", ...(options.studentUserId ? { studentUserId: options.studentUserId } : {}), ...(options.guardianUserId ? { guardianUserId: options.guardianUserId } : {}), ...(options.cursor ? { cursor: options.cursor } : {}) });
      return request<MessagingRecipientsResponse>(`recipients?${query}`, (value) => page(value, (item) => object(item) && text(item.userId) && text(item.name) && item.role === "tutor") && object(value) && capabilities(value.capabilities), { signal: options.signal, search: options.search });
    },
    create: (body: MessagingCreateInput, signal?: AbortSignal) => request<MessagingCreateResponse>("conversations", (value) => object(value) && conversation(value.conversation) && message(value.message) && typeof value.idempotent === "boolean", { method: "POST", body, signal }),
    send: (id: string, body: { body: string; clientMessageId: string }, signal?: AbortSignal) => request<MessagingSendResponse>(`conversations/${encodeURIComponent(id)}/messages`, (value) => object(value) && message(value.message) && typeof value.idempotent === "boolean", { method: "POST", body, signal }),
    read: (id: string, sequence: string, signal?: AbortSignal, proofs?: readonly MessagingReceiptWitness[]) => {
      if (proofs && (proofs.length > 8 || !proofs.every(isMessagingReceiptWitness))) return Promise.reject(new MessagingClientError(400));
      return request<MessagingReadResponse>(`conversations/${encodeURIComponent(id)}/read`, (value) => object(value) && decimal(value.lastReadSequence) && decimal(value.unreadCount), { method: "PATCH", body: { sequence, ...(proofs?.length ? { proofs } : {}) }, signal });
    },
    delivery: (id: string, proofs: readonly MessagingReceiptWitness[], signal?: AbortSignal) => {
      if (!proofs.length || proofs.length > 8 || !proofs.every(isMessagingReceiptWitness)) return Promise.reject(new MessagingClientError(400));
      return request<MessagingDeliveryResponse>(`conversations/${encodeURIComponent(id)}/delivery`, isMessagingDeliveryResponse, { method: "PATCH", body: { proofs }, signal });
    },
    receipts: (input: MessagingReceiptsInput, signal?: AbortSignal) => {
      const ids = [...new Set(input.conversationIds)];
      if (!ids.length || ids.length > 50 || ids.some((id) => !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) || input.window && (!ids.includes(input.window.conversationId) || !isMessagingReceiptSequence(input.window.fromSequence) || !isMessagingReceiptSequence(input.window.toSequence) || BigInt(input.window.toSequence) < BigInt(input.window.fromSequence) || BigInt(input.window.toSequence) - BigInt(input.window.fromSequence) >= BigInt(300))) return Promise.reject(new MessagingClientError(400));
      return request<MessagingReceiptsResponse>("receipts", (value) => isMessagingReceiptsResponse(value) && value.items.length === ids.length && value.items.every((item) => ids.includes(item.conversationId)), { method: "POST", body: { ...input, conversationIds: ids }, signal });
    },
    archive: (id: string, archived: boolean, signal?: AbortSignal) => request<{ archived: boolean }>(`conversations/${encodeURIComponent(id)}/archive`, (value) => object(value) && typeof value.archived === "boolean", { method: "PATCH", body: { archived }, signal }),
  };
}
export type MessagingClient = ReturnType<typeof createMessagingClient>;
