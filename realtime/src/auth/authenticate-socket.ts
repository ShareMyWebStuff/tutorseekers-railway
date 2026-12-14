import type { Socket } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData, RealtimeAuthErrorCode } from "../../../shared/realtime";
import { isAccountRole } from "../../../shared/account-roles";
import { hashRealtimeTicket, isRealtimeTicket } from "../../../shared/server/realtime-ticket";
import type { Logger } from "../logger";
import { socketAuthenticationError, type SocketAuthenticationError } from "./errors";
import type { AuthenticationStore } from "./store";

type RealtimeSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type Options = { authTimeoutMs: number; isShuttingDown: () => boolean; logger: Logger };

export function createSocketAuthenticator(store: AuthenticationStore, options: Options) {
  if (!Number.isSafeInteger(options.authTimeoutMs) || options.authTimeoutMs < 1) throw new Error("Invalid authentication timeout.");
  let stopped = false;
  const pending = new Set<() => void>();

  return {
    middleware(socket: RealtimeSocket, next: (error?: SocketAuthenticationError) => void): void {
      const supplied: unknown = socket.handshake.auth;
      const ticket: unknown = supplied && typeof supplied === "object" && "ticket" in supplied ? supplied.ticket : undefined;
      const queryTicket = Object.hasOwn(socket.handshake.query, "ticket");
      // Discard all untrusted fields immediately. No raw ticket, user ID, role
      // or session claim remains in the retained handshake after authentication.
      socket.handshake.auth = {};
      delete socket.handshake.query.ticket;

      const reject = (code: RealtimeAuthErrorCode) => {
        options.logger.debug("socket_authentication_rejected", { code });
        next(socketAuthenticationError(code));
      };
      if (stopped || options.isShuttingDown()) return reject("AUTH_UNAVAILABLE");
      if (queryTicket) return reject("AUTH_INVALID");
      if (ticket === undefined) return reject("AUTH_REQUIRED");
      if (!isRealtimeTicket(ticket)) return reject("AUTH_INVALID");

      let settled = false;
      const finish = (code?: RealtimeAuthErrorCode, identity?: SocketData) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        pending.delete(cancel);
        socket.conn.off("close", onClose);
        if (code) return reject(code);
        if (!identity || stopped || options.isShuttingDown() || socket.conn.readyState !== "open") return reject("AUTH_UNAVAILABLE");
        // Assign only the explicit trusted contract, rather than spreading a
        // database row or any client-supplied handshake values.
        socket.data = {
          userId: identity.userId,
          sessionId: identity.sessionId,
          role: identity.role,
          sessionExpiresAt: identity.sessionExpiresAt,
          authenticatedAt: identity.authenticatedAt,
        };
        next();
      };
      const cancel = () => finish("AUTH_UNAVAILABLE");
      const onClose = () => finish("AUTH_INVALID");
      const timeout = setTimeout(() => finish("AUTH_UNAVAILABLE"), options.authTimeoutMs);
      pending.add(cancel);
      socket.conn.once("close", onClose);

      void Promise.resolve().then(() => store.consumeTicket(hashRealtimeTicket(ticket))).then((identity) => {
        if (!identity || !identity.userId || !identity.sessionId || !isAccountRole(identity.role) ||
            !Number.isFinite(identity.sessionExpiresAt) || identity.sessionExpiresAt <= Date.now()) {
          finish("AUTH_INVALID");
          return;
        }
        finish(undefined, identity);
      }).catch(() => {
        options.logger.warn("socket_authentication_unavailable");
        finish("AUTH_UNAVAILABLE");
      });
    },
    async stop(): Promise<void> {
      stopped = true;
      for (const cancel of [...pending]) cancel();
    },
  };
}
