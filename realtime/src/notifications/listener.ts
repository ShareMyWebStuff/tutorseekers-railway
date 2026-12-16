import { Client } from "pg";
import { realtimeNotificationChannel } from "../../../shared/realtime/database-events";
import { notificationRetryDelayMs } from "./retry";
import type {
  NotificationClient, NotificationClock, NotificationConnectionOptions, NotificationListener,
  NotificationListenerOptions, NotificationListenerState, NotificationMessage, NotificationTimer,
} from "./types";

export type { NotificationClient, NotificationListener, NotificationListenerOptions } from "./types";

const probeIntervalMs = 30_000;
const stableConnectionMs = 10_000;
const diagnosticIntervalMs = 30_000;

export function createPostgresNotificationClient(options: NotificationConnectionOptions): NotificationClient {
  const url = new URL(options.databaseUrl);
  // URL options may override pg config. Our outer deadline also covers connect,
  // subscription and liveness queries regardless of driver/server settings.
  url.searchParams.set("query_timeout", String(options.connectTimeoutMs));
  url.searchParams.set("statement_timeout", String(options.connectTimeoutMs));
  const client = new Client({
    connectionString: url.toString(),
    application_name: "tutorseekers-realtime-listener",
    connectionTimeoutMillis: options.connectTimeoutMs,
    query_timeout: options.connectTimeoutMs,
    statement_timeout: options.connectTimeoutMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  return {
    connect: () => client.connect(),
    query: (sql) => client.query(sql),
    end: () => client.end(),
    destroy: () => { client.connection.stream.destroy(); },
    on(event, callback) { client.on(event, callback); },
    off(event, callback) { client.off(event, callback); },
  };
}

export function createNotificationListener(options: NotificationListenerOptions): NotificationListener {
  if (!Number.isSafeInteger(options.connectTimeoutMs) || options.connectTimeoutMs < 1 || options.connectTimeoutMs > 60_000) throw new Error("Invalid listener connection deadline.");
  notificationRetryDelayMs(1, options.retryMaxMs, () => 0);
  const clock: NotificationClock = options.clock ?? {
    now: Date.now,
    setTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: (timer) => clearTimeout(timer),
  };
  const createClient = options.createClient ?? createPostgresNotificationClient;
  const lastDiagnostics = new Map<string, number>();
  const retired = new Set<Context>();
  let active = false;
  let state: NotificationListenerState = "stopped";
  let generation = 0;
  let retryAttempt = 0;
  let reconnectAttempts = 0;
  let received = 0;
  let nextRetryAt: number | null = null;
  let current: Context | undefined;
  let retryTimer: NotificationTimer | undefined;
  let probeTimer: NotificationTimer | undefined;
  let stableTimer: NotificationTimer | undefined;
  let stopping: Promise<void> | undefined;

  type Context = {
    generation: number;
    client: NotificationClient;
    phase: "connecting" | "subscribing" | "listening";
    cleanup(): void;
    cancelOperation?: () => void;
    closing?: Promise<void>;
    finishClose?: () => void;
  };

  const log = (level: "debug" | "info" | "warn", event: string, fields?: Readonly<Record<string, number>>) => {
    const previous = lastDiagnostics.get(event);
    if (previous !== undefined && clock.now() - previous < diagnosticIntervalMs) return;
    lastDiagnostics.set(event, clock.now());
    options.logger[level](event, fields);
  };
  const owns = (context: Context) => active && current === context && context.generation === generation;
  const clearTimers = () => {
    if (retryTimer !== undefined) clock.clearTimeout(retryTimer);
    if (probeTimer !== undefined) clock.clearTimeout(probeTimer);
    if (stableTimer !== undefined) clock.clearTimeout(stableTimer);
    retryTimer = probeTimer = stableTimer = undefined;
    nextRetryAt = null;
  };

  const retire = (context: Context): Promise<void> => {
    if (context.closing) return context.closing;
    context.cancelOperation?.();
    context.cancelOperation = undefined;
    context.cleanup();
    // Retire first, then wait for pg to finish its own teardown. No replacement
    // attempt is allowed while a live transport remains subscribed.
    try { context.client.destroy(); } catch { log("warn", "listener_cleanup_failed"); }
    retired.add(context);
    context.closing = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        context.finishClose = undefined;
        retired.delete(context);
        resolve();
      };
      const timer = clock.setTimeout(finish, options.connectTimeoutMs);
      context.finishClose = finish;
      void Promise.resolve().then(() => context.client.end()).then(finish, finish);
    });
    return context.closing;
  };

  const operation = <Result>(context: Context, perform: () => Promise<Result>): Promise<Result> => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: { value: Result } | null) => {
      if (settled) return;
      settled = true;
      clock.clearTimeout(timer);
      context.cancelOperation = undefined;
      if (result) resolve(result.value);
      else reject(new Error("Notification listener operation unavailable."));
    };
    const timer = clock.setTimeout(() => finish(null), options.connectTimeoutMs);
    context.cancelOperation = () => finish(null);
    void Promise.resolve().then(() => {
      if (!owns(context)) throw new Error("Obsolete notification listener operation.");
      return perform();
    }).then((value) => finish({ value }), () => finish(null));
  });

  const retry = () => {
    if (!active || current || retryTimer !== undefined) return;
    retryAttempt++;
    const delay = notificationRetryDelayMs(retryAttempt, options.retryMaxMs, options.random);
    nextRetryAt = clock.now() + delay;
    state = "reconnecting";
    log("warn", "listener_reconnection_scheduled", { delayMs: delay, attempt: retryAttempt });
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined;
      nextRetryAt = null;
      begin();
    }, delay);
  };

  const lost = (context: Context) => {
    if (!owns(context)) return;
    state = "unavailable";
    current = undefined;
    options.onUnavailable?.();
    generation++;
    clearTimers();
    log("warn", context.phase === "subscribing" ? "listener_subscription_failed" : "listener_connection_lost");
    const retiredGeneration = generation;
    void retire(context).then(() => {
      if (active && generation === retiredGeneration) retry();
    });
  };

  const scheduleProbe = (context: Context) => {
    if (!owns(context)) return;
    probeTimer = clock.setTimeout(() => {
      probeTimer = undefined;
      // This inexpensive liveness query is not application-event polling.
      // It bounds detection of half-open sessions even without TCP errors.
      void operation(context, () => context.client.query("SELECT 1")).then(() => {
        if (owns(context)) scheduleProbe(context);
      }, () => lost(context));
    }, probeIntervalMs);
  };

  function begin(): void {
    if (!active || current || stopping) return;
    state = retryAttempt === 0 ? "connecting" : "reconnecting";
    if (retryAttempt > 0) reconnectAttempts++;
    let client: NotificationClient;
    try { client = createClient({ databaseUrl: options.databaseUrl, connectTimeoutMs: options.connectTimeoutMs }); }
    catch { state = "unavailable"; log("warn", "listener_connection_lost"); retry(); return; }
    const context: Context = { generation: ++generation, client, phase: "connecting", cleanup: () => undefined };
    current = context;
    const onLost = () => lost(context);
    const onNotification = (message: NotificationMessage) => {
      if (!owns(context) || context.phase === "connecting" || message.channel !== realtimeNotificationChannel) return;
      received++;
      try { options.onNotification(message); }
      catch { log("warn", "listener_notification_failed"); }
    };
    // Keep an inert error handler on a retired EventEmitter. A late transport
    // error must never become an unhandled Node error after our owner unbinds.
    const ignoreError = () => undefined;
    client.on("error", onLost);
    client.on("end", onLost);
    client.on("notification", onNotification);
    context.cleanup = () => {
      client.on("error", ignoreError);
      client.off("error", onLost);
      client.off("end", onLost);
      client.off("notification", onNotification);
    };
    void operation(context, () => client.connect()).then(async () => {
      if (!owns(context)) return;
      context.phase = "subscribing";
      await operation(context, () => client.query(`LISTEN ${realtimeNotificationChannel}`));
      if (!owns(context)) return;
      context.phase = "listening";
      state = "listening";
      log("info", "listener_subscribed");
      stableTimer = clock.setTimeout(() => { stableTimer = undefined; if (owns(context)) retryAttempt = 0; }, stableConnectionMs);
      scheduleProbe(context);
      void Promise.resolve().then(() => {
        if (owns(context)) return options.onSubscribed?.();
      }).catch(() => log("warn", "listener_subscription_hook_failed"));
    }).catch(() => lost(context));
  }

  return {
    start() {
      if (active || stopping) return;
      active = true;
      retryAttempt = 0;
      log("info", "listener_starting");
      begin();
    },
    stop() {
      if (stopping) return stopping;
      if (!active && !current && retired.size === 0) { state = "stopped"; return Promise.resolve(); }
      active = false;
      generation++;
      state = "shutting_down";
      clearTimers();
      const obsolete = current;
      current = undefined;
      const pending = [...retired].map((context) => context.closing);
      if (obsolete) pending.push(retire(obsolete));
      stopping = Promise.all(pending).then(() => {
        state = "stopped";
        stopping = undefined;
        log("info", "listener_stopped");
      });
      return stopping;
    },
    forceStop() {
      active = false;
      generation++;
      clearTimers();
      const obsolete = current;
      current = undefined;
      if (obsolete) void retire(obsolete);
      for (const context of retired) {
        try { context.client.destroy(); } catch { /* The global deadline remains authoritative. */ }
        context.finishClose?.();
      }
      state = "stopped";
    },
    isListening: () => active && state === "listening" && current?.phase === "listening",
    getState: () => state,
    getDiagnostics: () => Object.freeze({
      state, connectionGeneration: generation, connectionCount: current ? 1 : 0,
      retryAttempt, nextRetryAt, notificationsReceived: received, reconnectAttempts,
      retryTimerActive: retryTimer !== undefined, probeTimerActive: probeTimer !== undefined,
    }),
  };
}
