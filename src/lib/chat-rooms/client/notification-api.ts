import { isGroupNotificationPreferences, isRoomNotificationPreference, type GroupNotificationPreferences, type RoomNotificationPreference } from "../../../../shared/chat-room-notification-preferences";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../../shared/messaging";
import { MessagingClientError } from "../../messaging/client/errors";

export type GroupNotificationUpdate = Pick<GroupNotificationPreferences, "enabled" | "sound" | "content" | "revision">;
export type RoomNotificationUpdate = { revision: string; mode: "inherit" | "enabled" | "mentions" | "muted"; muteFor?: 3600 | 28800 | 86400 | 604800 };
export function createGroupNotificationApi(identity: { userId: string; sessionId: string }, fetcher: typeof fetch = fetch) {
  async function request(path: string, signal: AbortSignal, input?: object, context?: string): Promise<Record<string, unknown>> {
    if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
    const abort = new AbortController();
    let rejectCancellation: (failure: Error) => void = () => undefined;
    const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const cancel = () => { abort.abort(); rejectCancellation(signal.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); }; signal.addEventListener("abort", cancel, { once: true });
    const timer = globalThis.setTimeout(cancel, 12000);
    if (signal.aborted) cancel();
    const receive = async () => {
      const response = await fetcher(path, { method: input ? "PATCH" : "GET", credentials: "same-origin", cache: "no-store", signal: abort.signal, headers: {
        [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId,
        ...(input ? { "Content-Type": "application/json" } : {}), ...(context ? { "X-Chat-Context": context } : {}),
      }, ...(input ? { body: JSON.stringify(input) } : {}) });
      if (abort.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) { try { await response.body?.cancel(); } catch {} throw new MessagingClientError(response.status, response.status === 429 ? Math.max(1000, Number(response.headers.get("Retry-After")) * 1000 || 60000) : 0); }
      const result: unknown = await response.json();
      if (abort.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) throw new MessagingClientError(503);
      return result as Record<string, unknown>;
    };
    try { return await Promise.race([receive(), cancellation]); }
    catch (failure) { if (signal.aborted) throw new DOMException("Request cancelled", "AbortError"); if (failure instanceof MessagingClientError) throw failure; throw new MessagingClientError(503); }
    finally { globalThis.clearTimeout(timer); signal.removeEventListener("abort", cancel); }
  }
  async function global(signal: AbortSignal, input?: GroupNotificationUpdate) {
    const result = await request("/api/chat-rooms/notifications/preferences", signal, input);
    if (!isGroupNotificationPreferences(result.preferences)) throw new MessagingClientError(503);
    return result.preferences;
  }
  async function room(roomId: string, signal: AbortSignal, input?: RoomNotificationUpdate, context?: string) {
    const result = await request(`/api/chat-rooms/${encodeURIComponent(roomId)}/notifications`, signal, input, context);
    if (!isRoomNotificationPreference(result.preferences) || result.preferences.roomId !== roomId) throw new MessagingClientError(503);
    return result.preferences;
  }
  async function rooms(roomIds: readonly string[], signal: AbortSignal) {
    if (roomIds.length > 100) throw new MessagingClientError(400);
    const result = await request(`/api/chat-rooms/notifications/preferences/rooms?rooms=${encodeURIComponent(roomIds.join(","))}`, signal);
    const requested = new Set(roomIds), received = new Set<string>();
    if (!Array.isArray(result.rooms) || result.rooms.length > roomIds.length || !result.rooms.every(value => {
      if (!isRoomNotificationPreference(value) || !requested.has(value.roomId) || received.has(value.roomId)) return false;
      received.add(value.roomId); return true;
    })) throw new MessagingClientError(503);
    return result.rooms as RoomNotificationPreference[];
  }
  return Object.freeze({ get: (signal: AbortSignal) => global(signal), update: (input: GroupNotificationUpdate, signal: AbortSignal) => global(signal, input), room, rooms });
}
export type GroupNotificationApi = ReturnType<typeof createGroupNotificationApi>;
