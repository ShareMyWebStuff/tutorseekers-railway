export type BookmarkState = Readonly<{id:string; saved:boolean; revision:string}>;
export type BookmarkCommand = Readonly<{messageId:string; saved:boolean; revision:string}>;
export type SavedCard = Readonly<{
  id:string; roomId:string; roomName:string; displayName:string; preview:string;
  createdAt:string; savedAt:string; revision:string; reply:boolean;
}>;
export type SavedCriteria = Readonly<{query:string; roomId?:string; cursor?:string}>;
export type SavedPage = Readonly<{
  items:readonly SavedCard[];
  rooms:readonly {id:string;name:string}[];
  cursor:string|null;
  cleanup:string;
  serverNow:string;
  expiresAt:string|null;
}>;
export const savedCursorExpired="SAVED_CURSOR_EXPIRED";
export const savedPageSize=25;
// Keep authenticated chat navigation on the directory's full-document path.
export const savedMessagesHref="/chat-rooms/saved";
