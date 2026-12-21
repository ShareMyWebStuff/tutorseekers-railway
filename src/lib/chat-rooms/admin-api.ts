import { PinCapacityError } from "./pins";
import { ManagementRequestError, assertManagementRequestOrigin, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";
import type { TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import type { createChatRoomAdminRepository } from "./admin-repository";
import { parseAdminRoomSearchParams } from "./admin-validation";
import { matchesChatAdministratorScope } from "./admin-scope";
import { adminConfigurationFields, adminFormFieldErrors, requiresAdminConfigurationConfirmation, type AdminFieldErrors } from "./admin-http-validation";
import { ChatRoomError, type CreateRoomInput, type RoomStatus } from "./types";
import { validateCreateRoom, validateRoomFields, validateRoomPatch, validateRoomUuid, validateRoomVersion } from "./validation";

export type ChatRoomAdminApiService = Readonly<{
  actor: TrustedMessagingActor;
  repository: ReturnType<typeof createChatRoomAdminRepository>;
  scope: string;
}>;
type Dependencies = Readonly<{ getService(headers: Headers): Promise<ChatRoomAdminApiService>; trustedOrigins(): readonly string[] }>;
const responseHeaders = managementResponseHeaders;
const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to manage chat rooms.",
  FORBIDDEN: "This administration request is not permitted.",
  INVALID_INPUT: "Check the room details and try again.",
  NOT_AVAILABLE: "This room is unavailable.",
  CONFLICT: "This room has been updated by another administrator. Review the latest settings before saving your changes.",
  CAPACITY_EXCEEDED: "Capacity cannot be lower than the number of active memberships.",
  IDEMPOTENCY_CONFLICT: "This creation request was already used with different details. Review the existing result before starting again.",
  CONFIRMATION_REQUIRED: "Review and confirm the consequences before applying this change.",
  RATE_LIMITED: "Please wait before trying again.",
  PAYLOAD_TOO_LARGE: "This administration request is too large.",
  UNAVAILABLE: "Administration is temporarily unavailable. Please try again.",
} as const;
type ErrorCode = keyof typeof messages;
class AdminHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly fieldErrors?: AdminFieldErrors, readonly retryAfter?: number) { super(messages[code]); }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: responseHeaders });
const invalid = (): never => { throw new AdminHttpError(400, "INVALID_INPUT"); };
function errorResponse(error: unknown): Response {
  if (error instanceof PinCapacityError) return json({ error: { code: "PIN_LIMIT", maximum: error.maximum } }, 409);
  let mapped: AdminHttpError;
  if (error instanceof AdminHttpError) mapped = error;
  else if (error instanceof ManagementRequestError) mapped = new AdminHttpError(error.status, error.code);
  else if (error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED") mapped = new AdminHttpError(401, "AUTHENTICATION_REQUIRED");
  else if (error instanceof ChatRoomError) {
    mapped = error.code === "AUTHENTICATION_REQUIRED" ? new AdminHttpError(401, "AUTHENTICATION_REQUIRED")
      : error.code === "NOT_AUTHORIZED" ? new AdminHttpError(403, "FORBIDDEN")
        : error.code === "INVALID_INPUT" ? new AdminHttpError(400, "INVALID_INPUT")
          : error.code === "CONFLICT" ? new AdminHttpError(409, "CONFLICT")
            : error.code === "CAPACITY_EXCEEDED" ? new AdminHttpError(409, "CAPACITY_EXCEEDED")
              : error.code === "IDEMPOTENCY_CONFLICT" ? new AdminHttpError(409, "IDEMPOTENCY_CONFLICT")
                : error.reason === "ROOM_UNAVAILABLE" ? new AdminHttpError(404, "NOT_AVAILABLE")
                  : error.reason ? new AdminHttpError(400, "NOT_AVAILABLE") : new AdminHttpError(503, "UNAVAILABLE");
  } else mapped = new AdminHttpError(503, "UNAVAILABLE");
  const response = json({ error: { code: mapped.code, message: mapped.message, ...(mapped.fieldErrors ? { fieldErrors: mapped.fieldErrors } : {}) } }, mapped.status);
  if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
  return response;
}
const parameters = managementSearchParameters;
const readBody = readManagementJson;

export function createChatRoomAdminApi(dependencies: Dependencies) {
  async function execute(request: Request, method: "GET" | "POST" | "PATCH", operation: (service: ChatRoomAdminApiService) => Promise<Response>, lane: "admin-read" | "admin-write" = method === "GET" ? "admin-read" : "admin-write") {
    try {
      if (request.method !== method) {
        const response = json({ error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", method); return response;
      }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      await service.repository.assertAdministrator(service.actor);
      const scope = request.headers.get("X-Chat-Administration-Scope");
      if ((method !== "GET" || scope !== null) && !matchesChatAdministratorScope(service.scope, scope)) throw new AdminHttpError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.repository.rateLimit(service.actor, { action: lane });
      if (!rate.allowed) throw new AdminHttpError(429, "RATE_LIMITED", undefined, rate.retryAfter);
      return await operation(service);
    } catch (error) { return errorResponse(error); }
  }
  return Object.freeze({
    reviewPins: (request: Request, roomId: string) => execute(request, "POST", async service => {
      parameters(request, []);
      const body = validateRoomFields(await readBody(request), ["purpose"]);
      return json(await service.repository.reviewPins(service.actor, roomId, body.purpose));
    }, "admin-read"),
    applyPinSelection: (request: Request, roomId: string) => execute(request, "PATCH", async service => {
      parameters(request, []);
      const body = validateRoomFields(await readBody(request), ["selection"]);
      const changed = await service.repository.applyPinSelection(service.actor, roomId, body.selection);
      return json({ ok: true, changed });
    }),
    authority: (request: Request) => execute(request, "GET", async service => {
      parameters(request, []); return json({ authorized: true, scope: service.scope });
    }),
    list: (request: Request) => execute(request, "GET", async service => {
      const query = parseAdminRoomSearchParams(new URL(request.url).searchParams);
      const [statistics, page] = await Promise.all([service.repository.getAdminRoomStatistics(service.actor), service.repository.listRoomsForAdministration(service.actor, query)]);
      return json({ statistics, page });
    }),
    create: (request: Request) => execute(request, "POST", async service => {
      parameters(request, []);
      const body = validateRoomFields(await readBody(request), ["requestId", ...adminConfigurationFields, "status"]);
      const { requestId, ...configuration } = body;
      // Relative expiry validation belongs to the new-create transaction. A
      // current administrator may replay an old successful request after expiry.
      try { validateCreateRoom(configuration, "platform", 0); if (configuration.audience === "supervised") invalid(); }
      catch { throw new AdminHttpError(400, "INVALID_INPUT", adminFormFieldErrors(configuration, "platform", true)); }
      let saved;
      try { saved = await service.repository.createPlatformRoom(service.actor, { ...configuration, requestId } as CreateRoomInput & { requestId: string }); }
      catch (error) {
        if (error instanceof ChatRoomError && error.code === "INVALID_INPUT") throw new AdminHttpError(400, "INVALID_INPUT", adminFormFieldErrors(configuration, "platform", true));
        throw error;
      }
      return json(saved, saved.idempotent ? 200 : 201);
    }),
    detail: (request: Request, roomId: string) => execute(request, "GET", async service => {
      parameters(request, []); validateRoomUuid(roomId);
      return json({ room: await service.repository.getRoomForManagement(service.actor, { roomId }) });
    }),
    audit: (request: Request, roomId: string) => execute(request, "GET", async service => {
      const query = parameters(request, ["cursor", "limit"]); validateRoomUuid(roomId);
      const limit = query.get("limit");
      if (limit !== null && !/^[1-9][0-9]?$/.test(limit)) invalid();
      return json(await service.repository.listAudit(service.actor, { roomId, ...(query.has("cursor") ? { cursor: query.get("cursor")! } : {}), ...(limit === null ? {} : { limit: Number(limit) }) }));
    }),
    update: (request: Request, roomId: string) => execute(request, "PATCH", async service => {
      parameters(request, []); validateRoomUuid(roomId);
      const body = validateRoomFields(await readBody(request), ["expectedVersion", "patch", "confirmedSignificant"]);
      const expectedVersion = validateRoomVersion(body.expectedVersion);
      if (body.confirmedSignificant !== undefined && body.confirmedSignificant !== true) invalid();
      const current = await service.repository.getRoomForManagement(service.actor, { roomId });
      if (current.version !== expectedVersion) throw new ChatRoomError("CONFLICT");
      const input = validateRoomFields(body.patch, adminConfigurationFields);
      let patch;
      try { patch = validateRoomPatch(input, current.ownershipType); if (patch.audience === "supervised") invalid(); }
      catch { throw new AdminHttpError(400, "INVALID_INPUT", adminFormFieldErrors(input, current.ownershipType)); }
      if (requiresAdminConfigurationConfirmation(current, patch) && body.confirmedSignificant !== true) throw new AdminHttpError(400, "CONFIRMATION_REQUIRED");
      return json({ room: await service.repository.updateRoom(service.actor, { roomId, expectedVersion, ...patch }) });
    }),
    status: (request: Request, roomId: string) => execute(request, "POST", async service => {
      parameters(request, []); validateRoomUuid(roomId);
      const body = validateRoomFields(await readBody(request), ["expectedVersion", "status", "confirmed"]);
      if (body.confirmed !== true) throw new AdminHttpError(400, "CONFIRMATION_REQUIRED");
      return json({ room: await service.repository.changeRoomStatus(service.actor, { roomId, expectedVersion: validateRoomVersion(body.expectedVersion), status: body.status as RoomStatus }) });
    }),
  });
}
