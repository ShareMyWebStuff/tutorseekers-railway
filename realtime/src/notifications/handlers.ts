import type { DatabaseRealtimeEvent } from "../../../shared/realtime/database-event-types";
import type { ConnectionManager } from "../connections/connection-manager";
import type { EventContract } from "../connections/types";

type AllDatabaseEventHandlers = {
  [Type in DatabaseRealtimeEvent["type"]]: (event: Extract<DatabaseRealtimeEvent, { type: Type }>) => Promise<void>;
};
export type DatabaseEventHandlers = Pick<AllDatabaseEventHandlers, "session.revoked" | "user.access_changed"> & Partial<Pick<AllDatabaseEventHandlers, "message.created" | "message.read">>;

// Database identifiers select a current-state check, never a room, browser
// event, role or unconditional disconnect. The manager uses the authentication
// store and the existing monitored registration snapshots for those checks.
export function createDatabaseEventHandlers<Events extends EventContract<Events>>(connections: ConnectionManager<Events>): DatabaseEventHandlers {
  return {
    "session.revoked": (event) => connections.revalidateSession(event.sessionId),
    "user.access_changed": (event) => connections.revalidateUser(event.userId),
    // These committed persistence signals are intentionally not distributed to
    // browsers until the authorized TS-RT-006/007 delivery handlers are added.
    "message.created": async () => undefined,
    "message.read": async () => undefined,
  };
}
