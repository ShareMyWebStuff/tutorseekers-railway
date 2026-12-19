import { roomUnreadLimits, type RoomUnreadState } from "../../../shared/chat-room-unread";
import type { TrustedMessagingActor } from "../messaging/actor";
import { getMessagingActorIdentity } from "../messaging/actor";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { MessagingError } from "../messaging/types";
import { assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";
import type { createRoomUnreadRepository } from "./unread-repository";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

export type RoomUnreadApiService = Readonly<{ actor: TrustedMessagingActor; repository: ReturnType<typeof createRoomUnreadRepository> }>;
type Dependencies = Readonly<{ getService(headers: Headers): Promise<RoomUnreadApiService>; trustedOrigins(): readonly string[] }>;
const errors = {
  AUTHENTICATION_REQUIRED: "Please sign in again to check unread messages.",
  FORBIDDEN: "Unread room messages are unavailable for your account.",
  NOT_AVAILABLE: "This room conversation is unavailable or you no longer have access.",
  INVALID_INPUT: "Check the unread message request and try again.",
  CONFLICT: "The unread conversation has changed. Check current room access and try again.",
  RATE_LIMITED: "Please wait before trying again.",
  PAYLOAD_TOO_LARGE: "This unread message request is too large.",
  UNAVAILABLE: "Unread messages are temporarily unavailable. Please try again.",
} as const;
type ErrorCode = keyof typeof errors;
class UnreadHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryAfter?: number) { super(errors[code]); }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: managementResponseHeaders });
function mapError(error: unknown): UnreadHttpError {
  if (error instanceof UnreadHttpError) return error;
  if (error instanceof ManagementRequestError) return new UnreadHttpError(error.status, error.code);
  if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") return new UnreadHttpError(401, "AUTHENTICATION_REQUIRED");
  if (!(error instanceof ChatRoomError)) return new UnreadHttpError(503, "UNAVAILABLE");
  if (error.code === "INVALID_INPUT") return new UnreadHttpError(400, "INVALID_INPUT");
  if (error.code === "CONFLICT") return new UnreadHttpError(409, "CONFLICT");
  if (error.code === "NOT_AUTHORIZED" && ["ACCOUNT_RESTRICTED", "AGE_NOT_CONFIRMED", "MESSAGING_NOT_ENABLED", "TUTOR_NOT_VERIFIED", "PARTICIPATION_NOT_SUPPORTED"].includes(error.reason ?? "")) return new UnreadHttpError(403, "FORBIDDEN");
  return error.reason || error.code === "NOT_AUTHORIZED" ? new UnreadHttpError(404, "NOT_AVAILABLE") : new UnreadHttpError(503, "UNAVAILABLE");
}
function context(request: Request): string {
  const value = request.headers.get("X-Chat-Context");
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{16,4096}$/.test(value)) throw new UnreadHttpError(409, "CONFLICT");
  return value;
}
function roomId(value: string): string {
  try { return validateRoomUuid(value); } catch { throw new UnreadHttpError(404, "NOT_AVAILABLE"); }
}
function projectUnread(value: RoomUnreadState): RoomUnreadState {
  return { roomId: value.roomId, count: value.count, firstUnreadMessageId: value.firstUnreadMessageId,
    ...(value.readContext === undefined ? {} : { readContext: value.readContext }),
    firstUnreadCursor: value.firstUnreadCursor, readToken: value.readToken };
}

export function createRoomUnreadApi(dependencies: Dependencies) {
  const execute = async (request: Request, method: "GET" | "POST", action: "unread-summary" | "unread-read", operation: (service: RoomUnreadApiService) => Promise<Response>) => {
    try {
      if (request.method !== method) {
        const response = json({ ok: false, error: { code: "FORBIDDEN", message: errors.FORBIDDEN } }, 405);
        response.headers.set("Allow", method); return response;
      }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      const identity = getMessagingActorIdentity(service.actor), expectedUser = request.headers.get(messagingExpectedUserHeader), expectedSession = request.headers.get(messagingExpectedSessionHeader);
      if ((expectedUser !== null || expectedSession !== null) && (expectedUser !== identity.userId || expectedSession !== identity.sessionId)) throw new UnreadHttpError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.repository.rateLimit(service.actor, { action });
      if (!rate.allowed) {
        if (!Number.isFinite(rate.retryAfter) || rate.retryAfter < 0) throw new UnreadHttpError(503, "UNAVAILABLE");
        throw new UnreadHttpError(429, "RATE_LIMITED", Math.max(1, Math.ceil(rate.retryAfter)));
      }
      return await operation(service);
    } catch (error) {
      const mapped = mapError(error), response = json({ ok: false, error: { code: mapped.code, message: mapped.message } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
      return response;
    }
  };
  return Object.freeze({
    list: (request: Request) => execute(request, "GET", "unread-summary", async service => {
      const query = managementSearchParameters(request, ["cursor"]), cursor = query.get("cursor");
      if (cursor !== null && !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(cursor)) throw new UnreadHttpError(400, "INVALID_INPUT");
      const result = await service.repository.list(service.actor, cursor === null ? {} : { cursor });
      return json({ ok: true, page: { items: result.items.map(row => ({ roomId: row.roomId, name: row.name, status: row.status, count: row.count })), nextCursor: result.nextCursor } });
    }),
    summary: (request: Request) => execute(request, "GET", "unread-summary", async service => {
      const query = managementSearchParameters(request, ["rooms"]), raw = query.get("rooms");
      const roomIds = raw === null || raw === "" ? [] : raw.split(",");
      if (roomIds.length > roomUnreadLimits.rooms) throw new UnreadHttpError(400, "INVALID_INPUT");
      const normalized = roomIds.map(validateRoomUuid);
      if (new Set(normalized).size !== normalized.length) throw new UnreadHttpError(400, "INVALID_INPUT");
      const result = await service.repository.summary(service.actor, { roomIds: normalized });
      // Explicit projection prevents internal result fields crossing the API.
      return json({ ok: true, summary: { total: result.total, unreadRooms: result.unreadRooms, rooms: result.rooms.map(row => ({ roomId: row.roomId, count: row.count })) } });
    }),
    get: (request: Request, id: string) => execute(request, "GET", "unread-summary", async service => {
      managementSearchParameters(request, []);
      return json({ ok: true, unread: projectUnread(await service.repository.get(service.actor, { roomId: roomId(id), context: context(request) })) });
    }),
    advance: (request: Request, id: string) => execute(request, "POST", "unread-read", async service => {
      managementSearchParameters(request, []);
      const body = validateRoomFields(await readManagementJson(request), ["ids", "markAll"]);
      if ((body.ids === undefined) === (body.markAll === undefined)
        || body.ids !== undefined && (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > roomUnreadLimits.visibleIds)
        || body.markAll !== undefined && (typeof body.markAll !== "string" || !/^[A-Za-z0-9._-]{16,4096}$/.test(body.markAll))) throw new UnreadHttpError(400, "INVALID_INPUT");
      const ids = body.ids === undefined ? undefined : (body.ids as unknown[]).map(validateRoomUuid);
      if (ids && new Set(ids).size !== ids.length) throw new UnreadHttpError(400, "INVALID_INPUT");
      return json({ ok: true, unread: projectUnread(await service.repository.advance(service.actor, { roomId: roomId(id), context: context(request),
        ...(ids === undefined ? {} : { ids }),
        ...(body.markAll === undefined ? {} : { markAll: body.markAll as string }) })) });
    }),
  });
}
