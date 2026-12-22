import {validEditHistory} from "../../../../shared/chat-room-edits";
import type { RoomModerationActionInput, RoomModerationAuditItem, RoomModerationCandidate, RoomModerationCaseDetail, RoomModerationCaseSummary, RoomModerationEvidence, RoomModerationInspectionInput, RoomModerationQueue, RoomModerationQueueInput, RoomModerationReporterDetails, RoomReportAcknowledgement, RoomReportInput } from "../../../../shared/chat-room-moderation";
import { roomModerationActions, roomModerationPriorities, roomModerationStatuses, roomReportCategories } from "../../../../shared/chat-room-moderation";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../../shared/messaging";
import { MessagingClientError } from "../../messaging/client/errors";
import { parseRetryAfterMs } from "../../realtime/retry";
import { isSafeguardingAlertSummary } from "../../../../shared/chat-safeguarding-alerts";

export class StaleModerationCursorClientError extends MessagingClientError {
  constructor() { super(400); }
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const counter = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
const date = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
const text = (value: unknown, length: number): value is string => typeof value === "string" && [...value].length <= length;
const nullableName = (value: unknown) => value === null || text(value, 200);
const fields = (value: Record<string, unknown>, keys: readonly string[]) => Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function summary(value: unknown): value is RoomModerationCaseSummary {
  return object(value) && fields(value, ["id", "roomId", "roomName", "messageId", "category", "priority", "status", "protected", "reportCount", "assigneeIdentityId", "assigneeName", "revision", "createdAt", "updatedAt", "resolvedAt"])
    && uuid(value.id) && uuid(value.roomId) && uuid(value.messageId) && text(value.roomName, 200) && roomReportCategories.includes(value.category as never)
    && roomModerationPriorities.includes(value.priority as never) && roomModerationStatuses.includes(value.status as never) && typeof value.protected === "boolean"
    && counter(value.reportCount) && counter(value.revision) && (value.assigneeIdentityId === null || uuid(value.assigneeIdentityId)) && nullableName(value.assigneeName)
    && date(value.createdAt) && date(value.updatedAt) && (value.resolvedAt === null || date(value.resolvedAt));
}
function audit(value: unknown): value is RoomModerationAuditItem {
  return object(value) && fields(value, ["id", "kind", "actorName", "authority", "reason", "createdAt"]) && uuid(value.id) && text(value.kind, 80)
    && nullableName(value.actorName) && ["room_member", "room_moderator", "room_owner", "platform_admin"].includes(String(value.authority)) && (value.reason === null || text(value.reason, 2000)) && date(value.createdAt);
}
export function isModerationDetail(value: unknown): value is RoomModerationCaseDetail {
  return object(value) && fields(value, ["case", "removed", "moderationRevision", "actions", "capabilities"]) && summary(value.case) && typeof value.removed === "boolean" && counter(value.moderationRevision)
    && Array.isArray(value.actions) && value.actions.length <= 100 && value.actions.every(item => audit(item) && item.reason === null) && object(value.capabilities) && fields(value.capabilities, ["inspect", "reporterDetails", "actions"])
    && typeof value.capabilities.inspect === "boolean" && typeof value.capabilities.reporterDetails === "boolean" && Array.isArray(value.capabilities.actions) && value.capabilities.actions.length <= roomModerationActions.length
    && new Set(value.capabilities.actions).size === value.capabilities.actions.length && value.capabilities.actions.every(action => roomModerationActions.includes(action as never));
}
export function isModerationQueue(value: unknown): value is RoomModerationQueue {
  return object(value) && fields(value, ["items", "nextCursor", "total", "outstanding", ...(Object.hasOwn(value, "safeguarding") ? ["safeguarding"] : [])])
    && (!Object.hasOwn(value, "safeguarding") || object(value.safeguarding) && fields(value.safeguarding, ["outstanding", "unassigned", "urgent", "underReview", "oldestCreatedAt", "asOf"])
      && [value.safeguarding.outstanding, value.safeguarding.unassigned, value.safeguarding.urgent, value.safeguarding.underReview].every(counter)
      && (value.safeguarding.oldestCreatedAt === null || date(value.safeguarding.oldestCreatedAt)) && date(value.safeguarding.asOf))
    && Array.isArray(value.items) && value.items.length <= 25 && value.items.every(summary)
    && new Set(value.items.map(item => item.id)).size === value.items.length && (value.nextCursor === null || text(value.nextCursor, 4096)) && counter(value.total) && counter(value.outstanding);
}
import {validCards} from "../../../../shared/chat-attachments";
function evidence(value: unknown): value is RoomModerationEvidence {
  return object(value) && fields(value, ["caseId", "revision", "message", "actions", "nextCursor",...("attachments" in value?["attachments"]:[]),...("versions" in value?["versions"]:[]),...("pin" in value?["pin"]:[])])
    && (!("attachments" in value)||validCards(value.attachments))
    && (!("versions" in value)||validEditHistory(value.versions,true))
    && (!("pin" in value) || object(value.pin) && fields(value.pin,["pinned","revision"]) && typeof value.pin.pinned==="boolean" && text(value.pin.revision,1600)) && uuid(value.caseId) && counter(value.revision) && (value.nextCursor === null || text(value.nextCursor, 4096)) && object(value.message) && fields(value.message, ["id", "body", "createdAt", "authorLabel", "removed"])
    && uuid(value.message.id) && (value.message.body===""||text(value.message.body, 10000)) && date(value.message.createdAt) && nullableName(value.message.authorLabel) && typeof value.message.removed === "boolean"
    && Array.isArray(value.actions) && value.actions.length <= 30 && value.actions.every(audit);
}
function reporters(value: unknown): value is RoomModerationReporterDetails {
  return object(value) && fields(value, ["caseId", "revision", "reports", "nextCursor"]) && uuid(value.caseId) && counter(value.revision) && (value.nextCursor === null || text(value.nextCursor, 4096))
    && Array.isArray(value.reports) && value.reports.length <= 50 && value.reports.every(row => object(row) && fields(row, ["id", "category", "information", "reporterIdentityId", "reporterLabel", "createdAt",...("messageRevision" in row?["messageRevision"]:[])])
      && (row.messageRevision===undefined || typeof row.messageRevision==="number" && Number.isInteger(row.messageRevision) && row.messageRevision>=1 && row.messageRevision<=20)
      && uuid(row.id) && uuid(row.reporterIdentityId) && roomReportCategories.includes(row.category as never) && text(row.information, 2000) && nullableName(row.reporterLabel) && date(row.createdAt));
}

function createModerationRequester(identity: { userId: string; sessionId: string }, fetcher: typeof fetch) {
  async function request(path: string, signal: AbortSignal, input?: object, context?: string): Promise<Record<string, unknown>> {
    if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
    const abort = new AbortController(); let rejectCancellation: (error: Error) => void = () => undefined;
    const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const cancel = () => { abort.abort(); rejectCancellation(signal.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    signal.addEventListener("abort", cancel, { once: true }); const timer = globalThis.setTimeout(cancel, 12000);
    const receive = async () => {
      const response = await fetcher(path, { method: input ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal: abort.signal,
        headers: { [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId, ...(input ? { "Content-Type": "application/json" } : {}), ...(context ? { "X-Chat-Context": context } : {}) }, ...(input ? { body: JSON.stringify(input) } : {}) });
      if (abort.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) {
        if (response.status === 400 && !input && new URL(path, "http://localhost").pathname === "/api/chat-rooms/moderation/cases") {
          const body: unknown = await response.json().catch(() => null);
          if (object(body) && body.ok === false && object(body.error) && body.error.code === "INVALID_INPUT" && body.error.retryFirstPage === true) throw new StaleModerationCursorClientError();
        } else { try { await response.body?.cancel(); } catch {} }
        throw new MessagingClientError(response.status, response.status === 429 ? parseRetryAfterMs(response.headers.get("Retry-After")) : 0);
      }
      const value: unknown = await response.json(); if (abort.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!object(value) || value.ok !== true) throw new MessagingClientError(503); return value;
    };
    try { return await Promise.race([receive(), cancellation]); }
    catch (error) { if (signal.aborted) throw new DOMException("Request cancelled", "AbortError"); if (error instanceof MessagingClientError) throw error; throw new MessagingClientError(503); }
    finally { globalThis.clearTimeout(timer); signal.removeEventListener("abort", cancel); }
  }
  return request;
}

export function createSafeguardingSummaryApi(identity: { userId: string; sessionId: string }, fetcher: typeof fetch = fetch) {
  const request = createModerationRequester(identity, fetcher);
  return async (signal: AbortSignal, roomId?: string) => {
    const result = (await request(`/api/chat-rooms/moderation/safeguarding${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`, signal)).summary;
    if (!isSafeguardingAlertSummary(result)) throw new MessagingClientError(503);
    return result;
  };
}

export function createModerationApi(identity: { userId: string; sessionId: string }, fetcher: typeof fetch = fetch) {
  const request = createModerationRequester(identity, fetcher);
  const base = "/api/chat-rooms/moderation/cases";
  const target = (id: string) => { if (!uuid(id)) throw new MessagingClientError(400); return `${base}/${id}`; };
  return Object.freeze({
    async report(roomId: string, messageId: string, context: string, input: RoomReportInput, signal: AbortSignal): Promise<RoomReportAcknowledgement> {
      if (!uuid(roomId) || !uuid(messageId)) throw new MessagingClientError(400);
      const value = (await request(`/api/chat-rooms/${roomId}/messages/${messageId}/reports`, signal, input, context)).report;
      if (!object(value) || !fields(value, ["id", "createdAt", "idempotent"]) || !uuid(value.id) || !date(value.createdAt) || typeof value.idempotent !== "boolean") throw new MessagingClientError(503);
      return value as RoomReportAcknowledgement;
    },
    async queue(query: RoomModerationQueueInput, signal: AbortSignal) { const search = new URLSearchParams(); for (const [key, value] of Object.entries(query)) if (value) search.set(key, value); const result = (await request(`${base}${search.size ? `?${search}` : ""}`, signal)).queue; if (!isModerationQueue(result) || (query.view === "safeguarding") !== (result.safeguarding !== undefined)) throw new MessagingClientError(503); return result; },
    async detail(id: string, signal: AbortSignal, roomId?: string) { const result = (await request(target(id) + (roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""), signal)).detail; if (!isModerationDetail(result) || result.case.id !== id || roomId && result.case.roomId !== roomId) throw new MessagingClientError(503); return result; },
    async setEvidencePin(id:string,revision:string,pinned:boolean,signal:AbortSignal){
      const {maximum}=await request(target(id)+"/pin",signal,{revision,pinned});
      if(maximum!==null && !(typeof maximum==="number" && Number.isInteger(maximum) && maximum>0 && maximum<=20))throw new MessagingClientError(503);
      return maximum;
    },
    async inspect(id: string, input: RoomModerationInspectionInput, signal: AbortSignal) { const result = (await request(`${target(id)}/inspect`, signal, input)).evidence; if (!evidence(result) || result.caseId !== id || result.revision !== input.revision) throw new MessagingClientError(503); return result; },
    async reporters(id: string, input: RoomModerationInspectionInput, signal: AbortSignal) { const result = (await request(`${target(id)}/reporter-details`, signal, input)).reporterDetails; if (!reporters(result) || result.caseId !== id || result.revision !== input.revision) throw new MessagingClientError(503); return result; },
    async candidates(id: string, signal: AbortSignal) { const result = (await request(`${target(id)}/candidates`, signal)).candidates; if (!Array.isArray(result) || result.length > 50 || !result.every(value => object(value) && fields(value, ["identityId", "name", "authority"]) && uuid(value.identityId) && nullableName(value.name) && ["room_moderator", "room_owner", "platform_admin"].includes(String(value.authority)))) throw new MessagingClientError(503); return result as readonly RoomModerationCandidate[]; },
    async action(id: string, input: RoomModerationActionInput, signal: AbortSignal) { const value = await request(`${target(id)}/actions`, signal, input); if (typeof value.withdrawn !== "boolean" || value.withdrawn && value.detail !== null || !value.withdrawn && (!isModerationDetail(value.detail) || value.detail.case.id !== id)) throw new MessagingClientError(503); return { detail: value.detail as RoomModerationCaseDetail | null, withdrawn: value.withdrawn }; },
  });
}
type Api=ReturnType<typeof createModerationApi>;
export type ModerationApi = Omit<Api,"setEvidencePin"> & Partial<Pick<Api,"setEvidencePin">>;
