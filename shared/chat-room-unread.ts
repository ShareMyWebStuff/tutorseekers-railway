/** Account-private group state. Counts stay decimal strings, including at the
 * browser boundary, so PostgreSQL BIGINT values never lose precision. */
export type RoomUnreadCount = Readonly<{ roomId: string; count: string }>;
export type RoomUnreadSummary = Readonly<{
  total: string;
  unreadRooms: string;
  /** Only the requested (at most 100) currently authorised rooms. */
  rooms: readonly RoomUnreadCount[];
}>;
export type RoomUnreadRoom = Readonly<{ roomId: string; name: string; status: "active" | "locked" | "archived"; count: string }>;
export type RoomUnreadRoomPage = Readonly<{ items: readonly RoomUnreadRoom[]; nextCursor: string | null }>;
export type RoomUnreadState = RoomUnreadCount & Readonly<{
  /** Fresh existing workspace context for exact-generation cursor writes.
   * Continuous role changes may preserve the original history context. */
  readContext?: string;
  firstUnreadMessageId: string | null;
  /** Existing opaque history cursor immediately before the first unread item. */
  firstUnreadCursor: string | null;
  /** Opaque, session/admission/visibility-bound mark-all snapshot. */
  readToken: string | null;
}>;
export const roomUnreadLimits = Object.freeze({ rooms: 100, visibleIds: 100 });
