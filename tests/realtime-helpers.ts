import assert from "node:assert/strict";
import { request } from "node:http";
import type { TestContext } from "node:test";
import { io, type Socket } from "socket.io-client";
import { loadRealtimeConfig } from "../realtime/src/config.js";
import { createRealtimeServer } from "../realtime/src/server.js";
import type { ClientToServerEvents, ServerToClientEvents } from "../shared/realtime/index.js";

export const allowedOrigin = "http://localhost:3000";
export const testTimeout = 8_000;
export type TestClient = Socket<ServerToClientEvents, ClientToServerEvents>;

export async function startHarness(t: TestContext) {
  const config = { ...loadRealtimeConfig({ REALTIME_LOG_LEVEL: "error" }), port: 0 };
  const service = createRealtimeServer(config);
  t.after(() => service.close());
  await service.listen();
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  return { service, config, url: `http://127.0.0.1:${address.port}`, port: address.port };
}

export function createClient(t: TestContext, url: string, transport: "websocket" | "polling" = "websocket", origin: string | null = allowedOrigin, upgrade = false): TestClient {
  const client: TestClient = io(url, {
    autoConnect: false,
    reconnection: false,
    timeout: 2_000,
    transports: upgrade ? ["polling", "websocket"] : [transport],
    upgrade,
    ...(origin === null ? {} : { extraHeaders: { Origin: origin } }),
  });
  t.after(() => {
    client.disconnect();
    client.removeAllListeners();
    client.io.removeAllListeners();
  });
  return client;
}

export function connect(client: TestClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      client.off("connect", onConnect);
      client.off("connect_error", onError);
    };
    const onConnect = () => { cleanup(); resolve(); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Client connection timed out")); }, 3_000);
    client.once("connect", onConnect);
    client.once("connect_error", onError);
    client.connect();
  });
}

export function disconnected(client: TestClient): Promise<string> {
  return new Promise((resolve, reject) => {
    const onDisconnect = (reason: string) => { clearTimeout(timer); resolve(reason); };
    const timer = setTimeout(() => {
      client.off("disconnect", onDisconnect);
      reject(new Error("Client disconnection timed out"));
    }, 3_000);
    client.once("disconnect", onDisconnect);
  });
}

// Send a real WebSocket upgrade request without an extra WebSocket dependency.
// A successful upgrade is also closed so a failed assertion cannot leak a socket.
export function upgradeStatus(url: string, origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      headers: {
        Origin: origin,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    req.setTimeout(2_000, () => req.destroy(new Error("Upgrade request timed out")));
    req.once("error", reject);
    req.once("response", (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    req.once("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.end();
  });
}
