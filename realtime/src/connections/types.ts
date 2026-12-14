import type { Server, Socket } from "socket.io";
import type { ClientToServerEvents, InterServerEvents, ServerToClientEvents, SocketData } from "../../../shared/realtime";

export type EventContract<Events> = { [Event in keyof Events]: (...args: never[]) => void };
export type RealtimeSocketServer<Events extends EventContract<Events> = ServerToClientEvents> = Server<ClientToServerEvents, Events, InterServerEvents, SocketData>;
export type AuthenticatedSocket<Events extends EventContract<Events> = ServerToClientEvents> = Socket<ClientToServerEvents, Events, InterServerEvents, SocketData>;
export type PrivateEventName<Events> = Exclude<keyof Events & string, "connect" | "connect_error" | "disconnect" | "disconnecting" | "newListener" | "removeListener">;
export type ConnectionDisconnectReason = "server_request" | "session_revoked" | "user_revoked" | "session_expired" | "shutdown" | "initialisation_failed";
