import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createPinController } from "../src/components/chat-messages/pin-controller";

const id = randomUUID(), room = randomUUID(), revision = "v1." + "x".repeat(60);
const item = { id, preview: "Protected", displayName: "Tutor", createdAt: new Date().toISOString() };
const list = () => Response.json({ ok: true, pins: { items: [item], revision } });
const throttle = (value: string | null = "30") => new Response(null, { status: 429, headers: value === null ? {} : { "Retry-After": value } });
const settled = () => new Promise<void>(resolve => setImmediate(resolve));

function deferred(scope = randomUUID()) {
  const requests: { resolve: (value: Response) => void; reject: () => void; method?: string; signal?: AbortSignal | null }[] = [];
  const controller = createPinController(room, "context", (_, init) => new Promise<Response>((resolve, reject) => {
    requests.push({ resolve, reject, signal: init?.signal, method: init?.method });
  }), scope);
  const retired = () => {
    assert.deepEqual(controller.getSnapshot().items, []);
    assert.equal(controller.getSnapshot().revision, undefined);
  };
  return { controller, requests, retired };
}

for (const status of [401, 403, 404, 409, 503, 0]) {
  test("pin rejection " + status + " retires capabilities synchronously and never replays the command", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { controller, requests, retired } = deferred();
    let recoveries = 0;
    const start = controller.start(() => recoveries++);
    requests[0].resolve(list()); await start;
    controller.changed(); t.mock.timers.tick(150);
    const change = controller.toggle(id);
    assert(requests[1].signal?.aborted);
    if (status) requests[2].resolve(Response.json({ error: { code: "CONFLICT" } }, { status }));
    else requests[2].reject();
    await change;
    retired();
    assert.equal(recoveries, status === 401 ? 1 : 0);
    assert.equal(controller.toggle(id), undefined);
    requests[1].resolve(list()); await settled(); retired();
    assert.equal(requests.length, 3);
    if (status === 401) void controller.start();
    else { controller.retry(); t.mock.timers.tick(200); }
    requests[3].resolve(list()); await settled();
    assert.deepEqual(controller.getSnapshot().items, [item]);
    assert.deepEqual(requests.map(request => request.method), ["GET", "GET", "POST", "GET"]);
    controller.dispose();
  });
}

test("capacity preserves authorised state and pending commands cannot revive a retired owner", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { controller, requests, retired } = deferred();
  const start = controller.start();
  requests[0].resolve(list()); await start;
  const change = controller.toggle(randomUUID());
  requests[1].resolve(Response.json({ error: { code: "PIN_LIMIT", maximum: 2 } }, { status: 409 }));
  await change;
  assert.match(controller.getSnapshot().feedback, /already has 2/);
  assert.equal(controller.getSnapshot().revision, revision);
  assert.deepEqual(controller.getSnapshot().items, [item]);
  const late = controller.toggle(id);
  controller.retire(); retired();
  requests[2].resolve(Response.json({ ok: true, changed: true })); await late;
  assert.equal(controller.getSnapshot().feedback, "");
  retired(); controller.dispose(); t.mock.timers.tick(60_000);
  assert.equal(requests.length, 3);
});

test("read Retry-After survives retry clicks, 100 hints, moderation and reconnect with one trailing read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { controller, requests, retired } = deferred();
  const start = controller.start();
  requests[0].resolve(throttle()); await start;
  assert(controller.getSnapshot().readBlocked);
  for (let i = 0; i < 100; i++) { controller.retry(); controller.changed(); }
  t.mock.timers.tick(30);
  assert.equal(requests.length, 1);
  controller.retire(); retired(); controller.stop(); await controller.start();
  for (let i = 0; i < 100; i++) controller.changed();
  t.mock.timers.tick(29_969);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 2);
  requests[1].resolve(list()); await settled();
  assert(!controller.getSnapshot().readBlocked);
  assert.deepEqual(controller.getSnapshot().items, [item]);
  t.mock.timers.tick(60_000); assert.equal(requests.length, 2);
  controller.dispose();
});

test("same-owner reopen retains the longest deadline, unrelated sessions and disposed requests stay isolated", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const scope = randomUUID(), a = deferred(scope), b = deferred(scope);
  const first = a.controller.start(), second = b.controller.start();
  a.requests[0].resolve(throttle()); await first;
  b.requests[0].resolve(throttle("1")); await second;
  a.controller.retry(); b.controller.changed();
  a.controller.dispose(); b.controller.dispose();
  const next = deferred(scope), other = deferred();
  void next.controller.start(); void other.controller.start();
  assert.equal(other.requests.length, 1); other.controller.dispose();
  other.requests[0].resolve(list()); await settled(); other.retired();
  t.mock.timers.tick(29_999); assert.equal(next.requests.length, 0);
  t.mock.timers.tick(1); assert.equal(next.requests.length, 1);
  next.controller.dispose(); void next.controller.start(); next.controller.retry();
  t.mock.timers.tick(60_000);
  for (const fixture of [a, b, next, other]) assert.equal(fixture.requests.length, 1);
});

test("send cooldown allows fresh reads, never replays and expires independently", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { controller, requests } = deferred();
  const start = controller.start(); requests[0].resolve(list()); await start;
  const change = controller.toggle(id); requests[1].resolve(throttle()); await change;
  assert(controller.getSnapshot().sendBlocked);
  controller.toggle(id); controller.changed(); t.mock.timers.tick(150);
  assert.equal(requests[2].method, "GET"); requests[2].resolve(list()); await settled();
  controller.toggle(id); t.mock.timers.tick(29_850);
  assert.equal(requests.length, 3);
  assert(!controller.getSnapshot().sendBlocked);
  void controller.toggle(id); assert.equal(requests[3].method, "POST");
  controller.dispose();
});

test("invalid and extreme cooldowns use bounded delays without polling", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const [header, delay] of [[null, 5000], ["bad", 5000], ["-3", 5000], ["0", 1000], ["9999999", 300000]] as const) {
    const { controller, requests } = deferred();
    const start = controller.start(); requests[0].resolve(throttle(header)); await start;
    t.mock.timers.tick(delay - 1); assert(controller.getSnapshot().readBlocked);
    t.mock.timers.tick(1); assert(!controller.getSnapshot().readBlocked);
    assert.equal(requests.length, 1);
    controller.dispose();
  }
});

test("a content-free withdrawal before or during read throttling hides obsolete placement until one authorised refresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const alreadyCooling of [true, false]) {
    const { controller, requests, retired } = deferred();
    const start = controller.start(); requests[0].resolve(list()); await start;
    if (alreadyCooling) controller.retry(); else controller.changed();
    t.mock.timers.tick(150);
    requests[1].resolve(throttle()); await settled();
    assert(controller.getSnapshot().readBlocked);
    if (alreadyCooling) controller.changed();
    retired();
    for (let i = 0; i < 100; i++) controller.changed();
    t.mock.timers.tick(29_999); assert.equal(requests.length, 2);
    t.mock.timers.tick(1); assert.equal(requests.length, 3);
    requests[2].resolve(Response.json({ ok: true, pins: { items: [] } })); await settled();
    retired(); t.mock.timers.tick(60_000);
    assert.equal(requests.length, 3);
    controller.dispose();
  }
});
