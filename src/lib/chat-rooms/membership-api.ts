import type { TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import type { createRoomMembershipRepository } from "./membership-repository";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";
import { assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";

export type RoomMembershipApiService = Readonly<{
  actor: TrustedMessagingActor;
  repository: Pick<ReturnType<typeof createRoomMembershipRepository>, "join" | "leave" | "rateLimit">;
}>;
type Dependencies = Readonly<{
  getService(headers: Headers): Promise<RoomMembershipApiService>;
  trustedOrigins(): readonly string[];
}>;

const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to change your room membership.",
  FORBIDDEN: "This membership action is unavailable for your account.",
  INVALID_INPUT: "This membership request is invalid. Refresh the room and try again.",
  NOT_AVAILABLE: "This room is unavailable or you no longer have access.",
  CONFLICT: "Your membership has changed. Refresh the room to see the latest information.",
  CAPACITY_EXCEEDED: "This room has just become full.",
  RATE_LIMITED: "Please wait before trying this membership action again.",
  PAYLOAD_TOO_LARGE: "This membership request is too large.",
  UNAVAILABLE: "Room membership is temporarily unavailable. Please try again.",
} as const;
type ErrorCode = keyof typeof messages;

class MembershipHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryAfter?: number) { super(messages[code]); }
}
function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: managementResponseHeaders });
}
function mapError(error: unknown): MembershipHttpError {
  if (error instanceof MembershipHttpError) return error;
  if (error instanceof ManagementRequestError) return new MembershipHttpError(error.status, error.code);
  if (error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED") return new MembershipHttpError(401, "AUTHENTICATION_REQUIRED");
  if (!(error instanceof ChatRoomError)) return new MembershipHttpError(503, "UNAVAILABLE");
  if (error.code === "AUTHENTICATION_REQUIRED") return new MembershipHttpError(401, "AUTHENTICATION_REQUIRED");
  if (error.code === "INVALID_INPUT") return new MembershipHttpError(400, "INVALID_INPUT");
  if (error.code === "CONFLICT" || error.code === "IDEMPOTENCY_CONFLICT") return new MembershipHttpError(409, "CONFLICT");
  if (error.code === "CAPACITY_EXCEEDED") return new MembershipHttpError(409, "CAPACITY_EXCEEDED");
  if (error.code === "NOT_AUTHORIZED" && (!error.reason || ["ACCOUNT_RESTRICTED", "AGE_NOT_CONFIRMED", "MESSAGING_NOT_ENABLED", "TUTOR_NOT_VERIFIED", "OWNER_MEMBERSHIP_REQUIRED"].includes(error.reason))) {
    return new MembershipHttpError(403, "FORBIDDEN");
  }
  // Room-dependent denials are deliberately indistinguishable: knowing a UUID
  // must not reveal private configuration, restrictions or owner eligibility.
  return error.reason ? new MembershipHttpError(404, "NOT_AVAILABLE") : new MembershipHttpError(503, "UNAVAILABLE");
}

/** JSON + exact Origin + an unpredictable, session/action/state-bound token
 * protects mutations against CSRF. The repository rechecks live authority and
 * the original membership fence transactionally; no client identity is used. */
export function createRoomMembershipApi(dependencies: Dependencies) {
  async function execute(request: Request, roomId: string, action: "join" | "leave"): Promise<Response> {
    try {
      if (request.method !== "POST") {
        const response = json({ ok: false, error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", "POST");
        return response;
      }
      assertManagementRequestOrigin(request, "POST", dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      const rate = await service.repository.rateLimit(service.actor);
      if (!rate.allowed) {
        if (!Number.isFinite(rate.retryAfter) || rate.retryAfter < 0) throw new MembershipHttpError(503, "UNAVAILABLE");
        throw new MembershipHttpError(429, "RATE_LIMITED", Math.max(1, Math.ceil(rate.retryAfter)));
      }
      managementSearchParameters(request, []);
      const body = validateRoomFields(await readManagementJson(request), ["token"]);
      if (typeof body.token !== "string" || !/^[A-Za-z0-9._-]{16,4096}$/.test(body.token)) throw new MembershipHttpError(400, "INVALID_INPUT");
      let id: string;
      try { id = validateRoomUuid(roomId); }
      catch { throw new MembershipHttpError(404, "NOT_AVAILABLE"); }
      const result = await service.repository[action](service.actor, { roomId: id, token: body.token });
      if (result.membership !== (action === "join" ? "joined" : "left") || typeof result.idempotent !== "boolean") throw new MembershipHttpError(503, "UNAVAILABLE");
      // Explicit response projection also fences accidental future repository
      // additions: identities, generations, read state and room metadata stay out.
      return json({ ok: true, result: {
        membership: result.membership, idempotent: result.idempotent,
        ...(typeof result.activeMembers === "number" && Number.isSafeInteger(result.activeMembers) && result.activeMembers >= 0 ? { activeMembers: result.activeMembers } : {}),
      } });
    } catch (error) {
      const mapped = mapError(error);
      const response = json({ ok: false, error: { code: mapped.code, message: mapped.message } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
      return response;
    }
  }
  return Object.freeze({
    join: (request: Request, roomId: string) => execute(request, roomId, "join"),
    leave: (request: Request, roomId: string) => execute(request, roomId, "leave"),
  });
}
