import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { useMessageDrafts } from "../src/hooks/messaging/use-message-drafts.js";

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost:3000/messages" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client"); const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  let drafts!: ReturnType<typeof useMessageDrafts>;
  function Probe() { drafts = useMessageDrafts(); return createElement("textarea", { "aria-label": "Unaffected draft", value: drafts.get("b"), onChange: () => undefined }); }
  let mounted = true;
  const render = async (account = "account-a") => { await act(async () => { root.render(createElement(Probe, { key: account })); }); };
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => root.unmount()); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } });
  await render();
  return { get drafts() { return drafts; }, render, unmount, container, window: dom.window, change: async (id: string, body: string, generation = "0") => { await act(async () => { drafts.set(id, body, generation); }); } };
}

const readable = (conversationId: string, readAccessGeneration = "0") => ({ conversationId, canRead: true, readAccessGeneration });
const denied = (conversationId: string) => ({ conversationId, canRead: false, readAccessGeneration: null });
const abort = (error: unknown) => error instanceof Error && error.name === "AbortError";

test("retained draft enumeration and verification tokens expose only bounded conversation identifiers", async (t) => {
  const view = await fixture(t); await view.change("a", "Private multiline\ndraft"); await view.change("b", "A separate private draft");
  view.drafts.submission("a"); assert.deepEqual(view.drafts.ids(), ["a", "b"]);
  let token!: ReturnType<typeof view.drafts.beginVerification>; await act(async () => { token = view.drafts.beginVerification(); }); assert.deepEqual(Object.keys(token), ["ids"]); assert.deepEqual(token.ids, ["a", "b"]);
  assert.equal(JSON.stringify(token), '{"ids":["a","b"]}'); assert(!JSON.stringify(token).includes("Private"));
});

test("pending permission checks hide and block drafts while preserving authorized retry metadata", async (t) => {
  const view = await fixture(t); await view.change("a", "Keep 3 < 5\nand this retry key", "7"); const original = view.drafts.submission("a");
  let token!: ReturnType<typeof view.drafts.beginVerification>; await act(async () => { token = view.drafts.beginVerification(["a"]); });
  assert.equal(view.drafts.get("a"), ""); assert.equal(view.drafts.isPending("a"), true); assert.throws(() => view.drafts.submission("a"), abort);
  await view.change("a", "An obsolete edit during quarantine", "7");
  // No completion represents a timeout, 429, network or server failure: state remains protected.
  assert.equal(view.drafts.get("a"), ""); assert.deepEqual(view.drafts.ids(), ["a"]);
  await act(async () => { view.drafts.completeVerification(token, [readable("a", "7")]); });
  assert.equal(view.drafts.isPending("a"), false); assert.deepEqual(view.drafts.submission("a"), original);
});

test("unselected read loss permanently discards only its draft without moving the other editor", async (t) => {
  const view = await fixture(t); await view.change("a", "Discard this private draft"); await view.change("b", "Keep this currently focused draft");
  const old = view.drafts.submission("a"); const composer = view.container.querySelector("textarea")!; composer.focus(); composer.setSelectionRange(2, 9);
  await act(async () => { const token = view.drafts.beginVerification(["a"]); assert.deepEqual(view.drafts.completeVerification(token, [denied("a")]), { verified: [], discarded: ["a"], denied: ["a"] }); });
  assert.equal(view.drafts.get("a"), ""); assert.deepEqual(view.drafts.ids(), ["b"]); assert.equal(composer.value, "Keep this currently focused draft");
  assert.equal(view.window.document.activeElement, composer); assert.equal(composer.selectionStart, 2); assert.equal(composer.selectionEnd, 9);
  await view.change("a", "A new authorized composition", "1"); assert.notEqual(view.drafts.submission("a").clientMessageId, old.clientMessageId);
});

test("an intervening access generation change discards the old draft even after rapid or offline restoration", async (t) => {
  const view = await fixture(t); await view.change("a", "Must not return after revocation", "9223372036854775806"); const old = view.drafts.submission("a");
  await act(async () => { const token = view.drafts.beginVerification(); assert.deepEqual(view.drafts.completeVerification(token, [readable("a", "9223372036854775807")]), { verified: [], discarded: ["a"], denied: [] }); });
  assert.equal(view.drafts.get("a"), ""); await view.change("a", "Fresh authorized text", "9223372036854775807");
  assert.notEqual(view.drafts.submission("a").clientMessageId, old.clientMessageId);
});

test("newer denial and recreation fence old verification successes and old submission completions", async (t) => {
  const view = await fixture(t); await view.change("a", "Original private body"); const sent = view.drafts.submission("a");
  let old!: ReturnType<typeof view.drafts.beginVerification>; let current!: typeof old;
  await act(async () => { old = view.drafts.beginVerification(["a"]); current = view.drafts.beginVerification(["a"]); });
  await act(async () => { view.drafts.completeVerification(current, [denied("a")]); });
  await view.change("a", "A recreated authorized draft", "1");
  await act(async () => { view.drafts.completeVerification(old, [readable("a")]); assert.equal(view.drafts.completeSubmission("a", sent.clientMessageId, sent.body), false); });
  assert.equal(view.drafts.get("a"), "A recreated authorized draft"); assert.equal(view.drafts.isPending("a"), false);
});

test("reply-only changes with unchanged read generation preserve draft body and logical send identity", async (t) => {
  const view = await fixture(t); await view.change("a", "Blocked or closed but still readable", "8"); const original = view.drafts.submission("a");
  for (let change = 0; change < 3; change++) await act(async () => { const token = view.drafts.beginVerification(["a"]); view.drafts.completeVerification(token, [readable("a", "8")]); });
  assert.deepEqual(view.drafts.submission("a"), original);
});

test("verification supersession is per entry and missing responses remain protected", async (t) => {
  const view = await fixture(t); await view.change("a", "Draft A"); await view.change("b", "Draft B");
  let all!: ReturnType<typeof view.drafts.beginVerification>; let onlyA!: typeof all;
  await act(async () => { all = view.drafts.beginVerification(); onlyA = view.drafts.beginVerification(["a"]); });
  await act(async () => { view.drafts.completeVerification(all, [readable("a"), readable("b")]); });
  assert.equal(view.drafts.isPending("a"), true); assert.equal(view.drafts.get("b"), "Draft B");
  await act(async () => { view.drafts.completeVerification(onlyA, []); }); assert.equal(view.drafts.isPending("a"), true);
  await act(async () => { view.drafts.completeVerification(view.drafts.beginVerification(["a"]), [readable("a")]); }); assert.equal(view.drafts.get("a"), "Draft A");
});

test("clear and account disposal erase metadata and invalidate outstanding restoration tokens", async (t) => {
  const view = await fixture(t); await view.change("a", "Old account private draft"); const old = view.drafts;
  let token!: ReturnType<typeof old.beginVerification>; await act(async () => { token = old.beginVerification(); });
  await view.render("account-b"); await view.change("b", "New account draft");
  await act(async () => { old.completeVerification(token, [readable("a")]); old.set("a", "A stale closure", "0"); view.drafts.completeVerification(token, [denied("b")]); });
  assert.deepEqual(old.ids(), []); assert.equal(old.get("a"), ""); assert.throws(() => old.submission("a"), abort); assert.equal(view.drafts.get("b"), "New account draft");
  const active = view.drafts; await view.unmount(); assert.deepEqual(active.ids(), []); assert.equal(active.get("b"), "");
});

test("twenty retained entries stay bounded through edits, pending checks, eviction and submission allocation", async (t) => {
  const view = await fixture(t); await act(async () => { for (let index = 0; index < 20; index++) view.drafts.set(String(index), `Draft ${index}`, "0"); });
  let token!: ReturnType<typeof view.drafts.beginVerification>; await act(async () => { token = view.drafts.beginVerification(["0"]); }); await view.change("20", "One new draft");
  await act(async () => { view.drafts.completeVerification(token, [readable("0")]); });
  assert.equal(view.drafts.ids().length, 20); assert(!view.drafts.ids().includes("0"));
  await act(async () => { view.drafts.submission("21"); }); assert.equal(view.drafts.ids().length, 20); assert(!view.drafts.ids().includes("1"));
});

test("successful submission clears only its exact current body and key", async (t) => {
  const view = await fixture(t); await view.change("a", "First body"); const first = view.drafts.submission("a"); await view.change("a", "An edited body");
  await act(async () => { assert.equal(view.drafts.completeSubmission("a", first.clientMessageId, first.body), false); }); assert.equal(view.drafts.get("a"), "An edited body");
  const current = view.drafts.submission("a"); await act(async () => { assert.equal(view.drafts.completeSubmission("a", current.clientMessageId, current.body), true); });
  assert.equal(view.drafts.get("a"), ""); assert.deepEqual(view.drafts.ids(), []);
});

test("explicit purge and changed editor generation cannot revive old body or retry identity", async (t) => {
  const view = await fixture(t); await view.change("a", "Original body", "1"); const old = view.drafts.submission("a");
  await act(async () => { view.drafts.clear("a"); }); await view.change("a", "Original body", "2");
  assert.notEqual(view.drafts.submission("a").clientMessageId, old.clientMessageId);
  await view.change("a", "An old composed value must not be rebound", "3");
  assert.equal(view.drafts.get("a"), ""); assert.deepEqual(view.drafts.ids(), []);
  await view.change("a", "Fresh generation-three text", "3"); assert.equal(view.drafts.get("a"), "Fresh generation-three text");
});

test("malformed or ambiguous verification stays pending while draft callbacks remain stable", async (t) => {
  const view = await fixture(t); const callbacks = view.drafts; await view.change("a", "Retain safely", "4");
  assert.equal(view.drafts, callbacks);
  for (const generation of ["01", "-1", "9223372036854775808"]) assert.throws(() => view.drafts.set("a", "Invalid replacement", generation));
  await act(async () => { const token = view.drafts.beginVerification(); view.drafts.completeVerification(token, [readable("a", "04")]); });
  assert.equal(view.drafts.isPending("a"), true); assert.equal(view.drafts.get("a"), "");
  await act(async () => { const token = view.drafts.beginVerification(); view.drafts.completeVerification(token, [readable("a", "4"), denied("a")]); });
  assert.equal(view.drafts.isPending("a"), true);
  await act(async () => { view.drafts.completeVerification(view.drafts.beginVerification(), [readable("a", "4")]); });
  assert.equal(view.drafts.get("a"), "Retain safely"); assert.equal(view.drafts, callbacks);
});

test("selected-detail generation synchronously masks an obsolete draft before lifecycle effects run", async (t) => {
  const view = await fixture(t); await view.change("a", "Old generation private body", "9223372036854775806"); const original = view.drafts.submission("a");
  assert.equal(view.drafts.get("a", "9223372036854775807"), ""); assert.equal(view.drafts.matchesGeneration("a", "9223372036854775807"), false);
  assert.equal(view.drafts.get("a", "9223372036854775806"), original.body); assert.equal(view.drafts.matchesGeneration("a", "9223372036854775806"), true);
  assert.equal(view.drafts.get("a"), original.body, "Masking is read-only; authoritative lifecycle verification decides permanent removal.");
  await act(async () => { view.drafts.completeVerification(view.drafts.beginVerification(["a"]), [readable("a", "9223372036854775807")]); });
  assert.deepEqual(view.drafts.ids(), []); assert.equal(view.drafts.get("a"), "");
});
