import type { DatabaseRealtimeEvent } from "../../../shared/realtime/database-event-types";
import type { ConnectionManager } from "../connections/connection-manager";
import type { EventContract } from "../connections/types";
import type { ServerToClientEvents, UnreadCountChanged } from "../../../shared/realtime";
import type { MessagingNotificationStore } from "./messaging-store";
import { setImmediate } from "node:timers/promises";

type AllDatabaseEventHandlers = {
  [Type in DatabaseRealtimeEvent["type"]]: (event: Extract<DatabaseRealtimeEvent, { type: Type }>, routes?:readonly string[]) => Promise<void>;
};
export type DatabaseEventHandlers = Pick<AllDatabaseEventHandlers, "session.revoked" | "user.access_changed"> & Partial<Omit<AllDatabaseEventHandlers, "session.revoked" | "user.access_changed">>;

// Database identifiers select a current-state check, never a room, browser
// event, role or unconditional disconnect. The manager uses the authentication
// store and the existing monitored registration snapshots for those checks.
const unreadInvalidation: UnreadCountChanged = Object.freeze({ version: 1 });
const workspaceInvalidation = Object.freeze({ version: 1 as const, conversationId: null });

function emitPrivate<Events extends EventContract<Events>, Event extends keyof ServerToClientEvents>(connections: Pick<ConnectionManager<Events>, "emitToUser">, userId: string, event: Event, ...args: Parameters<ServerToClientEvents[Event]>): void {
  const emit = connections.emitToUser as ConnectionManager<ServerToClientEvents>["emitToUser"];
  emit(userId, event, ...args);
}

function invalidateUnread<Events extends EventContract<Events>>(connections: Pick<ConnectionManager<Events>, "emitToUser">, userId: string): void {
  // Production always supports its declared shared contract. Generic fixture
  // event maps may add test-only events without changing this fixed wire event.
  emitPrivate(connections, userId, "message:unread-count-changed", unreadInvalidation);
}

export async function invalidateConnectedUnreadCounts<Events extends EventContract<Events>>(connections: Pick<ConnectionManager<Events>, "emitToUser" | "getConnectedUserIds">, isStopping: () => boolean): Promise<void> {
  // This snapshot comes from the bounded trusted registration index, never a
  // message's recipient lookup. Ready/expiry/identity checks still precede emit.
  const users = connections.getConnectedUserIds();
  for (let offset = 0; offset < users.length && !isStopping(); offset += 100) {
    for (const userId of users.slice(offset, offset + 100)) {
      if (isStopping()) return;
      invalidateUnread(connections, userId);
      emitPrivate(connections, userId, "conversation:changed", workspaceInvalidation);
    }
    if (offset + 100 < users.length) await setImmediate();
  }
}

export function createDatabaseEventHandlers<Events extends EventContract<Events>>(connections: ConnectionManager<Events>, messaging?: MessagingNotificationStore): DatabaseEventHandlers {
  const reset = async (users: readonly string[]) => {
    for (let index = 0; index < users.length; index++) {
      emitPrivate(connections, users[index], "conversation:receipts-changed", { version: 1, conversationId: null, reset: true });
      if (index % 100 === 99) await setImmediate();
    }
  };
  const resetRelated = async (userId: string) => {
    if (messaging?.receiptRelatedUserIds) await reset(await messaging.receiptRelatedUserIds(userId, connections.getConnectedUserIds()));
  };
  return {
    "session.revoked": (event) => connections.revalidateSession(event.sessionId),
    "user.access_changed": async (event) => { await connections.revalidateUser(event.userId); if (messaging) { invalidateUnread(connections, event.userId); emitPrivate(connections, event.userId, "conversation:changed", workspaceInvalidation); await resetRelated(event.userId); } },
    "message.receipts_changed": async (event) => {
      const users = await messaging?.receiptChangeRecipients?.(event.conversationId, event.userId);
      for (const userId of users ?? []) emitPrivate(connections, userId, "conversation:receipts-changed", { version: 1, conversationId: event.conversationId, reset: false });
    },
    "receipts.preference_changed": async (event) => {
      // Clear former public metadata before obtaining any replacement state.
      await resetRelated(event.userId);
      const own = await messaging?.receiptPreferenceState?.(event.userId);
      if (own) emitPrivate(connections, event.userId, "receipts:preference", own);
    },
    "message.created": async (event) => {
      if (!messaging) return;
      const current = await messaging.messageCreatedState(event.conversationId, event.messageId);
      if (!current) return;
      const payload = Object.freeze({ version: 1 as const, conversationId: current.conversationId, messageId: current.messageId, sequence: current.sequence });
      for (const userId of current.participantUserIds) {
        emitPrivate(connections, userId, "message:created", payload);
        if (userId !== current.senderUserId) invalidateUnread(connections, userId);
      }
    },
    "message.read": async (event) => {
      const current = await messaging?.messageReadState(event.conversationId, event.userId, event.sequence);
      if (current) {
        invalidateUnread(connections, current.userId);
        emitPrivate(connections, current.userId, "conversation:read-position-changed", { version: 1, conversationId: current.conversationId, sequence: current.sequence });
      }
    },
    "conversation.archive_changed": async (event) => {
      const userId = await messaging?.archiveRecipient(event.conversationId, event.userId);
      if (userId) emitPrivate(connections, userId, "conversation:changed", { version: 1, conversationId: event.conversationId });
    },
    "conversation.capabilities_changed": async (event) => {
      const users = await messaging?.conversationCapabilityRecipients(event.conversationId);
      for (const userId of users ?? []) emitPrivate(connections, userId, "conversation:changed", { version: 1, conversationId: event.conversationId });
      if (messaging?.receiptResetRecipients) await reset(await messaging.receiptResetRecipients(event.conversationId));
    },
  };
}
