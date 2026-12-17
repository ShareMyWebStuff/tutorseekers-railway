import { decodeManagementCursor, encodeManagementCursor } from "./management-shared";
import { tutorRoomSorts, type TutorRoomQuery, type TutorRoomSort } from "./tutor-types";
import { ChatRoomError, roomStatuses, roomVisibilities } from "./types";
import { validateRoomEnum, validateRoomFields, validateRoomUuid } from "./validation";

export const tutorRoomPageSize = 20;
export const tutorRoomSearchMaximum = 100;
const queryFields = ["search", "status", "visibility", "sort", "cursor", "limit"] as const;
const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };

export function validateTutorPageLimit(value: unknown = tutorRoomPageSize): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > tutorRoomPageSize) {
    return invalid();
  }
  return value;
}

export function tutorRoomQueryFingerprint(query: TutorRoomQuery): string {
  return JSON.stringify([query.search ?? "", query.status ?? "", query.visibility ?? "", query.sort ?? "updated_desc", query.limit ?? tutorRoomPageSize]);
}

export type TutorRoomCursor = Readonly<{ id: string; scope: string; query: string; sort: TutorRoomSort; revision: string }>;

export function decodeTutorRoomCursor(value: unknown): TutorRoomCursor {
  const cursor = decodeManagementCursor(value, ["v", "kind", "id", "scope", "query", "sort", "revision"]);
  if (cursor.v !== 1 || cursor.kind !== "owned-tutor-room" || typeof cursor.scope !== "string" || !/^[a-f0-9]{64}$/.test(cursor.scope)
    || typeof cursor.query !== "string" || cursor.query.length > 700
    || typeof cursor.revision !== "string" || !/^[a-f0-9]{32}$/.test(cursor.revision)) {
    return invalid();
  }
  return { id: validateRoomUuid(cursor.id), scope: cursor.scope, query: cursor.query, sort: validateRoomEnum(cursor.sort, tutorRoomSorts), revision: cursor.revision };
}

export function encodeTutorRoomCursor(query: TutorRoomQuery, scope: string, id: string, revision: string): string {
  return encodeManagementCursor({ v: 1, kind: "owned-tutor-room", id, scope, query: tutorRoomQueryFingerprint(query), sort: query.sort ?? "updated_desc", revision });
}

export function validateTutorRoomQuery(input: unknown = {}): TutorRoomQuery {
  const value = validateRoomFields(input, queryFields);
  let search: string | undefined;
  if (value.search !== undefined) {
    if (typeof value.search !== "string" || value.search.length > tutorRoomSearchMaximum * 2 || /\u0000|\p{Cs}/u.test(value.search)) {
      return invalid();
    }
    search = value.search.trim();
    if ([...search].length > tutorRoomSearchMaximum) {
      return invalid();
    }
  }
  const query: TutorRoomQuery = {
    ...(search ? { search } : {}),
    ...(value.status === undefined ? {} : { status: validateRoomEnum(value.status, roomStatuses) }),
    ...(value.visibility === undefined ? {} : { visibility: validateRoomEnum(value.visibility, roomVisibilities) }),
    sort: value.sort === undefined ? "updated_desc" : validateRoomEnum(value.sort, tutorRoomSorts),
    limit: validateTutorPageLimit(value.limit),
  };
  if (value.cursor === undefined) {
    return query;
  }
  const cursor = decodeTutorRoomCursor(value.cursor);
  return cursor.query === tutorRoomQueryFingerprint(query) && cursor.sort === query.sort
    ? { ...query, cursor: value.cursor as string } : query;
}

export function parseTutorRoomSearchParams(input: URLSearchParams | Readonly<Record<string, string | string[] | undefined>>): TutorRoomQuery {
  const values: Record<string, unknown> = {};
  const seen = new Set<string>();
  const entries = input instanceof URLSearchParams ? input.entries() : Object.entries(input);
  for (const [key, value] of entries) {
    if (!queryFields.includes(key as typeof queryFields[number]) || seen.has(key) || Array.isArray(value)) {
      return invalid();
    }
    seen.add(key);
    if (value !== undefined && value !== "") {
      values[key] = value;
    }
  }
  if (values.limit !== undefined) {
    if (typeof values.limit !== "string" || !/^[1-9][0-9]?$/.test(values.limit)) {
      return invalid();
    }
    values.limit = Number(values.limit);
  }
  return validateTutorRoomQuery(values);
}
