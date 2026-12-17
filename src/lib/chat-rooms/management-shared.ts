import { ChatRoomError, type ChatRoom } from "./types";
import { validateRoomFields } from "./validation";

export const roomManagementSorts = ["updated_desc", "created_desc", "created_asc", "name_asc", "name_desc"] as const;
export type RoomManagementSort = typeof roomManagementSorts[number];
export type RoomConfiguration = Readonly<Omit<ChatRoom, "nextMessageSequence" | "ownerIdentityId" | "createdByIdentityId">>;

/** Authority is deliberately absent from this pure, explicit projection. Each
 * calling repository must independently authorize its management operation. */
export function projectRoomConfiguration(room: ChatRoom): RoomConfiguration {
  return {
    id: room.id, ownershipType: room.ownershipType, name: room.name,
    description: room.description, subject: room.subject, educationLevel: room.educationLevel,
    visibility: room.visibility, audience: room.audience, status: room.status,
    postingMode: room.postingMode, maxMembers: room.maxMembers, rules: room.rules,
    version: room.version, createdAt: room.createdAt, updatedAt: room.updatedAt,
    archivedAt: room.archivedAt, expiresAt: room.expiresAt,
  };
}

const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };

export function encodeManagementCursor(value: Readonly<Record<string, unknown>>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function decodeManagementCursor(value: unknown, allowedFields: readonly string[]): Record<string, unknown> {
  if (typeof value !== "string" || value.length > 2200 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return invalid();
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return validateRoomFields(decoded, allowedFields);
  } catch {
    return invalid();
  }
}

export function validateManagementCursorTimestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    return invalid();
  }
  const fraction = /\.(\d+)Z$/.exec(value)?.[1] ?? "";
  const canonical = value.slice(0, 19) + "." + fraction.padEnd(3, "0").slice(0, 3) + "Z";
  return new Date(Date.parse(value)).toISOString() === canonical ? value : invalid();
}
