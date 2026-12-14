import type { QueryResult, QueryResultRow } from "pg";
import type { SocketData } from "../../../shared/realtime";

export interface Queryable {
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
}

export interface AuthenticationStore {
  consumeTicket(ticketHash: string): Promise<SocketData | null>;
  validateSessions(sessionIds: readonly string[]): Promise<ReadonlyMap<string, SocketData>>;
  cleanupExpiredTickets(batchSize: number): Promise<void>;
  readiness(): Promise<boolean>;
  close(): Promise<void>;
  forceClose?(): void;
}
