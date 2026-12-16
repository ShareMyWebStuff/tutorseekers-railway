// Recovery invalidates private views; message bodies still come from the
// existing, independently authorised messaging endpoints.
export const messagingSyncCursorHeader = "X-Messaging-Sync-Cursor";
export const messagingSyncVersionHeader = "X-Messaging-Sync-Version";
export type MessagingSyncChange = Readonly<{ type: "conversation.changed"; conversationId: string | null }> | Readonly<{ type: "receipts.changed"; conversationId: string }>;
export type MessagingSyncResponse = Readonly<{
  version: 1 | 2;
  nextCursor: string;
  hasMore: boolean;
  requiresFullSync: boolean;
  changes: readonly MessagingSyncChange[];
}>;

export function isMessagingSyncResponse(value: unknown): value is MessagingSyncResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  if (keys.length !== 5 || keys.some((key) => !["version", "nextCursor", "hasMore", "requiresFullSync", "changes"].includes(key))) return false;
  if (![1, 2].includes(row.version as number) || typeof row.nextCursor !== "string" || !/^[A-Za-z0-9_.-]{1,2048}$/.test(row.nextCursor) || typeof row.hasMore !== "boolean" || typeof row.requiresFullSync !== "boolean" || !Array.isArray(row.changes) || row.changes.length > 200) return false;
  if (row.requiresFullSync && (row.hasMore || row.changes.length)) return false;
  return row.changes.every((change: unknown) => {
    if (!change || typeof change !== "object" || Array.isArray(change)) return false;
    const item = change as Record<string, unknown>;
    const id = typeof item.conversationId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.conversationId);
    return Object.keys(item).length === 2 && (item.type === "conversation.changed" && (item.conversationId === null || id) || row.version === 2 && item.type === "receipts.changed" && id);
  });
}
