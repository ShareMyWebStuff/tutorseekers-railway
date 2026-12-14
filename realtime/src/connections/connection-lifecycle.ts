import { isAccountRole } from "../../../shared/account-roles";
import type { SocketData } from "../../../shared/realtime";
import type { createSessionMonitor } from "../auth/session-monitor";
import { socketAuthenticationError } from "../auth/errors";
import type { Logger } from "../logger";
import type { AuthenticationStore } from "../auth/store";
import { getSessionRoom, getUserRoom } from "./rooms";
import type { AuthenticatedSocket, EventContract } from "./types";

type Monitor = ReturnType<typeof createSessionMonitor>;
type Registration = {
  identity: Readonly<SocketData>;
  phase: "pending" | "prepared" | "ready" | "closed";
  userRoom: string;
  sessionRoom: string;
  result: Promise<void>;
  cancel: () => void;
  releasePending: () => void;
  disposeHandlers?: () => void;
  disposeDisconnect?: () => void;
  validation?: Promise<void>;
};

function snapshotIdentity(data: SocketData): Readonly<SocketData> {
  getUserRoom(data.userId);
  getSessionRoom(data.sessionId);
  if (!isAccountRole(data.role) || !Number.isSafeInteger(data.authenticatedAt) || data.authenticatedAt < 0 ||
      data.authenticatedAt > Date.now() || !Number.isSafeInteger(data.sessionExpiresAt) ||
      data.sessionExpiresAt <= Date.now() || data.sessionExpiresAt <= data.authenticatedAt) {
    throw socketAuthenticationError("AUTH_INVALID");
  }
  return Object.freeze({ userId: data.userId, sessionId: data.sessionId, role: data.role, authenticatedAt: data.authenticatedAt, sessionExpiresAt: data.sessionExpiresAt });
}

export function createConnectionLifecycle<Events extends EventContract<Events>>(monitor: Monitor, options: { timeoutMs: number; isShuttingDown: () => boolean; logger: Logger }) {
  // Adapter rooms remain the connection index. This weak state records only
  // readiness/cleanup, while pending registrations can be cancelled on shutdown.
  const states = new WeakMap<AuthenticatedSocket<Events>, Registration>();
  const pending = new Map<string, { socket: AuthenticatedSocket<Events>; record: Registration }>();
  let stopped = false;
  const closeTransport = (socket: AuthenticatedSocket<Events>) => {
    try { socket.conn.close(true); } catch { options.logger.warn("connection_transport_cleanup_failed"); }
  };

  const unchangedIdentity = (socket: AuthenticatedSocket<Events>, record: Registration) => {
    const { identity } = record;
    return socket.data.userId === identity.userId && socket.data.sessionId === identity.sessionId &&
      socket.data.role === identity.role && socket.data.authenticatedAt === identity.authenticatedAt;
  };
  const rollbackRooms = async (socket: AuthenticatedSocket<Events>, record: Registration) => {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => socket.leave(record.userRoom)),
      Promise.resolve().then(() => socket.leave(record.sessionRoom)),
    ]);
    if (results.some((result) => result.status === "rejected")) options.logger.warn("connection_cleanup_failed");
  };
  const remove = (socket: AuthenticatedSocket<Events>, leaveRooms = true) => {
    const record = states.get(socket);
    if (!record || record.phase === "closed") return;
    record.phase = "closed";
    states.delete(socket);
    record.releasePending();
    record.cancel();
    monitor.remove(socket);
    try { record.disposeDisconnect?.(); record.disposeHandlers?.(); }
    catch { options.logger.warn("connection_cleanup_failed"); }
    if (leaveRooms) void rollbackRooms(socket, record);
  };

  return {
    register(socket: AuthenticatedSocket<Events>): Promise<void> {
      const previous = states.get(socket);
      if (previous) {
        if (previous.phase === "ready" && (!unchangedIdentity(socket, previous) || !monitor.isCurrent(socket))) {
          remove(socket);
          closeTransport(socket);
          return Promise.reject(socketAuthenticationError("AUTH_INVALID"));
        }
        return previous.result;
      }
      if (stopped || options.isShuttingDown() || socket.conn.readyState !== "open") return Promise.reject(socketAuthenticationError("AUTH_UNAVAILABLE"));
      let identity: Readonly<SocketData>;
      try { identity = snapshotIdentity(socket.data); }
      catch { return Promise.reject(socketAuthenticationError("AUTH_INVALID")); }

      let rejectPending: (error: Error) => void = () => undefined;
      const cancelled = new Promise<void>((_resolve, reject) => { rejectPending = reject; });
      const onClose = () => remove(socket);
      const timer = setTimeout(() => {
        options.logger.debug("connection_initialisation_timeout");
        remove(socket);
        closeTransport(socket);
      }, options.timeoutMs);
      const record: Registration = {
        identity, phase: "pending", userRoom: getUserRoom(identity.userId), sessionRoom: getSessionRoom(identity.sessionId),
        result: Promise.resolve(),
        cancel: () => rejectPending(socketAuthenticationError("AUTH_UNAVAILABLE")),
        releasePending() {
          clearTimeout(timer);
          socket.conn.off("close", onClose);
          if (pending.get(socket.id)?.record === record) pending.delete(socket.id);
        },
      };
      states.set(socket, record);
      pending.set(socket.id, { socket, record });
      socket.conn.once("close", onClose);
      const initialise = (async () => {
        try {
          await socket.join([record.userRoom, record.sessionRoom]);
          // An invalidation can arrive after ticket authentication, while the
          // adapter is still joining rooms. Do not activate that older identity
          // before every newer authoritative check has completed.
          while (record.validation && record.phase !== "closed") await record.validation;
          if (record.phase === "closed" || stopped || options.isShuttingDown() || socket.conn.readyState !== "open" ||
              !unchangedIdentity(socket, record) || socket.data.sessionExpiresAt !== identity.sessionExpiresAt || identity.sessionExpiresAt <= Date.now()) {
            throw socketAuthenticationError("AUTH_INVALID");
          }
          record.phase = "prepared";
        } finally {
          // An adapter can resolve after cancellation. Remove memberships that
          // appeared late as well as the partial state removed at cancellation.
          if (record.phase === "closed") await rollbackRooms(socket, record);
        }
      })();
      record.result = Promise.race([initialise, cancelled]).catch(() => {
        remove(socket);
        options.logger.warn("connection_initialisation_failed");
        throw socketAuthenticationError("AUTH_UNAVAILABLE");
      });
      return record.result;
    },
    activate(socket: AuthenticatedSocket<Events>, registerHandlers: (socket: AuthenticatedSocket<Events>) => () => void): boolean {
      const record = states.get(socket);
      if (record?.phase === "ready") return true;
      if (!record || record.phase !== "prepared" || record.validation || stopped || options.isShuttingDown() || !socket.connected ||
          !unchangedIdentity(socket, record) || socket.data.sessionExpiresAt !== record.identity.sessionExpiresAt || record.identity.sessionExpiresAt <= Date.now()) {
        remove(socket);
        try { socket.disconnect(true); } catch { closeTransport(socket); }
        return false;
      }
      try {
        monitor.add(socket);
        if (!monitor.isCurrent(socket)) throw new Error("Invalid monitored connection.");
        record.disposeHandlers = registerHandlers(socket);
        const onDisconnect = () => remove(socket, false); // Socket.IO already removed its rooms.
        record.disposeDisconnect = () => socket.off("disconnect", onDisconnect);
        socket.once("disconnect", onDisconnect);
        record.phase = "ready";
        record.releasePending();
        return true;
      } catch {
        remove(socket);
        try { socket.disconnect(true); } catch { closeTransport(socket); }
        options.logger.warn("connection_registration_failed");
        return false;
      }
    },
    isReady(socket: AuthenticatedSocket<Events>): boolean {
      const record = states.get(socket);
      return !stopped && !options.isShuttingDown() && record?.phase === "ready" && socket.connected &&
        unchangedIdentity(socket, record) && monitor.isCurrent(socket);
    },
    remove,
    getPending(socketId: string): AuthenticatedSocket<Events> | undefined {
      return pending.get(socketId)?.socket;
    },
    async revalidatePending(target: { userId: string } | { sessionId: string }, validate: AuthenticationStore["validateSessions"]): Promise<void> {
      const snapshot = [...pending.values()].filter(({ record }) => "userId" in target ? record.identity.userId === target.userId : record.identity.sessionId === target.sessionId);
      const ids = [...new Set(snapshot.map(({ record }) => record.identity.sessionId))];
      if (ids.length === 0) return;
      const validation = Promise.resolve().then(async () => {
        for (let offset = 0; offset < ids.length && !stopped && !options.isShuttingDown(); offset += 100) {
          const batch = ids.slice(offset, offset + 100);
          let verified: Awaited<ReturnType<typeof validate>>;
          try { verified = await validate(batch); }
          catch { verified = new Map(); }
          if (stopped || options.isShuttingDown()) return;
          for (const { socket, record } of snapshot) {
            if (!batch.includes(record.identity.sessionId) || states.get(socket) !== record || record.phase === "closed" || record.validation !== validation) continue;
            const identity = verified.get(record.identity.sessionId);
            if (!identity || identity.sessionId !== record.identity.sessionId || identity.userId !== record.identity.userId ||
                identity.role !== record.identity.role || !Number.isFinite(identity.sessionExpiresAt) || identity.sessionExpiresAt <= Date.now()) {
              remove(socket);
              if (socket.connected) socket.disconnect(true);
              else closeTransport(socket);
            }
          }
        }
      }).finally(() => {
        for (const { record } of snapshot) if (record.validation === validation) record.validation = undefined;
      });
      for (const { record } of snapshot) record.validation = validation;
      await validation;
    },
    cancelPending(target: { userId: string } | { sessionId: string }): number {
      let count = 0;
      // Only initialisations are retained here, for a bounded lifetime. Active
      // user/session relationships live exclusively in the Socket.IO adapter.
      for (const { socket, record } of pending.values()) {
        if ("userId" in target ? record.identity.userId !== target.userId : record.identity.sessionId !== target.sessionId) continue;
        remove(socket);
        closeTransport(socket);
        count++;
      }
      return count;
    },
    stopPending(): void {
      stopped = true;
      for (const { socket } of pending.values()) { remove(socket); closeTransport(socket); }
    },
  };
}
