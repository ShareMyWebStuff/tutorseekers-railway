import type { Logger } from "../logger";

export type NotificationMessage = Readonly<{ channel: string; payload?: string }>;
export type NotificationListenerState = "stopped" | "connecting" | "listening" | "reconnecting" | "unavailable" | "shutting_down";
export type NotificationTimer = ReturnType<typeof setTimeout> | number;
export type NotificationClock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): NotificationTimer;
  clearTimeout(timer: NotificationTimer): void;
};

// The adapter owns a dedicated session. Destroy must synchronously retire its
// transport so an obsolete connection cannot remain subscribed during recovery.
export interface NotificationClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<unknown>;
  destroy(): void;
  on(event: "notification", callback: (message: NotificationMessage) => void): unknown;
  on(event: "error" | "end", callback: () => void): unknown;
  off(event: "notification", callback: (message: NotificationMessage) => void): unknown;
  off(event: "error" | "end", callback: () => void): unknown;
}

export type NotificationConnectionOptions = Readonly<{ databaseUrl: string; connectTimeoutMs: number }>;
export type NotificationListenerOptions = NotificationConnectionOptions & {
  retryMaxMs: number;
  logger: Logger;
  onNotification(message: NotificationMessage): void;
  onSubscribed?(): void | Promise<void>;
  onUnavailable?(): void;
  createClient?(options: NotificationConnectionOptions): NotificationClient;
  clock?: NotificationClock;
  random?: () => number;
};

export type NotificationListenerDiagnostics = Readonly<{
  state: NotificationListenerState;
  connectionGeneration: number;
  connectionCount: number;
  retryAttempt: number;
  nextRetryAt: number | null;
  notificationsReceived: number;
  reconnectAttempts: number;
  retryTimerActive: boolean;
  probeTimerActive: boolean;
}>;

export interface NotificationListener {
  start(): void;
  stop(): Promise<void>;
  forceStop(): void;
  isListening(): boolean;
  getState(): NotificationListenerState;
  getDiagnostics(): NotificationListenerDiagnostics;
}
