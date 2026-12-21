import { RoomSearchInputError, type RoomSearchInput } from "./search-types";

export function searchDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "0001-01-01" || value > "9998-12-31") throw new RoomSearchInputError();
  const time = Date.parse(value+"T00:00:00.000Z");
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0,10) !== value) throw new RoomSearchInputError();
  return value;
}
export const searchEndExclusive = (date: string) => new Date(Date.parse(searchDate(date)+"T00:00:00Z")+86400000).toISOString();
export function validateRoomSearch(value: unknown): RoomSearchInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RoomSearchInputError();
  const data = value as Record<string,unknown>;
  if (Object.keys(data).some(k => !["query","fromDate","toDate","mineOnly","limit","cursor"].includes(k)) || typeof data.query !== "string" || data.query.length>2000) throw new RoomSearchInputError();
  const query = data.query.normalize("NFC").trim().replace(/\s+/gu," ");
  if ([...query].length<2 || [...query].length>100 || query.split(" ").length>10) throw new RoomSearchInputError();
  if (/[\u0000-\u0008\u000e-\u001f\u007f]/u.test(query)) throw new RoomSearchInputError();
  if (!/[\p{L}\p{N}]/u.test(query)) throw new RoomSearchInputError("NO_SEARCH_TERMS");
  const fromDate = data.fromDate === undefined ? undefined : searchDate(data.fromDate), toDate = data.toDate === undefined ? undefined : searchDate(data.toDate);
  if (fromDate && toDate && fromDate>toDate || data.mineOnly !== undefined && typeof data.mineOnly !== "boolean") throw new RoomSearchInputError();
  const limit = data.limit === undefined ? 20 : data.limit;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit<1 || limit>50) throw new RoomSearchInputError();
  if (data.cursor !== undefined && data.cursor !== null && (typeof data.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,3000}$/.test(data.cursor))) throw new RoomSearchInputError();
  return { query, ...(fromDate ? { fromDate } : {}), ...(toDate ? { toDate } : {}), mineOnly: data.mineOnly === true, limit, ...(data.cursor === undefined ? {} : { cursor: data.cursor as string | null }) };
}
