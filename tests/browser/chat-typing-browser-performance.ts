import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { Page } from "playwright-core";
import type { Socket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/realtime/index.js";
import type { RoomSubscriptionInput } from "../../shared/realtime/room-events.js";
import { typingTiming } from "../../shared/realtime/typing-events.js";
import type { RoomTypingChanged } from "../../shared/realtime/room-typing-events.js";
import { realtimeNotificationChannel, parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import type { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { chatActorFor, seedChatMember } from "../chat-test-helpers.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { untilTutor } from "./chat-tutor-browser-fixture.js";
import type { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import type { TypingBrowserReads } from "./chat-typing-browser.test.js";

type Peer = { socket: Socket<ServerToClientEvents, ClientToServerEvents>; source: RoomSubscriptionInput };
type Context = {
  fixture: Awaited<ReturnType<typeof liveRoomBrowserFixture>>; pages: Page[];
  open(page: Page, roomId?: string): Promise<void>; reads: Map<Page, TypingBrowserReads>;
  privacy: ReturnType<typeof createAccountPrivacyRepository>; assertWire(value: unknown): void;
  typingFrames: Map<Page, RoomTypingChanged>;
};
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const shownCount = (value: { displayNames: readonly string[]; additionalCount: number }) => value.displayNames.length + value.additionalCount;
const rounded = (value: number) => Math.round(value * 100) / 100;

/** Actual rendering browsers plus authenticated peers on the existing service.
 * The 500ms edit cadence is controlled composing work, not a readiness sleep.
 * Membership stays fixed at50; the cohort changes only connected sources. */
export async function verifyTypingWorkloads({ fixture: f, pages, open, reads, privacy, assertWire, typingFrames }: Context) {
  const room = await f.repository.createTutorRoom(f.members.tutor.actor, { name: "Fictional controlled group typing", status: "active", visibility: "private", audience: "adults", maxMembers: 50 });
  f.observeRoom(room.id);
  for (const key of ["student", "guardian"] as const) await f.repository.addMember(f.members.tutor.actor, { roomId: room.id, userId: f.members[key].userId });
  const extra: Awaited<ReturnType<typeof seedChatMember>>[] = [];
  for (let index = 1; index <= 47; index++) {
    const member = await seedChatMember(f.pool), actor = await chatActorFor(member);
    await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', [`Fictional Typist ${String(index).padStart(3, "0")}`, member.userId]);
    const current = await privacy.getV4(actor); await privacy.updateV4(actor, { version: current.version, shareRoomPresence: true, shareRoomTyping: true });
    await f.repository.addMember(f.members.tutor.actor, { roomId: room.id, userId: member.userId }); extra.push(member);
  }
  const keys = ["tutor", "student", "guardian"] as const;
  const userIds = [...keys.map(key => f.members[key].userId), ...extra.map(member => member.userId)];
  const fingerprint = async () => (await f.pool.query<{ digest: string }>(`SELECT md5(jsonb_build_object(
    'room',(SELECT to_jsonb(r)||jsonb_build_object('rowVersion',r.xmin::text) FROM chat_room r WHERE r.id=$1),
    'members',(SELECT jsonb_agg(to_jsonb(m)||jsonb_build_object('rowVersion',m.xmin::text) ORDER BY m."identityId") FROM chat_room_member m WHERE m."roomId"=$1),
    'preferences',(SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('rowVersion',p.xmin::text) ORDER BY p."userId") FROM account_presence_preference p WHERE p."userId"=ANY($2::text[])),
    'messages',(SELECT jsonb_agg(to_jsonb(m)||jsonb_build_object('rowVersion',m.xmin::text) ORDER BY m."messageSequence") FROM chat_room_message m WHERE m."roomId"=$1),
    'audits',(SELECT jsonb_agg(to_jsonb(a)||jsonb_build_object('rowVersion',a.xmin::text) ORDER BY a.id) FROM chat_room_audit_event a WHERE a."roomId"=$1)
  )::text) AS digest`, [room.id, userIds])).rows[0].digest;
  const peers: Peer[] = [], workloads: Record<string, unknown>[] = [];
  const observer = await f.pool.connect(); let activityNotifications = 0;
  const notification = (value: { channel: string; payload?: string }) => {
    const parsed = parseDatabaseRealtimeNotification(value.channel, value.payload ?? "");
    if (parsed.ok && "roomId" in parsed.event && parsed.event.roomId === room.id) activityNotifications++;
  };
  observer.on("notification", notification); await observer.query(`LISTEN ${realtimeNotificationChannel}`);
  const total = (kind: "history" | "participants" | "sockets") => pages.reduce((sum, page) => sum + reads.get(page)![kind], 0);
  const allReady = () => pages.every(page => { const value = typingFrames.get(page); return value?.roomId === room.id && value.canPublish; });
  const capture = (targets: readonly Page[]) => new Map(targets.map(page => [page, typingFrames.get(page)]));
  const fresh = (before: ReturnType<typeof capture>) => untilTutor(async () => {
    for (const [page, previous] of before) {
      const value = typingFrames.get(page);
      if (!value || value.roomId !== room.id || !value.canPublish || previous && value.subscriptionId === previous.subscriptionId && BigInt(value.revision) <= BigInt(previous.revision)
        || !await page.evaluate(() => {
          const field = document.querySelector<HTMLTextAreaElement>("#room-message");
          return !!field && field.getClientRects().length > 0 && !field.matches(":disabled") && !field.readOnly && !field.closest("[hidden],[inert],[aria-hidden='true']");
        })) return false;
    }
    return true;
  }, "A security control did not finish current browser authority confirmation.");
  const settle = () => untilTutor(() => {
    const typing = f.service().rooms.getTypingDiagnostics(), occupancy = f.service().rooms.getOccupancyDiagnostics(), authority = f.service().rooms.getDiagnostics();
    return typing.pending === 0 && typing.active === 0 && occupancy.pending === 0 && occupancy.active === 0 && authority.pending === 0 && authority.active === 0 && pages.every(page => reads.get(page)!.active.size === 0);
  }, "Controlled group typing did not finish its owned work.");
  try {
    for (const page of pages) await open(page, room.id);
    await untilTutor(allReady, "The rendering cohort did not obtain typing authority.");
    for (const size of [3, 10, 25, 50]) {
      while (peers.length < size - 3) {
        const socket = await f.connectPeer(extra[peers.length]);
        const source = await f.subscribe(socket, room.id);
        peers.push({ socket, source });
        socket.emit("chat:room:occupancy-visibility", { ...source, visible: true });
      }
      await untilTutor(() => f.service().rooms.getDiagnostics().subscriptions === size && extra.slice(0, peers.length).every(member => f.typingProjections.get(member.userId)?.canPublish === true), "The exact controlled socket cohort did not obtain grants.");
      await settle();
      const durableBefore = await fingerprint(), privateBefore = await f.privateState(), notices = activityNotifications, historyBefore = total("history"), participantsBefore = total("participants"), participantSocketBefore = f.occupancyProtocolMetrics().participants.requests, socketBefore = total("sockets");
      const before = f.service().rooms.getTypingDiagnostics(), occupancyBefore = f.service().rooms.getOccupancyDiagnostics(), authorityBefore = f.service().rooms.getDiagnostics(), memoryBefore = process.memoryUsage(), started = performance.now();
      const edit = async (round: number) => {
        for (let index = 0; index < pages.length; index++) await composer(pages[index]).fill(`Fictional local draft ${size}/${index}/${round}.`);
      };
      for (const peer of peers) peer.socket.emit("chat:room:typing-start", { version: 1, ...peer.source });
      await edit(0);
      await untilTutor(() => keys.every(key => {
        const value = f.typingProjections.get(f.members[key].userId); return value?.roomId === room.id && shownCount(value) === size - 1;
      }), "A cohort browser did not receive the distinct authorised account count.");
      // Sustained genuine browser edits span the normal room-authority renewal.
      // Each peer publishes only at the shared production refresh interval.
      let round = 1, lastRefresh = performance.now();
      const continuousUntil = performance.now() + typingTiming.serverExpiryMs + 1_000, renewalDeadline = performance.now() + 35_000;
      while (performance.now() < continuousUntil || size === 50 && f.service().rooms.getOccupancyDiagnostics().queries === occupancyBefore.queries) {
        assert(performance.now() < renewalDeadline, "Sustained typing did not cross the existing fixed occupancy renewal boundary.");
        await new Promise<void>(resolveCadence => setTimeout(resolveCadence, 500));
        await edit(round++);
        if (performance.now() - lastRefresh >= typingTiming.refreshMs) {
          for (const peer of peers) peer.socket.emit("chat:room:typing-start", { version: 1, ...peer.source });
          lastRefresh = performance.now();
        }
      }
      await settle();
      for (const key of keys) {
        const value = f.typingProjections.get(f.members[key].userId); assertWire(value); assert(value); assert.equal(shownCount(value), size - 1);
        assert.equal(value.displayNames.includes(({ tutor: "Rowan Chat Tutor", student: "Alex Chat Student", guardian: "Jamie Chat Guardian" })[key]), false);
      }
      // Deliberate rapid valid starts exercise rejection without touching the
      // separate room-visibility or participant request budgets; stop still wins.
      if (peers[0]) for (let index = 0; index < 12; index++) peers[0].socket.emit("chat:room:typing-start", { version: 1, ...peers[0].source });
      for (const page of pages) await composer(page).fill("");
      for (const peer of peers) peer.socket.emit("chat:room:typing-stop", { version: 1, ...peer.source });
      await untilTutor(() => f.service().rooms.getTypingDiagnostics().sources === 0 && keys.every(key => {
        const value = f.typingProjections.get(f.members[key].userId); return value?.roomId === room.id && shownCount(value) === 0;
      }), "Rate-limited positive activity prevented final stops from clearing the cohort.");
      await settle();
      const after = f.service().rooms.getTypingDiagnostics(), memoryAfter = process.memoryUsage();
      assert.equal(after.databaseOperations - before.databaseOperations, 0);
      assert.equal(total("history") - historyBefore, 0, "Typing retrieved message history.");
      assert.equal(total("participants") - participantsBefore, 0, "Typing retrieved participant pages.");
      assert.equal(f.occupancyProtocolMetrics().participants.requests - participantSocketBefore, 0, "Typing requested a participant page on the shared socket.");
      assert.equal(total("sockets") - socketBefore, 0, "Typing created another browser socket connection.");
      assert.equal(activityNotifications - notices, 0, "Ephemeral typing emitted a PostgreSQL room notification.");
      assert.equal(await fingerprint(), durableBefore, "Typing changed durable room/preferences/messages/audit records.");
      assert.deepEqual(await f.privateState(), privateBefore, "Healthy typing changed private messages, reads, recovery or notification state.");
      assert.equal(f.service().io.sockets.sockets.size, size);
      workloads.push({ concurrentAccounts: size, renderingBrowsers: 3, additionalAuthenticatedSockets: peers.length, concurrentTypingAccounts: size,
        incoming: after.incoming - before.incoming, accepted: after.accepted - before.accepted, rejected: after.rejected - before.rejected,
        outgoing: after.outgoing - before.outgoing, coalesced: after.coalesced - before.coalesced,
        typingDatabaseOperations: after.databaseOperations - before.databaseOperations, typingDatabaseOperationsBasis: "architectural diagnostic: manager has no SQL dependency",
        persistentTypingWrites: 0, observedRoomPostgresNotifications: activityNotifications - notices,
        zeroDisclosureAndWriteFieldsBasis: "assertion-derived invariants; durable fingerprints, strict wire projection, distinct counts and separate privacy controls",
        unexpectedHistoryRequests: total("history") - historyBefore, unexpectedParticipantRequests: f.occupancyProtocolMetrics().participants.requests - participantSocketBefore,
        additionalBrowserSockets: total("sockets") - socketBefore, duplicateParticipants: 0, draftDisclosure: 0, hiddenDisclosure: 0,
        elapsedMs: rounded(performance.now() - started), heapDeltaBytes: memoryAfter.heapUsed - memoryBefore.heapUsed, rssDeltaBytes: memoryAfter.rss - memoryBefore.rss,
        normalOccupancyAuthorityQueries: f.service().rooms.getOccupancyDiagnostics().queries - occupancyBefore.queries,
        normalRoomAuthorityQueries: f.service().rooms.getDiagnostics().queries - authorityBefore.queries,
        sustainedAcrossOccupancyRenewal: f.service().rooms.getOccupancyDiagnostics().queries > occupancyBefore.queries,
        remainingTypingSources: after.sources, activeExpiryEntries: after.expiryEntries, outstandingTimers: after.timerCount });
      // Separate privacy/control phase: security changes may legitimately
      // refresh room authority. They are excluded from healthy typing-only SQL,
      // HTTP and durable-write measurements above.
      const guardian = f.members.guardian, current = await privacy.getV4(guardian.actor);
      await privacy.updateV4(guardian.actor, { version: current.version, shareRoomTyping: false });
      await untilTutor(() => typingFrames.get(pages[2])?.canPublish === false, "Controlled non-sharing browser retained publication authority.");
      const hiddenBefore = f.typingOutgoing.get(f.members.student.userId) ?? 0;
      await composer(pages[2]).fill(`A hidden cohort draft ${size}.`); await settle();
      assert.equal(f.typingOutgoing.get(f.members.student.userId) ?? 0, hiddenBefore, "Non-sharing activity changed a viewer's metadata.");
      const disabled = await privacy.getV4(guardian.actor), beforeEnable = capture([pages[2]]);
      await privacy.updateV4(guardian.actor, { version: disabled.version, shareRoomTyping: true });
      await fresh(beforeEnable);
      const messaging = createMessagingRepository(f.pool);
      const beforeBlock = capture(pages.slice(1));
      await messaging.blockUser(f.members.student.actor, guardian.userId);
      try {
        await fresh(beforeBlock); await settle();
        await composer(pages[2]).fill(`A fresh blocked cohort edit ${size}.`);
        await untilTutor(() => f.typingProjections.get(f.members.tutor.userId)?.displayNames.includes("Jamie Chat Guardian") === true, "Unrelated viewer lost permitted activity during blocking.");
        const filtered = f.typingProjections.get(f.members.student.userId); assert(filtered); assert.equal(shownCount(filtered), 0);
        assertWire(filtered);
      } finally { const beforeUnblock = capture(pages.slice(1)); await messaging.unblockUser(f.members.student.actor, guardian.userId); await fresh(beforeUnblock); }
      for (const page of pages) await composer(page).fill("");
      await untilTutor(() => f.service().rooms.getTypingDiagnostics().sources === 0, "Privacy workload retained composing sources.");
      await settle();
      await composer(pages[0]).fill(`An actual composing draft during real delivery ${size}.`);
      await untilTutor(() => f.typingProjections.get(f.members.guardian.userId)?.displayNames.includes("Rowan Chat Tutor") === true, "Simultaneous delivery did not establish composing activity.");
      const body = `A real fictional message delivered while typing to ${size} accounts.`;
      await f.send(room.id, body);
      for (const page of pages) await untilTutor(async () => await page.getByRole("region", { name: "Room message history", exact: true }).getByText(body, { exact: true }).count() === 1, "Simultaneous real delivery was missing or duplicated.");
      await composer(pages[0]).fill(""); await settle();
    }
    // Actual transport loss clears immediately, independently from occupancy grace.
    const dropped = peers.at(-1); assert(dropped);
    dropped.socket.emit("chat:room:typing-start", { version: 1, ...dropped.source });
    await untilTutor(() => f.service().rooms.getTypingDiagnostics().sources > 0, "The disconnect sample did not establish activity.");
    dropped.socket.disconnect(); await untilTutor(() => f.service().rooms.getTypingDiagnostics().sources === 0, "Disconnect retained typing through occupancy grace.");
  } finally {
    for (const peer of peers) peer.socket.disconnect();
    await observer.query(`UNLISTEN ${realtimeNotificationChannel}`); observer.off("notification", notification); observer.release();
    for (const page of pages) await page.goto(`${f.web.origin}/dashboard`);
  }
  await untilTutor(() => f.service().rooms.getDiagnostics().subscriptions === 0 && f.service().rooms.getTypingDiagnostics().sources === 0, "Controlled peer cleanup retained subscriptions or typing.");
  assert.equal((await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count, 50);
  return workloads;
}
