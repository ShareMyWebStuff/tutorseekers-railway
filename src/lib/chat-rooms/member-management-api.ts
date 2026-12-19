import type { ManagedMemberDetail, ManagedMemberPage, ManagedMemberSummary } from "../../../shared/chat-room-member-management";
import type { TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders, managementSearchParameters } from "./management-http";
import { matchesRoomManagementScope } from "./management-scope";
import type { createMemberManagementRepository } from "./member-management-repository";
import { parseManagedMemberSearchParams, validateManagedMemberTarget } from "./member-management-validation";
import { ChatRoomError } from "./types";
import { validateRoomUuid } from "./validation";

export const memberManagementScopeHeader = "X-Chat-Member-Management-Scope";
export type MemberManagementApiService = Readonly<{
  actor: TrustedMessagingActor;
  scope: string;
  repository: Pick<ReturnType<typeof createMemberManagementRepository>, "listManagedMembers" | "getManagedMember">;
  rateLimit(): Promise<Readonly<{ allowed: boolean; retryAfter: number }>>;
}>;
const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to manage room members.",
  NOT_AVAILABLE: "Member management is unavailable or you no longer have access.",
  FORBIDDEN: "This member management request is not permitted.",
  INVALID_INPUT: "Check the member search and filters and try again.",
  RATE_LIMITED: "Please wait before trying again.",
  UNAVAILABLE: "Member management is temporarily unavailable. Please try again.",
} as const;
type ErrorCode = keyof typeof messages;
class MemberManagementHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryAfter?: number) { super(messages[code]); }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: managementResponseHeaders });
function mapError(error: unknown): MemberManagementHttpError {
  if (error instanceof MemberManagementHttpError) return error;
  if (error instanceof ManagementRequestError) return new MemberManagementHttpError(error.status, error.code === "FORBIDDEN" ? "FORBIDDEN" : "INVALID_INPUT");
  if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") return new MemberManagementHttpError(401, "AUTHENTICATION_REQUIRED");
  if (error instanceof ChatRoomError) {
    if (error.code === "INVALID_INPUT") return new MemberManagementHttpError(400, "INVALID_INPUT");
    if (error.code === "NOT_AUTHORIZED" || error.reason !== undefined) return new MemberManagementHttpError(404, "NOT_AVAILABLE");
  }
  return new MemberManagementHttpError(503, "UNAVAILABLE");
}
function roomTarget(value: string) {
  try { return validateRoomUuid(value); }
  catch { throw new MemberManagementHttpError(404, "NOT_AVAILABLE"); }
}
const projectMember = (value: ManagedMemberSummary): ManagedMemberSummary => ({
  memberRef: value.memberRef, displayName: value.displayName, roomRole: value.roomRole,
  membershipStatus: value.membershipStatus, joinedAt: value.joinedAt,
});
function projectPage(value: ManagedMemberPage): ManagedMemberPage {
  if (!Array.isArray(value.items) || value.items.length > 100) throw new MemberManagementHttpError(503, "UNAVAILABLE");
  return {
    room: { id: value.room.id, name: value.room.name, status: value.room.status, maxMembers: value.room.maxMembers, authority: value.room.authority },
    summary: { total: value.summary.total, active: value.summary.active, left: value.summary.left,
      restricted: value.summary.restricted, removed: value.summary.removed, banned: value.summary.banned },
    items: value.items.map(projectMember), nextCursor: value.nextCursor,
  };
}
function projectDetail(value: ManagedMemberDetail): ManagedMemberDetail {
  if (!Array.isArray(value.restrictions) || value.restrictions.length > 3) throw new MemberManagementHttpError(503, "UNAVAILABLE");
  return { ...projectMember(value), leftAt: value.leftAt, effectiveRestrictionStatus: value.effectiveRestrictionStatus,
    higherAuthorityRestriction: value.higherAuthorityRestriction,
    restrictions: value.restrictions.map(layer => ({ authority: layer.authority, restrictionStatus: layer.restrictionStatus, imposedAt: layer.imposedAt })) };
}

/** Read-only transport. Every repository operation independently resolves
 * current authority; the existing session scope also fences account changes. */
export function createMemberManagementApi(dependencies: Readonly<{
  getService(headers: Headers): Promise<MemberManagementApiService>;
  trustedOrigins(): readonly string[];
}>) {
  const execute = async (request: Request, operation: (service: MemberManagementApiService) => Promise<Response>) => {
    try {
      if (request.method !== "GET") {
        const response = json({ ok: false, error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", "GET"); return response;
      }
      assertManagementRequestOrigin(request, "GET", dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      if (!matchesRoomManagementScope(service.scope, request.headers.get(memberManagementScopeHeader))) throw new MemberManagementHttpError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.rateLimit();
      if (!rate.allowed) {
        if (!Number.isFinite(rate.retryAfter) || rate.retryAfter < 0) throw new MemberManagementHttpError(503, "UNAVAILABLE");
        throw new MemberManagementHttpError(429, "RATE_LIMITED", Math.max(1, Math.ceil(rate.retryAfter)));
      }
      return await operation(service);
    } catch (error) {
      const mapped = mapError(error), response = json({ ok: false, error: { code: mapped.code, message: mapped.message } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
      return response;
    }
  };
  return Object.freeze({
    list: (request: Request, roomId: string) => execute(request, async service => {
      const query = managementSearchParameters(request, ["search", "status", "role", "sort", "limit", "cursor"]);
      const input = parseManagedMemberSearchParams(roomTarget(roomId), query);
      const page = await service.repository.listManagedMembers(service.actor, input);
      return json({ ok: true, page: projectPage(page) });
    }),
    detail: (request: Request, roomId: string, memberRef: string) => execute(request, async service => {
      managementSearchParameters(request, []);
      let target: Readonly<{ roomId: string; memberRef: string }>;
      try { target = validateManagedMemberTarget({ roomId: roomTarget(roomId), memberRef }); }
      catch { throw new MemberManagementHttpError(404, "NOT_AVAILABLE"); }
      return json({ ok: true, detail: projectDetail(await service.repository.getManagedMember(service.actor, target)) });
    }),
  });
}
