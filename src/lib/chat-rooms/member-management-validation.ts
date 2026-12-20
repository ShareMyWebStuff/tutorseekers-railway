import { managedMemberReasonCodes, type ManagedMemberActionInput, type ManagedMemberQuery } from "../../../shared/chat-room-member-management";
import { moderationText } from "./moderation-validation";
import { normalizeDirectoryText } from "./directory-validation";
import { ChatRoomError, roomMembershipStatuses } from "./types";
import { validateRoomEnum, validateRoomFields, validateRoomPageLimit, validateRoomUuid } from "./validation";

export const memberManagementPageSize = 25;
export const memberManagementMaximumPageSize = 100;
export const memberManagementQueryFields = ["roomId", "search", "status", "role", "sort", "limit", "cursor"] as const;
const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };

export function validateManagedMemberQuery(input: unknown): ManagedMemberQuery & Readonly<{ limit: number; sort: NonNullable<ManagedMemberQuery["sort"]> }> {
  const value = validateRoomFields(input, memberManagementQueryFields);
  const search = value.search === undefined ? "" : normalizeDirectoryText(value.search);
  if (value.cursor !== undefined && (typeof value.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,3000}$/.test(value.cursor))) return invalid();
  return {
    roomId: validateRoomUuid(value.roomId),
    ...(search ? { search } : {}),
    ...(value.status === undefined || value.status === "" ? {} : { status: validateRoomEnum(value.status, roomMembershipStatuses) }),
    ...(value.role === undefined || value.role === "" ? {} : { role: validateRoomEnum(value.role, ["owner", "moderator", "member"] as const) }),
    sort: value.sort === undefined || value.sort === "" ? "name_asc" : validateRoomEnum(value.sort, ["name_asc", "name_desc", "newest", "oldest"] as const),
    limit: validateRoomPageLimit(value.limit === undefined ? memberManagementPageSize : value.limit),
    ...(typeof value.cursor === "string" ? { cursor: value.cursor } : {}),
  };
}

export function managedMemberQueryFingerprint(input: ManagedMemberQuery): string {
  const query = validateManagedMemberQuery(input);
  return JSON.stringify([query.search ?? "", query.status ?? "", query.role ?? "", query.sort, query.limit]);
}

export function parseManagedMemberSearchParams(roomId: string, input: URLSearchParams | Readonly<Record<string, string | string[] | undefined>>): ManagedMemberQuery {
  const values: Record<string, unknown> = { roomId }, seen = new Set<string>();
  for (const [key, value] of input instanceof URLSearchParams ? input.entries() : Object.entries(input)) {
    if (key === "roomId" || !memberManagementQueryFields.includes(key as typeof memberManagementQueryFields[number]) || seen.has(key) || Array.isArray(value)) return invalid();
    seen.add(key);
    if (value !== undefined && value !== "") {
      if (key === "limit") {
        if (typeof value !== "string" || !/^[1-9][0-9]{0,2}$/.test(value)) return invalid();
        values[key] = Number(value);
      } else values[key] = value;
    }
  }
  return validateManagedMemberQuery(values);
}

export function validateManagedMemberTarget(input: unknown): Readonly<{ roomId: string; memberRef: string }> {
  const value = validateRoomFields(input, ["roomId", "memberRef"]);
  if (typeof value.memberRef !== "string" || !/^v1\.[A-Za-z0-9_-]{40,3000}$/.test(value.memberRef)) return invalid();
  return { roomId: validateRoomUuid(value.roomId), memberRef: value.memberRef };
}

export function validateManagedMemberActionInput(input: unknown): ManagedMemberActionInput {
  const value = validateRoomFields(input, ["token", "clientActionId", "reasonCode", "notes", "confirmed"]);
  if (typeof value.token !== "string" || !/^v1\.[A-Za-z0-9_-]{40,3000}$/.test(value.token) || value.confirmed !== true) return invalid();
  const reasonCode = validateRoomEnum(value.reasonCode, managedMemberReasonCodes);
  const notes = value.notes === undefined ? "" : moderationText(value.notes, reasonCode === "other");
  if (reasonCode === "other" && !notes) return invalid();
  return { token: value.token, clientActionId: validateRoomUuid(value.clientActionId), reasonCode,
    ...(notes ? { notes } : {}), confirmed: true };
}
