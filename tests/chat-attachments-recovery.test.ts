import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { createAttachmentQueue, UploadLimit, type UploadTransport } from "../src/components/chat-messages/attachment-queue";
import { createRoomSearchController } from "../src/components/chat-messages/search-controller";
import { parseDatabaseRealtimeNotification } from "../shared/realtime/database-events";
import type { RoomChatRoom, RoomMessageVisibility } from "../src/lib/chat-rooms/message-types";

const limits = { maxBytes: 100, maxFiles: 3, total: 300 };
const file = (name = "Geometry.txt") => new File(["text"], name, { type: "text/plain" });
const row = (status: string, id = "id") => ({ id, name: "Geometry.txt", status });
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function setup(t: TestContext, overrides: Partial<UploadTransport> = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  const queue = createAttachmentQueue({
    initiate: async (_, key) => row("reserved", key),
    upload: async () => {},
    status: async ids => ids.map(id => row("ready", id)),
    cancel: async () => {},
    ...overrides,
  });
  t.after(() => queue.dispose());
  queue.configure(limits, false);
  return {
    queue, items: () => queue.getSnapshot().items,
    tick: async (ms: number) => { t.mock.timers.tick(ms); await turn(); },
  };
}

test("initiation cooldown, ambiguous retry and rapid clicks preserve File, order and request identity", async t => {
  const chosen = file(), other = file("Two.txt"), third = file("Three.txt");
  const requests: string[] = [], uploaded: File[] = [];
  const held = Promise.withResolvers<ReturnType<typeof row>>();
  const { queue, items, tick } = setup(t, {
    async initiate(f, key) {
      if (f !== chosen) return row("queued", key);
      requests.push(key);
      if (requests.length === 1) throw new UploadLimit("2");
      if (requests.length === 2) throw new TypeError("Lost response");
      return held.promise;
    },
    async upload(_, f) { uploaded.push(f); },
  });
  queue.add([chosen, other, third]);
  await turn();
  const key = items()[0].key;
  assert.equal(queue.getSnapshot().retryAt, 12000);
  assert.equal(items()[0].status, "Upload failed");
  queue.remove(items()[2].key);
  await tick(1999);
  queue.retry(key);
  assert.deepEqual(requests, [key]);
  assert.equal(items()[0].file, chosen);
  await tick(1);
  assert.equal(queue.getSnapshot().retryAt, 0);
  queue.retry(key);
  await turn();
  assert.equal(items()[0].status, "Upload failed");
  assert.equal(items()[0].file, chosen);
  for (let i = 0; i < 20; i++) queue.retry(key);
  assert.deepEqual(requests, [key, key, key]);
  held.resolve(row("reserved"));
  await turn();
  await tick(750);
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0], chosen);
  assert.equal(items()[1].file, other);
  assert.deepEqual(items().map(item => item.status), ["Ready", "Ready"]);
});

test("PUT and status share bounded Retry-After, reuse queued bytes and require no duplicate upload", async t => {
  const keys: string[] = [];
  let uploads = 0, checks = 0;
  const { queue, items, tick } = setup(t, {
    async initiate(_, key) { keys.push(key); return row(keys.length === 1 ? "reserved" : "queued"); },
    async upload() { uploads++; throw new UploadLimit(new Date(13000).toUTCString()); },
    async status() {
      if (++checks === 1) throw new UploadLimit("900");
      return [row("ready")];
    },
  });
  queue.add([file()]);
  await turn();
  const key = items()[0].key;
  assert.equal(queue.getSnapshot().retryAt, 13000);
  await tick(3000);
  queue.retry(key);
  await turn();
  await tick(750);
  assert.equal(items()[0].status, "Check again");
  assert.equal(queue.getSnapshot().retryAt, Date.now() + 300000);
  queue.retry(key);
  await tick(300000);
  assert.equal(checks, 1);
  queue.retry(key);
  await tick(750);
  assert.equal(items()[0].status, "Ready");
  assert.deepEqual(keys, [key, key]);
  assert.equal(uploads, 1);
});

test("only a confirmed expired reservation rotates identity and a lost replacement stays recoverable", async t => {
  const keys: string[] = [];
  const { queue, items, tick } = setup(t, {
    async initiate(_, key) {
      keys.push(key);
      if (keys.length === 1) return row("expired");
      if (keys.length === 2) throw Error();
      return row("scanning");
    },
    upload: async () => assert.fail("unexpected PUT"),
  });
  const chosen = file();
  queue.add([chosen]);
  await turn();
  assert.equal(items()[0].file, chosen);
  queue.retry(items()[0].key);
  await turn();
  await tick(750);
  assert.equal(keys.length, 3);
  assert.notEqual(keys[0], keys[1]);
  assert.equal(keys[1], keys[2]);
  assert.equal(items()[0].status, "Ready");
});

for (const phase of ["Preparing", "Uploading", "Checking file", "Ready", "Upload failed"]) {
  test("authoritative disablement during " + phase + " permits removal and retires late callbacks", async t => {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const signals: AbortSignal[] = [];
    async function pause(stage: string, signal: AbortSignal) {
      if (stage !== phase) return;
      signals.push(signal);
      await gate.promise;
    }
    const { queue, items, tick } = setup(t, {
      async initiate(_, key, signal) {
        calls++;
        if (phase === "Upload failed") throw Error();
        await pause("Preparing", signal);
        return row("reserved", key);
      },
      async upload(_, __, signal) { await pause("Uploading", signal); },
      async status(ids, signal) { await pause("Checking file", signal); return ids.map(id => row("ready", id)); },
    });
    const chosen = file();
    queue.add([chosen]);
    await turn();
    await tick(750);
    const key = items()[0].key;
    assert.equal(items()[0].status, phase);
    queue.configure("disabled", false);
    assert.equal(items()[0].file, chosen);
    assert(signals.every(signal => signal.aborted));
    queue.retry(key);
    queue.add([file()]);
    assert.equal(calls, 1);
    queue.remove(key);
    queue.configure(limits, false);
    queue.add([file("New.txt")]);
    gate.resolve();
    await turn();
    await tick(60000);
    assert.equal(calls, 2);
    assert.equal(items().length, 1);
    assert.equal(items()[0].file.name, "New.txt");
  });
}

test("temporary verification keeps selections, read-only stops work and denial clears it", async t => {
  const { queue, items, tick } = setup(t);
  const chosen = file();
  queue.add([chosen]);
  await turn();
  for (const mode of ["checking", "temporary"] as const) {
    queue.configure(mode, false);
    await tick(60000);
    assert.equal(items()[0].file, chosen);
    assert.equal(items()[0].status, "Checking file");
  }
  queue.configure(limits, false);
  await tick(750);
  assert.equal(items()[0].status, "Ready");
  queue.configure("readonly", false);
  queue.add([file()]);
  assert.equal(items().length, 1);
  assert.equal(items()[0].status, "Check again");
  queue.configure("denied", false);
  assert.deepEqual(items(), []);
});

test("unmount, room and identity replacement retire timers and pending requests", async t => {
  const held = Promise.withResolvers<ReturnType<typeof row>>();
  const signals: AbortSignal[] = [];
  const { queue, items, tick } = setup(t, {
    async initiate(f, _, signal) {
      if (f.name === "One.txt") throw new UploadLimit(null);
      signals.push(signal);
      return held.promise;
    },
  });
  queue.add([file("One.txt"), file("Two.txt")]);
  await turn();
  assert.equal(queue.getSnapshot().retryAt, 15000);
  let updates = 0;
  const unsubscribe = queue.subscribe(() => updates++);
  queue.dispose();
  assert(signals[0].aborted);
  held.reject(new UploadLimit("80"));
  await tick(90000);
  assert.equal(updates, 0);
  assert.equal(items().length, 0);
  assert.equal(queue.getSnapshot().retryAt, 0);
  unsubscribe();
});

test("withdrawal notification rejects file metadata and additional keys", () => {
  const event = { version: 1, type: "chat.room.attachment_withdrawn", occurredAt: new Date().toISOString(),
    roomId: randomUUID(), eventId: randomUUID(), messageId: randomUUID() };
  const parse = (extra: object) => parseDatabaseRealtimeNotification("tutorseekers_realtime", JSON.stringify({ ...event, ...extra })).ok;
  assert(parse({}));
  for (const key of ["filename", "key", "bytes", "name", "attachmentId"]) assert(!parse({ [key]: "private" }));
});

test("withdrawal fences delayed historical navigation and a second stale authority response", async t => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<RoomMessageVisibility>();
  const fresh = Promise.withResolvers<RoomMessageVisibility>();
  const message = { id: "target", displayName: "Participant", body: "Exercise", isOwnMessage: false,
    createdAt: new Date().toISOString(), attachments: [{ id: "id", name: "Private.txt", kind: "txt" as const, bytes: 4 }] };
  let calls = 0;
  const c = createRoomSearchController({
    search: async () => ({ items: [], cursor: null }),
    context: async id => {
      await first.promise;
      return { targetId: id, items: [message], olderCursor: null, newerCursor: null };
    },
    revalidate: () => ++calls === 1 ? second.promise : fresh.promise,
  });
  t.after(() => c.dispose());
  c.setReady(true);
  const opening = c.view(message.id);
  c.contentChanged(true);
  first.resolve();
  await opening;
  await turn();
  const current = () => c.getSnapshot().window?.items[0];
  assert(current());
  assert(!current()?.attachments);
  c.contentChanged(true);
  const response = { room: {} as RoomChatRoom, allowedIds: [message.id], visibilityKey: "same", updatedMessages: [message] };
  second.resolve(response);
  await turn();
  assert.equal(calls, 2);
  assert(!current()?.attachments);
  fresh.resolve({ ...response, updatedMessages: [{ ...message, attachments: [{ ...message.attachments[0], name: "Allowed.txt" }] }] });
  await turn();
  assert.equal(current()?.attachments?.[0].name, "Allowed.txt");
  c.contentChanged(false);
  assert.equal(current()?.attachments?.[0].name, "Allowed.txt");
  c.contentChanged(true);
  assert(!current()?.attachments);
});
