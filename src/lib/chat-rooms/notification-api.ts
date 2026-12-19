import { notificationPreferenceRoomLimit, type GroupNotificationPreferences, type RoomNotificationPreference } from "../../../shared/chat-room-notification-preferences";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";
import { validateGroupNotificationUpdate, validateRoomNotificationUpdate, type createRoomNotificationPreferenceRepository } from "./notification-repository";
import { ChatRoomError } from "./types";
import { validateRoomUuid } from "./validation";

export type RoomNotificationPreferenceApiService = Readonly<{
  actor: TrustedMessagingActor; repository: ReturnType<typeof createRoomNotificationPreferenceRepository>;
}>;
type Dependencies = Readonly<{
  getService(headers: Headers): Promise<RoomNotificationPreferenceApiService>;
  trustedOrigins(): readonly string[];
}>;
const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to manage group notifications.",
  FORBIDDEN: "Group notification settings are unavailable for your account.",
  NOT_AVAILABLE: "This room is unavailable or you no longer have access.",
  INVALID_INPUT: "Check the notification settings and try again.",
  CONFLICT: "These settings or room permissions have changed. Load the current settings before trying again.",
  RATE_LIMITED: "Please wait before trying again.",
  PAYLOAD_TOO_LARGE: "This notification settings request is too large.",
  UNAVAILABLE: "Notification settings are temporarily unavailable. Your changes have not been saved. Please try again.",
} as const;
type ErrorCode = keyof typeof messages;
class NotificationHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryAfter?: number) { super(messages[code]); }
}
function mapError(error: unknown): NotificationHttpError {
  if (error instanceof NotificationHttpError) return error;
  if (error instanceof ManagementRequestError) return new NotificationHttpError(error.status, error.code);
  if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") return new NotificationHttpError(401, "AUTHENTICATION_REQUIRED");
  if (!(error instanceof ChatRoomError)) return new NotificationHttpError(503, "UNAVAILABLE");
  if (error.code === "INVALID_INPUT") return new NotificationHttpError(400, "INVALID_INPUT");
  if (error.code === "CONFLICT") return new NotificationHttpError(409, "CONFLICT");
  if (error.code === "NOT_AUTHORIZED" && ["ACCOUNT_RESTRICTED", "AGE_NOT_CONFIRMED", "MESSAGING_NOT_ENABLED", "TUTOR_NOT_VERIFIED", "PARTICIPATION_NOT_SUPPORTED"].includes(error.reason ?? "")) return new NotificationHttpError(403, "FORBIDDEN");
  return error.reason || error.code === "NOT_AUTHORIZED" ? new NotificationHttpError(404, "NOT_AVAILABLE") : new NotificationHttpError(503, "UNAVAILABLE");
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: managementResponseHeaders });
const projectGlobal = (value: GroupNotificationPreferences): GroupNotificationPreferences => ({
  enabled: value.enabled, sound: value.sound, content: value.content, revision: value.revision, serverNow: value.serverNow,
});
const projectRoom = (value: RoomNotificationPreference): RoomNotificationPreference => ({
  roomId: value.roomId, mode: value.mode, muteUntil: value.muteUntil, muted: value.muted,
  revision: value.revision, context: value.context, serverNow: value.serverNow,
});
function roomId(id: unknown): string {
  try { return validateRoomUuid(id); } catch { throw new NotificationHttpError(404, "NOT_AVAILABLE"); }
}
function context(request: Request, required: boolean): string | undefined {
  const value = request.headers.get("X-Chat-Context");
  if (value === null && !required) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{16,4096}$/.test(value)) throw new NotificationHttpError(409, "CONFLICT");
  return value;
}

export function createRoomNotificationPreferenceApi(dependencies: Dependencies) {
  const execute = async (request: Request, method: "GET" | "PATCH", operation: (service: RoomNotificationPreferenceApiService) => Promise<Response>) => {
    try {
      if (request.method !== method) {
        const response = json({ ok: false, error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", method); return response;
      }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers), identity = getMessagingActorIdentity(service.actor);
      const expectedUser = request.headers.get(messagingExpectedUserHeader), expectedSession = request.headers.get(messagingExpectedSessionHeader);
      if ((expectedUser !== null || expectedSession !== null) && (expectedUser !== identity.userId || expectedSession !== identity.sessionId)) throw new NotificationHttpError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.repository.rateLimit(service.actor, { write: method === "PATCH" });
      if (!rate.allowed) {
        if (!Number.isFinite(rate.retryAfter) || rate.retryAfter < 0) throw new NotificationHttpError(503, "UNAVAILABLE");
        throw new NotificationHttpError(429, "RATE_LIMITED", Math.max(1, Math.ceil(rate.retryAfter)));
      }
      return await operation(service);
    } catch (error) {
      const mapped = mapError(error), response = json({ ok: false, error: { code: mapped.code, message: mapped.message } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
      return response;
    }
  };
  return Object.freeze({
    getGlobal: (request: Request) => execute(request, "GET", async service => {
      managementSearchParameters(request, []);
      return json({ ok: true, preferences: projectGlobal(await service.repository.getGlobal(service.actor)) });
    }),
    updateGlobal: (request: Request) => execute(request, "PATCH", async service => {
      managementSearchParameters(request, []);
      return json({ ok: true, preferences: projectGlobal(await service.repository.updateGlobal(service.actor, validateGroupNotificationUpdate(await readManagementJson(request)))) });
    }),
    getRooms: (request: Request) => execute(request, "GET", async service => {
      const raw = managementSearchParameters(request, ["rooms"]).get("rooms");
      const roomIds = raw === null || raw === "" ? [] : raw.split(",");
      if (roomIds.length > notificationPreferenceRoomLimit) throw new NotificationHttpError(400, "INVALID_INPUT");
      const normalized = roomIds.map(validateRoomUuid);
      if (new Set(normalized).size !== normalized.length) throw new NotificationHttpError(400, "INVALID_INPUT");
      return json({ ok: true, rooms: (await service.repository.getRooms(service.actor, normalized)).map(projectRoom) });
    }),
    getRoom: (request: Request, id: string) => execute(request, "GET", async service => {
      managementSearchParameters(request, []);
      const token = context(request, false);
      return json({ ok: true, preferences: projectRoom(await service.repository.getRoom(service.actor, { roomId: roomId(id), ...(token === undefined ? {} : { context: token }) })) });
    }),
    updateRoom: (request: Request, id: string) => execute(request, "PATCH", async service => {
      managementSearchParameters(request, []);
      return json({ ok: true, preferences: projectRoom(await service.repository.updateRoom(service.actor, {
        roomId: roomId(id), context: context(request, true)!, preferences: validateRoomNotificationUpdate(await readManagementJson(request)),
      })) });
    }),
  });
}
