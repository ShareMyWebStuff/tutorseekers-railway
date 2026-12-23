import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { mentionMarker } from "../../shared/chat-room-mentions";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import type { RoomChatMessage, RoomMessagePage } from "../../src/lib/chat-rooms/message-types";
import { createMessagingActorResolver } from "../../src/lib/messaging/actor";
import { queueSql, queueParams } from "../../src/lib/chat-rooms/attachments/queue";
import { monitorSettings } from "../../src/lib/chat-rooms/attachments/config";
import { createOwnedBetterAuthPreparer, createPerformanceClient, PerformanceClientError } from "./client";
import type { PerformanceContext } from "./context";
import { mapConcurrent } from "./runner";
import { assertGroupPage, groupObjectives, GroupMetrics, throughput, verifyGroupOrder } from "./group-model";
import { createRoomNotificationStore, roomLookupLimit } from "../../realtime/src/notifications/room-store";
import { recipientMatch, wakePending, witnesses, type RecipientPolicy } from "./group-model";
import type { GroupActor } from "./group-seed";

type Delivery = { start: number; hint?: number; unread?: number; notification?: number };
function peer(ctx: PerformanceContext, actor: GroupActor) {
  const client = createPerformanceClient({
    baseUrl: ctx.config.webOrigin,
    userId: actor.userId,
    email: actor.email,
    password: ctx.handle.password,
    allowedConversationIds: [],
    signal: ctx.signal,
    timeoutMs: 12000,
  });
  const shell = createRoomMessageRepository(ctx.pool, { secret: ctx.handle.secret });
  const trusted = () =>
    createMessagingActorResolver(async () => ({
      user: { id: actor.userId },
      session: { id: client.identity()!.sessionId },
    }))(new Headers());
  let room = "",
    token = "",
    subscriptionId = "",
    typing = 0,
    occupancy = 0,
    wrong = 0;
  const pending = new Map<string, Delivery>(),
    earlyNotifications = new Map<string, number>();
  const connect = async () => {
    await client.connect(ctx.config.realtimeOrigins[0]);
    const socket = client.roomSocket();
    socket.on("chat:room:changed", (event) => {
      if (event.subscriptionId !== subscriptionId) return;
      if (event.roomId !== room) {
        wrong++;
        return;
      }
      wakePending(pending.values(), performance.now());
    });
    socket.on("chat:unread-changed", () => {
      for (const d of pending.values()) d.unread ??= performance.now();
    });
    socket.on("chat:notification", (event) => {
      const d = pending.get(event.messageId);
      if (d) d.notification = performance.now();
      else if (pending.size && earlyNotifications.size < 32) earlyNotifications.set(event.messageId, performance.now());
    });
    socket.on("chat:room:typing-changed", () => typing++);
    socket.on("chat:room:occupancy", () => occupancy++);
  };
  const enter = async (id: string, metrics?: GroupMetrics) => {
    const socket = client.roomSocket();
    if (subscriptionId) socket.emit("chat:room:unsubscribe", { roomId: room, subscriptionId });
    room = id;
    subscriptionId = randomUUID();
    token = (await shell.openShell(await trusted(), { roomId: room })).context;
    const input = { roomId: room, subscriptionId };
    const ack = await socket.timeout(10000).emitWithAck("chat:room:subscribe", input);
    assert(ack.ok && ack.roomId === room && ack.subscriptionId === subscriptionId, "Subscription rejected");
    const began = performance.now();
    const visible = await socket
      .timeout(10000)
      .emitWithAck("chat:room:occupancy-visibility", { ...input, visible: true });
    assert(visible.ok);
    metrics?.record("occupancyAck", performance.now() - began);
  };
  function request<T>(path: string, body?: unknown, context = token) {
    return client.requestJson(
      "/api/chat-rooms/" + room + "/" + path,
      { headers: { "X-Chat-Context": context }, ...(body !== undefined ? { method: "POST", body } : {}) },
      (v): v is T => !!v && typeof v === "object" && "ok" in v && v.ok === true,
    );
  }
  async function history(before?: string) {
    const response = await request<{ page: RoomMessagePage }>(
      "messages" + (before ? "?before=" + encodeURIComponent(before) : ""),
    );
    assertGroupPage(room, response.page);
    return response.page;
  }
  async function read() {
    const { unread } = await request<{ unread: { readContext: string; readToken: string | null } }>("unread");
    if (unread.readToken) await request("unread", { markAll: unread.readToken }, unread.readContext);
  }
  async function change(kind: "bookmarks" | "reactions", messageId: string) {
    const { items } = await request<{
      items: { revision: string; saved?: boolean; reactions?: { code: string; selected: boolean }[] }[];
    }>(kind, { ids: [messageId] });
    const item = items[0];
    assert(item?.revision);
    const action =
      kind === "bookmarks"
        ? { saved: !item.saved }
        : { code: "helpful", selected: !item.reactions?.some((r) => r.code === "helpful" && r.selected) };
    await request(kind + "/change", { messageId, revision: item.revision, ...action });
  }
  async function send(
    clientMessageId: string,
    body: string,
    replyToMessageId?: string,
    retry = false,
    reference?: string,
    metrics?: GroupMetrics,
  ) {
    const input = { roomId: room, subscriptionId, version: 1 as const };
    const socket = client.roomSocket();
    const began = performance.now();
    socket.emit("chat:room:typing-start", input, (ack) => {
      if (ack.ok) metrics?.record("typingAck", performance.now() - began);
    });
    try {
      const response = await request<{ result: { message: RoomChatMessage; idempotent: boolean } }>("messages", {
        body: reference ? body + " " + mentionMarker : body,
        clientMessageId,
        ...(reference
          ? { mentions: [{ start: body.length + 1, end: body.length + 1 + mentionMarker.length, reference }] }
          : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
      });
      assert(response.result.idempotent === retry && response.result.message.isOwnMessage);
      return response.result.message;
    } finally {
      socket.emit("chat:room:typing-stop", input);
    }
  }
  async function ownerPins(id: string) {
    const context = (await shell.openShell(await trusted(), { roomId: id })).context;
    const headers = { "X-Chat-Context": context };
    const path = "/api/chat-rooms/" + id + "/pins";
    const pins = await client.requestJson(
      path,
      { headers },
      (v): v is { pins: { items: { id: string }[]; revision: string } } => !!v && typeof v === "object" && "pins" in v,
    );
    const previous = pins.pins.items[0]?.id;
    const target =
      previous ??
      (
        await ctx.pool.query(
          'SELECT id FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence" DESC LIMIT 1',
          [id],
        )
      ).rows[0].id;
    return () =>
      client.requestJson(
        path,
        { method: "POST", headers, body: { messageId: target, revision: pins.pins.revision, pinned: !previous } },
        (v): v is { ok: true } => !!v && typeof v === "object" && "ok" in v && v.ok === true,
      );
  }
  return {
    ownerPins,
    client,
    actor,
    connect,
    enter,
    read,
    change,
    history,
    send,
    request,
    pending,
    earlyNotifications,
    trusted,
    counters: () => ({ typing, occupancy, wrong }),
    room: () => room,
  };
}
type Peer = ReturnType<typeof peer>;
export async function connectGroup(ctx: PerformanceContext, actors: GroupActor[]) {
  const peers = actors.map((actor) => peer(ctx, actor));
  const auth = createOwnedBetterAuthPreparer({
    pool: ctx.pool,
    baseURL: ctx.config.webOrigin,
    secret: ctx.handle.secret,
    assertLocalOwned: ctx.assertOwned,
  });
  try {
    await mapConcurrent(peers, 4, (p) => p.client.authenticatePrepared(auth));
    const start = performance.now();
    await mapConcurrent(peers, 10, async (p, i) => {
      await pause(
        Math.max(0, (ctx.config.rampSeconds * 1000 * i) / peers.length - (performance.now() - start)),
        undefined,
        { signal: ctx.signal },
      );
      await p.connect();
    });
    return peers;
  } catch (error) {
    for (const p of peers) p.client.close();
    throw error;
  }
}

export async function exercise(
  ctx: PerformanceContext,
  peers: Peer[],
  rooms: string[],
  buckets: number,
  mode: "popular" | "distributed",
  seconds: number,
  policy: RecipientPolicy,
) {
  const { config, signal, pool } = ctx;
  const groups = Array.from({ length: mode === "popular" ? 1 : buckets }, (_, i) =>
    peers.filter((_, j) => mode === "popular" || j % buckets === i),
  );
  const room = (i: number) => rooms[mode === "popular" ? 0 : 1 + i];
  const repo = createChatRoomRepository(pool);
  const navigation = new GroupMetrics();
  const warm = performance.now();
  const latest: string[] = [];
  await mapConcurrent(groups, 3, async (group, i) => {
    await mapConcurrent(group, 4, (p) => p.enter(room(i), navigation));
    const page = await group[0].history();
    latest[i] = page.items.at(-1)!.id;
    await group[0].request("messages/search", { query: "geometry", mineOnly: false, limit: 10 });
  });
  const count = () => peers.filter((p) => p.client.diagnostics().connected).length;
  assert.equal(count(), config.users);
  const all = policy.mode === "all";
  const authority = createRoomNotificationStore(pool);
  const eligible = new Set<Peer>();
  async function verifyGrants(group: Peer[], messageId?: string) {
    for (let j = 0; j < group.length; j += roomLookupLimit) {
      signal.throwIfAborted();
      const chunk = group.slice(j, j + roomLookupLimit);
      const grants = await authority.lookupMany(
        chunk[0].room(),
        chunk.map((p) => ({ userId: p.actor.userId, sessionId: p.client.identity()!.sessionId })),
        messageId,
      );
      grants.forEach((grant, k) => {
        assert(grant && (!messageId || grant.messageVisible), "Unexpected denial in fully eligible fixture");
        eligible.add(chunk[k]);
      });
    }
  }
  // Stable, fully enrolled fixture. Never shrink the expected cohort to
  // hide an unexpected authorisation failure.
  if (policy.mode !== "sampled") for (const group of groups) await verifyGrants(group);
  const checked = new Set<Peer>();
  const messages: { expected: number; confirmed: number }[] = [];
  let attempted = 0,
    accepted = 0,
    delayed = 0,
    duplicateViews = 0,
    reconciliations = 0;
  const offered = all ? groups.length * 2 : seconds * config.messagesPerSecond;
  const baseline = peers.map((p) => p.counters());
  const ledger = new Map<string, { sender: string; room: string; id?: string; start: number; ack?: number }>();
  const metrics = new GroupMetrics(),
    early = new GroupMetrics(),
    late = new GroupMetrics();
  const pages = new Map<string, string[][]>(),
    active = new Set<Peer>();
  const startAt = Date.now(),
    start = performance.now(),
    end = start + seconds * 1000;
  const period = 1000 / config.messagesPerSecond,
    running = new Set<Promise<void>>();
  const db: { at: number; total: number; active: number; lockWaits: number; connected: number; waiting: number }[] = [];
  let skipped = 0,
    peakWork = 0,
    missing = 0,
    duplicates = 0,
    reconciled = 0,
    expected = 0,
    errors = 0;
  const capture = (id: string, page: RoomMessagePage) => {
    assertGroupPage(id, page);
    const group = pages.get(id) ?? [];
    group.push(page.items.map((item) => item.id));
    pages.set(id, group);
  };
  async function observe(p: Peer, d: Delivery, key: string, message: RoomChatMessage) {
    const limit = d.start + 4000;
    while (!d.hint && performance.now() < limit) await pause(10, undefined, { signal });
    if (d.hint) metrics.record("roomHint", d.hint - d.start);
    else missing++;
    const deadline = d.start + 12000;
    let page: RoomMessagePage | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const before: string | null | undefined = page?.olderCursor;
      try {
        page = before
          ? await metrics.measure("boundary", () => p.history(before))
          : (
              await metrics.measure("reconcile", () =>
                p.request<{ result: { page: RoomMessagePage } }>("messages/reconcile", { ids: [] }),
              )
            ).result.page;
        reconciliations++;
      } catch (error) {
        if (
          !(error instanceof PerformanceClientError) ||
          error.status !== 429 ||
          attempt === 3 ||
          performance.now() + error.retryAfterMs >= deadline
        )
          throw error;
        await pause(error.retryAfterMs, undefined, { signal });
        continue;
      }
      const outcome = recipientMatch(page.items, message);
      if (outcome === "duplicate") duplicateViews++;
      capture(p.room(), page);
      if (outcome === "confirmed") break;
      if (!page.olderCursor || attempt === 3 || performance.now() >= deadline) throw Error("Expected message missing");
    }
    const at = performance.now();
    if (at > deadline) metrics.timeouts++;
    if (at - d.start >= 1000) delayed++;
    checked.add(p);
    reconciled++;
    metrics.record("visibility", at - d.start);
    (d.start < start + seconds * 500 ? early : late).record("visibility", at - d.start);
    if (d.unread) metrics.record("unreadHint", d.unread - d.start);
    if (d.notification) metrics.record("notification", d.notification - d.start);
    p.pending.delete(key);
  }
  async function submit(n: number) {
    const i = n % groups.length,
      group = groups[i],
      index = Math.floor(n / groups.length) % group.length;
    const sender = group[index],
      id = room(i),
      key = randomUUID(),
      body = "Lesson " + id + " " + key;
    active.add(sender);
    const viewers = witnesses(group, index, policy, (p) => policy.mode === "sampled" || eligible.has(p));
    assert(viewers.length);
    const mention =
      !all && n % 13 === 7
        ? await metrics.measure("suggest", () =>
            sender.request<{ items: { reference: string }[] }>("mentions/suggestions", {
              query: "Synthetic",
              limit: 5,
            }),
          )
        : undefined;
    const reference = mention?.items[0]?.reference;
    const began = performance.now();
    const entry: { room: string; start: number; id?: string; ack?: number; sender: string } = {
      room: id,
      start: began,
      sender: sender.actor.identityId,
    };
    ledger.set(key, entry);
    attempted++;
    const expectedPeers = viewers.map((p) => {
      const d: Delivery = { start: began };
      p.pending.set(key, d);
      return { p, d };
    });
    try {
      const message = await metrics.measure(reference ? "mention" : n % 4 === 1 ? "reply" : "submit", () =>
        sender.send(key, body, n % 4 === 1 ? latest[i] : undefined, false, reference, metrics),
      );
      entry.ack = performance.now();
      entry.id = message.id;
      (began < start + seconds * 500 ? early : late).record("submission", entry.ack - began);
      metrics.record("submission", entry.ack - began);
      latest[i] = message.id;
      accepted++;
      expected += viewers.length;
      const observation = { expected: viewers.length, confirmed: 0 };
      messages.push(observation);
      if (all) await verifyGrants(viewers, message.id);
      // Room hints contain no message ID. Correlate by checking the exact
      // server-assigned ID in the authoritative response on each witness.
      for (const { p, d } of expectedPeers) {
        p.pending.delete(key);
        d.notification = p.earlyNotifications.get(message.id);
        p.earlyNotifications.delete(message.id);
        p.pending.set(message.id, d);
      }
      const tasks = [
        mapConcurrent(expectedPeers, all ? Math.min(config.maxInFlight, 8) : 3, async ({ p, d }) => {
          try {
            await observe(p, d, message.id, message);
            observation.confirmed++;
          } catch (error) {
            if (!(error instanceof PerformanceClientError)) errors++;
          }
        }),
      ];
      if (!all && n % 10 === 3 && message.editToken)
        tasks.push(
          metrics.measure("edit", async () => {
            await sender.request("messages/" + message.id + "/edit", {
              body: body + " revised",
              revision: message.editToken,
              clientEditId: randomUUID(),
            });
          }),
        );
      const outcomes = await Promise.allSettled(tasks);
      for (const outcome of outcomes)
        if (outcome.status === "rejected" && !(outcome.reason instanceof PerformanceClientError)) errors++;
    } finally {
      for (const p of viewers) {
        p.pending.delete(key);
        if (entry.id) p.pending.delete(entry.id);
        if (!p.pending.size) p.earlyNotifications.clear();
      }
    }
  }
  async function auxiliary(n: number) {
    const i = n % groups.length,
      group = groups[i],
      p = group[(Math.floor(n / groups.length) + 1) % group.length];
    if (n % 11 !== 6) active.add(p);
    // Coprime stride keeps actions distributed across rooms.
    switch (n % 11) {
      case 1:
      case 8:
        return metrics.measure("reaction", () => p.change("reactions", latest[i]));
      case 2:
        return metrics.measure("read", () => p.read());
      case 3:
        return metrics.measure("search", () =>
          p.request("messages/search", { query: "geometry", mineOnly: false, limit: 10 }),
        );
      case 4:
        return metrics.measure("bookmark", () => p.change("bookmarks", latest[i]));
      case 6: {
        active.add(peers[0]);
        const update = await metrics.measure("pins", () => peers[0].ownerPins(rooms[6]));
        return metrics.measure("pinUpdate", update);
      }
      case 9:
        return metrics.measure("directory", async () => repo.discoverRooms(await p.trusted()));
      default: {
        const page = await metrics.measure("history", () => p.history());
        capture(room(i), page);
        if (n % 11 === 5 && page.olderCursor)
          capture(room(i), await metrics.measure("older", () => p.history(page.olderCursor!)));
      }
    }
  }
  const launch = (fn: () => Promise<unknown>) => {
    if (running.size >= Math.floor(config.maxInFlight / 4)) {
      skipped++;
      return;
    }
    const task = fn()
      .then(
        () => undefined,
        (error) => {
          if (!(error instanceof PerformanceClientError)) errors++;
        },
      )
      .finally(() => running.delete(task));
    running.add(task);
    peakWork = Math.max(peakWork, running.size);
  };
  const sample = async () => {
    const status = await ctx.databaseSample();
    db.push({ ...status, at: Date.now(), connected: count(), waiting: pool.waitingCount });
    const start = performance.now();
    const connection = await pool.connect();
    try {
      metrics.record("controllerPoolAcquire", performance.now() - start);
      await metrics.measure("monitor", () => connection.query(queueSql, queueParams(monitorSettings())));
    } finally {
      connection.release();
    }
    if (status.total >= 80) reason = "database connection ceiling";
  };
  let reason = "";
  try {
    for (let n = 0; n < offered; n++) {
      if (all) {
        signal.throwIfAborted();
        await sample();
        if (reason) break;
        try {
          await submit(n);
        } catch {
          errors++;
          break;
        }
        continue;
      }
      signal.throwIfAborted();
      if (reason) break;
      const due = start + n * period;
      await pause(Math.max(0, due - performance.now()), undefined, { signal });
      metrics.record("schedulerLag", Math.max(0, performance.now() - due));
      if (performance.now() >= end || performance.now() - due > period) {
        skipped += 2;
        continue;
      }
      if (
        (metrics.failed + metrics.timeouts >= 5 && metrics.failed + metrics.timeouts > metrics.attempts * 0.05) ||
        errors >= 3 ||
        skipped >= 5
      ) {
        reason = "sustained failures or generator saturation";
        break;
      }
      launch(() => submit(n));
      if (n % (config.messagesPerSecond * 5) === 0) launch(sample);
      await pause(Math.max(0, due + period * 0.4 - performance.now()), undefined, { signal });
      launch(() => auxiliary(n));
    }
    if (!reason && !all) await pause(Math.max(0, end - performance.now()), undefined, { signal });
  } finally {
    await Promise.allSettled(running);
  }
  const finish = performance.now(),
    steadyMs = reason || all ? finish - start : seconds * 1000;
  const commits = (
    await pool.query<{ id: string; room: string; key: string; sender: string }>(
      `SELECT id,"senderIdentityId" AS sender,"roomId" AS room,"clientMessageId" AS key
    FROM chat_room_message WHERE "clientMessageId"=ANY($1::uuid[])`,
      [[...ledger.keys()]],
    )
  ).rows;
  const confirmed = new Set<string>();
  for (const row of commits) {
    const entry = ledger.get(row.key);
    if (confirmed.has(row.key)) duplicates++;
    if (!entry || entry.sender !== row.sender || entry.room !== row.room || entry.id !== row.id) errors++;
    confirmed.add(row.key);
  }
  let lost = 0,
    within = 0;
  for (const [key, e] of ledger)
    if (e.id) {
      if (!confirmed.has(key)) lost++;
      else if (all || e.ack! <= end) within++;
    }
  for (const [id, windows] of pages) {
    const positions = await pool.query<{ id: string; seq: number }>(
      'SELECT id,"messageSequence"::int AS seq FROM chat_room_message WHERE "roomId"=$1',
      [id],
    );
    verifyGroupOrder(windows, new Map(positions.rows.map((r) => [r.id, r.seq])));
  }
  const connected = count();
  const activity = peers.reduce(
    (sum, p, i) => {
      const v = p.counters();
      return {
        typing: sum.typing + v.typing - baseline[i].typing,
        occupancy: sum.occupancy + v.occupancy - baseline[i].occupancy,
        wrong: sum.wrong + v.wrong,
      };
    },
    { typing: 0, occupancy: 0, wrong: 0 },
  );
  const summary = metrics.snapshot();
  const valid =
    !reason &&
    !skipped &&
    !lost &&
    !errors &&
    !duplicates &&
    !missing &&
    !activity.wrong &&
    confirmed.size > 0 &&
    db.every((sample) => sample.connected === peers.length) &&
    metrics.failed === 0 &&
    metrics.timeouts === 0 &&
    attempted === offered &&
    (policy.mode === "sampled" || checked.size === peers.length) &&
    (!all || accepted === offered) &&
    !duplicateViews &&
    reconciled === expected &&
    connected === peers.length;
  const result = {
    mode,
    coverage: {
      ...policy,
      offered,
      attempted,
      accepted,
      rejected: attempted - accepted,
      committed: commits.length,
      expected,
      confirmed: reconciled,
      missing: expected - reconciled,
      missingHints: missing,
      delayed,
      duplicateViews,
      reconciliations,
      distinct: checked.size,
      limits: metrics.rejected,
      timeouts: metrics.timeouts,
      unexpected: errors + metrics.failed,
      ...(all ? { messages } : {}),
    },
    objectives: all
      ? []
      : groupObjectives(summary, peers.length === 100 || (peers.length === 250 && mode === "distributed") ? 500 : 1000),
    navigation: navigation.snapshot(),
    startAt,
    warmupMs: start - warm,
    steadyMs,
    elapsedWithDrainMs: finish - start,
    peakWork,
    connected,
    active: active.size,
    rooms: groups.length,
    largest: Math.max(...groups.map((g) => g.length)),
    within,
    commits: commits.length,
    messagesPerSecond: throughput(within, steadyMs),
    lost,
    duplicates,
    errors,
    expected,
    reconciled,
    missing,
    skipped,
    reason,
    activity,
    db,
    summary,
    early: early.snapshot(),
    late: late.snapshot(),
    valid: valid && (summary.unexpectedRate ?? 1) < 0.01,
  };
  console.log(
    JSON.stringify({
      ...result,
      objectives: undefined,
      navigation: undefined,
      summary: undefined,
      early: undefined,
      late: undefined,
      db: undefined,
      failures: summary.errors,
    }),
  );
  return result;
}
