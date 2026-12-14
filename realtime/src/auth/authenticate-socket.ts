import type { ServerToClientEvents, SocketData, RealtimeAuthErrorCode } from "../../../shared/realtime";
import type { AuthenticatedSocket, EventContract } from "../connections/types";
import { isAccountRole } from "../../../shared/account-roles";
import { hashRealtimeTicket, isRealtimeTicket } from "../../../shared/server/realtime-ticket";
import type { Logger } from "../logger";
import { socketAuthenticationError, type SocketAuthenticationError } from "./errors";
import type { AuthenticationStore } from "./store";

type Options = { authTimeoutMs: number; isShuttingDown: () => boolean; logger: Logger };

export function createSocketAuthenticator<Events extends EventContract<Events> = ServerToClientEvents>(store: AuthenticationStore, options: Options) {
  if (!Number.isSafeInteger(options.authTimeoutMs) || options.authTimeoutMs < 1) throw new Error("Invalid authentication timeout.");
  let stopped = false;
  let disconnectGeneration = 0;
  const pending = new Set<() => void>();

  return {
    middleware(socket: AuthenticatedSocket<Events>, next: (error?: SocketAuthenticationError) => void): void {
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
      const deadline = Date.now() + options.authTimeoutMs;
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

      const canContinue = () => {
        if (settled) return false;
        if (stopped || options.isShuttingDown() || socket.conn.readyState !== "open" || Date.now() >= deadline) {
          finish("AUTH_UNAVAILABLE");
          return false;
        }
        return true;
      };
      const validIdentity = (identity: SocketData | null | undefined): identity is SocketData => {
        return identity !== null && identity !== undefined && typeof identity.userId === "string" && identity.userId.length > 0 &&
          typeof identity.sessionId === "string" && identity.sessionId.length > 0 && isAccountRole(identity.role) &&
          Number.isSafeInteger(identity.authenticatedAt) && identity.authenticatedAt >= 0 && identity.authenticatedAt <= Date.now() &&
          Number.isSafeInteger(identity.sessionExpiresAt) && identity.sessionExpiresAt > Date.now();
      };
      void Promise.resolve().then(async () => {
        if (!canContinue()) return;
        let observedGeneration = disconnectGeneration;
        const original = await store.consumeTicket(hashRealtimeTicket(ticket));
        if (!canContinue()) return;
        if (!validIdentity(original)) {
          finish("AUTH_INVALID");
          return;
        }
        let identity = original;
        // A targeted disconnect may follow durable revocation while an older
        // ticket query is in flight. Recheck that session after the operation;
        // a single generation counter avoids retaining user/session fences.
        while (observedGeneration !== disconnectGeneration) {
          observedGeneration = disconnectGeneration;
          const verified = await store.validateSessions([original.sessionId]);
          if (!canContinue()) return;
          const current = verified.get(original.sessionId);
          if (!validIdentity(current) || current.userId !== original.userId || current.sessionId !== original.sessionId) {
            finish("AUTH_INVALID");
            return;
          }
          identity = {
            userId: current.userId,
            sessionId: current.sessionId,
            role: current.role,
            sessionExpiresAt: current.sessionExpiresAt,
            authenticatedAt: original.authenticatedAt,
          };
        }
        finish(undefined, identity);
      }).catch(() => {
        if (settled) return;
        options.logger.warn("socket_authentication_unavailable");
        finish("AUTH_UNAVAILABLE");
      });
    },
    noteDisconnect(): void {
      disconnectGeneration++;
    },
    async stop(): Promise<void> {
      stopped = true;
      for (const cancel of [...pending]) cancel();
    },
  };
}
