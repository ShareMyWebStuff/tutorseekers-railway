import { io, type Socket } from "socket.io-client";
import type { ClientToServerEvents, PingAcknowledgement, ServerToClientEvents } from "../../../shared/realtime";
import { isConversationTypingInput } from "../../../shared/realtime/typing-events";

export type RealtimeEventMap<Events> = { [Event in keyof Events]: (...args: never[]) => void };
export type RealtimeEventName<Events> = Exclude<{
  [Event in keyof Events & string]: [Events[Event]] extends [never] ? never : Event
}[keyof Events & string], "connect" | "disconnect" | "connect_error">;
export type RealtimeSocketPort<Events extends RealtimeEventMap<Events> = ServerToClientEvents> = {
  readonly connected: boolean;
  connect(ticket: string): void;
  clearAuth(): void;
  close(): void;
  onConnect(callback: () => void): () => void;
  onDisconnect(callback: (reason: string) => void): () => void;
  onConnectError(callback: (error: unknown) => void): () => void;
  onEvent<Event extends RealtimeEventName<Events>>(event: Event, callback: (...args: Parameters<Events[Event]>) => void): () => void;
  ping(): Promise<PingAcknowledgement>;
  publishTyping?(conversationId: string, isTyping: boolean): boolean;
};

export function createRealtimeSocket<Events extends RealtimeEventMap<Events> = ServerToClientEvents>(url: string): RealtimeSocketPort<Events> {
  const socket: Socket<Events, ClientToServerEvents> = io(url, { autoConnect: false, reconnection: false, forceNew: true, multiplex: false,
    path: "/socket.io/", transports: ["polling", "websocket"], upgrade: true, withCredentials: false, timeout: 10_000 });
  const on = <Event extends RealtimeEventName<Events>>(event: Event, callback: (...args: Parameters<Events[Event]>) => void) => {
    const listener = callback as Parameters<typeof socket.on<Event>>[1];
    socket.on<Event>(event, listener);
    return () => { socket.off<Event>(event, listener); };
  };
  return {
    get connected() { return socket.connected; },
    connect(ticket) { socket.auth = { ticket }; socket.connect(); },
    clearAuth() { socket.auth = {}; },
    close() { socket.auth = {}; socket.disconnect(); socket.removeAllListeners(); socket.io.removeAllListeners(); },
    onConnect(callback) { socket.on("connect", callback); return () => { socket.off("connect", callback); }; },
    onDisconnect(callback) { socket.on("disconnect", callback); return () => { socket.off("disconnect", callback); }; },
    onConnectError(callback) { socket.on("connect_error", callback); return () => { socket.off("connect_error", callback); }; },
    onEvent: on,
    ping: () => socket.timeout(5_000).emitWithAck("system:ping"),
    publishTyping(conversationId, isTyping) {
      const payload = { version: 1 as const, conversationId };
      if (!socket.connected || !isConversationTypingInput(payload) || typeof isTyping !== "boolean") return false;
      if (isTyping) socket.volatile.emit("conversation:typing-start", payload);
      else socket.volatile.emit("conversation:typing-stop", payload);
      return true;
    },
  };
}
