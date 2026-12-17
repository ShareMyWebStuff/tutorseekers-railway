import { directorySections, type DirectoryQuery, type DirectorySection } from "./directory-types";
import { ChatRoomError } from "./types";
import { validateRoomEnum, validateRoomFields } from "./validation";

export const directoryRoomPageSize = 12;
const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };

export function validateDirectoryQuery(input: unknown = {}): Required<Pick<DirectoryQuery, "tab">> & DirectoryQuery {
  const value = validateRoomFields(input, ["tab", "cursor"]);
  const tab = value.tab === undefined ? "my-rooms" : validateRoomEnum(value.tab, directorySections);
  if (value.cursor !== undefined && (typeof value.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(value.cursor))) return invalid();
  return { tab, ...(value.cursor === undefined ? {} : { cursor: value.cursor as string }) };
}

export function parseDirectorySearchParams(input: URLSearchParams | Readonly<Record<string, string | string[] | undefined>>): Readonly<{ tab: DirectorySection; cursor?: string }> {
  const values: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const [key, value] of input instanceof URLSearchParams ? input.entries() : Object.entries(input)) {
    if (!["tab", "cursor"].includes(key) || seen.has(key) || Array.isArray(value)) return invalid();
    seen.add(key);
    if (value !== undefined && value !== "") values[key] = value;
  }
  return validateDirectoryQuery(values);
}
