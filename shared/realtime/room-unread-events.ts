/** Private account invalidation; no room, author, body, count or cursor. */
export type RoomUnreadChangedEvent = Readonly<{ version: 1; reset: boolean }>;

export function isRoomUnreadChangedEvent(value: unknown): value is RoomUnreadChangedEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === 2 && keys.every(key => key === "version" || key === "reset")
    && "version" in value && value.version === 1 && "reset" in value && typeof value.reset === "boolean";
}
