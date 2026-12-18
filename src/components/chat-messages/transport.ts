import type { RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageSendResult, RoomMessageVisibility } from "@/lib/chat-rooms/message-types";
import { RoomChatRequestError, type ChatTransport } from "./controller";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const token = (value: unknown) => value === null || (typeof value === "string" && value.length <= 4096);
function message(value: unknown): value is RoomChatMessage {
  return record(value) && typeof value.id === "string" && typeof value.body === "string" && [...value.body].length <= 10000
    && typeof value.displayName === "string" && value.displayName.length <= 500 && typeof value.isOwnMessage === "boolean"
    && typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt));
}
function room(value: unknown): value is RoomChatRoom {
  return record(value) && typeof value.id === "string" && typeof value.name === "string"
    && typeof value.canSend === "boolean" && typeof value.canLeave === "boolean" && typeof value.canManage === "boolean"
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

export function createRoomChatTransport(roomId: string, context: string): ChatTransport {
  const endpoint = `/api/chat-rooms/${roomId}/messages`;
  const request = async (path: string, signal: AbortSignal, body?: unknown) => {
    const response = await fetch(endpoint + path, {
      method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { "X-Chat-Context": context, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let value: unknown;
    try { value = await response.json(); } catch { throw new RoomChatRequestError(response.ok ? 503 : response.status); }
    if (!response.ok || !record(value) || value.ok !== true) {
      throw new RoomChatRequestError(response.ok ? 503 : response.status, record(value) && record(value.error) && typeof value.error.code === "string" ? value.error.code : "UNAVAILABLE");
    }
    return value;
  };
  return {
    async read(query, signal) {
      const params = new URLSearchParams(query);
      const value = await request(params.size ? "?" + params.toString() : "", signal);
      if (!page(value.page)) throw new RoomChatRequestError(503);
      return value.page;
    },
    async authority(ids, signal): Promise<RoomMessageVisibility> {
      const value = await request("/authority", signal, { ids });
      const result = value.result;
      if (!record(result) || !room(result.room) || typeof result.visibilityKey !== "string" || !Array.isArray(result.allowedIds) || result.allowedIds.length > 200 || !result.allowedIds.every(id => typeof id === "string")) throw new RoomChatRequestError(503);
      return result as RoomMessageVisibility;
    },
    async send(attempt, signal): Promise<RoomMessageSendResult> {
      const value = await request("", signal, { body: attempt.body, clientMessageId: attempt.id });
      const result = value.result;
      if (!record(result) || !message(result.message) || typeof result.idempotent !== "boolean") throw new RoomChatRequestError(503);
      return result as RoomMessageSendResult;
    },
  };
}
