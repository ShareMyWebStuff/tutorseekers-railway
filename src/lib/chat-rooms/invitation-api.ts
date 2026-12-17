import type { TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import type { createRoomInvitationRepository } from "./invitation-repository";
import {
  roomInvitationStatuses, roomRequestStatuses, roomWorkflowActions,
  type InvitationRecipient, type InvitationRoom, type RoomInvitationSummary,
  type RoomRequestSummary, type RoomWorkflowAction, type RoomWorkflowPage,
  type WorkflowMutationResult,
} from "./invitation-types";
import {
  assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders,
  managementSearchParameters, readManagementJson,
} from "./management-http";
import { ChatRoomError, type ChatRoomPage } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

export type RoomInvitationApiService = Readonly<{
  actor: TrustedMessagingActor;
  repository: Pick<ReturnType<typeof createRoomInvitationRepository>,
    "listMyInvitations" | "listMyRequests" | "listRoomInvitations" | "listRoomRequests" | "searchRecipients" | "mutate" | "rateLimit">;
}>;
type Dependencies = Readonly<{
  getService(headers: Headers): Promise<RoomInvitationApiService>;
  trustedOrigins(): readonly string[];
}>;
const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to manage invitations and requests.",
  FORBIDDEN: "This action is unavailable for your account.",
  INVALID_INPUT: "Check this invitation or request and try again.",
  NOT_AVAILABLE: "This room, invitation or request is unavailable.",
  CONFLICT: "This invitation or request has changed. Refresh to see its current status.",
  CAPACITY_EXCEEDED: "This room is currently full. No membership has been created.",
  RATE_LIMITED: "Please wait before trying again.",
  PAYLOAD_TOO_LARGE: "This invitation or request is too large.",
  UNAVAILABLE: "Invitations and membership requests are temporarily unavailable. Please try again.",
} as const;
type ErrorCode = keyof typeof messages;
class WorkflowHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryAfter?: number) { super(messages[code]); }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: managementResponseHeaders });
function mapError(error: unknown): WorkflowHttpError {
  if (error instanceof WorkflowHttpError) return error;
  if (error instanceof ManagementRequestError) return new WorkflowHttpError(error.status, error.code);
  if ((error instanceof MessagingError || error instanceof ChatRoomError) && error.code === "AUTHENTICATION_REQUIRED") return new WorkflowHttpError(401, "AUTHENTICATION_REQUIRED");
  if (!(error instanceof ChatRoomError)) return new WorkflowHttpError(503, "UNAVAILABLE");
  if (error.code === "INVALID_INPUT") return new WorkflowHttpError(400, "INVALID_INPUT");
  if (error.code === "CONFLICT" || error.code === "IDEMPOTENCY_CONFLICT") return new WorkflowHttpError(409, "CONFLICT");
  if (error.code === "CAPACITY_EXCEEDED") return new WorkflowHttpError(409, "CAPACITY_EXCEEDED");
  if (error.code === "NOT_AUTHORIZED" && ["ACCOUNT_RESTRICTED", "AGE_NOT_CONFIRMED", "MESSAGING_NOT_ENABLED", "TUTOR_NOT_VERIFIED"].includes(error.reason ?? "")) return new WorkflowHttpError(403, "FORBIDDEN");
  // Private room existence, recipient eligibility, other tutors' applications
  // and foreign workflow IDs must not be distinguishable through this API.
  return error.reason || error.code === "NOT_AUTHORIZED"
    ? new WorkflowHttpError(404, "NOT_AVAILABLE") : new WorkflowHttpError(503, "UNAVAILABLE");
}
function roomId(value: string): string {
  try { return validateRoomUuid(value); } catch { throw new WorkflowHttpError(404, "NOT_AVAILABLE"); }
}
function pagination(query: URLSearchParams, maximum = 20) {
  const limit = query.get("limit"), cursor = query.get("cursor");
  if (limit !== null && (!/^[1-9][0-9]?$/.test(limit) || Number(limit) > maximum)
    || cursor !== null && (!cursor || cursor.length > 4096 || /[\u0000-\u0020\u007f]/.test(cursor))) throw new WorkflowHttpError(400, "INVALID_INPUT");
  return { ...(limit === null ? {} : { limit: Number(limit) }), ...(cursor === null ? {} : { cursor }) };
}
function section(query: URLSearchParams, fallback: "requests" | "invitations") {
  const value = query.get("section") ?? fallback;
  if (value !== "requests" && value !== "invitations") throw new WorkflowHttpError(400, "INVALID_INPUT");
  return value;
}
function projectRoom(room: InvitationRoom | null): InvitationRoom | null {
  return room === null ? null : { id: room.id, name: room.name, hostName: room.hostName, description: room.description,
    subject: room.subject, educationLevel: room.educationLevel, visibility: room.visibility };
}
function projectRequest(row: RoomRequestSummary): RoomRequestSummary {
  return { id: row.id, roomId: row.roomId, status: row.status, requestedAt: row.requestedAt, decidedAt: row.decidedAt,
    room: projectRoom(row.room), applicantName: row.applicantName, accountType: row.accountType,
    cancelToken: row.cancelToken, approveToken: row.approveToken, declineToken: row.declineToken };
}
function projectInvitation(row: RoomInvitationSummary): RoomInvitationSummary {
  return { id: row.id, roomId: row.roomId, status: row.status, createdAt: row.createdAt, expiresAt: row.expiresAt,
    room: projectRoom(row.room), recipientName: row.recipientName, accountType: row.accountType,
    acceptToken: row.acceptToken, declineToken: row.declineToken, revokeToken: row.revokeToken };
}
function projectPage<T, U>(page: RoomWorkflowPage<T>, project: (row: T) => U): RoomWorkflowPage<U> {
  if (!Array.isArray(page.items) || page.items.length > 20 || !Number.isSafeInteger(page.pendingCount) || page.pendingCount < 0) throw new WorkflowHttpError(503, "UNAVAILABLE");
  return { items: page.items.map(project), nextCursor: page.nextCursor, pendingCount: page.pendingCount };
}
function projectResult(result: WorkflowMutationResult): WorkflowMutationResult {
  if (typeof result.idempotent !== "boolean" || ![...roomRequestStatuses, ...roomInvitationStatuses].includes(result.status)
    || result.membership !== undefined && result.membership !== "joined") throw new WorkflowHttpError(503, "UNAVAILABLE");
  return { status: result.status, idempotent: result.idempotent, ...(result.membership === "joined" ? { membership: "joined" as const } : {}) };
}

/** Opaque action tokens bind the live account/session, intended operation,
 * workflow version and original membership fence. Bodies contain no identity
 * or authority claims. The repository independently revalidates every action. */
export function createRoomInvitationApi(dependencies: Dependencies) {
  async function execute(request: Request, method: "GET" | "POST", action: "workflow-read" | "workflow-write" | "workflow-invite", operation: (service: RoomInvitationApiService) => Promise<Response>) {
    try {
      if (request.method !== method) {
        const response = json({ ok: false, error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", method); return response;
      }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      const rate = await service.repository.rateLimit(service.actor, { action });
      if (!rate.allowed) {
        if (!Number.isFinite(rate.retryAfter) || rate.retryAfter < 0) throw new WorkflowHttpError(503, "UNAVAILABLE");
        throw new WorkflowHttpError(429, "RATE_LIMITED", Math.max(1, Math.ceil(rate.retryAfter)));
      }
      return await operation(service);
    } catch (error) {
      const mapped = mapError(error), response = json({ ok: false, error: { code: mapped.code, message: mapped.message } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
      return response;
    }
  }
  return Object.freeze({
    own: (request: Request) => execute(request, "GET", "workflow-read", async service => {
      const query = managementSearchParameters(request, ["section", "cursor", "limit"]), input = pagination(query);
      const page = section(query, "invitations") === "requests"
        ? projectPage(await service.repository.listMyRequests(service.actor, input), projectRequest)
        : projectPage(await service.repository.listMyInvitations(service.actor, input), projectInvitation);
      return json({ ok: true, page });
    }),
    room: (request: Request, id: string) => execute(request, "GET", "workflow-read", async service => {
      const query = managementSearchParameters(request, ["section", "cursor", "limit"]), input = { roomId: roomId(id), ...pagination(query) };
      const page = section(query, "requests") === "requests"
        ? projectPage(await service.repository.listRoomRequests(service.actor, input), projectRequest)
        : projectPage(await service.repository.listRoomInvitations(service.actor, input), projectInvitation);
      return json({ ok: true, page });
    }),
    recipients: (request: Request, id: string) => execute(request, "GET", "workflow-read", async service => {
      const query = managementSearchParameters(request, ["search", "cursor", "limit"]), search = query.get("search");
      if (search === null || [...search.trim()].length < 2 || [...search].length > 100 || /[\u0000-\u001f\u007f]/.test(search)) throw new WorkflowHttpError(400, "INVALID_INPUT");
      const page = await service.repository.searchRecipients(service.actor, { roomId: roomId(id), search, ...pagination(query, 10) });
      if (!Array.isArray(page.items) || page.items.length > 10) throw new WorkflowHttpError(503, "UNAVAILABLE");
      const projected: ChatRoomPage<InvitationRecipient> = { items: page.items.map(row => ({ displayName: row.displayName, accountType: row.accountType, inviteToken: row.inviteToken })), nextCursor: page.nextCursor };
      return json({ ok: true, page: projected });
    }),
    mutate: (request: Request, id: string, action: string) => execute(request, "POST", action === "invite" ? "workflow-invite" : "workflow-write", async service => {
      managementSearchParameters(request, []);
      if (!(roomWorkflowActions as readonly string[]).includes(action)) throw new WorkflowHttpError(404, "NOT_AVAILABLE");
      const body = validateRoomFields(await readManagementJson(request), ["token"]);
      if (typeof body.token !== "string" || !/^[A-Za-z0-9._-]{16,4096}$/.test(body.token)) throw new WorkflowHttpError(400, "INVALID_INPUT");
      const result = await service.repository.mutate(service.actor, { roomId: roomId(id), action: action as RoomWorkflowAction, token: body.token });
      return json({ ok: true, result: projectResult(result) });
    }),
  });
}
