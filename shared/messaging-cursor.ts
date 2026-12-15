// Public keyset boundaries contain only values already present in an authorized
// summary. Keep their microsecond timestamp intact in both browser and server.
export function encodeMessagingConversationCursor(value: Readonly<{ lastMessageAt: string; id: string }>): string {
  return btoa(JSON.stringify({ lastMessageAt: value.lastMessageAt, id: value.id })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function readMessagingConversationCursor(cursor: string | null): Readonly<{ lastMessageAt: string; id: string }> | null {
  if (!cursor || cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const value: unknown = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 || !("id" in value) || !("lastMessageAt" in value) || typeof value.id !== "string" || typeof value.lastMessageAt !== "string") return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value.lastMessageAt) || !Number.isFinite(Date.parse(value.lastMessageAt))) return null;
    return { id: value.id, lastMessageAt: value.lastMessageAt };
  } catch { return null; }
}
