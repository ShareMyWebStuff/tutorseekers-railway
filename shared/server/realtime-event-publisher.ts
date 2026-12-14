import { randomUUID } from "node:crypto";
import type { DatabaseRealtimeEvent, DatabaseRealtimeEventInput } from "../realtime/database-event-types";
import { databaseEventFields, databaseEventPayloadBytes, maximumDatabaseEventBytes, realtimeNotificationChannel, validateDatabaseRealtimeEvent } from "../realtime/database-events";

// Node-only, like the existing ticket issuer. Do not export this implementation
// from the browser-facing shared barrel or import it into Client Components.
export type RealtimeEventQueryClient = { query(text: string, values: unknown[]): Promise<unknown> };

export function createDatabaseRealtimeEvent(input: DatabaseRealtimeEventInput): DatabaseRealtimeEvent {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid realtime database event.");
  const prototype: unknown = Object.getPrototypeOf(input);
  const fields = Object.hasOwn(databaseEventFields, input.type) ? databaseEventFields[input.type] : [];
  const allowed: readonly string[] = ["version", "eventId", "occurredAt", "type", ...fields];
  if ((prototype !== Object.prototype && prototype !== null) || !Object.hasOwn(input, "type") ||
      Reflect.ownKeys(input).some((key) => typeof key !== "string" || !allowed.includes(key))) throw new Error("Invalid realtime database event.");
  const event = validateDatabaseRealtimeEvent({
    version: 1,
    eventId: randomUUID(),
    occurredAt: new Date().toISOString(),
    ...input,
  });
  if (!event) throw new Error("Invalid realtime database event.");
  return event;
}

// Use the caller's transaction client after changing business state. This helper
// neither starts nor completes a transaction; SQL failures propagate to the
// caller, which must roll back. PostgreSQL delivers only after a successful commit.
export async function publishRealtimeEvent(client: RealtimeEventQueryClient, input: DatabaseRealtimeEventInput): Promise<DatabaseRealtimeEvent> {
  const event = createDatabaseRealtimeEvent(input);
  const payload = JSON.stringify(event);
  if (databaseEventPayloadBytes(payload) > maximumDatabaseEventBytes) throw new Error("Realtime database event exceeds the payload limit.");
  await client.query("SELECT pg_catalog.pg_notify($1, $2)", [realtimeNotificationChannel, payload]);
  return event;
}
