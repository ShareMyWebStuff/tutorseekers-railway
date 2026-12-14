import type { SocketData } from "../../../shared/realtime";
import type { Logger } from "../logger";
import type { AuthenticationStore } from "./store";
import { ExpiryQueue } from "./expiry-queue";

export interface MonitoredSocket {
  data: SocketData;
  connected: boolean;
  disconnect(close?: boolean): unknown;
  once(event: "disconnect", listener: () => void): unknown;
  off(event: "disconnect", listener: () => void): unknown;
}

type Registration = {
  socket: MonitoredSocket;
  userId: string;
  sessionId: string;
  role: SocketData["role"];
  authenticatedAt: number;
  deadline: number;
  onDisconnect: () => void;
};

export function createSessionMonitor(store: AuthenticationStore, options: { intervalMs: number; batchSize?: number; logger: Logger; now?: () => number }) {
  const now = options.now ?? Date.now;
  const batchSize = options.batchSize ?? 100;
  if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 1 || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("Invalid session monitoring configuration.");
  }
  const sessions = new Map<string, Set<Registration>>();
  const registrations = new Map<MonitoredSocket, Registration>();
  const expiries = new ExpiryQueue<Registration>();
  let stopped = false;
  let validationTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduledDeadline: number | undefined;
  let expiryTimerSchedules = 0;
  let running: Promise<void> | undefined;
  let mutationDepth = 0;

  const scheduleExpiry = () => {
    const next = stopped ? undefined : expiries.peek()?.deadline;
    if (expiryTimer && scheduledDeadline === next) return;
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    scheduledDeadline = undefined;
    if (next === undefined) return;
    scheduledDeadline = next;
    expiryTimerSchedules++;
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      scheduledDeadline = undefined;
      expireKnownSessions();
    }, Math.min(2_147_483_647, Math.max(1, next - now())));
  };
  const scheduleValidation = () => {
    if (stopped || registrations.size === 0 || validationTimer || running) return;
    validationTimer = setTimeout(() => {
      validationTimer = undefined;
      void validateNow();
    }, options.intervalMs);
  };
  const refreshSchedules = () => {
    if (mutationDepth > 0) return;
    if (registrations.size === 0) {
      clearTimeout(validationTimer);
      validationTimer = undefined;
    }
    scheduleExpiry();
    scheduleValidation();
  };
  const mutate = <Result>(operation: () => Result): Result => {
    mutationDepth++;
    try { return operation(); }
    finally { mutationDepth--; refreshSchedules(); }
  };
  const removeRegistration = (entry: Registration) => {
    if (registrations.get(entry.socket) !== entry) return;
    registrations.delete(entry.socket);
    entry.socket.off("disconnect", entry.onDisconnect);
    const siblings = sessions.get(entry.sessionId);
    siblings?.delete(entry);
    if (siblings?.size === 0) sessions.delete(entry.sessionId);
    expiries.delete(entry);
  };
  const remove = (socket: MonitoredSocket) => {
    const entry = registrations.get(socket);
    if (entry) mutate(() => removeRegistration(entry));
  };
  const disconnect = (entry: Registration) => {
    removeRegistration(entry);
    if (!entry.socket.connected) return;
    try { entry.socket.disconnect(true); }
    catch { options.logger.warn("session_disconnect_failed"); }
  };
  const expireKnownSessions = () => {
    let expired = 0;
    mutate(() => {
      let next = expiries.peek();
      while (next && next.deadline <= now()) {
        disconnect(next.key);
        expired++;
        next = expiries.peek();
      }
    });
    if (expired > 0) options.logger.debug("sessions_expired", { connections: expired });
  };
  const clearState = () => {
    clearTimeout(validationTimer);
    clearTimeout(expiryTimer);
    validationTimer = undefined;
    expiryTimer = undefined;
    scheduledDeadline = undefined;
    for (const entry of registrations.values()) entry.socket.off("disconnect", entry.onDisconnect);
    registrations.clear();
    sessions.clear();
    expiries.clear();
  };
  const matchesRegistration = (entry: Registration) => {
    const data = entry.socket.data;
    return data !== null && typeof data === "object" && data.userId === entry.userId && data.sessionId === entry.sessionId && data.role === entry.role &&
      data.authenticatedAt === entry.authenticatedAt && data.sessionExpiresAt === entry.deadline;
  };
  const isCurrent = (socket: MonitoredSocket): boolean => {
    const entry = registrations.get(socket);
    return !stopped && socket.connected && entry !== undefined && matchesRegistration(entry) && entry.deadline > now();
  };
  const validateNow = (): Promise<void> => {
    if (running) return running;
    clearTimeout(validationTimer);
    validationTimer = undefined;
    if (stopped || registrations.size === 0) return Promise.resolve();
    expireKnownSessions();
    const sessionIds = [...sessions.keys()];
    running = (async () => {
      for (let offset = 0; offset < sessionIds.length && !stopped; offset += batchSize) {
        // Snapshot registrations, not just IDs, before awaiting the DB. A later
        // connection cannot be updated/revoked by this older query response.
        const batch = new Map<string, Registration[]>();
        for (const id of sessionIds.slice(offset, offset + batchSize)) {
          const entries = sessions.get(id);
          if (entries?.size) batch.set(id, [...entries]);
        }
        if (batch.size === 0) continue;
        const verified = await store.validateSessions([...batch.keys()]);
        if (stopped) return;
        mutate(() => {
          for (const [sessionId, entries] of batch) {
            const identity = verified.get(sessionId);
            for (const entry of entries) {
              if (registrations.get(entry.socket) !== entry) continue;
              if (!entry.socket.connected || !matchesRegistration(entry) || !identity || identity.sessionId !== sessionId ||
                  identity.userId !== entry.userId || identity.role !== entry.role ||
                  !Number.isFinite(identity.sessionExpiresAt) || identity.sessionExpiresAt <= now() || entry.deadline <= now()) {
                disconnect(entry);
              } else {
                entry.deadline = identity.sessionExpiresAt;
                entry.socket.data.sessionExpiresAt = entry.deadline;
                expiries.set(entry, entry.deadline);
              }
            }
          }
        });
      }
    })().catch(() => {
      // Clear indexes/listeners once before disconnection. Later disconnect
      // callbacks are no-ops rather than rescanning all remaining peers.
      options.logger.warn("session_validation_unavailable");
      const affected = [...registrations.keys()];
      clearState();
      for (const socket of affected) {
        if (socket.connected) {
          try { socket.disconnect(true); }
          catch { options.logger.warn("session_disconnect_failed"); }
        }
      }
    }).finally(() => {
      running = undefined;
      refreshSchedules();
    });
    return running;
  };

  return {
    add(socket: MonitoredSocket): void {
      if (stopped || !socket.connected || !Number.isFinite(socket.data.sessionExpiresAt) || socket.data.sessionExpiresAt <= now()) {
        if (socket.connected) socket.disconnect(true);
        return;
      }
      if (registrations.has(socket)) return;
      const entry: Registration = {
        socket,
        userId: socket.data.userId,
        sessionId: socket.data.sessionId,
        role: socket.data.role,
        authenticatedAt: socket.data.authenticatedAt,
        deadline: socket.data.sessionExpiresAt,
        onDisconnect: () => remove(socket),
      };
      mutate(() => {
        registrations.set(socket, entry);
        const siblings = sessions.get(entry.sessionId) ?? new Set<Registration>();
        siblings.add(entry);
        sessions.set(entry.sessionId, siblings);
        socket.once("disconnect", entry.onDisconnect);
        expiries.set(entry, entry.deadline);
      });
    },
    remove,
    batch: mutate,
    isCurrent,
    validateNow,
    getDiagnostics() {
      return Object.freeze({
        socketCount: registrations.size,
        sessionCount: sessions.size,
        expiryCount: expiries.size,
        validationTimerActive: validationTimer !== undefined,
        expiryTimerActive: expiryTimer !== undefined,
        expiryTimerSchedules,
        expiryComparisons: expiries.comparisonCount,
      });
    },
    async stop(): Promise<void> {
      stopped = true;
      clearState();
      await running;
    },
  };
}
