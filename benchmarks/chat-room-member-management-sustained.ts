import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Client } from "pg";
import { io, type Socket } from "socket.io-client";
import { loadRealtimeConfig } from "../realtime/src/config";
import { createAuthenticationStore } from "../realtime/src/database";
import { createRealtimeServer } from "../realtime/src/server";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import { createRoomNotificationStore } from "../realtime/src/notifications/room-store";
import { createRoomGroupNotificationStore } from "../realtime/src/notifications/room-group-store";
import { createRoomNotificationPublisher } from "../realtime/src/notifications/room-notifications";
import { createRoomUnreadInvalidator } from "../realtime/src/notifications/room-unread";
import { createMemberManagementRepository } from "../src/lib/chat-rooms/member-management-repository";
import { createRoomMessageRepository } from "../src/lib/chat-rooms/message-repository";
import { createRoomUnreadRepository } from "../src/lib/chat-rooms/unread-repository";
import { createUnreadSummaryController } from "../src/lib/chat-rooms/client/unread-summary";
import { issueRealtimeTicket } from "../src/lib/realtime-ticket-store";
import { ChatRoomError } from "../src/lib/chat-rooms/types";
import { chatActorFor, chatTestDatabaseURL, waitForChatCondition } from "../tests/chat-test-helpers";
import type { AccountRole } from "../shared/account-roles";
import type { ClientToServerEvents, ServerToClientEvents, RoomSubscriptionAcknowledgement, RoomVisibilityAcknowledgement } from "../shared/realtime";
import { isRoomTypingChanged } from "../shared/realtime/room-typing-events";
import { isRoomOccupancySummary } from "../shared/realtime/room-occupancy-events";
import { isRoomNotificationEvent } from "../shared/realtime/room-notification-events";
import { isRoomChangedEvent, isRoomUnavailableEvent } from "../shared/realtime/room-events";
import { parseDatabaseRealtimeNotification } from "../shared/realtime/database-events";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms";
import { createMemberBenchmarkFixture, memberBenchmarkFailure, memberBenchmarkNames, type MemberBenchmarkAccount } from "./chat-room-member-management-fixture";
import { memberManagementDistribution } from "./chat-room-member-management";

const continuousMs = 35_000;
export const sustainedMemberPopulations = [100, 500, 1000] as const;
export function parseSustainedMemberOptions(args: readonly string[]) {
  let output = "dist/chat-room-member-management-benchmark/sustained.json", participants: 100 | 500 | 1000 | undefined;
  for (let i = 0; i < args.length; i += 2) {
    assert(args[i + 1] !== undefined, "Every supported option requires a value.");
    if (args[i] === "--output") output = args[i + 1];
    else if (args[i] === "--participants") { const n = Number(args[i + 1]); assert(n === 100 || n === 500 || n === 1000); participants = n; }
    else throw new Error("Supported options: --output <new ignored JSON>, --participants 100|500|1000.");
  }
  return { output: chatBenchmarkOutputPath(output), populations: participants ? [participants] : [...sustainedMemberPopulations] };
}

type Peer = { key: string; account: MemberBenchmarkAccount; role: AccountRole; roomId: string; subscriptionId: string; socket?: Socket<ServerToClientEvents, ClientToServerEvents>; unregister?: () => void; canPublish?: boolean; occupancyUntil?: number; typingUntil?: number; nonemptyTyping?: number; changed: number; typing: number; renewals: number; unavailable: number; current: boolean };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function boundedMap<T>(values: readonly T[], concurrency: number, operation: (value: T) => Promise<void>) {
  let next = 0, failed = false; const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, values.length) }, async () => { while (!failed && next < values.length) { try { await operation(values[next++]); } catch (error) { failed = true; throw error; } } }));
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected"); if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Authenticated connection setup failed after in-flight workers drained.");
}

/** Real PostgreSQL, the production room/typing/occupancy/notification managers,
 * native timers, and actual ticket-authenticated WebSockets for the 100 cohort.
 * Larger cohorts replace only the network adapter with explicitly simulated
 * clients; their authority lookups still use the real PostgreSQL store. */
async function runCohort(population: number, report: Record<string, unknown>) {
  const cpu = process.cpuUsage(), loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable();
  let fixture: Awaited<ReturnType<typeof createMemberBenchmarkFixture>> | undefined;
  let service: ReturnType<typeof createRealtimeServer> | undefined, manager: ReturnType<typeof createRoomSubscriptionManager> | undefined;
  let listener: Client | undefined, publisher: ReturnType<typeof createRoomNotificationPublisher> | undefined, invalidator: ReturnType<typeof createRoomUnreadInvalidator> | undefined;
  let typingTimer: ReturnType<typeof setInterval> | undefined, collecting = false, finishedAt = Infinity, stopped = false;
  const simulatedAcknowledgementTimers = new Set<ReturnType<typeof setTimeout>>();
  const peers: Peer[] = [], summaries: ReturnType<typeof createUnreadSummaryController>[] = [], unsubscribers: (() => void)[] = [];
  const peerByKey = new Map<string, Peer>(), peersByUser = new Map<string, Peer[]>();
  const failures: unknown[] = [], errors: string[] = [];
  const quiet = { debug() {}, info() {}, warn() {}, error(event: string) { errors.push(`Realtime operational error: ${event}`); } };
  const initialMemory = process.memoryUsage();
  const metrics = { messages: 0, smallerRoomMessages: 0, concurrentWriteBatches: 0, mutations: 0, rejectedMutedSends: 0, rejectedRemovedSends: 0, typingAccepted: 0, typingRejected: 0,
    notificationFrames: 0, notificationFramesOutsideInput: 0, duplicateNotifications: 0, unauthorisedNotifications: 0, malformedFrames: 0, staleAdmissionFrames: 0, missedTypingRenewals: 0, unexpectedEmptyTypingFrames: 0, expiredTypingFrames: 0, incorrectPostingRestorations: 0, incorrectAdmissionRestorations: 0,
    readAdvances: 0, occupancyRenewals: 0, reconnects: 0, maximumReconnectMs: 0, maximumWithdrawalMs: 0, maximumMuteReconciliationMs: 0,
    maximumExpiryReconciliationMs: 0, maximumRequiredUnreadDelayMs: 0, maximumRssBytes: initialMemory.rss, maximumHeapBytes: initialMemory.heapUsed, maximumSynchronousCallbackMs: 0,
    callbacksAbove50Ms: 0, maximumRoomQueue: 0, maximumTypingQueue: 0, maximumNotificationQueue: 0 };
  const notificationKeys = new Set<string>(), removedMessages = new Set<string>(), requiredUnread: { at: number; target: number; delivered: (number | undefined)[] }[] = [];
  const metricSnapshot = () => ({ ...metrics, maximumSynchronousCallbackMs: service ? null : metrics.maximumSynchronousCallbackMs, callbacksAbove50Ms: service ? null : metrics.callbacksAbove50Ms });
  let inputStartedAt = 0, muted = false, removed = false, left = false, postingFence = false, removalFence = false, phase = "seed", memorySamples = 1;
  let postingNotBefore: number | undefined;
  const continuouslyEligible = (peer: Peer) => !(peer.roomId === peers[0]?.roomId && [4, 5, 6].includes(peer.account.n));
  const recordTypingLeaseGap = (peer: Peer, observedAt: number) => {
    if (continuouslyEligible(peer) && peer.typingUntil !== undefined && peer.typingUntil <= observedAt) { metrics.missedTypingRenewals++; peer.typingUntil = undefined; }
  };
  const check = () => {
    const memory = process.memoryUsage(); metrics.maximumRssBytes = Math.max(metrics.maximumRssBytes, memory.rss); metrics.maximumHeapBytes = Math.max(metrics.maximumHeapBytes, memory.heapUsed);
    memorySamples++;
    assert(memory.rss < 1024 ** 3, "Sustained controller exceeded its explicit 1GiB bound."); assert.equal(errors.length, 0, errors[0]);
    if (manager) { metrics.maximumRoomQueue = Math.max(metrics.maximumRoomQueue, manager.getDiagnostics().pending); metrics.maximumTypingQueue = Math.max(metrics.maximumTypingQueue, manager.getTypingDiagnostics().pending); }
    const notifications = publisher?.diagnostics() ?? service?.notifications.group.diagnostics();
    if (notifications) metrics.maximumNotificationQueue = Math.max(metrics.maximumNotificationQueue, notifications.pending, notifications.maximumPending);
    if (collecting) { const observedAt = Date.now(); for (const peer of peers) recordTypingLeaseGap(peer, observedAt); }
  };
  const measureCallback = (callback: () => void) => { const at = performance.now(); try { callback(); } finally { const duration = performance.now() - at; metrics.maximumSynchronousCallbackMs = Math.max(metrics.maximumSynchronousCallbackMs, duration); if (duration > 50) metrics.callbacksAbove50Ms++; } };
  const clock = { now: Date.now, setTimeout(callback: () => void, ms: number) { return setTimeout(() => measureCallback(callback), ms); }, clearTimeout(timer: ReturnType<typeof setTimeout> | number) { clearTimeout(timer); }, setImmediate(callback: () => void) { return setImmediate(() => measureCallback(callback)); }, clearImmediate(timer: ReturnType<typeof setImmediate> | number) { clearImmediate(timer as ReturnType<typeof setImmediate>); } };
  const observe = (peer: Peer, event: string, payload: unknown) => {
    if (!peer.current) return;
    const during = collecting && performance.now() <= finishedAt;
    if (event === "chat:room:typing-changed") {
      const observedAt = Date.now();
      if (!isRoomTypingChanged(payload) || new Set(payload.displayNames).size !== payload.displayNames.length) { metrics.malformedFrames++; return; }
      if (payload.subscriptionId !== peer.subscriptionId || payload.roomId !== peer.roomId) { metrics.staleAdmissionFrames++; return; }
      if (peer.roomId === peers[0]?.roomId && payload.canPublish) {
        if (peer.account.n === 2 && postingFence && (postingNotBefore === undefined || Date.now() < postingNotBefore)) metrics.incorrectPostingRestorations++;
        if (peer.account.n === 4 && removalFence) metrics.incorrectAdmissionRestorations++;
      }
      peer.canPublish = payload.canPublish; if (during) {
        recordTypingLeaseGap(peer, observedAt); peer.typing++;
        if (payload.displayNames.length || payload.additionalCount) {
          if (payload.validUntil <= observedAt) { metrics.expiredTypingFrames++; peer.typingUntil = undefined; }
          else { peer.typingUntil = payload.validUntil; peer.nonemptyTyping = (peer.nonemptyTyping ?? 0) + 1; }
        } else { if (continuouslyEligible(peer) && (peer.nonemptyTyping ?? 0) > 0) metrics.unexpectedEmptyTypingFrames++; peer.typingUntil = undefined; }
      }
    } else if (event === "chat:room:occupancy") {
      if (!isRoomOccupancySummary(payload)) { metrics.malformedFrames++; return; }
      if (payload.subscriptionId !== peer.subscriptionId || payload.roomId !== peer.roomId) { metrics.staleAdmissionFrames++; return; }
      if (during && peer.occupancyUntil !== undefined && payload.validUntil > peer.occupancyUntil) { peer.renewals++; metrics.occupancyRenewals++; }
      peer.occupancyUntil = payload.validUntil;
    } else if (event === "chat:room:changed") { if (!isRoomChangedEvent(payload)) { metrics.malformedFrames++; return; } if (payload.subscriptionId !== peer.subscriptionId || payload.roomId !== peer.roomId) { metrics.staleAdmissionFrames++; return; } if (during) peer.changed++; }
    else if (event === "chat:room:unavailable") { if (!isRoomUnavailableEvent(payload)) { metrics.malformedFrames++; return; } if (payload.subscriptionId !== peer.subscriptionId || payload.roomId !== peer.roomId) { metrics.staleAdmissionFrames++; return; } peer.unavailable++; }
    else if (event === "chat:notification") {
      if (!isRoomNotificationEvent(payload)) { metrics.malformedFrames++; return; }
      const key = `${peer.key}/${payload.messageId}`; if (notificationKeys.has(key)) metrics.duplicateNotifications++; notificationKeys.add(key); if (during) metrics.notificationFrames++; else metrics.notificationFramesOutsideInput++;
      if (peer.account.n === 4 && removedMessages.has(payload.messageId)) metrics.unauthorisedNotifications++;
    } else if (event === "chat:unread-changed") {
      summaries.forEach((summary, index) => { if ([7, Math.floor(population / 2), population][index] === peer.account.n && peer.roomId === peers[0]?.roomId) summary.invalidate(); });
    }
  };
  try {
    const f = await createMemberBenchmarkFixture([population, 50, 50, 50, 50], false, step => { phase = `seed-${step}`; }); fixture = f; report.database = f.configuration;
    report.seededRooms = f.rooms.map(({ members, ownershipType, actorAuthority, capacity }) => ({ members, ownershipType, actorAuthority, capacity })); phase = "prepare-native-workload";
    await f.pool.query('INSERT INTO account_presence_preference("userId","shareRoomPresence","shareRoomTyping") SELECT "userId",true,true FROM member_benchmark_account WHERE n>0');
    await f.pool.query('INSERT INTO account_group_notification_preference("userId",enabled,sound,content) SELECT "userId",true,false,\'generic\' FROM member_benchmark_account WHERE n>0');
    const preferenceBefore = (await f.pool.query('SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY "userId")::text) AS fingerprint FROM account_group_notification_preference p')).rows[0].fingerprint;
    const main = f.rooms[0], history = createRoomMessageRepository(f.pool, { secret: f.secret }), unread = createRoomUnreadRepository(f.pool, { secret: f.secret });
    const management = createMemberManagementRepository(f.pool, { cursorSecret: f.secret, postingMutesEnabled: true }), store = createRoomNotificationStore(f.pool);
    const actor = async (n: number) => chatActorFor(f.accounts[n]);
    const role = (n: number): AccountRole => n === 1 ? "tutor" : n % 5 === 0 ? "parent_guardian" : "student";
    for (let n = 1; n <= population; n++) peers.push({ key: `main-${n}`, account: f.accounts[n], role: role(n), roomId: main.id, subscriptionId: randomUUID(), changed: 0, typing: 0, renewals: 0, unavailable: 0, current: true });
    for (const [roomIndex, room] of f.rooms.slice(1).entries()) for (let n = 7 + roomIndex * 10; n < 17 + roomIndex * 10; n++) peers.push({ key: `small-${peers.length}`, account: f.accounts[n], role: role(n), roomId: room.id, subscriptionId: randomUUID(), changed: 0, typing: 0, renewals: 0, unavailable: 0, current: true });
    for (const n of [2, 6]) {
      const sessionId = randomUUID(); await f.pool.query('INSERT INTO session(id,"userId",token,"expiresAt","updatedAt") VALUES($1,$2,$3,clock_timestamp()+interval \'4 hours\',clock_timestamp())', [sessionId, f.accounts[n].userId, randomUUID()]);
      peers.push({ key: `second-device-${n}`, account: { ...f.accounts[n], sessionId }, role: role(n), roomId: main.id, subscriptionId: randomUUID(), changed: 0, typing: 0, renewals: 0, unavailable: 0, current: true });
    }
    // Index stable peer objects, so reconnects replace their connection and
    // subscription fields without rebuilding or widening observer recipients.
    for (const peer of peers) { assert(!peerByKey.has(peer.key)); peerByKey.set(peer.key, peer); const group = peersByUser.get(peer.account.userId) ?? []; group.push(peer); peersByUser.set(peer.account.userId, group); }
    const users = () => f.accounts.slice(1).map(value => value.userId), sessions = peers.map(peer => peer.account.sessionId);
    let origin = "";
    if (population === 100) {
      const config = { ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: f.connectionString, REALTIME_PORT: "3001", REALTIME_ALLOWED_ORIGINS: "http://127.0.0.1:3000", REALTIME_DB_POOL_MAX: "8", REALTIME_LOG_LEVEL: "error" }), port: 0 };
      service = createRealtimeServer(config, quiet, { store: createAuthenticationStore(config, quiet), presenceClock: clock }); await service.listen();
      const address = service.httpServer.address(); assert(address && typeof address === "object"); origin = `http://127.0.0.1:${address.port}`;
      manager = service.rooms;
    } else {
      manager = createRoomSubscriptionManager({ lookup: store.lookup, occupancyLookup: store.lookupOccupancy, occupancyClock: clock, isHealthy: () => true, async join() {}, async leave() {}, emit(key, event, payload) { const peer = peerByKey.get(key); if (peer) observe(peer, event, payload); } });
      const notificationStore = createRoomGroupNotificationStore(f.pool);
      publisher = createRoomNotificationPublisher({ connectedUsers: users, recipients: (ids, connected) => notificationStore.recipients(ids, connected, sessions), emit(userId, payload, target) { for (const peer of peersByUser.get(userId) ?? []) if (peer.current && peer.account.userId === userId && target.sessionIds.includes(peer.account.sessionId)) observe(peer, "chat:notification", payload); }, reset() {}, onError() { errors.push("Notification publisher failed."); } });
      invalidator = createRoomUnreadInvalidator({ connectedUsers: users, recipients: store.unreadRecipients, emit(userId, payload) { for (const peer of peersByUser.get(userId) ?? []) if (peer.current && peer.account.userId === userId) observe(peer, "chat:unread-changed", payload); }, onError() { errors.push("Unread invalidator failed."); } });
      listener = new Client({ connectionString: f.connectionString }); await listener.connect();
      listener.on("notification", notification => { const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload); if (!parsed.ok) return; const event = parsed.event;
        if (event.type === "chat.room.message_created") manager!.changed(event.roomId);
        else if (event.type === "chat.room.membership_changed") manager!.invalidateMembership(event.roomId, event.userId);
        else if (event.type === "chat.room.posting_changed") manager!.invalidatePosting(event.roomId, event.userId);
        invalidator!.receive(event); publisher!.receive(event);
      }); listener.on("error", () => errors.push("Native database listener failed.")); await listener.query("LISTEN tutorseekers_realtime");
    }
    const connect = async (peer: Peer) => {
      peer.current = true; peer.subscriptionId = randomUUID(); peer.canPublish = undefined;
      if (service) {
        const issued = await issueRealtimeTicket(f.pool, peer.account, { ttlSeconds: 60, rateLimitPerMinute: 30 }); assert.equal(issued.kind, "issued"); assert(issued.kind === "issued");
        const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io(origin, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: "http://127.0.0.1:3000" }, auth: { ticket: issued.ticket } }); peer.socket = socket;
        socket.onAny((event: string, payload: unknown) => observe(peer, event, payload));
        await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error("Authenticated socket connection timed out.")), 5000); socket.once("connect", () => { clearTimeout(timer); resolve(); }); socket.once("connect_error", () => { clearTimeout(timer); reject(new Error("Authenticated socket connection failed.")); }); socket.connect(); });
        const subscribed = await new Promise<RoomSubscriptionAcknowledgement>((resolve, reject) => { socket.timeout(5000).emit("chat:room:subscribe", { roomId: peer.roomId, subscriptionId: peer.subscriptionId }, (error, value) => error ? reject(error) : resolve(value)); }); assert(subscribed.ok);
        const visible = await new Promise<RoomVisibilityAcknowledgement>((resolve, reject) => { const timer = setTimeout(() => reject(new Error("Visibility acknowledgement timed out.")), 5000); socket.emit("chat:room:occupancy-visibility", { roomId: peer.roomId, subscriptionId: peer.subscriptionId, visible: true }, value => { clearTimeout(timer); resolve(value); }); }); assert(visible.ok);
      } else {
        peer.unregister = manager!.register({ socketId: peer.key, userId: peer.account.userId, sessionId: peer.account.sessionId, role: peer.role, isCurrent: () => peer.current });
        const subscribed = await new Promise<RoomSubscriptionAcknowledgement>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => { if (settled) return; settled = true; simulatedAcknowledgementTimers.delete(timer); reject(new Error("Simulated subscription acknowledgement timed out after the same 5s bound as an actual socket.")); }, 5000);
          simulatedAcknowledgementTimers.add(timer);
          const acknowledge = (value: RoomSubscriptionAcknowledgement) => { if (settled) return; settled = true; clearTimeout(timer); simulatedAcknowledgementTimers.delete(timer); resolve(value); };
          try { manager!.subscribe(peer.key, { roomId: peer.roomId, subscriptionId: peer.subscriptionId }, acknowledge); }
          catch (error) { if (!settled) { settled = true; clearTimeout(timer); simulatedAcknowledgementTimers.delete(timer); reject(error); } }
        }); assert(subscribed.ok);
        manager!.visibility(peer.key, { roomId: peer.roomId, subscriptionId: peer.subscriptionId, visible: true });
      }
    };
    phase = "initial-subscriptions"; await boundedMap(peers, 8, connect);
    phase = "initial-projection-reconciliation";
    await waitForChatCondition(() => peers.every(peer => peer.occupancyUntil !== undefined && peer.canPublish === true), "Initial authorised projections did not settle.", 30_000);
    phase = "initial-unread-reconciliation"; const watched = [7, Math.floor(population / 2), population];
    for (let index = 0; index < watched.length; index++) {
      const accountActor = await actor(watched[index]); const summary = createUnreadSummaryController({ load: interests => unread.summary(accountActor, { roomIds: [...interests] }) }); summaries.push(summary); summary.watch(main.id);
      unsubscribers.push(summary.subscribe(() => { const state = summary.getSnapshot(), at = performance.now(), mainCount = state.rooms.find(room => room.roomId === main.id)?.count; if (state.status !== "ready" || mainCount === undefined) return; for (const required of requiredUnread) if (BigInt(mainCount) >= BigInt(required.target) && required.delivered[index] === undefined) { required.delivered[index] = at; metrics.maximumRequiredUnreadDelayMs = Math.max(metrics.maximumRequiredUnreadDelayMs, at - required.at); } })); summary.start();
    }
    await waitForChatCondition(() => summaries.every(summary => summary.getSnapshot().status === "ready"), "Initial unread controllers did not settle.");
    phase = "initial-message-authority"; const targetActor = await actor(2), removedActor = await actor(4), readerActor = await actor(6), churnActor = await actor(5), smallerRoomSender = await actor(8);
    let targetShell = await history.openShell(targetActor, { roomId: main.id }), removedShell = await history.openShell(removedActor, { roomId: main.id });
    const readerShell = await history.openShell(readerActor, { roomId: main.id });
    const reference = async (n: number) => { const page = await management.listManagedMembers(f.actors.owner, { roomId: main.id, search: n === 2 ? memberBenchmarkNames.target : `Synthetic Member ${n.toString().padStart(4, "0")}` }); assert.equal(page.items.length, 1); return page.items[0].memberRef; };
    const posting = async (action: "mute" | "revoke") => { const review = await management.reviewManagedPostingMute(f.actors.owner, { roomId: main.id, memberRef: await reference(2) }); const capability = review.actions.find(value => value.action === action && value.authority === main.actorAuthority); assert(capability); const result = await management.actManagedPostingMute(f.actors.owner, { roomId: main.id, memberRef: review.detail.memberRef, input: { token: capability.token, clientActionId: randomUUID(), reasonCode: "administrative_correction", confirmed: true, ...(action === "mute" ? { duration: "5_minutes" as const } : {}) } }); assert(!result.idempotent); metrics.mutations++; return result; };
    const membership = async (action: "remove" | "reinstate") => { const review = await management.reviewManagedMember(f.actors.owner, { roomId: main.id, memberRef: await reference(4) }); const capability = review.actions.find(value => value.action === action); assert(capability); const result = await management.actManagedMember(f.actors.owner, { roomId: main.id, memberRef: review.detail.memberRef, input: { token: capability.token, clientActionId: randomUUID(), reasonCode: "administrative_correction", confirmed: true } }); assert(!result.idempotent); metrics.mutations++; };
    const waitPublishing = async (expected: boolean, at: number) => { await waitForChatCondition(() => peers.filter(peer => peer.account.n === 2 && peer.roomId === main.id).every(peer => peer.canPublish === expected), "Both target devices failed to reconcile posting authority."); return performance.now() - at; };
    let cursor = 0;
    const typingTurn = () => {
      if (stopped) return; const batch = Math.max(1, Math.ceil(peers.length / 120));
      for (let i = 0; i < batch; i++) { const peer = peers[cursor++ % peers.length]; if (!peer.current || peer.canPublish !== true || peer.account.n === 4 && removed || peer.account.n === 5 && left) continue;
        const payload = { version: 1 as const, roomId: peer.roomId, subscriptionId: peer.subscriptionId };
        const acknowledge = (response: { ok: boolean }) => { if (response.ok) metrics.typingAccepted++; else metrics.typingRejected++; };
        if (peer.socket?.connected) peer.socket.emit("chat:room:typing-start", payload, acknowledge); else if (!service) manager!.typingStart(peer.key, payload, acknowledge);
      }
    };
    peers.forEach(peer => { peer.changed = 0; peer.typing = 0; peer.renewals = 0; });
    phase = "continuous-input"; collecting = true; inputStartedAt = performance.now(); const inputCpu = process.cpuUsage(), inputMemory = process.memoryUsage(); loop.reset(); const deadline = inputStartedAt + continuousMs; typingTimer = setInterval(typingTurn, 25); typingTurn();
    let nextMessage = inputStartedAt, nextSmall = inputStartedAt, nextRead = inputStartedAt, nextAction = inputStartedAt + 1000, actionStep = 0, smallIndex = 0, reconnected = false;
    while (performance.now() < deadline) {
      check(); const now = performance.now();
      const writes: (() => Promise<void>)[] = [];
      if (now >= nextMessage) writes.push(async () => { const required = { at: performance.now(), target: ++metrics.messages, delivered: [undefined, undefined, undefined] }; requiredUnread.push(required); const sent = await f.core.persistMessage(f.actors.owner, { roomId: main.id, expectedGeneration: "0", clientMessageId: randomUUID(), body: "A synthetic continuous qualification contribution." }); if (removed) removedMessages.add(sent.message.id); nextMessage = now + 1000; });
      if (now >= nextSmall) { const room = f.rooms[1 + smallIndex++ % 4]; writes.push(async () => { await f.core.persistMessage(smallerRoomSender, { roomId: room.id, expectedGeneration: "0", clientMessageId: randomUUID(), body: "A permitted smaller-room contribution from a second authenticated actor." }); metrics.smallerRoomMessages++; nextSmall = now + 500; }); }
      if (writes.length > 1) metrics.concurrentWriteBatches++;
      await boundedMap(writes, 2, write => write());
      if (now >= nextRead) { const state = await unread.get(readerActor, { roomId: main.id, context: readerShell.context }); assert(state.readToken); await unread.advance(readerActor, { roomId: main.id, context: readerShell.context, markAll: state.readToken }); metrics.readAdvances++; nextRead = now + 1000; }
      if (now >= nextAction) {
        const step = actionStep++ % 6;
        phase = ["continuous-input-mute", "continuous-input-revoke", "continuous-input-expiry", "continuous-input-remove", "continuous-input-reinstate", "continuous-input-voluntary-departure"][step];
        if (step === 0 || step === 2) {
          await posting("mute"); muted = true; const at = performance.now(); metrics.maximumMuteReconciliationMs = Math.max(metrics.maximumMuteReconciliationMs, await waitPublishing(false, at)); postingFence = true; postingNotBefore = undefined;
          await assert.rejects(history.send(targetActor, { roomId: main.id, context: targetShell.context, clientMessageId: randomUUID(), body: "Forbidden synthetic muted contribution." }), (error: unknown) => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED" && error.reason === "POSTING_RESTRICTED"); metrics.rejectedMutedSends++;
          await unread.get(targetActor, { roomId: main.id, context: targetShell.context });
          if (step === 2) { const expiry = (await f.pool.query<{ expires: string }>('UPDATE chat_room_posting_mute SET "expiresAt"=clock_timestamp()+interval \'1500 milliseconds\' WHERE "roomId"=$1 AND "identityId"=$2 AND authority=$3 RETURNING "expiresAt"::text AS expires', [main.id, f.accounts[2].identityId, main.actorAuthority])).rows[0].expires;
            postingNotBefore = Date.parse(expiry); const expectedAt = performance.now() + postingNotBefore - Date.now(); await waitPublishing(false, performance.now());
            await assert.rejects(history.send(targetActor, { roomId: main.id, context: targetShell.context, clientMessageId: randomUUID(), body: "A second forbidden contribution before the finite deadline." }), (error: unknown) => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED" && error.reason === "POSTING_RESTRICTED"); metrics.rejectedMutedSends++;
            assert((await f.pool.query<{ before: boolean }>('SELECT clock_timestamp()<$1::timestamptz AS before', [expiry])).rows[0].before, "The pre-expiry denial probe must actually finish before the exact database deadline.");
            await waitForChatCondition(() => peers.filter(peer => peer.account.n === 2 && peer.roomId === main.id).every(peer => peer.canPublish === true), "A legitimate short fixture mute failed to expire.");
            assert((await f.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>=$1::timestamptz AS expired', [expiry])).rows[0].expired, "Publishing was restored before the exact database deadline.");
            metrics.maximumExpiryReconciliationMs = Math.max(metrics.maximumExpiryReconciliationMs, performance.now() - expectedAt); muted = false; postingFence = false;
            requiredUnread.push({ at: performance.now(), target: ++metrics.messages, delivered: [undefined, undefined, undefined] });
            const permitted = await history.send(targetActor, { roomId: main.id, context: targetShell.context, clientMessageId: randomUUID(), body: "A legitimately permitted contribution following authoritative expiry." }); assert.equal(permitted.idempotent, false);
            targetShell = await history.openShell(targetActor, { roomId: main.id }); }
        } else if (step === 1) { postingFence = false; await posting("revoke"); muted = false; metrics.maximumMuteReconciliationMs = Math.max(metrics.maximumMuteReconciliationMs, await waitPublishing(true, performance.now())); targetShell = await history.openShell(targetActor, { roomId: main.id }); }
        else if (step === 3) { const before = peers.filter(peer => peer.account.n === 4 && peer.roomId === main.id).map(peer => peer.unavailable); await membership("remove"); removed = true; const at = performance.now(); await waitForChatCondition(() => peers.filter(peer => peer.account.n === 4 && peer.roomId === main.id).every((peer, i) => peer.unavailable > before[i]), "Removal failed to withdraw the old admission."); metrics.maximumWithdrawalMs = Math.max(metrics.maximumWithdrawalMs, performance.now() - at); removalFence = true;
          await assert.rejects(history.send(removedActor, { roomId: main.id, context: removedShell.context, clientMessageId: randomUUID(), body: "Forbidden synthetic removed contribution." }), (error: unknown) => error instanceof ChatRoomError && ["UNAVAILABLE", "NOT_AUTHORIZED"].includes(error.code)); metrics.rejectedRemovedSends++; }
        else if (step === 4) { await membership("reinstate"); removed = false; for (const peer of peers.filter(peer => peer.account.n === 4 && peer.roomId === main.id)) { peer.socket?.disconnect(); peer.unregister?.(); removalFence = false; await connect(peer); } removedShell = await history.openShell(removedActor, { roomId: main.id }); }
        else { const current = await f.core.getMembershipForManagement(f.actors.owner, { roomId: main.id, userId: f.accounts[5].userId }); const departed = await f.core.leaveRoom(churnActor, { roomId: main.id, expectedGeneration: current.membershipGeneration, expectedVersion: current.version }); left = true;
          phase = "continuous-input-voluntary-readmission"; await f.core.joinRoom(churnActor, { roomId: main.id, expectedGeneration: departed.membershipGeneration }); left = false; phase = "continuous-input-voluntary-resubscription";
          for (const peer of peers.filter(peer => peer.account.n === 5 && peer.roomId === main.id)) { peer.socket?.disconnect(); peer.unregister?.(); await connect(peer); } }
        nextAction = performance.now() + 1500;
      }
      if (!reconnected && now - inputStartedAt >= 12_000) { phase = "continuous-input-transport-reconnection"; const peer = peers.find(value => value.key === "main-6")!; const at = performance.now(); peer.current = false; peer.socket?.disconnect(); peer.unregister?.(); await connect(peer); await waitForChatCondition(() => peer.canPublish === true, "Reconnected client failed to regain current authority."); metrics.maximumReconnectMs = Math.max(metrics.maximumReconnectMs, performance.now() - at); metrics.reconnects++; reconnected = true; }
      phase = "continuous-input";
      await delay(Math.min(25, Math.max(1, deadline - performance.now())));
    }
    finishedAt = performance.now(); check(); clearInterval(typingTimer); typingTimer = undefined; phase = "post-input-reconciliation";
    const continuousPeers = peers.filter(peer => !(peer.roomId === main.id && [4, 5, 6].includes(peer.account.n)));
    const perRoom = f.rooms.map(room => { const eligible = continuousPeers.filter(peer => peer.roomId === room.id); return { room: room === main ? "busy" : `smaller-${f.rooms.indexOf(room)}`, subscriptions: eligible.length, changedViewers: eligible.filter(peer => peer.changed > 0).length, typingViewers: eligible.filter(peer => peer.typing > 1).length, nonemptyTypingViewers: eligible.filter(peer => (peer.nonemptyTyping ?? 0) > 1).length, renewalViewers: eligible.filter(peer => peer.renewals > 0).length, minimumChangedFrames: Math.min(...eligible.map(peer => peer.changed)), minimumTypingFrames: Math.min(...eligible.map(peer => peer.typing)), starvedViewers: eligible.filter(peer => peer.changed === 0 || peer.typing < 2 || (peer.nonemptyTyping ?? 0) < 2).length }; });
    report.duringContinuousInput = { durationMs: finishedAt - inputStartedAt, ownershipType: main.ownershipType, actorAuthority: main.actorAuthority, capacity: main.capacity, cpuMicroseconds: process.cpuUsage(inputCpu), memoryBefore: inputMemory, memoryAfter: process.memoryUsage(), eventLoopDelayMs: { p95: loop.percentile(95) / 1e6, p99: loop.percentile(99) / 1e6, maximum: loop.max / 1e6 },
      workloadCadence: { typingNativeTimerMs: 25, typingCycleSourcesPerTurn: Math.max(1, Math.ceil(peers.length / 120)), busyRoomMessageIntervalMs: 1000, rotatingSmallerRoomMessageIntervalMs: 500, readAdvanceIntervalMs: 1000, minimumManagementActionSpacingMs: 1500 },
      classification: population === 100 ? { actualDistinctAuthenticatedAccounts: 100, actualWebSocketConnections: peers.length, simulatedClients: 0 } : { actualDistinctAuthenticatedAccounts: 0, actualWebSocketConnections: 0, simulatedClients: peers.length, realPostgreSQLAccounts: population, note: "Production manager callbacks replace only the Socket.IO network adapter; real PostgreSQL authority and notification stores remain in use." }, perRoom,
      requiredUnreadUpdates: requiredUnread.length * summaries.length, deliveredUnreadUpdates: requiredUnread.reduce((count, value) => count + value.delivered.filter(at => at !== undefined && at <= finishedAt).length, 0), metrics: metricSnapshot() };
    const settlingAt = performance.now(); await waitForChatCondition(() => requiredUnread.every(value => value.delivered.every(at => at !== undefined)), "Final required unread contribution was lost.", 15_000);
    report.postInputSettling = { durationMs: performance.now() - settlingAt, finalUnread: summaries.map(summary => summary.getSnapshot().total) };
    report.unreadLatencyMs = memberManagementDistribution(requiredUnread.flatMap(value => value.delivered.map(at => at! - value.at)));
    const preferenceAfter = (await f.pool.query('SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY "userId")::text) AS fingerprint FROM account_group_notification_preference p')).rows[0].fingerprint; assert.equal(preferenceAfter, preferenceBefore);
    const receipts = (await f.pool.query<{ total: number; distinct: number }>('SELECT count(*)::int AS total,count(DISTINCT ("actorIdentityId","clientActionId"))::int AS distinct FROM chat_room_member_moderation_operation')).rows[0]; assert.equal(receipts.total, metrics.mutations); assert.equal(receipts.total, receipts.distinct);
    // Re-evaluate against the complete committed set so notification delivery
    // racing the sender's commit response cannot escape the negative check.
    metrics.unauthorisedNotifications = [...notificationKeys].filter(key => { const separator = key.indexOf("/"), peer = peerByKey.get(key.slice(0, separator)); return peer?.account.n === 4 && removedMessages.has(key.slice(separator + 1)); }).length;
    report.beforeCleanup = { rooms: manager!.getDiagnostics(), typing: manager!.getTypingDiagnostics(), occupancy: manager!.getOccupancyDiagnostics(), notification: publisher?.diagnostics() ?? service?.notifications.group?.diagnostics(), unread: invalidator?.diagnostics() ?? service?.notifications.unread?.diagnostics() };
    const notificationDiagnostics = publisher?.diagnostics() ?? service?.notifications.group.diagnostics(), unreadDiagnostics = invalidator?.diagnostics() ?? service?.notifications.unread.diagnostics();
    assert.equal(errors.length, 0, errors[0]); assert.equal(notificationDiagnostics?.failures ?? 0, 0); assert.equal(unreadDiagnostics?.failures ?? 0, 0);
    metrics.maximumRoomQueue = Math.max(metrics.maximumRoomQueue, manager!.getDiagnostics().maximumPending); metrics.maximumTypingQueue = Math.max(metrics.maximumTypingQueue, manager!.getTypingDiagnostics().maximumPending);
    report.synchronousExecution = { productionTypingMaximumMs: manager!.getTypingDiagnostics().maximumSynchronousMs, productionNotificationMaximumMs: notificationDiagnostics?.maxSynchronousMs,
      instrumentedNativeCallbackMaximumMs: service ? null : metrics.maximumSynchronousCallbackMs, instrumentedCallbacksAbove50Ms: service ? null : metrics.callbacksAbove50Ms,
      scope: service ? "Production typing manager's own turn timing. Injected callback timing covers presence only; the actual room manager uses its production native timer implementation." : "Production typing manager's own turn timing plus injected native timeout and setImmediate callback timing for occupancy/typing. Database waits are asynchronous and excluded." };
    assert.equal(perRoom.reduce((sum, room) => sum + room.starvedViewers, 0), 0, "Continuously eligible room viewers were starved during native input.");
    assert(perRoom.every(room => room.renewalViewers === room.subscriptions), "Every continuously eligible subscription must renew occupancy authority during continuous input.");
    assert(requiredUnread.slice(0, -1).every(value => value.delivered.every(at => at !== undefined && at <= finishedAt)), "Unread progress depended on input becoming quiet.");
    assert(metrics.maximumRequiredUnreadDelayMs < 1000, "A required unread reconciliation exceeded one second.");
    assert(metrics.maximumWithdrawalMs < 1000 && metrics.maximumMuteReconciliationMs < 1000 && metrics.maximumExpiryReconciliationMs < 1000, "A security or finite-expiry reconciliation exceeded one second.");
    assert(metrics.maximumReconnectMs < 2000); assert.equal(metrics.malformedFrames + metrics.staleAdmissionFrames + metrics.duplicateNotifications + metrics.unauthorisedNotifications + metrics.missedTypingRenewals + metrics.unexpectedEmptyTypingFrames + metrics.expiredTypingFrames + metrics.incorrectPostingRestorations + metrics.incorrectAdmissionRestorations, 0);
    assert(metrics.typingAccepted > population && metrics.rejectedMutedSends > 0 && metrics.rejectedRemovedSends > 0 && metrics.readAdvances > 10 && metrics.notificationFrames > 0 && metrics.reconnects === 1 && metrics.concurrentWriteBatches > 5);
    assert(metrics.maximumRoomQueue <= 1000 && metrics.maximumTypingQueue <= 1000 && metrics.maximumNotificationQueue <= 512);
    report.status = "PASS";
  } catch (error) { failures.push(error); report.status = "FAIL"; report.failure = { phase, ...memberBenchmarkFailure(error) }; report.failureHealth = { inputElapsedMs: inputStartedAt ? performance.now() - inputStartedAt : null, rooms: manager?.getDiagnostics(), typing: manager?.getTypingDiagnostics(), occupancy: manager?.getOccupancyDiagnostics(), simulatedAcknowledgementTimers: simulatedAcknowledgementTimers.size, notification: publisher?.diagnostics() ?? service?.notifications.group.diagnostics(), unread: invalidator?.diagnostics() ?? service?.notifications.unread.diagnostics() }; }
  finally {
    stopped = true; collecting = false; if (typingTimer) clearInterval(typingTimer);
    const cleanupFailures: string[] = []; const cleanup = async (name: string, action: () => Promise<unknown> | unknown) => { try { await action(); } catch (error) { failures.push(error); cleanupFailures.push(name); } };
    for (let i = 0; i < unsubscribers.length; i++) await cleanup(`summary-observer-${i}`, () => unsubscribers[i]());
    for (let i = 0; i < summaries.length; i++) await cleanup(`summary-controller-${i}`, () => summaries[i].stop());
    for (let i = 0; i < peers.length; i++) { const peer = peers[i]; peer.current = false; await cleanup(`socket-${i}`, () => peer.socket?.disconnect()); await cleanup(`source-${i}`, () => peer.unregister?.()); }
    await cleanup("notification-publisher", () => publisher?.stop()); await cleanup("unread-publisher", () => invalidator?.stop());
    if (service) await cleanup("realtime-service", () => service!.close()); else await cleanup("room-manager", () => manager?.stop());
    await cleanup("database-listener", () => listener?.end());
    await cleanup("manager-inflight-drain", async () => { if (manager) await waitForChatCondition(() => manager!.getDiagnostics().active === 0 && manager!.getOccupancyDiagnostics().active === 0 && manager!.getTypingDiagnostics().active === 0 && summaries.every(summary => !summary.diagnostics().request), "Owned manager/controller work survived cleanup.", 15_000); });
    await cleanup("resource-assertions", () => {
      if (manager) { const room = manager.getDiagnostics(), typing = manager.getTypingDiagnostics(), occupancy = manager.getOccupancyDiagnostics();
        assert.equal(room.sources + room.subscriptions + room.pending + room.pendingAcknowledgements + room.active + room.timerCount + room.expiryEntries, 0);
        assert.equal(typing.sources + typing.accountViews + typing.accounts + typing.rooms + typing.expiryEntries + typing.pending + typing.active + typing.timerCount + typing.immediateCount + typing.accountIndexes + typing.roomWorkIndexes, 0);
        assert.equal(occupancy.rooms + occupancy.pending + occupancy.active + occupancy.graces + occupancy.subscriptions + occupancy.timerCount + occupancy.expiryEntries, 0);
      }
      assert.equal(peers.filter(peer => peer.socket?.connected).length, 0); assert(!service?.httpServer.listening);
      assert.equal(simulatedAcknowledgementTimers.size, 0);
      for (const summary of summaries) { const resource = summary.diagnostics(); assert(!resource.request && !resource.timer && !resource.deadline); }
      const notification = publisher?.diagnostics() ?? service?.notifications.group.diagnostics(); if (notification) assert.equal(notification.pending + notification.retained + notification.authorities + notification.ownerIndex + notification.viewerIndex + notification.roomIndex + Number(notification.timer) + Number(notification.dedupeTimer) + Number(notification.authorityTimer) + Number(notification.active), 0);
      const unreadState = invalidator?.diagnostics() ?? service?.notifications.unread.diagnostics(); if (unreadState) assert.equal(unreadState.pending + Number(unreadState.timer) + Number(unreadState.active) + Number(unreadState.recovery), 0);
    });
    report.afterCleanup = { rooms: manager?.getDiagnostics(), typing: manager?.getTypingDiagnostics(), occupancy: manager?.getOccupancyDiagnostics(), notification: publisher?.diagnostics() ?? service?.notifications.group?.diagnostics(), unread: invalidator?.diagnostics() ?? service?.notifications.unread?.diagnostics(), summaryControllers: summaries.map(summary => summary.diagnostics()), websocketConnections: peers.filter(peer => peer.socket?.connected).length, httpListening: service?.httpServer.listening ?? false, ownedProducerTimers: 0, simulatedAcknowledgementTimers: simulatedAcknowledgementTimers.size };
    await cleanup("operational-errors", () => { assert.equal(errors.length, 0, errors[0]); assert.equal(metrics.malformedFrames + metrics.staleAdmissionFrames + metrics.duplicateNotifications + metrics.unauthorisedNotifications + metrics.missedTypingRenewals + metrics.unexpectedEmptyTypingFrames + metrics.expiredTypingFrames + metrics.incorrectPostingRestorations + metrics.incorrectAdmissionRestorations, 0); });
    peerByKey.clear(); peersByUser.clear();
    const finalMemory = process.memoryUsage(); memorySamples++; metrics.maximumRssBytes = Math.max(metrics.maximumRssBytes, finalMemory.rss); metrics.maximumHeapBytes = Math.max(metrics.maximumHeapBytes, finalMemory.heapUsed);
    report.metrics = metricSnapshot(); report.memorySampling = { samples: memorySamples, scope: "Node startup, input checks and final sampling; no continuous or fixture-seed peak claim." }; report.cpuMicroseconds = process.cpuUsage(cpu); report.eventLoopDelayMs = { p95: loop.percentile(95) / 1e6, p99: loop.percentile(99) / 1e6, maximum: loop.max / 1e6 }; loop.disable();
    if (fixture) { const f = fixture; await cleanup("fixture", () => f.close()); const audit = new Client({ connectionString: chatTestDatabaseURL() }); await cleanup("schema-verification", async () => { await audit.connect(); const present = (await audit.query<{ present: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present', [f.schema])).rows[0].present; assert(!present); assert.equal(f.pool.totalCount + f.pool.idleCount + f.pool.waitingCount, 0); report.databaseCleanup = { ownedSchemaPresent: present, poolTotal: f.pool.totalCount, poolIdle: f.pool.idleCount, poolWaiting: f.pool.waitingCount }; }); await cleanup("schema-auditor", () => audit.end()); }
    report.cleanupFailures = cleanupFailures; if (failures.length) report.status = "FAIL";
    report.finalStates = { muted, removed, left };
  }
  if (failures.length) throw new AggregateError(failures, "Sustained qualification or cleanup failed.");
}

export async function runSustainedMemberBenchmark(options: ReturnType<typeof parseSustainedMemberOptions>) {
  chatTestDatabaseURL(); await ensureChatBenchmarkOutput(options.output); const started = performance.now(), reports: Record<string, unknown>[] = [], failures: unknown[] = [];
  for (const population of options.populations) { const report: Record<string, unknown> = { population, continuousInputTargetMs: continuousMs }; reports.push(report); try { await runCohort(population, report); } catch (error) { failures.push(error); } console.log(JSON.stringify({ phase: "member-sustained-cohort-complete", population, status: report.status })); }
  await writeFile(options.output, JSON.stringify({ version: 1, kind: "native-member-management-multiroom", status: failures.length ? "FAIL" : "PASS", durationMs: performance.now() - started,
    scope: "Synthetic loopback PostgreSQL, real production managers, actual ticket-authenticated sockets at 100 accounts; explicitly simulated network adapters at 500/1000. No rendering browser or production-capacity claim. Restart/listener-recovery security qualification is covered by the separate permanent integration suite.", cohorts: reports }, null, 2) + "\n", { flag: "wx" });
  if (failures.length) throw new AggregateError(failures, "One or more sustained cohorts failed; the report retains each result.");
}
if (process.argv[1] && /chat-room-member-management-sustained\.(?:ts|js)$/.test(process.argv[1])) void runSustainedMemberBenchmark(parseSustainedMemberOptions(process.argv.slice(2))).catch(() => { console.error("Sustained member-management qualification failed; inspect its requested report if output creation succeeded."); process.exitCode = 1; });
