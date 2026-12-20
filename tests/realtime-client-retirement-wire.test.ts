import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { Server } from "socket.io";
import { io as connect, Manager, type Socket } from "socket.io-client";
import { createRealtimeSocket } from "../src/lib/realtime/client";
import type { ClientToServerEvents, ServerToClientEvents } from "../shared/realtime";
import { waitFor } from "./realtime-connections-helpers";

test("final shared-port retirement creates no new wire queue and releases only its owned transport", { timeout: 10_000 }, async t => {
  const http = createServer(), server = new Server<ClientToServerEvents, ServerToClientEvents>(http);
  server.on("connection", socket => socket.on("system:ping", acknowledge => acknowledge({ success: true, timestamp: Date.now() })));
  await new Promise<void>(done => http.listen(0, "127.0.0.1", done));
  const address = http.address(); assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const independent: Socket<ServerToClientEvents, ClientToServerEvents> = connect(url, { autoConnect: false, reconnection: false, forceNew: true, multiplex: false, transports: ["websocket"] });
  t.after(async () => { independent.disconnect(); await new Promise<void>(done => server.close(() => done())); });
  independent.connect(); await waitFor(() => independent.connected, "The independently owned wire peer did not connect.");
  const independentId = independent.id; assert(independentId);

  // Observe the real SDK's public engine without exposing a raw socket through
  // the production facade or substituting any protocol/transport implementation.
  const originalOpen = Manager.prototype.open;
  let ownedManager: Manager | undefined, retiring = false;
  const retirementPackets: string[] = [];
  const packet = (value: { type: string }) => { if (retiring) retirementPackets.push(value.type); };
  const opening = t.mock.method(Manager.prototype, "open", function (this: Manager, ...args: Parameters<Manager["open"]>) {
    const result = Reflect.apply(originalOpen, this, args) as Manager;
    if (!ownedManager) { ownedManager = result; result.engine.on("packetCreate", packet); }
    return result;
  });
  const port = createRealtimeSocket<ServerToClientEvents>(url);
  try {
    port.connect("isolated-retirement-wire-ticket");
    await waitFor(() => port.connected, "The production shared port did not establish its real SDK connection.");
    const manager = ownedManager; assert(manager);
    const engine = manager.engine, client = manager.socket("/");
    const ownedId = client.id; assert(ownedId);
    const remote = server.sockets.sockets.get(ownedId); assert(remote);
    await waitFor(() => engine.transport.name === "websocket" && remote.conn.transport.name === "websocket", "The owned wire connection did not complete its genuine WebSocket upgrade.");
    assert.equal(engine.writeBuffer.length, 0);
    assert.equal(server.engine.clientsCount, 2);
    let authenticationErasedAtTransportClose = false;
    engine.once("close", () => { authenticationErasedAtTransportClose = Object.keys(client.auth).length === 0; });
    port.onConnect(() => undefined); port.onDisconnect(() => undefined);
    retiring = true; port.close();
    await waitFor(() => remote.disconnected && server.engine.clientsCount === 1, "Final retirement retained the owned physical server connection.");

    assert.equal(port.connected, false); assert.equal(client.active, false);
    assert.equal(engine.readyState, "closed"); assert.equal(engine.writeBuffer.length, 0);
    assert(authenticationErasedAtTransportClose, "Transport retirement observed retained authentication.");
    assert.deepEqual(client.auth, {});
    assert.equal(client.hasListeners("connect"), false); assert.equal(client.hasListeners("disconnect"), false);
    assert.equal(manager.hasListeners("open"), false); assert.equal(manager.hasListeners("packet"), false);
    assert.equal(server.sockets.sockets.has(ownedId), false);
    assert.equal(server.sockets.sockets.has(independentId), true); assert.equal(independent.connected, true);
    assert.equal((await independent.timeout(2_000).emitWithAck("system:ping")).success, true);
    // A final retirement has no remaining recipient for a namespace message.
    // A newly queued DISCONNECT after an offline hint can block native close;
    // the separate browser qualification exercises that actual network state.
    assert.deepEqual(retirementPackets, [], "Final port retirement must not create a new outgoing packet queue.");
    port.close();
    assert.equal(engine.readyState, "closed"); assert.equal(engine.writeBuffer.length, 0);
    assert.deepEqual(retirementPackets, []); assert.equal(server.engine.clientsCount, 1);
    independent.disconnect();
    await waitFor(() => server.engine.clientsCount === 0 && server.sockets.sockets.size === 0, "The two separately owned wire transports did not fully clean up.");
  } finally {
    // Restore the SDK method before closing the facade, even on the RED run.
    opening.mock.restore(); ownedManager?.engine.off("packetCreate", packet); port.close();
  }
});
