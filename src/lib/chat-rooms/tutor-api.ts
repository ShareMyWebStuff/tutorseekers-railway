import type { TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import type { createTutorRoomRepository } from "./tutor-repository";
import { parseTutorRoomSearchParams } from "./tutor-validation";
import { matchesChatTutorScope } from "./tutor-scope";
import { ChatRoomError } from "./types";
import { validateCreateRoom, validateRoomFields, validateRoomPatch, validateRoomStatus, validateRoomUuid, validateRoomVersion } from "./validation";
import {
  ManagementRequestError,
  assertManagementRequestOrigin,
  managementResponseHeaders,
  managementSearchParameters,
  readManagementJson,
} from "./management-http";
import { roomConfigurationFields, roomFormFieldErrors, requiresRoomConfigurationConfirmation, type ManagementFieldErrors } from "./management-http-validation";
import type { TutorCreateRoomInput } from "./tutor-types";

export type ChatRoomTutorApiService = Readonly<{
  actor: TrustedMessagingActor;
  repository: ReturnType<typeof createTutorRoomRepository>;
  scope: string;
}>;

type Dependencies = Readonly<{
  getService(headers: Headers): Promise<ChatRoomTutorApiService>;
  trustedOrigins(): readonly string[];
}>;

const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to manage your teaching rooms.",
  FORBIDDEN: "Your account cannot manage teaching rooms at the moment.",
  INVALID_INPUT: "Check the room details and try again.",
  NOT_AVAILABLE: "This room is unavailable.",
  CONFLICT: "This room has changed since you opened it. Review the latest settings before saving your changes.",
  CAPACITY_EXCEEDED: "Capacity cannot be lower than the number of active memberships, including you.",
  IDEMPOTENCY_CONFLICT: "This creation request was already used with different details. Review its result before starting again.",
  CONFIRMATION_REQUIRED: "Review and confirm the consequences before applying this change.",
  RATE_LIMITED: "Please wait before trying again.",
  PAYLOAD_TOO_LARGE: "This teaching room request is too large.",
  UNAVAILABLE: "Teaching room management is temporarily unavailable. Please try again.",
} as const;

type ErrorCode = keyof typeof messages;

class TutorHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly fieldErrors?: ManagementFieldErrors, readonly retryAfter?: number) {
    super(messages[code]);
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: managementResponseHeaders });
}

function invalid(): never {
  throw new TutorHttpError(400, "INVALID_INPUT");
}

function mapError(error: unknown): TutorHttpError {
  if (error instanceof TutorHttpError) return error;
  if (error instanceof ManagementRequestError) return new TutorHttpError(error.status, error.code);
  if (error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED") {
    return new TutorHttpError(401, "AUTHENTICATION_REQUIRED");
  }
  if (!(error instanceof ChatRoomError)) return new TutorHttpError(503, "UNAVAILABLE");
  if (error.code === "AUTHENTICATION_REQUIRED") return new TutorHttpError(401, "AUTHENTICATION_REQUIRED");
  // Foreign, platform and missing identifiers share the same concealed result.
  if (error.reason === "ROOM_UNAVAILABLE") return new TutorHttpError(404, "NOT_AVAILABLE");
  if (error.code === "NOT_AUTHORIZED") return new TutorHttpError(403, "FORBIDDEN");
  if (error.code === "INVALID_INPUT") return new TutorHttpError(400, "INVALID_INPUT");
  if (error.code === "CONFLICT") return new TutorHttpError(409, "CONFLICT");
  if (error.code === "CAPACITY_EXCEEDED") return new TutorHttpError(409, "CAPACITY_EXCEEDED");
  if (error.code === "IDEMPOTENCY_CONFLICT") return new TutorHttpError(409, "IDEMPOTENCY_CONFLICT");
  return error.reason ? new TutorHttpError(400, "NOT_AVAILABLE") : new TutorHttpError(503, "UNAVAILABLE");
}

function errorResponse(error: unknown): Response {
  const mapped = mapError(error);
  const response = json({ error: {
    code: mapped.code,
    message: mapped.message,
    ...(mapped.fieldErrors ? { fieldErrors: mapped.fieldErrors } : {}),
  } }, mapped.status);
  if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
  return response;
}

export function createChatRoomTutorApi(dependencies: Dependencies) {
  async function execute(request: Request, method: "GET" | "POST" | "PATCH", operation: (service: ChatRoomTutorApiService) => Promise<Response>): Promise<Response> {
    try {
      if (request.method !== method) {
        const response = json({ error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", method);
        return response;
      }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      await service.repository.assertEligibleTutor(service.actor);
      const scope = request.headers.get("X-Chat-Tutor-Scope");
      if ((method !== "GET" || scope !== null) && !matchesChatTutorScope(service.scope, scope)) {
        throw new TutorHttpError(401, "AUTHENTICATION_REQUIRED");
      }
      const rate = await service.repository.rateLimit(service.actor, {
        action: method === "GET" ? "tutor-read" : "tutor-write",
      });
      if (!rate.allowed) throw new TutorHttpError(429, "RATE_LIMITED", undefined, rate.retryAfter);
      return await operation(service);
    } catch (error) {
      return errorResponse(error);
    }
  }

  return Object.freeze({
    authority: (request: Request) => execute(request, "GET", async service => {
      const parameters = managementSearchParameters(request, ["roomId"]);
      const roomId = parameters.get("roomId");
      if (roomId === null) return json({ authorized: true, scope: service.scope });
      const room = await service.repository.getTutorRoomForManagement(service.actor, { roomId: validateRoomUuid(roomId) });
      return json({ authorized: true, scope: service.scope, roomKind: room.kind });
    }),

    list: (request: Request) => execute(request, "GET", async service => {
      const parameters = managementSearchParameters(request, ["search", "status", "visibility", "sort", "cursor", "limit"]);
      const query = parseTutorRoomSearchParams(parameters);
      const [statistics, page] = await Promise.all([
        service.repository.getTutorRoomStatistics(service.actor),
        service.repository.listOwnedTutorRooms(service.actor, query),
      ]);
      return json({ statistics, page });
    }),

    create: (request: Request) => execute(request, "POST", async service => {
      managementSearchParameters(request, []);
      const body = validateRoomFields(await readManagementJson(request), ["requestId", ...roomConfigurationFields, "status"]);
      const { requestId: rawRequestId, ...configuration } = body;
      const requestId = validateRoomUuid(rawRequestId);
      // Structural normalization permits an identical successful retry after
      // expiry. A new creation validates authoritative time in its transaction.
      let normalized;
      try {
        normalized = validateCreateRoom(configuration, "tutor", 0);
        if (normalized.audience === "supervised") invalid();
      } catch {
        throw new TutorHttpError(400, "INVALID_INPUT", roomFormFieldErrors(configuration, "tutor", true));
      }
      const input: TutorCreateRoomInput = { requestId, ...normalized };
      let result;
      try {
        result = await service.repository.createOwnedTutorRoom(service.actor, input);
      } catch (error) {
        if (error instanceof ChatRoomError && error.code === "INVALID_INPUT") {
          throw new TutorHttpError(400, "INVALID_INPUT", roomFormFieldErrors(configuration, "tutor", true));
        }
        throw error;
      }
      return json(result, result.idempotent ? 200 : 201);
    }),

    detail: (request: Request, roomId: string) => execute(request, "GET", async service => {
      managementSearchParameters(request, []);
      return json({ room: await service.repository.getTutorRoomForManagement(service.actor, { roomId: validateRoomUuid(roomId) }) });
    }),

    update: (request: Request, roomId: string) => execute(request, "PATCH", async service => {
      managementSearchParameters(request, []);
      const id = validateRoomUuid(roomId);
      const body = validateRoomFields(await readManagementJson(request), ["expectedVersion", "patch", "confirmedSignificant"]);
      const expectedVersion = validateRoomVersion(body.expectedVersion);
      if (body.confirmedSignificant !== undefined && body.confirmedSignificant !== true) invalid();
      const current = await service.repository.getTutorRoomForManagement(service.actor, { roomId: id });
      if (current.kind !== "manageable") throw new TutorHttpError(403, "FORBIDDEN");
      if (current.version !== expectedVersion) throw new ChatRoomError("CONFLICT");
      const input = validateRoomFields(body.patch, roomConfigurationFields);
      let patch;
      try {
        patch = validateRoomPatch(input, "tutor");
        if (patch.audience === "supervised") invalid();
      } catch {
        throw new TutorHttpError(400, "INVALID_INPUT", roomFormFieldErrors(input, "tutor"));
      }
      if (requiresRoomConfigurationConfirmation(current, patch) && body.confirmedSignificant !== true) {
        throw new TutorHttpError(400, "CONFIRMATION_REQUIRED");
      }
      return json({ room: await service.repository.updateOwnedTutorRoom(service.actor, { roomId: id, expectedVersion, ...patch }) });
    }),

    status: (request: Request, roomId: string) => execute(request, "POST", async service => {
      managementSearchParameters(request, []);
      const body = validateRoomFields(await readManagementJson(request), ["expectedVersion", "status", "confirmed"]);
      if (body.confirmed !== true) throw new TutorHttpError(400, "CONFIRMATION_REQUIRED");
      return json({ room: await service.repository.changeOwnedTutorRoomStatus(service.actor, {
        roomId: validateRoomUuid(roomId),
        expectedVersion: validateRoomVersion(body.expectedVersion),
        status: validateRoomStatus(body.status),
      }) });
    }),
  });
}
