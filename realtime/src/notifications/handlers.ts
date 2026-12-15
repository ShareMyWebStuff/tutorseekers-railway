import type { DatabaseRealtimeEvent } from "../../../shared/realtime/database-event-types";
import type { ConnectionManager } from "../connections/connection-manager";
import type { EventContract } from "../connections/types";
import type { ServerToClientEvents, UnreadCountChanged } from "../../../shared/realtime";
import type { MessagingNotificationStore } from "./messaging-store";
import { setImmediate } from "node:timers/promises";

type AllDatabaseEventHandlers = {
  [Type in DatabaseRealtimeEvent["type"]]: (event: Extract<DatabaseRealtimeEvent, { type: Type }>) => Promise<void>;
};
export type DatabaseEventHandlers = Pick<AllDatabaseEventHandlers, "session.revoked" | "user.access_changed"> & Partial<Pick<AllDatabaseEventHandlers, "message.created" | "message.read">>;

// Database identifiers select a current-state check, never a room, browser
// event, role or unconditional disconnect. The manager uses the authentication
// store and the existing monitored registration snapshots for those checks.
const unreadInvalidation: UnreadCountChanged = Object.freeze({ version: 1 });

function invalidateUnread<Events extends EventContract<Events>>(connections: Pick<ConnectionManager<Events>, "emitToUser">, userId: string): void {
  // Production always supports its declared shared contract. Generic fixture
  // event maps may add test-only events without changing this fixed wire event.
  const emit = connections.emitToUser as ConnectionManager<ServerToClientEvents>["emitToUser"];
  emit(userId, "message:unread-count-changed", unreadInvalidation);
}

export async function invalidateConnectedUnreadCounts<Events extends EventContract<Events>>(connections: Pick<ConnectionManager<Events>, "emitToUser" | "getConnectedUserIds">, isStopping: () => boolean): Promise<void> {
  // This snapshot comes from the bounded trusted registration index, never a
  // message's recipient lookup. Ready/expiry/identity checks still precede emit.
  const users = connections.getConnectedUserIds();
  for (let offset = 0; offset < users.length && !isStopping(); offset += 100) {
    for (const userId of users.slice(offset, offset + 100)) {
      if (isStopping()) return;
      invalidateUnread(connections, userId);
    }
    if (offset + 100 < users.length) await setImmediate();
  }
}

export function createDatabaseEventHandlers<Events extends EventContract<Events>>(connections: ConnectionManager<Events>, messaging?: MessagingNotificationStore): DatabaseEventHandlers {
  return {
    "session.revoked": (event) => connections.revalidateSession(event.sessionId),
    "user.access_changed": async (event) => { await connections.revalidateUser(event.userId); if (messaging) invalidateUnread(connections, event.userId); },
    "message.created": async (event) => {
      if (!messaging) return;
      for (const userId of await messaging.messageCreatedRecipients(event.conversationId, event.messageId)) invalidateUnread(connections, userId);
    },
    "message.read": async (event) => {
      const userId = await messaging?.messageReadRecipient(event.conversationId, event.userId, event.sequence);
      if (userId) invalidateUnread(connections, userId);
    },
  };
}
