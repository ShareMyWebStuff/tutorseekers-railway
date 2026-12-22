import {validCards} from "../../../shared/chat-attachments";
import {createEditProjection} from "./edit-projection";
import {validReactionLimit} from "../../../shared/chat-room-reactions";
import {validMentions,validRecipientLimit} from "../../../shared/chat-room-mentions";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageReconciliation, RoomMessageSendResult, RoomMessageVisibility } from "@/lib/chat-rooms/message-types";
import { RoomChatRequestError, removedRoomMessageText, type ChatTransport } from "./controller";
import { roomRetryAfterMs } from "./retry-after";
import { isPostingMuteStatus } from "../../lib/chat-rooms/client/posting-mutes";
import { isRoomReplyQuote } from "../../../shared/chat-room-replies";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const token = (value: unknown) => value === null || (typeof value === "string" && value.length <= 4096);
const errorCodes: Readonly<Record<number, readonly string[]>> = {
  400: ["INVALID_INPUT", "CONTENT_LINKS", "CONTENT_CONTACT", "CONTENT_PHRASE","REPLY_TARGET_UNAVAILABLE","REPLIES_DISABLED","MENTION_UNAVAILABLE"], 401: ["AUTHENTICATION_REQUIRED"], 403: ["FORBIDDEN", "POSTING_FORBIDDEN"],
  404: ["NOT_AVAILABLE"], 409: ["CONFLICT", "IDEMPOTENCY_CONFLICT"], 413: ["PAYLOAD_TOO_LARGE"],
  429: ["RATE_LIMITED", "SPAM_BURST", "SPAM_DUPLICATE"], 503: ["UNAVAILABLE"],
};
export function isRoomChatMessage(value: unknown): value is RoomChatMessage {
  return record(value) && typeof value.id === "string" && typeof value.body === "string" && [...value.body].length <= 10000
    && typeof value.displayName === "string" && value.displayName.length <= 500 && typeof value.isOwnMessage === "boolean"
    && typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt))
    && (value.attachments===undefined||!value.removed&&validCards(value.attachments))
    && (value.removed === undefined || typeof value.removed === "boolean")
    && (value.editRevision===undefined || value.removed!==true && typeof value.editRevision==="number" && Number.isInteger(value.editRevision) && value.editRevision>=1 && value.editRevision<=20)
    && (value.editToken===undefined || value.isOwnMessage && !value.removed && typeof value.editToken==="string" && /^[A-Za-z0-9_-]{43}$/.test(value.editToken) && typeof value.editUntil==="string" && Number.isFinite(Date.parse(value.editUntil)))
    && (value.canViewEdits===undefined || value.canViewEdits===true && value.isOwnMessage && !value.removed && !!value.editRevision)
    && (value.moderationRevision === undefined || typeof value.moderationRevision === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value.moderationRevision) && BigInt(value.moderationRevision) <= BigInt("9223372036854775807"))
    && (value.mentions===undefined||value.removed!==true&&validMentions(value.body,value.mentions,true))
    && (value.replyTo===undefined||value.removed!==true&&isRoomReplyQuote(value.replyTo))
    && (value.removed !== true || value.body === removedRoomMessageText && value.displayName === "Participant");
}
const message = isRoomChatMessage;
const selection=(value:unknown,id:string|undefined)=>id===undefined?value===undefined:isRoomReplyQuote(value)&&(value.status==="unavailable"||value.id===id);
function validAttachmentLimits(value: unknown) {
  const within = (n: unknown, maximum: number) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= maximum;
  return record(value) && within(value.maxBytes, 10485760) && within(value.total, 26214400) && within(value.maxFiles, 3);
}
function room(value: unknown): value is RoomChatRoom {
  return record(value) && typeof value.id === "string" && typeof value.name === "string"
    && typeof value.canSend === "boolean" && typeof value.canLeave === "boolean" && typeof value.canManage === "boolean"
    && (value.attachmentLimits === undefined || validAttachmentLimits(value.attachmentLimits))
    && (value.canModerateMessages === undefined || typeof value.canModerateMessages === "boolean")
    && (value.canManageMembers === undefined || typeof value.canManageMembers === "boolean")
    && (value.mentionRecipientLimit===undefined||validRecipientLimit(value.mentionRecipientLimit))
    && (value.bookmarksEnabled===undefined||value.bookmarksEnabled===true)
    && (value.reactionLimit===undefined||validReactionLimit(value.reactionLimit))
    && (value.pinsEnabled===undefined||typeof value.pinsEnabled==="boolean")
    && (value.mentionsEnabled===undefined||typeof value.mentionsEnabled==="boolean")
    && (value.repliesEnabled===undefined||typeof value.repliesEnabled==="boolean")
    && (value.postingMute === undefined || isPostingMuteStatus(value.postingMute) && (!value.postingMute.muted || value.canSend === false))
    && typeof value.activeMembers === "number" && typeof value.maxMembers === "number"
    && ["active", "locked", "archived"].includes(String(value.status))
    && (value.readOnlyMessage === null || typeof value.readOnlyMessage === "string");
}
function page(value: unknown): value is RoomMessagePage {
  return record(value) && Array.isArray(value.items) && value.items.length <= 100 && value.items.every(message)
    && room(value.room) && typeof value.visibilityKey === "string" && typeof value.hasMoreNewer === "boolean"
    && ["initial", "older", "newer"].includes(String(value.direction))
    && [value.olderCursor, value.newerCursor, value.rangeBeforeCursor, value.rangeAfterCursor].every(token);
}

export function createRoomChatTransport(roomId: string, context: string, edits=createEditProjection()): ChatTransport {
  const endpoint = `/api/chat-rooms/${roomId}/messages`;
  const request = async (path: "" | `?${string}` | "/authority" | "/reconcile", signal: AbortSignal, body?: unknown) => {
    const observe=edits.begin();
    const response = await fetch(endpoint + path, {
      method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { "X-Chat-Context": context, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Authority is a read even though it uses POST. Its denial or cooldown
    // is definitive without a JSON body. Sends still require a trusted error.
    if (path === "/authority") {
      if (response.status === 401) throw new RoomChatRequestError(401, "AUTHENTICATION_REQUIRED");
      if (response.status === 403) throw new RoomChatRequestError(403, "FORBIDDEN");
      if (response.status === 429) throw new RoomChatRequestError(429, "RATE_LIMITED", roomRetryAfterMs(response.headers.get("Retry-After")));
    }
    let value: unknown;
    try { value = await response.json(); } catch { throw new RoomChatRequestError(503); }
    if (!response.ok || !record(value) || value.ok !== true) {
      if (!response.ok && record(value) && value.ok === false && record(value.error)
        && typeof value.error.code === "string" && errorCodes[response.status]?.includes(value.error.code)
        && typeof value.error.message === "string" && value.error.message.length <= 2_000) {
        throw new RoomChatRequestError(response.status, value.error.code, roomRetryAfterMs(response.headers.get("Retry-After")));
      }
      // A proxy/status without the typed application contract cannot prove
      // that a send was rejected before persistence. Retain its original UUID.
      throw new RoomChatRequestError(503);
    }
    if(signal.aborted)throw new RoomChatRequestError(503);
    return {value,observe};
  };
  return {
    async reconcile(query, signal) {
      const {value,observe} = await request("/reconcile", signal, query);
      const result = value.result;
      if (!record(result) || !page(result.page) || typeof result.reset !== "boolean" || !Array.isArray(result.allowedIds)
        || result.allowedIds.length > 200 || new Set(result.allowedIds).size !== result.allowedIds.length
        || !result.allowedIds.every(id => typeof id === "string" && query.ids.includes(id))
        || !selection(result.replyTarget,query.replyTargetId)
        || result.updatedMessages !== undefined && (!Array.isArray(result.updatedMessages) || result.updatedMessages.length > 200 || !result.updatedMessages.every(message) || new Set(result.updatedMessages.map(item => item.id)).size !== result.updatedMessages.length || !result.updatedMessages.every(item => query.ids.includes(item.id) && (result.allowedIds as string[]).includes(item.id)))) throw new RoomChatRequestError(503);
      result.page.items.forEach(observe);
      (result as RoomMessageReconciliation).updatedMessages?.forEach(observe);
      return result as RoomMessageReconciliation;
    },
    async read(query, signal) {
      const params = new URLSearchParams(query);
      const {value,observe} = await request(params.size ? `?${params}` : "", signal);
      if (!page(value.page)) throw new RoomChatRequestError(503);
      value.page.items.forEach(observe);
      return value.page;
    },
    async authority(ids, signal,replyTargetId): Promise<RoomMessageVisibility> {
      const {value,observe} = await request("/authority", signal, { ids,...(replyTargetId?{replyTargetId}:{}) });
      const result = value.result;
      if (!record(result) || !room(result.room) || !selection(result.replyTarget,replyTargetId) || typeof result.visibilityKey !== "string" || !Array.isArray(result.allowedIds) || result.allowedIds.length > 200 || !result.allowedIds.every(id => typeof id === "string" && ids.includes(id))
        || result.updatedMessages !== undefined && (!Array.isArray(result.updatedMessages) || result.updatedMessages.length > 200 || !result.updatedMessages.every(message) || new Set(result.updatedMessages.map(item => item.id)).size !== result.updatedMessages.length || !result.updatedMessages.every(item => ids.includes(item.id) && (result.allowedIds as string[]).includes(item.id)))) throw new RoomChatRequestError(503);
      (result as RoomMessageVisibility).updatedMessages?.forEach(observe);
      return result as RoomMessageVisibility;
    },
    async send(attempt, signal): Promise<RoomMessageSendResult> {
      const {value,observe} = await request("", signal, { body: attempt.body, clientMessageId: attempt.id,...(attempt.attachmentIds?{attachmentIds:attempt.attachmentIds}:{}),...(attempt.mentions?{mentions:attempt.mentions}:{}),...(attempt.replyToMessageId===undefined?{}:{replyToMessageId:attempt.replyToMessageId}) });
      const result = value.result;
      if (!record(result) || !message(result.message) || typeof result.idempotent !== "boolean") throw new RoomChatRequestError(503);
      observe(result.message);
      return result as RoomMessageSendResult;
    },
  };
}
