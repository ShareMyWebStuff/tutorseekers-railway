import type { ManagedMemberActionResult, ManagedMemberActionReview, ManagedMemberDetail, ManagedMemberPage, ManagedMemberSummary } from "../../../shared/chat-room-member-management";
import type { TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";
import { matchesRoomManagementScope } from "./management-scope";
import type { createMemberManagementRepository } from "./member-management-repository";
import { parseManagedMemberSearchParams, validateManagedMemberActionInput, validateManagedMemberTarget } from "./member-management-validation";
import { ChatRoomError } from "./types";
import { validateRoomUuid } from "./validation";
import type { ManagedPostingMuteReview, ManagedPostingMuteResult, PostingMuteStatus } from "../../../shared/chat-room-posting-mutes";
import { validateManagedPostingMuteInput } from "./member-posting-validation";

export const memberManagementScopeHeader = "X-Chat-Member-Management-Scope";
export type MemberManagementApiService = Readonly<{
  actor: TrustedMessagingActor;
  scope: string;
  repository: Pick<ReturnType<typeof createMemberManagementRepository>, "listManagedMembers" | "getManagedMember">
    & Partial<Pick<ReturnType<typeof createMemberManagementRepository>, "reviewManagedMember" | "actManagedMember" | "reviewManagedPostingMute" | "actManagedPostingMute">>;
  rateLimit(write?: boolean): Promise<Readonly<{ allowed: boolean; retryAfter: number }>>;
}>;
const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to manage room members.",
  NOT_AVAILABLE: "Member management is unavailable or you no longer have access.",
  FORBIDDEN: "This member management request is not permitted.",
  INVALID_INPUT: "Check the member search and filters and try again.",
  RATE_LIMITED: "Please wait before trying again.",
  UNAVAILABLE: "Member management is temporarily unavailable. Please try again.",
  CONFLICT: "This membership has changed since you opened it. Please review the latest information before continuing.",
  CAPACITY_EXCEEDED: "This room is full. Membership cannot be reinstated until capacity is available.",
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
    if (error.code === "CONFLICT" || error.code === "IDEMPOTENCY_CONFLICT") return new MemberManagementHttpError(409, "CONFLICT");
    if (error.code === "CAPACITY_EXCEEDED") return new MemberManagementHttpError(409, "CAPACITY_EXCEEDED");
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
  ...(value.postingMute === undefined ? {} : { postingMute: projectPostingStatus(value.postingMute) }),
});
function projectPostingStatus(value: PostingMuteStatus): PostingMuteStatus {
  return { muted: value.muted, expiresAt: value.expiresAt, serverNow: value.serverNow };
}
function projectPage(value: ManagedMemberPage): ManagedMemberPage {
  if (!Array.isArray(value.items) || value.items.length > 100) throw new MemberManagementHttpError(503, "UNAVAILABLE");
  return {
    room: { id: value.room.id, name: value.room.name, status: value.room.status, maxMembers: value.room.maxMembers, authority: value.room.authority,
      ...(value.room.postingMutesEnabled === undefined ? {} : { postingMutesEnabled: value.room.postingMutesEnabled }) },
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

function projectReview(value: ManagedMemberActionReview): ManagedMemberActionReview {
  if (!Array.isArray(value.actions) || value.actions.length > 8 || !Array.isArray(value.reasonCodes) || value.reasonCodes.length > 9) throw new MemberManagementHttpError(503, "UNAVAILABLE");
  return { detail: projectDetail(value.detail), actions: value.actions.map(capability => ({
    action: capability.action, token: capability.token,
    ...(capability.restrictionAuthority === undefined ? {} : { restrictionAuthority: capability.restrictionAuthority }),
    ...(capability.restrictionStatus === undefined ? {} : { restrictionStatus: capability.restrictionStatus }),
    restoresMembership: capability.restoresMembership, remainingRestrictions: capability.remainingRestrictions,
  })), reasonCodes: [...value.reasonCodes] };
}
function projectResult(value: ManagedMemberActionResult): ManagedMemberActionResult {
  return { detail: value.detail === null ? null : projectDetail(value.detail),
    review: value.review === null ? null : projectReview(value.review), idempotent: value.idempotent,
    outcome: value.outcome, remainingRestrictions: value.remainingRestrictions };
}
function projectPostingReview(value: ManagedPostingMuteReview): ManagedPostingMuteReview {
  if (!Array.isArray(value.layers) || value.layers.length > 3 || !Array.isArray(value.actions) || value.actions.length > 8
    || !Array.isArray(value.reasonCodes) || value.reasonCodes.length > 9 || !Array.isArray(value.durations) || value.durations.length > 7)
    throw new MemberManagementHttpError(503, "UNAVAILABLE");
  return { detail: projectDetail(value.detail), postingMute: projectPostingStatus(value.postingMute), higherAuthorityMute: value.higherAuthorityMute,
    layers: value.layers.map(layer => ({ authority: layer.authority, imposedAt: layer.imposedAt, expiresAt: layer.expiresAt })),
    actions: value.actions.map(capability => ({ action: capability.action, token: capability.token,
      ...(capability.authority === undefined ? {} : { authority: capability.authority }),
      ...(capability.expiresAt === undefined ? {} : { expiresAt: capability.expiresAt }) })),
    reasonCodes: [...value.reasonCodes], durations: [...value.durations] };
}
function projectPostingResult(value: ManagedPostingMuteResult): ManagedPostingMuteResult {
  return { detail: projectDetail(value.detail), review: projectPostingReview(value.review), idempotent: value.idempotent, outcome: value.outcome };
}
function memberTarget(roomId: string, memberRef: string) {
  try { return validateManagedMemberTarget({ roomId: roomTarget(roomId), memberRef }); }
  catch { throw new MemberManagementHttpError(404, "NOT_AVAILABLE"); }
}
/** Every repository operation independently resolves
 * current authority; the existing session scope also fences account changes. */
export function createMemberManagementApi(dependencies: Readonly<{
  getService(headers: Headers): Promise<MemberManagementApiService>;
  trustedOrigins(): readonly string[];
}>) {
  const execute = async (request: Request, operation: (service: MemberManagementApiService) => Promise<Response>, method: "GET" | "POST" = "GET") => {
    try {
      if (request.method !== method) {
        const response = json({ ok: false, error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", method); return response;
      }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      if (!matchesRoomManagementScope(service.scope, request.headers.get(memberManagementScopeHeader))) throw new MemberManagementHttpError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.rateLimit(method === "POST");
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
    postingReview: (request: Request, roomId: string, memberRef: string) => execute(request, async service => {
      managementSearchParameters(request, []);
      const target = memberTarget(roomId, memberRef);
      if (!service.repository.reviewManagedPostingMute) throw new MemberManagementHttpError(503, "UNAVAILABLE");
      return json({ ok: true, review: projectPostingReview(await service.repository.reviewManagedPostingMute(service.actor, target)) });
    }),
    postingAct: (request: Request, roomId: string, memberRef: string) => execute(request, async service => {
      managementSearchParameters(request, []);
      const target = memberTarget(roomId, memberRef), input = validateManagedPostingMuteInput(await readManagementJson(request));
      if (!service.repository.actManagedPostingMute) throw new MemberManagementHttpError(503, "UNAVAILABLE");
      return json({ ok: true, result: projectPostingResult(await service.repository.actManagedPostingMute(service.actor, { ...target, input })) });
    }, "POST"),
    list: (request: Request, roomId: string) => execute(request, async service => {
      const query = managementSearchParameters(request, ["search", "status", "role", "sort", "limit", "cursor"]);
      const input = parseManagedMemberSearchParams(roomTarget(roomId), query);
      const page = await service.repository.listManagedMembers(service.actor, input);
      return json({ ok: true, page: projectPage(page) });
    }),
    detail: (request: Request, roomId: string, memberRef: string) => execute(request, async service => {
      managementSearchParameters(request, []);
      const target = memberTarget(roomId, memberRef);
      return json({ ok: true, detail: projectDetail(await service.repository.getManagedMember(service.actor, target)) });
    }),
    review: (request: Request, roomId: string, memberRef: string) => execute(request, async service => {
      managementSearchParameters(request, []);
      const target = memberTarget(roomId, memberRef);
      if (!service.repository.reviewManagedMember) throw new MemberManagementHttpError(503, "UNAVAILABLE");
      return json({ ok: true, review: projectReview(await service.repository.reviewManagedMember(service.actor, target)) });
    }),
    act: (request: Request, roomId: string, memberRef: string) => execute(request, async service => {
      managementSearchParameters(request, []);
      const target = memberTarget(roomId, memberRef);
      const input = validateManagedMemberActionInput(await readManagementJson(request));
      if (!service.repository.actManagedMember) throw new MemberManagementHttpError(503, "UNAVAILABLE");
      return json({ ok: true, result: projectResult(await service.repository.actManagedMember(service.actor, { ...target, input })) });
    }, "POST"),
  });
}
