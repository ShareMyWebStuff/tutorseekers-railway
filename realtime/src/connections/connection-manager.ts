import type { ServerToClientEvents } from "../../../shared/realtime";
import type { createSessionMonitor } from "../auth/session-monitor";
import type { Logger } from "../logger";
import type { AuthenticationStore } from "../auth/store";
import { createConnectionLifecycle } from "./connection-lifecycle";
import { getSessionRoom, getUserRoom } from "./rooms";
import type { AuthenticatedSocket, ConnectionDisconnectReason, EventContract, PrivateEventName, RealtimeSocketServer } from "./types";

export function createConnectionManager<Events extends EventContract<Events> = ServerToClientEvents>(io: RealtimeSocketServer<Events>, monitor: ReturnType<typeof createSessionMonitor>, options: { timeoutMs: number; isShuttingDown: () => boolean; logger: Logger; onDisconnect?: () => void; validateSessions: AuthenticationStore["validateSessions"] }) {
  const lifecycle = createConnectionLifecycle<Events>(monitor, options);
  const reasons = new Set<ConnectionDisconnectReason>(["server_request", "session_revoked", "user_revoked", "session_expired", "shutdown", "initialisation_failed"]);
  const operationalReason = (reason: ConnectionDisconnectReason) => reasons.has(reason) ? reason : "server_request";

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

  return {
    register: lifecycle.register,
    activate: lifecycle.activate,
    isReady: lifecycle.isReady,
    getConnectedUserIds: monitor.getConnectedUserIds,
    remove: lifecycle.remove,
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
      return visit(getUserRoom(userId), (socket) => socket.data.userId === userId, (socket) => { socket.emit(event, ...args); return 1; });
    },
    emitToSession<Event extends PrivateEventName<Events>>(sessionId: string, event: Event, ...args: Parameters<Events[Event]>): number {
      return visit(getSessionRoom(sessionId), (socket) => socket.data.sessionId === sessionId, (socket) => { socket.emit(event, ...args); return 1; });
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
