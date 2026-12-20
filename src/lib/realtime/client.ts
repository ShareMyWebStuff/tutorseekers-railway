import { io, type Socket } from "socket.io-client";
import type { ClientToServerEvents, PingAcknowledgement, ServerToClientEvents } from "../../../shared/realtime";
import { isConversationTypingInput } from "../../../shared/realtime/typing-events";
import { isPresenceActivity, isPresenceSubscribe, isPresenceVisibility, type PresenceActivity, type PresenceSubscribe, type PresenceVisibility } from "../../../shared/realtime/presence-events";
import { isRoomSubscriptionInput, isRoomSubscriptionAcknowledgement, type RoomSubscriptionInput, type RoomSubscriptionAcknowledgement } from "../../../shared/realtime/room-events";
import { isRoomOccupancyVisibility, isRoomVisibilityAcknowledgement, isRoomParticipantsInput, isRoomParticipantsAcknowledgement, type RoomOccupancyVisibility, type RoomVisibilityAcknowledgement, type RoomParticipantsInput, type RoomParticipantsAcknowledgement } from "../../../shared/realtime/room-occupancy-events";
import { isRoomTypingInput, type RoomTypingInput } from "../../../shared/realtime/room-typing-events";

export type PresencePublication = { event: "presence:subscribe"; payload: PresenceSubscribe } | { event: "presence:activity"; payload: PresenceActivity } | { event: "presence:visibility"; payload: PresenceVisibility };
export function isPresencePublication(value: unknown): value is PresencePublication {
  if (!value || typeof value !== "object" || !("event" in value) || !("payload" in value)) return false;
  return value.event === "presence:subscribe" ? isPresenceSubscribe(value.payload) : value.event === "presence:activity" ? isPresenceActivity(value.payload) : value.event === "presence:visibility" && isPresenceVisibility(value.payload);
}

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
  publishPresence?(value: PresencePublication): boolean;
  subscribeRoom?(value: RoomSubscriptionInput): Promise<RoomSubscriptionAcknowledgement | null>;
  unsubscribeRoom?(value: RoomSubscriptionInput): boolean;
  publishRoomVisibility?(value: RoomOccupancyVisibility): boolean;
  publishRoomTyping?(value: RoomTypingInput, isTyping: boolean): boolean;
  syncRoomVisibility?(value: RoomOccupancyVisibility): Promise<RoomVisibilityAcknowledgement | null>;
  getRoomParticipants?(value: RoomParticipantsInput): Promise<RoomParticipantsAcknowledgement | null>;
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
    close() {
      socket.auth = {};
      // Final retirement must not queue a namespace DISCONNECT behind an
      // offline transport. This port owns its dedicated Engine.IO connection.
      socket.io.engine?.close();
      socket.disconnect(); socket.removeAllListeners(); socket.io.removeAllListeners();
    },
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
    publishPresence(value) {
      if (!socket.connected || !isPresencePublication(value)) return false;
      if (value.event === "presence:subscribe") socket.emit(value.event, value.payload);
      else if (value.event === "presence:activity") socket.volatile.emit(value.event, value.payload);
      else socket.emit(value.event, value.payload);
      return true;
    },
    async subscribeRoom(value) {
      if (!socket.connected || !isRoomSubscriptionInput(value)) return null;
      const response: unknown = await socket.timeout(5_000).emitWithAck("chat:room:subscribe", value);
      return isRoomSubscriptionAcknowledgement(response) ? response : null;
    },
    unsubscribeRoom(value) {
      if (!socket.connected || !isRoomSubscriptionInput(value)) return false;
      socket.emit("chat:room:unsubscribe", value);
      return true;
    },
    publishRoomVisibility(value) {
      if (!socket.connected || !isRoomOccupancyVisibility(value)) return false;
      socket.emit("chat:room:occupancy-visibility", value); return true;
    },
    publishRoomTyping(value, isTyping) {
      if (!socket.connected || !isRoomTypingInput(value) || typeof isTyping !== "boolean") return false;
      if (isTyping) socket.volatile.emit("chat:room:typing-start", value);
      else socket.volatile.emit("chat:room:typing-stop", value);
      return true;
    },
    async syncRoomVisibility(value) {
      if (!socket.connected || !isRoomOccupancyVisibility(value)) return null;
      try {
        const response: unknown = await socket.timeout(5_000).emitWithAck("chat:room:occupancy-visibility", value);
        if (!isRoomVisibilityAcknowledgement(response) || response.ok && (response.roomId !== value.roomId || response.subscriptionId !== value.subscriptionId || response.visible !== value.visible)) return null;
        return response;
      } catch { return null; }
    },
    async getRoomParticipants(value) {
      if (!socket.connected || !isRoomParticipantsInput(value)) return null;
      const response: unknown = await socket.timeout(5_000).emitWithAck("chat:room:participants", value);
      if (!isRoomParticipantsAcknowledgement(response)) return null;
      return response.ok && (response.roomId !== value.roomId || response.subscriptionId !== value.subscriptionId || response.revision !== value.revision) ? null : response;
    },
  };
}
