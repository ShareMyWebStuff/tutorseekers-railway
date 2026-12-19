import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { fixture, item, initialUnread, flush } from "./chat-unread-react-fixture";

test("opening a large backlog anchors the original unread page without draining it or marking a mount as read", async t => {
  const view = await fixture(t, { items: Array.from({ length: 50 }, (_, index) => item(index + 1)), unread: initialUnread("350"), hasMore: true });
  assert.equal(view.queries.length, 1); assert.equal(view.queries[0].after, "opaque-first-unread");
  assert.equal(view.queries[0].limit, 50); assert.equal(view.dom.window.document.querySelectorAll("article[data-message-id]").length, 50);
  assert(view.dom.window.document.querySelector('[role="separator"][aria-label="New messages"]'));
  await view.observe(); assert.equal(view.writes.length, 0);
  assert(view.button("Go to unread messages")); assert(view.button("Load newer messages"));
  await view.unmount(); assert.equal(view.callbacks.size, 0);
});

test("only an active focused visible conversation can advance the actual rendered peer prefix", async t => {
  const view = await fixture(t);
  view.setFocused(false); view.history.focus(); await view.observe(); assert.equal(view.writes.length, 0);
  view.setFocused(true); view.history.scrollTop = 200; await view.observe(); assert.equal(view.writes.length, 0, "Later visible peers cannot skip unseen first peers");
  view.history.scrollTop = 0; await view.observe();
  await view.eventually(() => view.writes.length === 1);
  assert.deepEqual(view.writes[0], { ids: [item(1).id, item(2).id, item(3).id, item(4).id] });
  // Earlier observations from this same focused session can contribute only
  // after the missing earlier prefix was genuinely presented.
  assert.equal(view.dom.window.document.querySelector('[aria-label="Room unread messages"]')?.textContent?.includes("1 unread message"), true);
});

test("a latest page cannot auto-read an earlier unloaded eligible message", async t => {
  const view = await fixture(t, { items: [item(80), item(81)], unread: initialUnread("81") });
  view.history.focus(); await view.observe(); assert.equal(view.writes.length, 0);
  assert.equal(view.queries[0].after, "opaque-first-unread");
});

test("mark all uses the agreed snapshot and leaves a concurrently arriving message unread", async t => {
  const view = await fixture(t, { observer: false });
  view.advance(async body => { assert.deepEqual(body, { markAll: "opaque-snapshot-boundary" }); return Response.json({ ok: true, unread: initialUnread("1", item(6).id) }); });
  await act(async () => { view.button("Mark all as read").click(); await flush(); });
  await view.eventually(() => view.writes.length === 1 && !!view.dom.window.document.querySelector('[aria-label="Room unread messages"]')?.textContent?.includes("1 unread message"));
  assert.match(view.dom.window.document.body.textContent!, /Newer messages stay unread/);
});

test("hiding the document retires scheduled observations while preserving the draft", async t => {
  const view = await fixture(t);
  const editor = view.dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => { Object.getOwnPropertyDescriptor(view.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "Draft remains private"); editor.dispatchEvent(new view.dom.window.Event("input", { bubbles: true })); view.history.focus(); await flush(); });
  await view.observe();
  await act(async () => { Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "hidden" }); view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange")); await flush(); });
  assert.equal(view.writes.length, 0); assert(editor.closest("[hidden][inert]")); assert.equal(editor.value, "Draft remains private");
  await view.unmount(); assert.equal(view.callbacks.size, 0);
});

test("history outside the browser viewport or under a hidden ancestor cannot produce read evidence", async t => {
  const view = await fixture(t);
  view.setHistoryTop(view.dom.window.innerHeight + 50); view.history.focus(); await view.observe(); assert.equal(view.writes.length, 0);
  view.setHistoryTop(-300); await view.observe(); assert.equal(view.writes.length, 0);
  view.setHistoryTop(100); const protectedContent = view.history.closest("section")!.parentElement!;
  protectedContent.style.opacity = "0"; await view.observe(); assert.equal(view.writes.length, 0);
  protectedContent.style.opacity = "1"; protectedContent.style.visibility = "hidden"; await view.observe(); assert.equal(view.writes.length, 0);
  protectedContent.style.visibility = "visible"; await view.observe();
  await view.eventually(() => view.writes.length === 1); assert.deepEqual(view.writes[0], { ids: [item(1).id, item(2).id] });
});

test("moving focus outside the active workspace cancels a pending visible read", async t => {
  const view = await fixture(t);
  view.history.focus(); await view.observe();
  const outside = view.dom.window.document.createElement("button"); outside.textContent = "Elsewhere"; view.dom.window.document.body.append(outside);
  await act(async () => { outside.focus(); await flush(); });
  assert.equal(view.writes.length, 0);
  view.history.scrollTop = 200; await act(async () => { view.history.focus(); await flush(); }); await view.observe();
  assert.equal(view.writes.length, 0, "Earlier visible observations were retired at conversation focus loss");
});
