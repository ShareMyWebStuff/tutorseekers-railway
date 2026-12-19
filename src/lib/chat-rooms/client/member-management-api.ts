import type { ManagedMemberDetail, ManagedMemberPage, ManagedMemberQuery, ManagedMemberSummary } from "../../../../shared/chat-room-member-management";
import { MessagingClientError } from "../../messaging/client/errors";
import { parseRetryAfterMs } from "../../realtime/retry";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value: Record<string, unknown>, keys: readonly string[]) => Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value: unknown, max: number): value is string => typeof value === "string" && [...value].length <= max;
const date = (value: unknown): value is string => text(value, 40) && Number.isFinite(Date.parse(value));
const statuses = ["active", "left", "restricted", "removed", "banned"];
const authorities = ["room_moderator", "room_owner", "platform_admin"];
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const reference = (value: unknown): value is string => text(value, 4096) && value.length > 0;
function member(value: unknown): value is ManagedMemberSummary {
  return object(value) && reference(value.memberRef) && text(value.displayName, 200) && ["owner", "moderator", "member"].includes(String(value.roomRole))
    && statuses.includes(String(value.membershipStatus)) && date(value.joinedAt);
}
export function isManagedMemberPage(value: unknown): value is ManagedMemberPage {
  return object(value) && fields(value, ["room", "summary", "items", "nextCursor"]) && object(value.room)
    && fields(value.room, ["id", "name", "status", "maxMembers", "authority"]) && text(value.room.id, 36) && text(value.room.name, 200)
    && ["draft", "active", "locked", "archived", "suspended"].includes(String(value.room.status)) && integer(value.room.maxMembers) && authorities.includes(String(value.room.authority))
    && object(value.summary) && fields(value.summary, ["total", "active", "left", "restricted", "removed", "banned"]) && Object.values(value.summary).every(integer)
    && Array.isArray(value.items) && value.items.length <= 100 && value.items.every(row => member(row) && fields(row as unknown as Record<string, unknown>, ["memberRef", "displayName", "roomRole", "membershipStatus", "joinedAt"]))
    && new Set(value.items.map(row => row.memberRef)).size === value.items.length && (value.nextCursor === null || reference(value.nextCursor));
}
export function isManagedMemberDetail(value: unknown): value is ManagedMemberDetail {
  return object(value) && fields(value, ["memberRef", "displayName", "roomRole", "membershipStatus", "joinedAt", "leftAt", "effectiveRestrictionStatus", "higherAuthorityRestriction", "restrictions"])
    && (value.leftAt === null || date(value.leftAt)) && (value.effectiveRestrictionStatus === null || ["restricted", "removed", "banned"].includes(String(value.effectiveRestrictionStatus)))
    && typeof value.higherAuthorityRestriction === "boolean" && Array.isArray(value.restrictions) && value.restrictions.length <= 3
    && value.restrictions.every(row => object(row) && fields(row, ["authority", "restrictionStatus", "imposedAt"]) && authorities.includes(String(row.authority))
      && ["restricted", "removed", "banned"].includes(String(row.restrictionStatus)) && date(row.imposedAt)) && member(value);
}

export function createMemberManagementApi(options: { roomId: string; scope: string }, fetcher: typeof fetch = fetch) {
  const base = `/api/chat-rooms/${encodeURIComponent(options.roomId)}/members/manage`;
  async function request(path: string, signal: AbortSignal) {
    if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
    const abort = new AbortController(); let rejectCancelled: (error: Error) => void = () => undefined;
    const cancellation = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
    const cancel = () => { abort.abort(); rejectCancelled(signal.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    signal.addEventListener("abort", cancel, { once: true }); const deadline = globalThis.setTimeout(cancel, 12000);
    const receive = async () => {
      const response = await fetcher(path, { method: "GET", credentials: "same-origin", cache: "no-store", signal: abort.signal, headers: { "X-Chat-Member-Management-Scope": options.scope } });
      if (abort.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) { try { await response.body?.cancel(); } catch {} throw new MessagingClientError(response.status, response.status === 429 ? parseRetryAfterMs(response.headers.get("Retry-After")) : 0); }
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
  });
}
export type MemberManagementApi = ReturnType<typeof createMemberManagementApi>;
