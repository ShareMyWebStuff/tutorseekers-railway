import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page, Request as BrowserRequest } from "playwright-core";
import type { Socket } from "socket.io-client";
import type { ChatRoom } from "../../src/lib/chat-rooms/types.js";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/realtime/index.js";
import { seedChatMember } from "../chat-test-helpers.js";
import { untilTutor } from "./chat-tutor-browser-fixture.js";
import type { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";

type Sample = { submitToRenderMs: number; acceptedToRenderMs: number; renderedBeforeAck: boolean };
type Submission = { id: string; submittedAt: number; acceptedAt: number };
type WorkloadContext = {
  fixture: Awaited<ReturnType<typeof liveRoomBrowserFixture>>;
  pages: Page[]; tutor: Page; rooms: Record<string, ChatRoom>;
  accounts: Map<Page, "student" | "tutor" | "guardian">;
  statistics: Map<Page, { reads: number; active: Set<BrowserRequest>; maximum: number; websockets: number }>;
  rendered: Map<Page, Map<string, number>>; latency: Sample[];
  open(page: Page, key: string): Promise<void>;
  send(page: Page, key: string, body: string): Promise<Submission>;
  visible(page: Page, body: string): Promise<unknown>;
  connected(page: Page): Promise<unknown>;
  readHeadroom(page: Page): Promise<void>;
  assertOrder(page: Page, roomId: string): Promise<void>;
  drain(): Promise<unknown>;
};
const rounded = (value: number) => Math.round(value * 100) / 100;
function summary(samples: readonly Sample[]) {
  const times = samples.map(sample => sample.submitToRenderMs).sort((a, b) => a - b);
  const accepted = samples.map(sample => sample.acceptedToRenderMs).sort((a, b) => a - b);
  return { samples: times.length, submitToRenderMedianMs: rounded(times[Math.floor(times.length / 2)] ?? 0), submitToRenderP95Ms: rounded(times[Math.max(0, Math.ceil(times.length * .95) - 1)] ?? 0), submitToRenderMaximumMs: rounded(times.at(-1) ?? 0), acceptedToRenderMaximumMs: rounded(accepted.at(-1) ?? 0), renderedBeforeSenderAck: samples.filter(sample => sample.renderedBeforeAck).length };
}

/** Three actual rendering browser contexts, then bounded additional real
 * authenticated sockets. This measures local delivery/routing, not 50 browsers
 * or production capacity. Persistent membership stays fixed at 50 throughout. */
export async function verifyLiveRoomWorkloads(context: WorkloadContext) {
  const { fixture, pages, tutor, rooms, statistics, rendered, latency, open, send, visible, connected, readHeadroom, assertOrder, drain } = context;
  const room = rooms.performance = await fixture.repository.createTutorRoom(fixture.members.tutor.actor, { name: "Controlled live delivery verification", status: "active", visibility: "public", audience: "adults", maxMembers: 100 });
  fixture.observeRoom(room.id);
  for (const key of ["student", "guardian"] as const) await fixture.repository.joinRoom(fixture.members[key].actor, { roomId: room.id });
  const members = [];
  for (let index = 0; index < 47; index++) {
    const member = await seedChatMember(fixture.pool);
    await fixture.repository.addMember(fixture.members.tutor.actor, { roomId: room.id, userId: member.userId });
    members.push(member);
  }
  const privateBefore = await fixture.privateState();
  for (const page of pages) await open(page, "performance");
  type Peer = Socket<ServerToClientEvents, ClientToServerEvents>;
  const peers: { socket: Peer; signals: number }[] = [];
  const workloads: Record<string, unknown>[] = [];
  try {
    for (const size of [3, 10, 25, 50]) {
      // Respect the existing real per-account window inherited from A–J.
      // Nothing clears or raises a rate budget for this verification.
      for (const page of pages) await readHeadroom(page);
      while (peers.length < size - 3) {
        const socket = await fixture.connectPeer(members[peers.length]);
        const peer = { socket, signals: 0 }; socket.on("chat:room:changed", () => { peer.signals++; }); peers.push(peer);
        await fixture.subscribe(socket, room.id);
      }
      await untilTutor(() => fixture.service().rooms.getDiagnostics().subscriptions === size, "The controlled workload did not establish its exact active subscriptions.");
      await drain(); for (const page of pages) await connected(page);
      await untilTutor(() => pages.every(page => statistics.get(page)!.active.size === 0), "Controlled setup still has an observed history request in flight.");
      for (const page of pages) statistics.get(page)!.maximum = 0;
      assert.equal(fixture.service().io.sockets.sockets.size, size);
      const before = peers.map(peer => peer.signals), first = latency.length;
      const body = `A controlled persisted reply for ${size} connected room viewers.`;
      const submission = await send(tutor, "performance", body);
      for (const page of pages.filter(page => page !== tutor)) {
        await visible(page, body);
        await untilTutor(() => rendered.get(page)?.has(submission.id) === true, "The receiving browser did not observe the controlled persisted message.");
        const at = rendered.get(page)!.get(submission.id)!;
        latency.push({ submitToRenderMs: at - submission.submittedAt, acceptedToRenderMs: Math.max(0, at - submission.acceptedAt), renderedBeforeAck: at < submission.acceptedAt });
      }
      await untilTutor(() => peers.every((peer, index) => peer.signals > before[index]), "A controlled authenticated socket missed the room change.");
      await drain();
      await untilTutor(() => pages.every(page => statistics.get(page)!.active.size === 0), "The ordinary delivery has not finished its observed history request before the burst measurement.");
      const initialReads = pages.reduce((sum, page) => sum + statistics.get(page)!.reads, 0), notifications = fixture.wire.roomMessageNotifications, events = fixture.wire.roomEvents;
      const burstSize = 12, bodies = [];
      for (let index = 0; index < burstSize; index++) { const burst = `Controlled burst ${size}/${index + 1}: a fictional mathematical explanation.`; bodies.push(burst); await fixture.send(room.id, burst); }
      for (const page of pages) { await visible(page, bodies.at(-1)!); await assertOrder(page, room.id); }
      await untilTutor(() => fixture.wire.roomMessageNotifications === notifications + burstSize, "A newly persisted burst did not produce exactly one database signal per message.");
      await drain();
      const requests = pages.reduce((sum, page) => sum + statistics.get(page)!.reads, 0) - initialReads;
      assert(requests > 0 && requests < burstSize * pages.length, "A notification burst caused one history request per message per browser.");
      for (const page of pages) assert.equal(statistics.get(page)!.maximum, 1, "An active room ran concurrent incremental history retrievals.");
      const usage = await fixture.connectionUsage(); assert(usage.connections <= 5, "Realtime allocated connections per room member.");
      assert.equal(usage.pool?.max, 4); assert.equal(usage.listener.connectionCount, 1);
      workloads.push({ connectedViewers: size, renderingBrowserContexts: 3, additionalAuthenticatedSockets: peers.length, persistentMembers: 50,
        ordinaryDelivery: summary(latency.slice(first)), burstMessages: burstSize, databaseNotifications: fixture.wire.roomMessageNotifications - notifications,
        outgoingRoomSignals: fixture.wire.roomEvents - events, incrementalHttpRequests: requests, maximumConcurrentHistoryPerBrowser: 1,
        realtimeDatabaseConnections: usage.connections, realtimePoolLimit: usage.pool.max, listenerConnections: usage.listener.connectionCount });
    }
  } finally {
    for (const peer of peers) peer.socket.disconnect();
  }
  await untilTutor(() => fixture.service().io.sockets.sockets.size === 3 && fixture.service().rooms.getDiagnostics().subscriptions === 3, "Controlled peer cleanup leaked sockets or subscriptions.");
  for (const page of pages) await page.goto(`${fixture.web.origin}/dashboard`);
  await untilTutor(() => fixture.service().rooms.getDiagnostics().subscriptions === 0, "Leaving the workspace leaked temporary room subscriptions.");
  assert.equal((await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count, 50, "Temporary socket cleanup changed persistent membership.");
  assert.deepEqual(await fixture.privateState(), privateBefore, "Room delivery changed private message/read/notification state.");
  const result = { scope: "controlled-local-not-production-capacity", deliveryClock: "Node performance timestamps from submit and receiving DOM mutation; negative response-to-render intervals clamp to zero and are counted separately", ordinaryBrowserDelivery: summary(latency), workloads, cleanup: { additionalSockets: 0, roomSubscriptions: 0, persistentMembersPreserved: 50 } };
  await writeFile(resolve(fixture.screenshots, "live-measurements.json"), JSON.stringify(result, null, 2) + "\n");
  console.log("Sanitised controlled live room measurements:", JSON.stringify(result));
}
