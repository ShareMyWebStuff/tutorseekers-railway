import { parseDatabaseRealtimeNotification, validateDatabaseRealtimeEvent } from "../../../shared/realtime/database-events";
import type { DatabaseRealtimeEvent } from "../../../shared/realtime/database-event-types";
import type { Logger } from "../logger";
import type { DatabaseEventHandlers } from "./handlers";

export function createEventDispatcher(options: { handlers: DatabaseEventHandlers; concurrency: number; queueMax: number; reconcile(): Promise<void>; logger: Logger; now?: () => number }) {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 8 ||
      !Number.isSafeInteger(options.queueMax) || options.queueMax < 1 || options.queueMax > 10_000) throw new Error("Invalid event processing configuration.");
  const queue = new Map<string, DatabaseRealtimeEvent>();
  // Keep the union of changed routes for a waiting message. Keeping just
  // the last one loses updates when a viewer has blocked that last actor.
  const routes = new WeakMap<DatabaseRealtimeEvent, Set<string>>();
  const runningKeys = new Set<string>();
  const warnings = new Map<string, number>();
  const now = options.now ?? Date.now;
  let accepting = true;
  let active = 0;
  let reconciliationNeeded = false;
  let reconciling = false;
  let stopPromise: Promise<void> | undefined;
  let completeStop: (() => void) | undefined;
  const counters = { received: 0, processed: 0, rejected: 0, handlerFailures: 0, saturated: 0, reconciliations: 0 };
  const permissionCritical = (event: DatabaseRealtimeEvent) => event.type==="chat.room.reaction_eligibility_changed" || event.type === "chat.room.message_moderated" || event.type === "chat.moderation.case_changed" || event.type === "chat.moderation.investigator_withdrawn" || event.type === "chat.notifications.preference_changed" || event.type === "session.revoked" || event.type === "user.access_changed" ||
    event.type === "chat.room.access_changed" || event.type === "chat.room.membership_changed" || event.type === "chat.room.posting_changed" || event.type === "chat.room.account_changed" ||
    event.type === "conversation.capabilities_changed" || event.type === "presence.preference_changed" || event.type === "receipts.preference_changed";

  const warn = (event: string, reason?: string) => {
    const previous = warnings.get(event) ?? -Infinity;
    if (now() - previous < 30_000) return;
    warnings.set(event, now());
    options.logger.warn(event, reason ? { reason } : undefined);
  };
  const execute = async (event: DatabaseRealtimeEvent) => {
    switch (event.type) {
      case "chat.room.message_moderated": await options.handlers["chat.room.message_moderated"]?.(event); break;
      case "chat.moderation.case_changed": await options.handlers["chat.moderation.case_changed"]?.(event); break;
      case "chat.moderation.investigator_withdrawn": await options.handlers["chat.moderation.investigator_withdrawn"]?.(event); break;
      case "chat.notifications.preference_changed": await options.handlers["chat.notifications.preference_changed"]?.(event); break;
      case "chat.bookmarks.changed": await options.handlers[event.type]?.(event); break;
      case "chat.room.read_changed": await options.handlers["chat.room.read_changed"]?.(event); break;
      case "chat.room.attachment_withdrawn": await options.handlers[event.type]?.(event); break;
      case "chat.room.message_edited": await options.handlers[event.type]?.(event); break;
      case "chat.room.reaction_eligibility_changed": await options.handlers[event.type]?.(event); break;
      case "chat.room.reactions_changed": await options.handlers[event.type]?.(event,Array.from(routes.get(event)??[event.routeId])); break;
      case "chat.room.pins_changed": await options.handlers["chat.room.pins_changed"]?.(event); break;
      case "chat.room.message_created": await options.handlers["chat.room.message_created"]?.(event); break;
      case "chat.room.access_changed": await options.handlers["chat.room.access_changed"]?.(event); break;
      case "chat.room.membership_changed": await options.handlers["chat.room.membership_changed"]?.(event); break;
      case "chat.room.posting_changed": await options.handlers["chat.room.posting_changed"]?.(event); break;
      case "chat.room.account_changed": await options.handlers["chat.room.account_changed"]?.(event); break;
      case "session.revoked": await options.handlers["session.revoked"](event); break;
      case "user.access_changed": await options.handlers["user.access_changed"](event); break;
      case "message.created": await options.handlers["message.created"]?.(event); break;
      case "message.read": await options.handlers["message.read"]?.(event); break;
      case "conversation.archive_changed": await options.handlers["conversation.archive_changed"]?.(event); break;
      case "conversation.capabilities_changed": await options.handlers["conversation.capabilities_changed"]?.(event); break;
      case "presence.preference_changed": await options.handlers["presence.preference_changed"]?.(event); break;
      case "receipts.preference_changed": await options.handlers["receipts.preference_changed"]?.(event); break;
      case "message.receipts_changed": await options.handlers["message.receipts_changed"]?.(event); break;
    }
    counters.processed++;
  };
  const pump = () => {
    if (!accepting) { if (active === 0) completeStop?.(); return; }
    while (active < options.concurrency) {
      let task: (() => Promise<void>) | undefined;
      let key: string | undefined;
      if (reconciliationNeeded && !reconciling) {
        reconciliationNeeded = false;
        reconciling = true;
        task = async () => {
          options.logger.debug("notification_reconciliation_started");
          try { await options.reconcile(); counters.reconciliations++; options.logger.debug("notification_reconciliation_completed"); }
          finally { reconciling = false; }
        };
      } else {
        let entry: [string, DatabaseRealtimeEvent] | undefined;
        for (const candidate of queue) {
          if (runningKeys.has(candidate[0])) continue;
          entry ??= candidate;
          // Optional receipt bursts cannot queue known privacy or session
          // withdrawal behind every ordinary metadata change.
          if (permissionCritical(candidate[1])) { entry = candidate; break; }
        }
        if (!entry) break;
        key = entry[0];
        queue.delete(entry[0]);
        runningKeys.add(key);
        task = () => execute(entry[1]);
      }
      active++;
      void Promise.resolve().then(() => {
        if (accepting) return task();
        if (key === undefined) reconciling = false;
      }).catch(() => {
        counters.handlerFailures++;
        if (accepting && key !== undefined) reconciliationNeeded = true;
        warn("notification_handler_failed");
      })
        .finally(() => { if (key !== undefined) runningKeys.delete(key); active--; pump(); });
    }
  };
  const enqueue = (event: DatabaseRealtimeEvent): boolean => {
    if (!accepting) return false;
    // An ordinary route must never replace a waiting eligibility check.
    const key = event.type==="chat.bookmarks.changed" ? "bookmarks:"+event.userId :
      event.type==="chat.room.attachment_withdrawn" ? "withdrawn:"+event.messageId :
      event.type==="chat.room.message_edited" ? "edited:"+event.messageId :
      event.type==="chat.room.reaction_eligibility_changed" ? "reaction-access:"+event.messageId :
      event.type==="chat.room.reactions_changed" ? "reaction:"+event.messageId :
      event.type === "chat.room.pins_changed" ? "pin:"+event.messageId : event.type === "chat.room.message_moderated" ? `chat-moderated:${event.messageId}` : event.type === "chat.moderation.case_changed" ? `chat-case:${event.caseId}` : event.type === "chat.moderation.investigator_withdrawn" ? `chat-investigator:${event.userId}` : event.type === "chat.notifications.preference_changed" ? `group-pref:${event.userId}:${event.roomId}` : event.type === "chat.room.read_changed" ? `chat-room-read:${event.userId}` : event.type === "chat.room.message_created" ? `chat-room-message:${event.roomId}` : event.type === "chat.room.access_changed" ? `chat-room-access:${event.roomId}` : event.type === "chat.room.membership_changed" ? `chat-room-member:${event.roomId}:${event.userId}` : event.type === "chat.room.posting_changed" ? ["chat-room-posting",event.roomId,event.userId].join(":") : event.type === "chat.room.account_changed" ? `chat-room-account:${event.userId}` : event.type === "session.revoked" ? `session:${event.sessionId}` : event.type === "user.access_changed" ? `user:${event.userId}` : event.type === "presence.preference_changed" ? `presence-preference:${event.userId}` :
      event.type === "receipts.preference_changed" ? `receipt-preference:${event.userId}` : event.type === "message.receipts_changed" ? `receipts:${event.conversationId}:${event.userId}` :
      event.type === "message.created" ? `message-created:${event.messageId}` : event.type === "message.read" ? `message-read:${event.conversationId}:${event.userId}` : event.type === "conversation.archive_changed" ? `archive:${event.conversationId}:${event.userId}` : `capabilities:${event.conversationId}`;
    if (!queue.has(key) && queue.size >= options.queueMax) {
      counters.saturated++;
      reconciliationNeeded = true;
      warn("notification_queue_saturated");
      pump();
      return false;
    }
    // A signal received while its predecessor runs remains queued for a fresh
    // check. Only waiting work for the same target can safely be coalesced.
    if(event.type==="chat.room.reactions_changed"){
      const previous=queue.get(key);
      const batch=previous && routes.get(previous) || new Set<string>();
      if(batch.size>=256 && !batch.has(event.routeId)){
        counters.saturated++;
        reconciliationNeeded=true;
        pump();
        return false;
      }
      routes.set(event,batch.add(event.routeId));
    }
    queue.set(key, event);
    pump();
    return true;
  };
  return {
    receive(channel: unknown, payload: unknown): boolean {
      if (!accepting) return false;
      counters.received++;
      const parsed = parseDatabaseRealtimeNotification(channel, payload);
      if (!parsed.ok) { counters.rejected++; warn("notification_rejected", parsed.reason); return false; }
      return enqueue(parsed.event);
    },
    dispatch(event: DatabaseRealtimeEvent): boolean {
      if (!accepting) return false;
      const valid = validateDatabaseRealtimeEvent(event);
      if (!valid) { counters.rejected++; warn("notification_rejected", "invalid_event"); return false; }
      return enqueue(valid);
    },
    reconcile() { if (accepting) { reconciliationNeeded = true; pump(); } },
    getDiagnostics: () => Object.freeze({ ...counters, pending: queue.size, active, reconciling, reconciliationNeeded, accepting }),
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      accepting = false;
      queue.clear();
      reconciliationNeeded = false;
      stopPromise = new Promise<void>((resolve) => { completeStop = resolve; });
      if (active === 0) completeStop?.();
      return stopPromise;
    },
  };
}
