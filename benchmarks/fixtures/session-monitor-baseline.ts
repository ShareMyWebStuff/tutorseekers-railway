// Historical TS-RT-002 scheduler from commit a2c5e5864cc6f7719c50dc11b265738ec3d6d540.
// Benchmark fixture only. Imports relocated; algorithm deliberately unchanged.
import type { SocketData } from "../../shared/realtime";
import type { Logger } from "../../realtime/src/logger";
import type { AuthenticationStore } from "../../realtime/src/auth/store";

export interface MonitoredSocket {
  data: SocketData;
  connected: boolean;
  disconnect(close?: boolean): unknown;
  once(event: "disconnect", listener: () => void): unknown;
  off(event: "disconnect", listener: () => void): unknown;
}

export function createSessionMonitor(store: AuthenticationStore, options: { intervalMs: number; batchSize?: number; logger: Logger; now?: () => number }) {
  const now = options.now ?? Date.now;
  const batchSize = options.batchSize ?? 100;
  if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 1 || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("Invalid session monitoring configuration.");
  }
  const sessions = new Map<string, Set<MonitoredSocket>>();
  const removers = new Map<MonitoredSocket, () => void>();
  let stopped = false;
  let validationTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;

  const allSockets = () => [...sessions.values()].flatMap((sockets) => [...sockets]);
  const scheduleExpiry = () => {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    if (stopped || sessions.size === 0) return;
    let earliest = Infinity;
    for (const socket of allSockets()) earliest = Math.min(earliest, socket.data.sessionExpiresAt);
    // One timer enforces the earliest verified session deadline even while a
    // database validation query is pending. Never use a timer per connection.
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      expireKnownSessions();
      scheduleExpiry();
    }, Math.min(2_147_483_647, Math.max(1, earliest - now())));
  };
  const remove = (socket: MonitoredSocket) => {
    const removeListener = removers.get(socket);
    if (removeListener) socket.off("disconnect", removeListener);
    removers.delete(socket);
    const siblings = sessions.get(socket.data.sessionId);
    siblings?.delete(socket);
    if (siblings?.size === 0) sessions.delete(socket.data.sessionId);
    if (sessions.size === 0) {
      clearTimeout(validationTimer);
      validationTimer = undefined;
    }
    scheduleExpiry();
  };
  const disconnect = (socket: MonitoredSocket) => {
    remove(socket);
    if (socket.connected) socket.disconnect(true);
  };
  const expireKnownSessions = () => {
    for (const socket of allSockets()) {
      if (!socket.connected || socket.data.sessionExpiresAt <= now()) disconnect(socket);
    }
  };
  const scheduleValidation = () => {
    if (stopped || sessions.size === 0 || validationTimer || running) return;
    validationTimer = setTimeout(() => {
      validationTimer = undefined;
      void validateNow();
    }, options.intervalMs);
  };
  const validateNow = (): Promise<void> => {
    if (running) return running;
    clearTimeout(validationTimer);
    validationTimer = undefined;
    if (stopped || sessions.size === 0) return Promise.resolve();
    expireKnownSessions();
    const sessionIds = [...sessions.keys()];
    running = (async () => {
      for (let offset = 0; offset < sessionIds.length && !stopped; offset += batchSize) {
        const ids = sessionIds.slice(offset, offset + batchSize).filter((id) => sessions.has(id));
        if (ids.length === 0) continue;
        const verified = await store.validateSessions(ids);
        if (stopped) return;
        for (const sessionId of ids) {
          const identity = verified.get(sessionId);
          for (const socket of [...(sessions.get(sessionId) ?? [])]) {
            if (!identity || identity.sessionId !== sessionId || identity.userId !== socket.data.userId ||
                identity.role !== socket.data.role || identity.sessionExpiresAt <= now() || socket.data.sessionExpiresAt <= now()) {
              disconnect(socket);
            } else {
              socket.data.sessionExpiresAt = identity.sessionExpiresAt;
            }
          }
        }
        scheduleExpiry();
      }
    })().catch(() => {
      // A database outage cannot leave stale authenticated sockets trusted.
      // Disconnect all tracked clients on the first failed validation run.
      options.logger.warn("session_validation_unavailable");
      for (const socket of allSockets()) disconnect(socket);
    }).finally(() => {
      running = undefined;
      scheduleValidation();
    });
    return running;
  };

  return {
    add(socket: MonitoredSocket): void {
      if (stopped || !socket.connected || socket.data.sessionExpiresAt <= now()) {
        if (socket.connected) socket.disconnect(true);
        return;
      }
      if (removers.has(socket)) return;
      const siblings = sessions.get(socket.data.sessionId) ?? new Set<MonitoredSocket>();
      siblings.add(socket);
      sessions.set(socket.data.sessionId, siblings);
      const onDisconnect = () => remove(socket);
      removers.set(socket, onDisconnect);
      socket.once("disconnect", onDisconnect);
      scheduleExpiry();
      scheduleValidation();
    },
    validateNow,
    async stop(): Promise<void> {
      stopped = true;
      clearTimeout(validationTimer);
      clearTimeout(expiryTimer);
      validationTimer = undefined;
      expiryTimer = undefined;
      for (const [socket, listener] of removers) socket.off("disconnect", listener);
      removers.clear();
      sessions.clear();
      await running;
    },
  };
}
