import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import { resolve } from "node:path";

type Owner = { version: 1; deviceId: string; revision: string; ownerToken: string | null; generation: string | null; lastGeneration: string | null; renewal: boolean; seen: string[] };
type Display = { title: string; options: { body: string; icon: string; tag: string; renotify: boolean; data: { version: number; type: string; subscriptionGeneration: string } }; closed: boolean };
type Payload = { version: number; type: string; notificationId: string; subscriptionGeneration: string; plural: boolean };
type Reply = { applied: boolean; owner: Omit<Owner, "seen"> };
type Worker = { message(input: unknown): Promise<Reply>; push(payload: unknown): Promise<void>; subscriptionChanged(): Promise<void>; click(notification: { close(): void; data?: unknown }): Promise<void> };
const source = readFile(resolve("public/sw.js"), "utf8");
const token = "a".repeat(64);
function payload(generation: string, plural = false): Payload { return { version: 1, type: "message", notificationId: randomUUID(), subscriptionGeneration: generation, plural }; }
async function workerFixture() {
  const context = vm.createContext({ crypto: { randomUUID }, URL, console });
  new vm.Script(await source, { filename: "public/sw.js" }).runInContext(context);
  const create = vm.runInContext("createPushNotificationWorker", context) as (options: object) => Worker;
  let owner: Owner = { version: 1, deviceId: randomUUID(), revision: randomUUID(), ownerToken: null, generation: null, lastGeneration: null, renewal: false, seen: [] };
  const displays: Display[] = [], navigations: string[] = [], opened: string[] = [], hints: unknown[] = [];
  let focused = 0, shown = 0;
  const windows = [{ url: "https://tutorseekers.example.test/dashboard", postMessage: (message: unknown) => { hints.push(message); }, navigate: async (url: string) => { navigations.push(url); return { focus: async () => { focused++; } }; } }];
  const registration = {
    showNotification: async (title: string, options: Display["options"]) => { shown++; displays.push({ title, options, closed: false }); },
    getNotifications: async () => displays.filter((item) => !item.closed).map((item) => ({ data: item.options.data, close: () => { item.closed = true; } })),
  };
  const store = { read: async () => structuredClone(owner), update: async (change: (current: Owner) => { owner: Owner; applied: boolean }) => { const result = change(structuredClone(owner)); owner = structuredClone(result.owner); return result; } };
  const worker = create({ store, registration, clients: { matchAll: async () => windows, openWindow: async (url: string) => { opened.push(url); } }, origin: "https://tutorseekers.example.test" });
  return { worker, displays, navigations, opened, hints, registration, windows, owner: () => owner, focused: () => focused, shown: () => shown,
    async enable(generation = randomUUID()) { const current = await worker.message({ version: 1, operation: "read" }); await worker.message({ version: 1, operation: "install", expectedRevision: current.owner.revision, ownerToken: token, generation }); return generation; } };
}

test("the production worker displays only exact valid minimal payloads for its current local generation", async () => {
  const value = await workerFixture(); const generation = randomUUID();
  await value.worker.push(payload(generation)); assert.equal(value.shown(), 0);
  await value.enable(generation);
  for (const invalid of [null, {}, { ...payload(generation), version: 2 }, { ...payload(generation), body: "private" }, { ...payload(generation), url: "https://elsewhere.invalid" }, { ...payload(generation), subscriptionGeneration: "unsafe" }, { ...payload(generation), plural: 5 }, payload(randomUUID())]) await value.worker.push(invalid);
  assert.equal(value.shown(), 0);
  await value.worker.push(payload(generation)); assert.equal(value.shown(), 1);
  assert.equal(value.displays[0].title, "TutorSeekers"); assert.equal(value.displays[0].options.body, "You have a new message.");
  assert.deepEqual(Object.keys(value.displays[0].options.data).sort(), ["subscriptionGeneration", "type", "version"]);
});

test("concurrent duplicate push delivery produces one notification and fixed generic plural replacement", async () => {
  const value = await workerFixture(); const generation = await value.enable(); const event = payload(generation);
  await Promise.all([value.worker.push(event), value.worker.push(event), value.worker.push(event)]);
  assert.equal(value.shown(), 1);
  await value.worker.push(payload(generation, true)); assert.equal(value.shown(), 2);
  assert.equal(value.displays[1].options.body, "You have new messages."); assert.equal(value.displays[1].options.tag, value.displays[0].options.tag);
  assert.equal(value.displays[1].options.renotify, false);
});

test("worker ownership and deduplication retain bounded opaque metadata only", async () => {
  const value = await workerFixture(); const generation = await value.enable();
  for (let index = 0; index < 80; index++) await value.worker.push(payload(generation));
  assert.equal(value.owner().seen.length, 64);
  assert.deepEqual(Object.keys(value.owner()).sort(), ["deviceId", "generation", "lastGeneration", "ownerToken", "renewal", "revision", "seen", "version"]);
  const exposed = await value.worker.message({ version: 1, operation: "read" });
  assert(!("seen" in exposed.owner)); assert.equal(value.owner().generation, generation);
  assert.equal(value.displays.every((item) => !JSON.stringify(item.options).includes("fictional-device")), true);
});

test("logout clears the applicable notification and a late old installation cannot restore it", async () => {
  const value = await workerFixture(); const generation = await value.enable(); await value.worker.push(payload(generation));
  const old = await value.worker.message({ version: 1, operation: "read" });
  const clear = await value.worker.message({ version: 1, operation: "clear", expectedRevision: old.owner.revision, generations: [generation] });
  assert(clear.applied); assert.equal(value.owner().generation, null); assert.equal(value.owner().ownerToken, null); assert.equal(value.displays[0].closed, true);
  const stale = await value.worker.message({ version: 1, operation: "install", expectedRevision: old.owner.revision, ownerToken: token, generation });
  assert.equal(stale.applied, false); await value.worker.push(payload(generation)); assert.equal(value.shown(), 1);
});

test("stale account A clear or response cannot modify account B's fresh opaque owner", async () => {
  const value = await workerFixture(); const generationA = await value.enable(); const a = await value.worker.message({ version: 1, operation: "read" });
  await value.worker.message({ version: 1, operation: "clear", expectedRevision: a.owner.revision, generations: [generationA] });
  const empty = await value.worker.message({ version: 1, operation: "read" }); const generationB = randomUUID();
  await value.worker.message({ version: 1, operation: "install", expectedRevision: empty.owner.revision, ownerToken: "b".repeat(64), generation: generationB });
  const lateClear = await value.worker.message({ version: 1, operation: "clear", expectedRevision: a.owner.revision, generations: [generationA] });
  const lateInstall = await value.worker.message({ version: 1, operation: "install", expectedRevision: a.owner.revision, ownerToken: token, generation: generationA });
  assert.equal(lateClear.applied, false); assert.equal(lateInstall.applied, false); assert.equal(value.owner().generation, generationB);
  await value.worker.push(payload(generationA)); await value.worker.push(payload(generationB)); assert.equal(value.shown(), 1);
});

test("a server-rotated revocation tombstone cannot replace a newer account owner", async () => {
  const value = await workerFixture(); const a = await value.worker.message({ version: 1, operation: "read" }); const generation = randomUUID();
  const tombstone = await value.worker.message({ version: 1, operation: "tombstone", expectedRevision: a.owner.revision, generation });
  assert(tombstone.applied); assert.equal(value.owner().lastGeneration, generation); assert.equal(value.owner().generation, null);
  await value.enable();
  const late = await value.worker.message({ version: 1, operation: "tombstone", expectedRevision: tombstone.owner.revision, generation: randomUUID() });
  assert.equal(late.applied, false); assert.notEqual(value.owner().generation, null);
});

test("native subscription replacement retires active delivery and asks open documents to reconcile without HTTP", async () => {
  const value = await workerFixture(); const generation = await value.enable(); await value.worker.push(payload(generation));
  await value.worker.subscriptionChanged();
  assert.equal(value.owner().generation, null); assert.equal(value.owner().lastGeneration, generation); assert.equal(value.owner().renewal, true); assert.equal(value.displays[0].closed, true);
  assert.deepEqual(JSON.parse(JSON.stringify(value.hints.at(-1))), { version: 1, type: "push-owner-changed" });
  await value.worker.push(payload(generation)); assert.equal(value.shown(), 1);
});

test("notification clicks ignore supplied destinations and navigate an existing local tab to generic Messages", async () => {
  const value = await workerFixture(); let closed = false;
  await value.worker.click({ data: { url: "https://attacker.invalid/private", conversationId: randomUUID() }, close() { closed = true; } });
  assert.equal(closed, true); assert.deepEqual(value.navigations, ["https://tutorseekers.example.test/messages"]); assert.equal(value.focused(), 1); assert.deepEqual(value.opened, []);
});

test("without a suitable local window a notification opens only the same-origin Messages destination", async () => {
  const value = await workerFixture(); value.windows[0].url = "https://unrelated.invalid/dashboard";
  await value.worker.click({ close() {} });
  assert.deepEqual(value.navigations, []); assert.deepEqual(value.opened, ["https://tutorseekers.example.test/messages"]);
});

test("a failed notification display does not consume its deduplication reference", async () => {
  const value = await workerFixture(); const generation = await value.enable(); const input = payload(generation);
  const show = value.registration.showNotification; value.registration.showNotification = async () => { throw new Error("Controlled unavailable notification service"); };
  await assert.rejects(value.worker.push(input)); assert.equal(value.owner().seen.length, 0);
  value.registration.showNotification = show; await value.worker.push(input); assert.equal(value.shown(), 1);
});
