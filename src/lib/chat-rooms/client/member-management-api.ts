import { managedMemberReasonCodes, type ManagedMemberActionInput, type ManagedMemberActionResult, type ManagedMemberActionReview, type ManagedMemberDetail, type ManagedMemberPage, type ManagedMemberQuery, type ManagedMemberSummary } from "../../../../shared/chat-room-member-management";
import { MessagingClientError } from "../../messaging/client/errors";
import { parseRetryAfterMs } from "../../realtime/retry";
import { postingMuteDurations, type ManagedPostingMuteInput, type ManagedPostingMuteResult, type ManagedPostingMuteReview } from "../../../../shared/chat-room-posting-mutes";
import { isPostingMuteStatus } from "./posting-mutes";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value: Record<string, unknown>, keys: readonly string[]) => Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value: unknown, max: number): value is string => typeof value === "string" && [...value].length <= max;
const date = (value: unknown): value is string => text(value, 40) && Number.isFinite(Date.parse(value));
const statuses = ["active", "left", "restricted", "removed", "banned"];
const authorities = ["room_moderator", "room_owner", "platform_admin"];
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const reference = (value: unknown): value is string => text(value, 4096) && value.length > 0;
export class MemberManagementClientError extends MessagingClientError {
  constructor(status: number, readonly code: "CONFLICT" | "CAPACITY_EXCEEDED") { super(status); }
}
function member(value: unknown): value is ManagedMemberSummary {
  return object(value) && reference(value.memberRef) && text(value.displayName, 200) && ["owner", "moderator", "member"].includes(String(value.roomRole))
    && statuses.includes(String(value.membershipStatus)) && date(value.joinedAt) && (value.postingMute === undefined || isPostingMuteStatus(value.postingMute));
}
export function isManagedMemberPage(value: unknown): value is ManagedMemberPage {
  return object(value) && fields(value, ["room", "summary", "items", "nextCursor"]) && object(value.room)
    && fields(value.room, ["id", "name", "status", "maxMembers", "authority", ...(value.room.postingMutesEnabled === undefined ? [] : ["postingMutesEnabled"])])
    && (value.room.postingMutesEnabled === undefined || value.room.postingMutesEnabled === true) && text(value.room.id, 36) && text(value.room.name, 200)
    && ["draft", "active", "locked", "archived", "suspended"].includes(String(value.room.status)) && integer(value.room.maxMembers) && authorities.includes(String(value.room.authority))
    && object(value.summary) && fields(value.summary, ["total", "active", "left", "restricted", "removed", "banned"]) && Object.values(value.summary).every(integer)
    && Array.isArray(value.items) && value.items.length <= 100 && value.items.every(row => member(row) && fields(row as unknown as Record<string, unknown>, ["memberRef", "displayName", "roomRole", "membershipStatus", "joinedAt", ...(row.postingMute === undefined ? [] : ["postingMute"])]))
    && new Set(value.items.map(row => row.memberRef)).size === value.items.length && (value.nextCursor === null || reference(value.nextCursor));
}
export function isManagedMemberDetail(value: unknown): value is ManagedMemberDetail {
  return object(value) && fields(value, ["memberRef", "displayName", "roomRole", "membershipStatus", "joinedAt", "leftAt", "effectiveRestrictionStatus", "higherAuthorityRestriction", "restrictions", ...(value.postingMute === undefined ? [] : ["postingMute"])])
    && (value.leftAt === null || date(value.leftAt)) && (value.effectiveRestrictionStatus === null || ["restricted", "removed", "banned"].includes(String(value.effectiveRestrictionStatus)))
    && typeof value.higherAuthorityRestriction === "boolean" && Array.isArray(value.restrictions) && value.restrictions.length <= 3
    && value.restrictions.every(row => object(row) && fields(row, ["authority", "restrictionStatus", "imposedAt"]) && authorities.includes(String(row.authority))
      && ["restricted", "removed", "banned"].includes(String(row.restrictionStatus)) && date(row.imposedAt)) && member(value);
}

export function isManagedMemberActionReview(value: unknown): value is ManagedMemberActionReview {
  if (!object(value) || !fields(value, ["detail", "actions", "reasonCodes"]) || !isManagedMemberDetail(value.detail)
    || !Array.isArray(value.actions) || value.actions.length > 7 || !Array.isArray(value.reasonCodes) || value.reasonCodes.length > managedMemberReasonCodes.length
    || !value.reasonCodes.every(code => managedMemberReasonCodes.includes(code)) || new Set(value.reasonCodes).size !== value.reasonCodes.length) return false;
  return value.actions.every(action => object(action)
    && fields(action, ["action", "token", "restoresMembership", "remainingRestrictions", ...(action.restrictionAuthority === undefined ? [] : ["restrictionAuthority"]), ...(action.restrictionStatus === undefined ? [] : ["restrictionStatus"])])
    && ["remove", "restrict", "ban", "clear", "reinstate"].includes(String(action.action)) && reference(action.token)
    && typeof action.restoresMembership === "boolean" && typeof action.remainingRestrictions === "boolean"
    && (action.restrictionAuthority === undefined || authorities.includes(String(action.restrictionAuthority)))
    && (action.restrictionStatus === undefined || ["restricted", "removed", "banned"].includes(String(action.restrictionStatus))))
    && new Set(value.actions.map(action => action.token)).size === value.actions.length;
}
export function isManagedMemberActionResult(value: unknown): value is ManagedMemberActionResult {
  return object(value) && fields(value, ["detail", "review", "idempotent", "outcome", "remainingRestrictions"])
    && (value.detail === null || isManagedMemberDetail(value.detail)) && (value.review === null || isManagedMemberActionReview(value.review))
    && typeof value.idempotent === "boolean" && typeof value.remainingRestrictions === "boolean"
    && ["removed", "restricted", "banned", "cleared", "reinstated"].includes(String(value.outcome))
    && (value.review === null || value.detail !== null && value.review.detail.memberRef === value.detail.memberRef);
}

export function isManagedPostingMuteReview(value: unknown): value is ManagedPostingMuteReview {
  if (!object(value) || !fields(value, ["detail", "postingMute", "layers", "higherAuthorityMute", "actions", "reasonCodes", "durations"])
    || !isManagedMemberDetail(value.detail) || !isPostingMuteStatus(value.postingMute) || typeof value.higherAuthorityMute !== "boolean"
    || !Array.isArray(value.layers) || value.layers.length > 3 || !value.layers.every(layer => object(layer)
      && fields(layer, ["authority", "imposedAt", "expiresAt"]) && authorities.includes(String(layer.authority)) && date(layer.imposedAt)
      && (layer.expiresAt === null || date(layer.expiresAt))) || new Set(value.layers.map(layer => layer.authority)).size !== value.layers.length
    || !Array.isArray(value.actions) || value.actions.length > 7
    || !Array.isArray(value.reasonCodes) || value.reasonCodes.length > managedMemberReasonCodes.length
    || !value.reasonCodes.every(code => managedMemberReasonCodes.includes(code)) || new Set(value.reasonCodes).size !== value.reasonCodes.length
    || !Array.isArray(value.durations) || value.durations.length > postingMuteDurations.length || !value.durations.every(duration => postingMuteDurations.includes(duration))
    || new Set(value.durations).size !== value.durations.length) return false;
  return value.actions.every(action => object(action) && fields(action, ["action", "token", ...(action.authority === undefined ? [] : ["authority"]), ...(action.expiresAt === undefined ? [] : ["expiresAt"])])
    && ["mute", "extend", "revoke"].includes(String(action.action)) && reference(action.token)
    && (action.authority === undefined || authorities.includes(String(action.authority))) && (action.expiresAt === undefined || action.expiresAt === null || date(action.expiresAt)))
    && new Set(value.actions.map(action => action.token)).size === value.actions.length;
}
export function isManagedPostingMuteResult(value: unknown): value is ManagedPostingMuteResult {
  return object(value) && fields(value, ["review", "detail", "idempotent", "outcome"]) && isManagedPostingMuteReview(value.review)
    && isManagedMemberDetail(value.detail) && value.review.detail.memberRef === value.detail.memberRef && typeof value.idempotent === "boolean"
    && ["muted", "extended", "revoked"].includes(String(value.outcome));
}

export function createMemberManagementApi(options: { roomId: string; scope: string }, fetcher: typeof fetch = fetch) {
  const base = `/api/chat-rooms/${encodeURIComponent(options.roomId)}/members/manage`;
  async function request(path: string, signal: AbortSignal, body?: ManagedMemberActionInput | ManagedPostingMuteInput) {
    if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
    const abort = new AbortController(); let rejectCancelled: (error: Error) => void = () => undefined;
    const cancellation = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
    const cancel = () => { abort.abort(); rejectCancelled(signal.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    signal.addEventListener("abort", cancel, { once: true }); const deadline = globalThis.setTimeout(cancel, 12000);
    const receive = async () => {
      const response = await fetcher(path, { method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal: abort.signal,
        headers: { "X-Chat-Member-Management-Scope": options.scope, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (abort.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) {
        if (response.status === 409) {
          const failure: unknown = await response.json().catch(() => null);
          const code = object(failure) && object(failure.error) && failure.error.code === "CAPACITY_EXCEEDED" ? "CAPACITY_EXCEEDED" : "CONFLICT";
          throw new MemberManagementClientError(409, code);
        }
        try { await response.body?.cancel(); } catch {}
        throw new MessagingClientError(response.status, response.status === 429 ? parseRetryAfterMs(response.headers.get("Retry-After")) : 0);
      }
      const value: unknown = await response.json(); if (abort.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!object(value) || value.ok !== true) throw new MessagingClientError(503); return value;
    };
    try { return await Promise.race([receive(), cancellation]); }
    catch (error) { if (signal.aborted) throw new DOMException("Request cancelled", "AbortError"); if (error instanceof MessagingClientError) throw error; throw new MessagingClientError(503); }
    finally { globalThis.clearTimeout(deadline); signal.removeEventListener("abort", cancel); }
  }
  return Object.freeze({
    async list(query: ManagedMemberQuery, signal: AbortSignal) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (key !== "roomId" && value !== undefined && value !== "") params.set(key, String(value));
      const value = (await request(`${base}${params.size ? `?${params}` : ""}`, signal)).page;
      if (!isManagedMemberPage(value) || value.room.id !== options.roomId || value.items.length > (query.limit ?? 25)) throw new MessagingClientError(503); return value;
    },
    async detail(memberRef: string, signal: AbortSignal) {
      if (!reference(memberRef)) throw new MessagingClientError(400);
      const value = (await request(`${base}/${encodeURIComponent(memberRef)}`, signal)).detail;
      if (!isManagedMemberDetail(value) || value.memberRef !== memberRef) throw new MessagingClientError(503); return value;
    },
    async review(memberRef: string, signal: AbortSignal) {
      if (!reference(memberRef)) throw new MessagingClientError(400);
      const value = (await request(`${base}/${encodeURIComponent(memberRef)}/actions`, signal)).review;
      if (!isManagedMemberActionReview(value) || value.detail.memberRef !== memberRef) throw new MessagingClientError(503); return value;
    },
    async act(memberRef: string, input: ManagedMemberActionInput, signal: AbortSignal) {
      if (!reference(memberRef)) throw new MessagingClientError(400);
      const value = (await request(`${base}/${encodeURIComponent(memberRef)}/actions`, signal, input)).result;
      if (!isManagedMemberActionResult(value)) throw new MessagingClientError(503); return value;
    },
    async postingReview(memberRef: string, signal: AbortSignal) {
      if (!reference(memberRef)) throw new MessagingClientError(400);
      const value = (await request(`${base}/${encodeURIComponent(memberRef)}/posting-mutes`, signal)).review;
      if (!isManagedPostingMuteReview(value) || value.detail.memberRef !== memberRef) throw new MessagingClientError(503); return value;
    },
    async postingAct(memberRef: string, input: ManagedPostingMuteInput, signal: AbortSignal) {
      if (!reference(memberRef)) throw new MessagingClientError(400);
      const value = (await request(`${base}/${encodeURIComponent(memberRef)}/posting-mutes`, signal, input)).result;
      if (!isManagedPostingMuteResult(value)) throw new MessagingClientError(503); return value;
    },
  });
}
export type MemberManagementApi = Pick<ReturnType<typeof createMemberManagementApi>, "list" | "detail"> & Partial<Pick<ReturnType<typeof createMemberManagementApi>, "review" | "act" | "postingReview" | "postingAct">>;
