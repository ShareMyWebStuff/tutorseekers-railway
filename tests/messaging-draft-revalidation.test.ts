import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessagingDraftAccessResponse } from "../shared/messaging.js";
import { createDraftAccessRevalidation } from "../src/lib/messaging/client/draft-access-revalidation.js";
import { createMessageDraftState, type DraftVerificationResult } from "../src/lib/messaging/client/draft-state.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";

const allowed = (conversationId: string, readAccessGeneration = "0") => ({ conversationId, canRead: true, readAccessGeneration });
const denied = (conversationId: string) => ({ conversationId, canRead: false, readAccessGeneration: null });
function deferred<Value>() { let resolve!: (value: Value) => void; const promise = new Promise<Value>((done) => { resolve = done; }); return { promise, resolve }; }
async function flush() { for (let index = 0; index < 30; index++) await Promise.resolve(); }

function fixture() {
  const store = createMessageDraftState(); store.activate();
  const policy = new Map<string, MessagingDraftAccessResponse["items"][number]>();
  const requests: { ids: readonly string[]; signal?: AbortSignal }[] = [];
  let respond = async (ids: readonly string[]): Promise<MessagingDraftAccessResponse> => ({ items: ids.map((id) => policy.get(id) ?? denied(id)) });
  const api = { draftAccess: async (ids: readonly string[], signal?: AbortSignal) => { requests.push({ ids: [...ids], signal }); return respond(ids); } };
  let owner = { api, drafts: store.api };
  const pending: string[][] = [];
  const completed: { result: DraftVerificationResult; items: MessagingDraftAccessResponse["items"] }[] = [];
  const validation = createDraftAccessRevalidation({ owner: () => owner, beforePending: (ids) => pending.push([...ids]), completed: (result, items) => completed.push({ result, items }) });
  validation.start();
  return { store, api, policy, requests, pending, completed, validation,
    draft: (id: string, body: string, generation = "0") => { store.api.set(id, body, generation); policy.set(id, allowed(id, generation)); },
    respond: (handler: typeof respond) => { respond = handler; },
    replaceOwner: (next: typeof owner) => { owner = next; },
    check: (signal = new AbortController().signal) => validation.check(signal),
  };
}

test("draft permission batches contain at most20 retained identifiers and no private draft or retry metadata", async () => {
  const view = fixture();
  for (let index = 0; index < 21; index++) view.draft(`conversation-${index}`, `Fictional private body ${index}`);
  view.store.api.submission("conversation-20");
  for (let index = 0; index < 1000; index++) assert.equal(view.validation.invalidate(), true);
  assert.equal(view.requests.length, 0); await view.check();
  assert.equal(view.requests.length, 1); assert.equal(view.requests[0].ids.length, 20); assert.equal(new Set(view.requests[0].ids).size, 20);
  assert(!view.requests[0].ids.includes("conversation-0")); assert(!JSON.stringify(view.requests).includes("Fictional private body")); assert(!JSON.stringify(view.requests).includes("clientMessageId"));
  await view.check(); assert.equal(view.requests.length, 1); assert(view.store.api.ids().every((id) => !view.store.api.isPending(id))); view.validation.stop(); view.store.dispose();
});

test("targeted permission checks preserve unrelated draft body and submission identity", async () => {
  const view = fixture(); view.draft("a", "Unselected restricted draft"); view.draft("b", "Currently authorized draft"); const original = view.store.api.submission("b");
  assert.equal(view.validation.invalidate(["unrelated", "unrelated"]), false); await view.check(); assert.equal(view.requests.length, 0);
  view.policy.set("a", denied("a")); assert.equal(view.validation.invalidate(["a", "a", "not-retained"]), true);
  assert.equal(view.store.api.isPending("a"), true); assert.equal(view.store.api.isPending("b"), false); await view.check();
  assert.deepEqual(view.requests[0].ids, ["a"]); assert.deepEqual(view.completed[0].result, { verified: [], discarded: ["a"], denied: ["a"] });
  assert.equal(view.store.api.get("a"), ""); assert.deepEqual(view.store.api.submission("b"), original); assert.deepEqual(view.pending, [["a"]]);
});

test("new invalidation during a held success stays hidden until a fresh trailing permission result", async () => {
  const view = fixture(); view.draft("a", "Never restore after read loss"); const held = deferred<MessagingDraftAccessResponse>(); view.respond(() => held.promise);
  view.validation.invalidate(["a"]); const first = view.check(); await flush(); view.validation.invalidate(["a"]);
  held.resolve({ items: [allowed("a")] }); await first;
  assert.equal(view.store.api.get("a"), ""); assert.equal(view.store.api.isPending("a"), true); assert.deepEqual(view.completed[0].result, { verified: [], discarded: [], denied: [] });
  view.respond(async () => ({ items: [denied("a")] })); await view.check();
  assert.equal(view.requests.length, 2); assert.deepEqual(view.completed[1].result.denied, ["a"]); assert.deepEqual(view.store.api.ids(), []);
  await view.check(); assert.equal(view.requests.length, 2);
});

for (const status of [503, 429]) test(`temporary${status} preserves protected drafts and logical retry keys until explicit recovery`, async () => {
  const view = fixture(); view.draft("a", "Preserve while network authorization is unknown", "4"); const original = view.store.api.submission("a");
  const failure = new MessagingClientError(status, status === 429 ? 600_000 : 0); view.respond(async () => { throw failure; }); view.validation.invalidate();
  await assert.rejects(view.check(), (error: unknown) => error === failure); assert.equal(view.store.api.isPending("a"), true); assert.equal(view.store.api.get("a"), ""); assert.equal(view.completed.length, 0);
  await flush(); assert.equal(view.requests.length, 1, "The batch worker creates no retry timer or automatic HTTP request.");
  view.respond(async () => ({ items: [allowed("a", "4")] })); await view.check(); assert.deepEqual(view.store.api.submission("a"), original); assert.equal(view.store.api.isPending("a"), false);
});

test("failed current work retains both its retry and newer targeted invalidations", async () => {
  const view = fixture(); view.draft("a", "A retained draft"); view.draft("b", "Another retained draft"); const held = deferred<void>();
  view.respond(async () => { await held.promise; throw new MessagingClientError(503); }); view.validation.invalidate(["a"]); const request = view.check(); const rejected = assert.rejects(request);
  view.validation.invalidate(["b"]); held.resolve(); await rejected;
  view.respond(async (ids) => ({ items: ids.map((id) => allowed(id)) })); await view.check();
  assert.deepEqual([...view.requests[1].ids].sort(), ["a", "b"]); assert.equal(view.store.api.get("a"), "A retained draft"); assert.equal(view.store.api.get("b"), "Another retained draft");
});

test("cleared and recreated drafts ignore old denied batch results and old send completions", async () => {
  const view = fixture(); view.draft("a", "Old draft"); const submission = view.store.api.submission("a"); const held = deferred<MessagingDraftAccessResponse>(); view.respond(() => held.promise);
  view.validation.invalidate(); const check = view.check(); view.store.api.clear("a"); view.draft("a", "New authorized draft", "1");
  held.resolve({ items: [denied("a")] }); await check;
  assert.equal(view.store.api.get("a"), "New authorized draft"); assert.deepEqual(view.completed[0].result, { verified: [], discarded: [], denied: [] });
  assert.equal(view.store.api.completeSubmission("a", submission.clientMessageId, submission.body), false); assert.equal(view.store.api.get("a"), "New authorized draft");
});

test("account stop and owner replacement fence late responses without affecting the next account", async () => {
  const view = fixture(); view.draft("a", "Previous account private draft"); const held = deferred<MessagingDraftAccessResponse>(); view.respond(() => held.promise);
  const abort = new AbortController(); view.validation.invalidate(); const check = view.check(abort.signal);
  view.validation.stop(); abort.abort(); view.store.dispose();
  const next = createMessageDraftState(); next.activate(); next.api.set("a", "Next account authorized draft", "3");
  view.replaceOwner({ api: { draftAccess: view.api.draftAccess }, drafts: next.api }); view.validation.start();
  held.resolve({ items: [denied("a")] }); await check;
  assert.deepEqual(view.store.api.ids(), []); assert.equal(next.api.get("a"), "Next account authorized draft"); assert.equal(view.completed.length, 0);
  await view.check(); assert.equal(view.requests.length, 1, "An old account's queue must not migrate into the next account.");
  view.validation.invalidate(); view.respond(async () => ({ items: [allowed("a", "3")] })); await view.check(); assert.equal(next.api.get("a"), "Next account authorized draft");
});

test("owner identity changes independently fence held responses even before explicit stop", async () => {
  const view = fixture(); view.draft("a", "First account"); const held = deferred<MessagingDraftAccessResponse>(); view.respond(() => held.promise);
  view.validation.invalidate(); const check = view.check();
  const next = createMessageDraftState(); next.activate(); next.api.set("a", "Other account"); view.replaceOwner({ api: { draftAccess: view.api.draftAccess }, drafts: next.api });
  held.resolve({ items: [denied("a")] }); await check; assert.equal(next.api.get("a"), "Other account"); assert.equal(view.completed.length, 0);
});

test("readable generation changes discard draft state without falsely reporting current read denial", async () => {
  const view = fixture(); view.draft("restored", "Revoked while disconnected", "9223372036854775806"); view.draft("denied", "Currently inaccessible"); view.draft("readable", "Reply-only restricted but historical access retained", "5");
  view.policy.set("restored", allowed("restored", "9223372036854775807")); view.policy.set("denied", denied("denied")); view.validation.invalidate(); await view.check();
  assert.deepEqual(view.completed[0].result, { verified: ["readable"], discarded: ["restored", "denied"], denied: ["denied"] });
  assert.equal(view.store.api.get("restored"), ""); assert.equal(view.store.api.get("readable"), "Reply-only restricted but historical access retained");
});

test("submission-only retained entries are checked and deleted drafts leave no stale batch work", async () => {
  const view = fixture(); const submission = view.store.api.submission("a"); view.policy.set("a", allowed("a")); view.validation.invalidate(); await view.check();
  assert.deepEqual(view.requests[0].ids, ["a"]); assert.deepEqual(view.store.api.submission("a"), submission);
  view.validation.invalidate(["a"]); view.store.api.clear("a"); await view.check(); assert.equal(view.requests.length, 1); assert.deepEqual(view.store.api.ids(), []);
});
