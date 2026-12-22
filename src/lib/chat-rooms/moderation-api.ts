import type { RoomModerationCaseDetail, RoomModerationCaseSummary } from "../../../shared/chat-room-moderation";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";
import { ModerationRateLimitError, type createRoomModerationRepository } from "./moderation-repository";
import { validateModerationAction, validateModerationInspection, validateModerationQueue, validateRoomReport } from "./moderation-validation";
import { ChatRoomError } from "./types";
import { StaleModerationCursorError } from "./moderation-pagination";
import { isSafeguardingAlertSummary } from "../../../shared/chat-safeguarding-alerts";
import { validateRoomFields,validateRoomUuid } from "./validation";

export type RoomModerationApiService = Readonly<{ actor: TrustedMessagingActor; repository: ReturnType<typeof createRoomModerationRepository> }>;
const messages = {
  AUTHENTICATION_REQUIRED: "Please sign in again to use message reporting and moderation.",
  FORBIDDEN: "Message moderation is unavailable for your current account.",
  NOT_AVAILABLE: "This moderation target is unavailable or you no longer have access.",
  INVALID_INPUT: "Check the moderation request and try again.",
  CONFLICT: "This report, case or room permission has changed. Review the current state before trying again.",
  RATE_LIMITED: "Please wait before trying again. For an urgent safeguarding situation, seek immediate assistance through the appropriate emergency channels.",
  PAYLOAD_TOO_LARGE: "This moderation request is too large.",
  UNAVAILABLE: "Message reporting and moderation are temporarily unavailable. Please try again.",
} as const;
type Code = keyof typeof messages;
class ModerationHttpError extends Error { constructor(readonly status: number, readonly code: Code, readonly retryAfter?: number) { super(messages[code]); } }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: managementResponseHeaders });
function mapError(error: unknown): ModerationHttpError {
  if (error instanceof ModerationHttpError) return error;
  if (error instanceof ModerationRateLimitError) return new ModerationHttpError(429, "RATE_LIMITED", error.retryAfter);
  if (error instanceof ManagementRequestError) return new ModerationHttpError(error.status, error.code);
  if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") return new ModerationHttpError(401, "AUTHENTICATION_REQUIRED");
  if (!(error instanceof ChatRoomError)) return new ModerationHttpError(503, "UNAVAILABLE");
  if (error.code === "INVALID_INPUT") return new ModerationHttpError(400, "INVALID_INPUT");
  if (error.code === "CONFLICT") return new ModerationHttpError(409, "CONFLICT");
  if (error.code === "NOT_AUTHORIZED") return new ModerationHttpError(403, "FORBIDDEN");
  return error.reason ? new ModerationHttpError(404, "NOT_AVAILABLE") : new ModerationHttpError(503, "UNAVAILABLE");
}
const target = (value: string) => { try { return validateRoomUuid(value); } catch { throw new ModerationHttpError(404, "NOT_AVAILABLE"); } };
const projectCase = (row: RoomModerationCaseSummary): RoomModerationCaseSummary => ({ id: row.id, roomId: row.roomId, roomName: row.roomName, messageId: row.messageId,
  category: row.category, priority: row.priority, status: row.status, protected: row.protected, reportCount: row.reportCount,
  assigneeIdentityId: row.assigneeIdentityId, assigneeName: row.assigneeName, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt, resolvedAt: row.resolvedAt });
const projectDetail = (value: RoomModerationCaseDetail): RoomModerationCaseDetail => ({ case: projectCase(value.case), removed: value.removed, moderationRevision: value.moderationRevision,
  actions: value.actions.map(action => ({ id: action.id, kind: action.kind, actorName: action.kind === "report_submitted" ? null : action.actorName,
    authority: action.kind === "report_submitted" ? "room_member" : action.authority, reason: null, createdAt: action.createdAt })),
  capabilities: { inspect: value.capabilities.inspect, reporterDetails: value.capabilities.reporterDetails, actions: value.capabilities.actions } });

export function createRoomModerationApi(dependencies: Readonly<{ getService(headers: Headers): Promise<RoomModerationApiService>; trustedOrigins(): readonly string[] }>) {
  const execute = async (request: Request, method: "GET" | "POST", operation: (service: RoomModerationApiService) => Promise<Response>) => {
    try {
      if (request.method !== method) { const response = json({ ok: false, error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405); response.headers.set("Allow", method); return response; }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers), identity = getMessagingActorIdentity(service.actor);
      const user = request.headers.get(messagingExpectedUserHeader), session = request.headers.get(messagingExpectedSessionHeader);
      if ((user !== null || session !== null) && (user !== identity.userId || session !== identity.sessionId)) throw new ModerationHttpError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.repository.rateLimit(service.actor, method === "POST");
      if (!rate.allowed) { if (!Number.isFinite(rate.retryAfter) || rate.retryAfter < 0) throw new ModerationHttpError(503, "UNAVAILABLE"); throw new ModerationHttpError(429, "RATE_LIMITED", Math.max(1, Math.ceil(rate.retryAfter))); }
      return await operation(service);
    } catch (error) {
      const mapped = mapError(error), response = json({ ok: false, error: { code: mapped.code, message: mapped.message,
        ...(error instanceof StaleModerationCursorError ? { retryFirstPage: true } : {}) } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter)); return response;
    }
  };
  return Object.freeze({
    safeguardingSummary: (request: Request) => execute(request, "GET", async service => {
      const roomId = managementSearchParameters(request, ["roomId"]).get("roomId");
      const summary = await service.repository.safeguardingSummary(service.actor, roomId === null ? undefined : target(roomId));
      if (!isSafeguardingAlertSummary(summary)) throw new ModerationHttpError(503, "UNAVAILABLE");
      return json({ ok: true, summary });
    }),
    report: (request: Request, roomId: string, messageId: string) => execute(request, "POST", async service => {
      managementSearchParameters(request, []);
      const context = request.headers.get("X-Chat-Context");
      if (typeof context !== "string" || !/^[A-Za-z0-9._-]{16,4096}$/.test(context)) throw new ModerationHttpError(409, "CONFLICT");
      const receipt = await service.repository.report(service.actor, { roomId: target(roomId), messageId: target(messageId), context, report: validateRoomReport(await readManagementJson(request)) });
      return json({ ok: true, report: { id: receipt.id, createdAt: receipt.createdAt, idempotent: receipt.idempotent } });
    }),
    queue: (request: Request) => execute(request, "GET", async service => {
      const query = managementSearchParameters(request, ["view", "roomId", "status", "assignment", "category", "priority", "sort", "cursor", "reminder"]);
      const input = validateModerationQueue(Object.fromEntries(query)), result = await service.repository.queue(service.actor, input);
      const dashboard = result.safeguarding;
      return json({ ok: true, queue: { items: result.items.map(projectCase), total: result.total, outstanding: result.outstanding, nextCursor: result.nextCursor,
        ...(input.view === "safeguarding" && dashboard ? { safeguarding: { outstanding: dashboard.outstanding, unassigned: dashboard.unassigned, urgent: dashboard.urgent,
          underReview: dashboard.underReview, oldestCreatedAt: dashboard.oldestCreatedAt, asOf: dashboard.asOf } } : {}) } });
    }),
    getCase: (request: Request, caseId: string) => execute(request, "GET", async service => {
      const roomId = managementSearchParameters(request, ["roomId"]).get("roomId");
      return json({ ok: true, detail: projectDetail(await service.repository.getCase(service.actor, { caseId: target(caseId), ...(roomId === null ? {} : { roomId: target(roomId) }) })) });
    }),
    inspect: (request: Request, caseId: string) => execute(request, "POST", async service => {
      managementSearchParameters(request, []);
      const value = await service.repository.inspect(service.actor, { caseId: target(caseId), ...validateModerationInspection(await readManagementJson(request)) });
      return json({ ok: true, evidence: { ...(value.attachments?{attachments:value.attachments}:{}),...(value.versions?{versions:value.versions.map(({revision,body,acceptedAt,reported})=>({revision,body,acceptedAt,reported}))}:{}),...(value.pin?{pin:{pinned:value.pin.pinned,revision:value.pin.revision}}:{}),caseId: value.caseId, revision: value.revision, message: { id: value.message.id, body: value.message.body, createdAt: value.message.createdAt, authorLabel: value.message.authorLabel, removed: value.message.removed },
        actions: value.actions.map(action => ({ id: action.id, kind: action.kind, actorName: action.kind === "report_submitted" ? null : action.actorName, authority: action.kind === "report_submitted" ? "room_member" : action.authority, reason: action.reason, createdAt: action.createdAt })), nextCursor: value.nextCursor } });
    }),
    setEvidencePin:(request:Request,caseId:string)=>execute(request,"POST",async service=>{
      managementSearchParameters(request,[]);
      const input=validateRoomFields(await readManagementJson(request),["revision","pinned"]);
      if(typeof input.revision!=="string" || typeof input.pinned!=="boolean")throw new ModerationHttpError(400,"INVALID_INPUT");
      const {maximum}=await service.repository.setEvidencePin(service.actor,{caseId:target(caseId),revision:input.revision,pinned:input.pinned});
      return json({ok:true,maximum});
    }),
    reporterDetails: (request: Request, caseId: string) => execute(request, "POST", async service => {
      managementSearchParameters(request, []);
      const value = await service.repository.reporterDetails(service.actor, { caseId: target(caseId), ...validateModerationInspection(await readManagementJson(request)) });
      return json({ ok: true, reporterDetails: { caseId: value.caseId, revision: value.revision, reports: value.reports.map(report => ({ ...(report.messageRevision?{messageRevision:report.messageRevision}:{}),id: report.id, category: report.category, information: report.information, reporterIdentityId: report.reporterIdentityId, reporterLabel: report.reporterLabel, createdAt: report.createdAt })), nextCursor: value.nextCursor } });
    }),
    candidates: (request: Request, caseId: string) => execute(request, "GET", async service => {
      managementSearchParameters(request, []);
      return json({ ok: true, candidates: (await service.repository.candidates(service.actor, { caseId: target(caseId) })).map(candidate => ({ identityId: candidate.identityId, name: candidate.name, authority: candidate.authority })) });
    }),
    act: (request: Request, caseId: string) => execute(request, "POST", async service => {
      managementSearchParameters(request, []);
      const value = await service.repository.act(service.actor, { caseId: target(caseId), input: validateModerationAction(await readManagementJson(request)) });
      return json({ ok: true, detail: value.detail === null ? null : projectDetail(value.detail), withdrawn: value.withdrawn });
    }),
  });
}
