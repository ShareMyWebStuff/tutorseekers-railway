import type { ServerToClientEvents } from "../../../shared/realtime";
import type { createSessionMonitor } from "../auth/session-monitor";
import type { Logger } from "../logger";
import type { AuthenticationStore } from "../auth/store";
import { createConnectionLifecycle } from "./connection-lifecycle";
import { getSessionRoom, getUserRoom } from "./rooms";
import type { AuthenticatedSocket, ConnectionDisconnectReason, EventContract, PrivateEventName, RealtimeSocketServer } from "./types";
import { admitSocketWrite, discardSocketTransport, privatePacketBytes } from "./slow-consumer";

export function createConnectionManager<Events extends EventContract<Events> = ServerToClientEvents>(io: RealtimeSocketServer<Events>, monitor: ReturnType<typeof createSessionMonitor>, options: { timeoutMs: number; isShuttingDown: () => boolean; logger: Logger; onDisconnect?: () => void; validateSessions: AuthenticationStore["validateSessions"] }) {
  const lifecycle = createConnectionLifecycle<Events>(monitor, options);
  const notificationBaselines = new WeakMap<AuthenticatedSocket<Events>, number>();
  const reasons = new Set<ConnectionDisconnectReason>(["server_request", "session_revoked", "user_revoked", "session_expired", "shutdown", "initialisation_failed"]);
  const operationalReason = (reason: ConnectionDisconnectReason) => reasons.has(reason) ? reason : "server_request";
  let slowConsumers = 0, unavailableBuffers = 0, lastSlowWarning = -Infinity;

  const disconnect = (socket: AuthenticatedSocket<Events>) => {
    const connected = socket.connected;
    lifecycle.remove(socket, false);
    if (connected) {
      try { socket.disconnect(true); }
      catch {
        options.logger.warn("connection_cleanup_failed");
        try { socket.conn.close(true); } catch { options.logger.warn("connection_transport_cleanup_failed"); }
      }
    }
    return connected ? 1 : 0;
  };
  const visit = (room: string, matches: (socket: AuthenticatedSocket<Events>) => boolean, action: (socket: AuthenticatedSocket<Events>) => number): number => {
    const ids = io.sockets.adapter.rooms.get(room);
    if (!ids) return 0;
    let count = 0;
    monitor.batch(() => {
      for (const id of ids) {
        const socket = io.sockets.sockets.get(id);
        if (!socket) continue; // A room join may still be in preconnection setup.
        if (!lifecycle.isReady(socket) || !matches(socket)) { disconnect(socket); continue; }
        count += action(socket);
      }
    });
    return count;
  };
  const countUser = (userId: string) => visit(getUserRoom(userId), (socket) => socket.data.userId === userId, () => 1);
  const countSession = (sessionId: string) => visit(getSessionRoom(sessionId), (socket) => socket.data.sessionId === sessionId, () => 1);
  const canWrite = (socket: AuthenticatedSocket<Events>, prospectiveBytes: number): boolean => {
    if (!lifecycle.isReady(socket)) return false;
    const admission = admitSocketWrite(socket.conn, prospectiveBytes);
    if (admission.allowed) return true;
    slowConsumers++; if (admission.reason === "unavailable") unavailableBuffers++;
    try { disconnect(socket); } catch { /* Independent transport teardown still runs. */ }
    discardSocketTransport(socket.conn);
    if (Date.now() - lastSlowWarning >= 30_000) {
      lastSlowWarning = Date.now();
      try { options.logger.warn("slow_consumer_disconnected", { category: admission.reason, count: slowConsumers }); } catch { /* Logging cannot retain a slow socket. */ }
    }
    return false;
  };
  const emit = <Event extends PrivateEventName<Events>>(socket: AuthenticatedSocket<Events>, event: Event, args: Parameters<Events[Event]>): number => {
    if (!canWrite(socket, privatePacketBytes(event, args))) return 0;
    socket.emit(event, ...args); return 1;
  };

  return {
    register: lifecycle.register,
    activate(socket: AuthenticatedSocket<Events>, registerHandlers: (socket: AuthenticatedSocket<Events>) => () => void): boolean {
      const ready = lifecycle.activate(socket, registerHandlers);
      // Authentication can precede a slow adapter join. Reconnect alerts start
      // only when this connection actually becomes ready.
      if (ready && !notificationBaselines.has(socket)) notificationBaselines.set(socket, Math.max(Date.now(), socket.data.authenticatedAt));
      return ready;
    },
    isReady: lifecycle.isReady,
    getConnectedUserIds: monitor.getConnectedUserIds,
    getUserSessionIds(userId:string) {
      const sessions=new Set<string>();
      visit(getUserRoom(userId),socket=>socket.data.userId===userId,socket=>{sessions.add(socket.data.sessionId);return 1;});
      return [...sessions];
    },
    getConnectedSessionIds: () => [...new Set([...io.sockets.sockets.values()].filter(socket => lifecycle.isReady(socket)).map(socket => socket.data.sessionId))],
    getConnectedSessionUserId(sessionId: string): string | undefined {
      const ids = io.sockets.adapter.rooms.get(getSessionRoom(sessionId));
      if (ids) for (const id of ids) {
        const socket = io.sockets.sockets.get(id);
        if (socket && socket.data.sessionId === sessionId && lifecycle.isReady(socket)) return socket.data.userId;
      }
      return undefined;
    },
    emitToSessionAfterBaseline<Event extends PrivateEventName<Events>>(sessionId: string, committedAt: number, event: Event, ...args: Parameters<Events[Event]>): number {
      return visit(getSessionRoom(sessionId), socket => socket.data.sessionId === sessionId, socket => (notificationBaselines.get(socket) ?? Infinity) <= committedAt ? emit(socket, event, args) : 0);
    },
    remove: lifecycle.remove,
    getDeliveryDiagnostics: () => Object.freeze({ slowConsumers, unavailableBuffers }),
    canWriteToSocket(socketId: string, prospectiveBytes: number): boolean {
      const socket = io.sockets.sockets.get(socketId);
      return !!socket && canWrite(socket, prospectiveBytes);
    },
    emitToSocket<Event extends PrivateEventName<Events>>(socketId: string, event: Event, ...args: Parameters<Events[Event]>): number {
      const socket = io.sockets.sockets.get(socketId);
      return socket ? emit(socket, event, args) : 0;
    },
    hasUserConnections: (userId: string) => countUser(userId) > 0,
    hasSessionConnections: (sessionId: string) => countSession(sessionId) > 0,
    getUserConnectionCount: countUser,
    getSessionConnectionCount: countSession,
    async revalidateSession(sessionId: string): Promise<void> {
      if (options.isShuttingDown()) return;
      // Fence ticket queries already in flight as well as sockets currently
      // joining their rooms. A signal never disconnects a valid identity alone.
      options.onDisconnect?.();
      await Promise.all([monitor.revalidateSession(sessionId), lifecycle.revalidatePending({ sessionId }, options.validateSessions)]);
    },
    async revalidateUser(userId: string): Promise<void> {
      if (options.isShuttingDown()) return;
      options.onDisconnect?.();
      await Promise.all([monitor.revalidateUser(userId), lifecycle.revalidatePending({ userId }, options.validateSessions)]);
    },
    emitToUser<Event extends PrivateEventName<Events>>(userId: string, event: Event, ...args: Parameters<Events[Event]>): number {
      return visit(getUserRoom(userId), (socket) => socket.data.userId === userId, (socket) => emit(socket, event, args));
    },
    emitToSession<Event extends PrivateEventName<Events>>(sessionId: string, event: Event, ...args: Parameters<Events[Event]>): number {
      return visit(getSessionRoom(sessionId), (socket) => socket.data.sessionId === sessionId, (socket) => emit(socket, event, args));
    },
    disconnectSocket(socketId: string, reason: ConnectionDisconnectReason = "server_request"): number {
      options.onDisconnect?.();
      const socket = io.sockets.sockets.get(socketId) ?? lifecycle.getPending(socketId);
      if (socket && !socket.connected) {
        lifecycle.remove(socket);
        try { socket.conn.close(true); } catch { options.logger.warn("connection_transport_cleanup_failed"); }
        return 1;
      }
      const count = socket ? monitor.batch(() => disconnect(socket)) : 0;
      options.logger.debug("socket_connection_disconnected", { count, reason: operationalReason(reason) });
      return count;
    },
    disconnectSession(sessionId: string, reason: ConnectionDisconnectReason = "server_request"): number {
      const room = getSessionRoom(sessionId);
      options.onDisconnect?.();
      const count = visit(room, (socket) => socket.data.sessionId === sessionId, disconnect) + lifecycle.cancelPending({ sessionId });
      options.logger.debug("session_connections_disconnected", { count, reason: operationalReason(reason) });
      return count;
    },
    disconnectUser(userId: string, reason: ConnectionDisconnectReason = "server_request"): number {
      const room = getUserRoom(userId);
      options.onDisconnect?.();
      const count = visit(room, (socket) => socket.data.userId === userId, disconnect) + lifecycle.cancelPending({ userId });
      options.logger.debug("user_connections_disconnected", { count, reason: operationalReason(reason) });
      return count;
    },
    stop(): void {
      lifecycle.stopPending();
      monitor.batch(() => { for (const socket of io.sockets.sockets.values()) disconnect(socket); });
    },
  };
}

export type ConnectionManager<Events extends EventContract<Events> = ServerToClientEvents> = ReturnType<typeof createConnectionManager<Events>>;
