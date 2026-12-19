import type { QueryResult, QueryResultRow } from "pg";
import type { SocketData } from "../../../shared/realtime";
import type { MessagingNotificationStore } from "../notifications/messaging-store";
import type { RoomNotificationStore } from "../notifications/room-store";

export interface Queryable {
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
}

export interface AuthenticationStore {
  readonly moderation?: import("../notifications/room-moderation-store").RoomModerationStore;
  readonly groupNotifications?: import("../notifications/room-group-store").RoomGroupNotificationStore;
  readonly messaging?: MessagingNotificationStore;
  readonly rooms?: RoomNotificationStore;
  getPoolDiagnostics?(): Readonly<{ total: number; idle: number; waiting: number; max: number }>;
  consumeTicket(ticketHash: string): Promise<SocketData | null>;
  validateSessions(sessionIds: readonly string[]): Promise<ReadonlyMap<string, SocketData>>;
  cleanupExpiredTickets(batchSize: number): Promise<void>;
  cleanupMessagingSyncChanges?(batchSize: number): Promise<number>;
  readiness(): Promise<boolean>;
  close(): Promise<void>;
  forceClose?(): void;
}
