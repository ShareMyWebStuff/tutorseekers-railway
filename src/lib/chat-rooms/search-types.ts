import type { RoomChatMessage } from "./message-types";
import { ChatRoomError } from "./types";

export type RoomSearchCriteria = Readonly<{ query: string; fromDate?: string; toDate?: string; mineOnly: boolean; limit: number }>;
export type RoomSearchInput = RoomSearchCriteria & Readonly<{ cursor?: string | null }>;
export type RoomSearchResult = Readonly<{ id: string; preview: string; displayName: string; createdAt: string; isOwnMessage: boolean }>;
export type RoomSearchPage = Readonly<{ items: readonly RoomSearchResult[]; cursor: string | null }>;
export type RoomSearchWindow = Readonly<{ targetId: string; items: readonly RoomChatMessage[]; olderCursor: string | null; newerCursor: string | null }>;
export class RoomSearchInputError extends ChatRoomError {
  constructor(readonly searchCode: "INVALID_SEARCH" | "NO_SEARCH_TERMS" = "INVALID_SEARCH") {
    super("INVALID_INPUT"); this.message=searchCode === "NO_SEARCH_TERMS" ? "Enter words or numbers to search for." : "Use 2–100 characters, at most 10 terms and valid UTC dates in order.";
  }
}
export const expiredContextCode="SEARCH_CONTEXT_CURSOR_EXPIRED";
export class RoomSearchContextExpiredError extends ChatRoomError {
  constructor(){super("CONFLICT");this.message="This message context expired. Check current access again.";}
}
export class RoomSearchTargetError extends ChatRoomError { constructor() { super("CONFLICT");this.message="This message is no longer available."; } }
