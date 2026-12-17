import { directoryAvailabilityFilters, directoryMembershipFilters, directorySections, directorySorts, type DirectoryQuery, type DirectorySection, type DirectorySort } from "./directory-types";
import { ChatRoomError, roomVisibilities } from "./types";
import { validateRoomEnum, validateRoomFields } from "./validation";

export const directoryRoomPageSize = 12;
export const directoryFilterOptionLimit = 50;
export const directoryQueryMaximum = 100;
export const directoryQueryFields = ["tab", "q", "subject", "level", "visibility", "availability", "membership", "sort", "cursor"] as const;
const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };

/** NFC and whitespace normalisation are shared by URLs, filters and cursor
 * criteria. Display casing survives. Fingerprints retain those exact bytes so
 * JavaScript/PostgreSQL Unicode case mappings cannot alias different queries. */
export function normalizeDirectoryText(input: unknown): string {
  if (typeof input !== "string" || input.length > 1_000 || /\u0000|\p{Cs}|[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input)) return invalid();
  const normalized = input.normalize("NFC").trim().replace(/\s+/gu, " ");
  return [...normalized].length <= directoryQueryMaximum ? normalized : invalid();
}

export function effectiveDirectorySort(query: DirectoryQuery): DirectorySort {
  return query.sort ?? (query.tab === "tutors" ? "newest" : "name_asc");
}

export function directoryQueryFingerprint(input: DirectoryQuery): string {
  const query = validateDirectoryQuery(input);
  return JSON.stringify([query.tab, ...([query.q, query.subject, query.level].map(value => value ?? "")),
    query.visibility ?? "", query.availability ?? "", query.membership ?? "", effectiveDirectorySort(query)]);
}

export function validateDirectoryQuery(input: unknown = {}): Required<Pick<DirectoryQuery, "tab">> & DirectoryQuery {
  const value = validateRoomFields(input, directoryQueryFields);
  const tab = value.tab === undefined ? "my-rooms" : validateRoomEnum(value.tab, directorySections);
  const query: DirectoryQuery = {
    tab,
    ...Object.fromEntries(["q", "subject", "level"].flatMap(key => {
      if (value[key] === undefined) return [];
      const text = normalizeDirectoryText(value[key]);
      return text ? [[key, text]] : [];
    })),
    ...(value.visibility === undefined || value.visibility === "" ? {} : { visibility: validateRoomEnum(value.visibility, roomVisibilities) }),
    ...(value.availability === undefined || value.availability === "" ? {} : { availability: validateRoomEnum(value.availability, directoryAvailabilityFilters) }),
    ...(value.membership === undefined || value.membership === "" ? {} : { membership: validateRoomEnum(value.membership, directoryMembershipFilters) }),
    ...(value.sort === undefined || value.sort === "" ? {} : { sort: validateRoomEnum(value.sort, directorySorts) }),
  };
  if ((tab !== "my-rooms" && query.visibility === "private") || (tab === "my-rooms" && query.membership)) return invalid();
  if (value.cursor !== undefined && (typeof value.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(value.cursor))) return invalid();
  return { ...query, tab, ...(value.cursor === undefined ? {} : { cursor: value.cursor as string }) };
}

export function parseDirectorySearchParams(input: URLSearchParams | Readonly<Record<string, string | string[] | undefined>>): Required<Pick<DirectoryQuery, "tab">> & DirectoryQuery {
  const values: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const [key, value] of input instanceof URLSearchParams ? input.entries() : Object.entries(input)) {
    if (!directoryQueryFields.includes(key as typeof directoryQueryFields[number]) || seen.has(key) || Array.isArray(value)) return invalid();
    seen.add(key);
    if (value !== undefined && value !== "") values[key] = value;
  }
  return validateDirectoryQuery(values);
}

export function directoryQueryParams(input: DirectoryQuery): URLSearchParams {
  const query = validateDirectoryQuery(input), result = new URLSearchParams();
  for (const key of directoryQueryFields) {
    const value = query[key];
    if (value) result.set(key, value);
  }
  return result;
}

export function changeDirectoryQuery(input: DirectoryQuery, patch: Partial<Omit<DirectoryQuery, "cursor">>): DirectoryQuery {
  const { cursor: _cursor, ...criteria } = validateDirectoryQuery(input);
  void _cursor;
  return validateDirectoryQuery({ ...criteria, ...patch });
}

export function changeDirectorySection(input: DirectoryQuery, tab: DirectorySection): DirectoryQuery {
  const { cursor: _cursor, ...criteria } = validateDirectoryQuery(input);
  void _cursor;
  return validateDirectoryQuery({ ...criteria, tab, ...(tab !== "my-rooms" && criteria.visibility === "private" ? { visibility: undefined } : {}), ...(tab === "my-rooms" ? { membership: undefined } : {}) });
}

export function clearDirectoryQuery(input: DirectoryQuery): DirectoryQuery {
  return { tab: validateDirectoryQuery(input).tab };
}
