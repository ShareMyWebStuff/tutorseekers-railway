import { adminRoomAvailabilities, adminRoomSorts, type AdminRoomQuery, type AdminRoomSort } from "./admin-types";
import { ChatRoomError, roomAudiences, roomOwnershipTypes, roomStatuses, roomVisibilities } from "./types";
import { validateRoomEnum, validateRoomFields, validateRoomUuid } from "./validation";

export const adminRoomPageSize = 25;
export const adminRoomSearchMaximum = 100;
const queryFields = ["search", "ownership", "status", "visibility", "audience", "availability", "sort", "cursor", "limit"] as const;
const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };

export function validateAdminPageLimit(value: unknown = adminRoomPageSize): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > adminRoomPageSize) {
    return invalid();
  }
  return value;
}

export function validateAdminRoomQuery(input: unknown = {}): AdminRoomQuery {
  const value = validateRoomFields(input, queryFields);
  let search: string | undefined;
  if (value.search !== undefined) {
    if (typeof value.search !== "string" || value.search.length > adminRoomSearchMaximum * 2 || /\u0000|\p{Cs}/u.test(value.search)) {
      return invalid();
    }
    search = value.search.trim();
    if ([...search].length > adminRoomSearchMaximum) {
      return invalid();
    }
  }
  const query: AdminRoomQuery = {
    ...(search ? { search } : {}),
    ...(value.ownership === undefined ? {} : { ownership: validateRoomEnum(value.ownership, roomOwnershipTypes) }),
    ...(value.status === undefined ? {} : { status: validateRoomEnum(value.status, roomStatuses) }),
    ...(value.visibility === undefined ? {} : { visibility: validateRoomEnum(value.visibility, roomVisibilities) }),
    ...(value.audience === undefined ? {} : { audience: validateRoomEnum(value.audience, roomAudiences) }),
    ...(value.availability === undefined ? {} : { availability: validateRoomEnum(value.availability, adminRoomAvailabilities) }),
    sort: value.sort === undefined ? "updated_desc" : validateRoomEnum(value.sort, adminRoomSorts),
    limit: validateAdminPageLimit(value.limit),
  };
  if (value.cursor === undefined) {
    return query;
  }
  const cursor = decodeAdminRoomCursor(value.cursor);
  if (cursor.sort !== query.sort) {
    return query;
  }
  // An old URL cursor cannot be carried into a different filter/sort dataset.
  return cursor.query === adminRoomQueryFingerprint(query) ? { ...query, cursor: value.cursor as string } : query;
}

export function parseAdminRoomSearchParams(input: URLSearchParams | Readonly<Record<string, string | string[] | undefined>>): AdminRoomQuery {
  const values: Record<string, unknown> = {};
  if (input instanceof URLSearchParams) {
    for (const [key, value] of input) {
      if (!queryFields.includes(key as typeof queryFields[number]) || Object.hasOwn(values, key)) {
        return invalid();
      }
      if (value !== "") {
        values[key] = value;
      }
    }
  } else {
    for (const [key, value] of Object.entries(input)) {
      if (!queryFields.includes(key as typeof queryFields[number]) || Array.isArray(value)) {
        return invalid();
      }
      if (value !== undefined && value !== "") {
        values[key] = value;
      }
    }
  }
  if (values.limit !== undefined) {
    if (typeof values.limit !== "string" || !/^[1-9][0-9]?$/.test(values.limit)) {
      return invalid();
    }
    values.limit = Number(values.limit);
  }
  return validateAdminRoomQuery(values);
}

export function adminRoomQueryFingerprint(query: AdminRoomQuery): string {
  return JSON.stringify([query.search ?? "", query.ownership ?? "", query.status ?? "", query.visibility ?? "", query.audience ?? "", query.availability ?? "", query.sort ?? "updated_desc", query.limit ?? adminRoomPageSize]);
}

type RoomCursor = Readonly<{ query: string; key: string; id: string; sort: AdminRoomSort }>;
function decode(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value.length > 2200 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return invalid();
  }
  try {
    const json: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return validateRoomFields(json, ["v", "query", "key", "id", "sort", "roomId"]);
  } catch {
    return invalid();
  }
}
function timestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    return invalid();
  }
  const fraction = /\.(\d+)Z$/.exec(value)?.[1] ?? "";
  if (new Date(Date.parse(value)).toISOString() !== value.slice(0, 19) + "." + fraction.padEnd(3, "0").slice(0, 3) + "Z") {
    return invalid();
  }
  return value;
}
export function encodeAdminRoomCursor(query: AdminRoomQuery, key: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, query: adminRoomQueryFingerprint(query), key, id, sort: query.sort ?? "updated_desc" })).toString("base64url");
}
export function decodeAdminRoomCursor(value: unknown): RoomCursor {
  const cursor = decode(value);
  if (cursor.v !== 1 || cursor.roomId !== undefined || typeof cursor.query !== "string" || cursor.query.length > 700) {
    return invalid();
  }
  const sort = validateRoomEnum(cursor.sort, adminRoomSorts);
  if (typeof cursor.key !== "string" || cursor.key.length > 200 || /\u0000|\p{Cs}/u.test(cursor.key)) {
    return invalid();
  }
  return { query: cursor.query, key: sort.startsWith("name_") ? cursor.key : timestamp(cursor.key), id: validateRoomUuid(cursor.id), sort };
}
export function encodeAdminAuditCursor(roomId: string, createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, roomId, key: createdAt, id })).toString("base64url");
}
export function decodeAdminAuditCursor(value: unknown, roomId: string): Readonly<{ key: string; id: string }> {
  const cursor = decode(value);
  if (cursor.v !== 1 || cursor.roomId !== roomId || cursor.query !== undefined || cursor.sort !== undefined) {
    return invalid();
  }
  return { key: timestamp(cursor.key), id: validateRoomUuid(cursor.id) };
}
