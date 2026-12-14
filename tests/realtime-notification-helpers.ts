import type { NotificationListener, NotificationListenerOptions } from "../realtime/src/notifications/types.js";

// Explicit fixture injection only. Production always constructs the dedicated
// PostgreSQL listener, including when a custom authentication store is supplied.
export class TestNotificationListener implements NotificationListener {
  private active = false;
  private available = true;
  constructor(private readonly options: NotificationListenerOptions) {}
  start() { if (!this.active) { this.active = true; void this.options.onSubscribed?.(); } }
  async stop() { this.active = false; }
  forceStop() { this.active = false; }
  isListening() { return this.active && this.available; }
  getState() { return this.active ? this.available ? "listening" as const : "unavailable" as const : "stopped" as const; }
  setAvailable(available: boolean) { const changed = available !== this.available; this.available = available; if (changed && available && this.active) void this.options.onSubscribed?.(); }
  getDiagnostics() {
    return { state: this.getState(), connectionGeneration: 0, connectionCount: this.active ? 1 : 0, retryAttempt: 0, nextRetryAt: null,
      notificationsReceived: 0, reconnectAttempts: 0, retryTimerActive: false, probeTimerActive: false };
  }
}

export const createTestNotificationListener = (options: NotificationListenerOptions): NotificationListener => new TestNotificationListener(options);
