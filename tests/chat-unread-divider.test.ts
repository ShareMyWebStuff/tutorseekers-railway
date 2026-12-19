import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { fixture, item, initialUnread, flush } from "./chat-unread-react-fixture";
import type { RoomUnreadState } from "../shared/chat-room-unread";

type View = Awaited<ReturnType<typeof fixture>>;

function assertDivider(view: View, messageId: string | null) {
  const dividers = [...view.dom.window.document.querySelectorAll<HTMLElement>('[role="separator"][aria-label="New messages"]')];
  assert.equal(dividers.length, messageId === null ? 0 : 1, "There is exactly one current unread divider, or none when read");
  if (messageId !== null) {
    assert.equal(dividers[0].dataset.unreadDivider, messageId);
    assert.equal(dividers[0].getAttribute("aria-label"), "New messages");
    assert.equal(dividers[0].nextElementSibling?.getAttribute("data-message-id"), messageId);
  }
}

const countIs = (view: View, count: string) => count === "0"
  ? view.button("Mark all as read").disabled && !view.dom.window.document.querySelector('[aria-label="Room unread messages"]')?.textContent?.includes(" unread message")
  : !!view.dom.window.document.querySelector('[aria-label="Room unread messages"]')?.textContent?.includes(`${count} unread message`);

async function refreshUnread(view: View, unread: RoomUnreadState) {
  const reads = view.unreadReadCount();
  view.setUnread(unread);
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("online")); await flush(); });
  await view.eventually(() => view.unreadReadCount() > reads && countIs(view, unread.count));
}

async function refreshHistory(view: View) {
  const queries = view.queries.length;
  await act(async () => { view.button("Refresh messages").click(); await flush(); });
  await view.eventually(() => view.queries.length > queries && !view.button("Refresh messages").disabled);
}

test("five unread messages lose their rendered divider after authoritative mark-all returns zero", async t => {
  const view = await fixture(t, { observer: false });
  assertDivider(view, item(1).id);
  await act(async () => { view.button("Mark all as read").click(); await flush(); });
  await view.eventually(() => view.writes.length === 1 && view.button("Mark all as read").disabled);
  assert.equal(view.dom.window.document.querySelector('[aria-label="Room unread messages"]')?.textContent?.includes("unread messages"), false);
  assertDivider(view, null);
  await view.unmount();
  assert.equal(view.callbacks.size, 0);
  assert.equal(view.resizeCallbacks.size, 0);
});

test("automatic partial reads move the divider to the current peer and the final read removes it", async t => {
  const view = await fixture(t);
  assertDivider(view, item(1).id);
  await act(async () => { view.history.focus(); await flush(); });
  await view.observe();
  await view.eventually(() => view.writes.length === 1 && countIs(view, "3"));
  assertDivider(view, item(3).id);
  await act(async () => { view.history.scrollTop = 200; view.history.dispatchEvent(new view.dom.window.Event("scroll")); await flush(); });
  await view.observe();
  await view.eventually(() => view.writes.length === 2 && countIs(view, "1"));
  assertDivider(view, item(5).id);
  await act(async () => { view.history.scrollTop = 400; view.history.dispatchEvent(new view.dom.window.Event("scroll")); await flush(); });
  await view.observe();
  await view.eventually(() => view.writes.length === 3 && countIs(view, "0"));
  assertDivider(view, null);
  assert.deepEqual(view.writes, [{ ids: [item(1).id, item(2).id] }, { ids: [item(3).id, item(4).id] }, { ids: [item(5).id] }]);
});

test("a concurrent sixth message replaces the original snapshot divider only when its canonical page is loaded", async t => {
  const view = await fixture(t, { observer: false });
  let finish!: (response: Response) => void;
  view.advance(async body => {
    assert.deepEqual(body, { markAll: "opaque-snapshot-boundary" });
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  await act(async () => { view.button("Mark all as read").click(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
  assertDivider(view, item(1).id);
  view.setItems(Array.from({ length: 6 }, (_, index) => item(index + 1)));
  view.setUnread(initialUnread("1", item(6).id));
  await act(async () => { finish(Response.json({ ok: true, unread: initialUnread("1", item(6).id) })); await flush(); });
  await view.eventually(() => countIs(view, "1") && !view.button("Mark all as read").disabled);
  assertDivider(view, null);
  await refreshHistory(view);
  assertDivider(view, item(6).id);
  assert.equal(view.writes.length, 1, "No newer message is consumed by the original mark-all snapshot");
});

for (const source of ["another tab", "another device"] as const) {
  test(`${source} advancing the cursor replaces the loaded entry divider without reloading history`, async t => {
    const view = await fixture(t, { observer: false });
    const queries = view.queries.length;
    await refreshUnread(view, initialUnread("3", item(3).id));
    assertDivider(view, item(3).id);
    assert.equal(view.queries.length, queries);
    await refreshUnread(view, initialUnread("0"));
    assertDivider(view, null);
    assert.equal(view.queries.length, queries);
  });
}

test("blocking the previous unread author removes that body and moves the divider to the current eligible peer", async t => {
  const view = await fixture(t, { observer: false });
  view.setPage({ items: [item(2), item(3), item(4), item(5)], reset: true, visibilityKey: "policy-after-block" });
  view.setUnread(initialUnread("4", item(2).id));
  await refreshHistory(view);
  await view.eventually(() => countIs(view, "4"));
  assert.equal(view.history.querySelector(`article[data-message-id="${item(1).id}"]`), null);
  assertDivider(view, item(2).id);
});

test("replacing a paginated window removes an out-of-window divider and Go to unread restores the current boundary", async t => {
  const view = await fixture(t, { observer: false });
  view.setPage({ items: [item(80), item(81)], direction: "initial", reset: true });
  await refreshHistory(view);
  assertDivider(view, null);
  view.setPage({ items: [item(1), item(2)], direction: "newer", reset: true });
  const queries = view.queries.length;
  await act(async () => { view.button("Go to unread messages").click(); await flush(); });
  await view.eventually(() => view.queries.length > queries && !!view.history.querySelector(`article[data-message-id="${item(1).id}"]`));
  assert.equal(view.queries.at(-1)?.after, "opaque-first-unread");
  assertDivider(view, item(1).id);
});

test("a first unread outside the loaded history and an own-message boundary never produce a divider", async t => {
  const view = await fixture(t, { items: [item(80), item(81, true)], observer: false });
  assertDivider(view, null);
  await refreshUnread(view, initialUnread("1", item(81).id));
  assertDivider(view, null);
  await refreshUnread(view, initialUnread("1", item(80).id));
  assertDivider(view, item(80).id);
});

test("leaving and returning obtains a new authoritative boundary rather than a historical entry divider", async t => {
  await t.test("initial visit", async child => {
    const view = await fixture(child, { observer: false });
    assertDivider(view, item(1).id);
    await view.unmount();
    assert.equal(view.callbacks.size, 0);
  });
  await t.test("return after reading on another device", async child => {
    const view = await fixture(child, { observer: false, unread: initialUnread("2", item(4).id) });
    assertDivider(view, item(4).id);
  });
});

test("reconnecting after offline reading replaces the current divider without exposing the concealed old page", async t => {
  const view = await fixture(t, { observer: false });
  await act(async () => {
    Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "hidden" });
    view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange")); await flush();
  });
  assert(view.history.closest("[hidden][inert]"));
  view.setUnread(initialUnread("2", item(4).id));
  await act(async () => {
    Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "visible" });
    view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange"));
    view.dom.window.dispatchEvent(new view.dom.window.Event("online")); await flush();
  });
  await view.eventually(() => countIs(view, "2") && !view.history.closest("[hidden]"));
  assertDivider(view, item(4).id);
});

test("a failed mark-all preserves the authoritative unread divider", async t => {
  const view = await fixture(t, { observer: false });
  view.advance(async () => Response.json({ ok: false, error: { code: "UNAVAILABLE", message: "Temporary failure" } }, { status: 503 }));
  await act(async () => { view.button("Mark all as read").click(); await flush(); });
  await view.eventually(() => view.writes.length === 1 && !!view.dom.window.document.body.textContent?.includes("couldn't confirm your read position"));
  assertDivider(view, item(1).id);
  assert.equal(countIs(view, "5"), true);
});

test("a temporary unread refresh failure retains the confirmed boundary until a successful refresh replaces it", async t => {
  const view = await fixture(t, { observer: false });
  view.readUnread(async () => Response.json({ ok: false, error: { code: "UNAVAILABLE", message: "Temporary failure" } }, { status: 503 }));
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("online")); await flush(); });
  await view.eventually(() => !!view.dom.window.document.body.textContent?.includes("couldn't confirm your read position"));
  assertDivider(view, item(1).id);
  view.readUnread(async () => Response.json({ ok: true, unread: initialUnread("2", item(4).id) }));
  await refreshUnread(view, initialUnread("2", item(4).id));
  assertDivider(view, item(4).id);
});

test("a refresh queued during mark-all is serialized and cannot restore the older unread boundary after success", async t => {
  const view = await fixture(t, { observer: false });
  let finish!: (response: Response) => void;
  view.advance(async () => new Promise<Response>(resolve => { finish = resolve; }));
  await act(async () => { view.button("Mark all as read").click(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
  const reads = view.unreadReadCount();
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("online")); await flush(); });
  assert.equal(view.unreadReadCount(), reads, "The pending read cannot race the active mark-all snapshot write");
  view.setUnread(initialUnread("0"));
  await act(async () => { finish(Response.json({ ok: true, unread: initialUnread("0") })); await flush(); });
  await view.eventually(() => countIs(view, "0") && view.unreadReadCount() > reads);
  assertDivider(view, null);
});

test("a new incoming message after a fully read conversation gains its own divider once loaded", async t => {
  const view = await fixture(t, { unread: initialUnread("0"), observer: false });
  assertDivider(view, null);
  await refreshUnread(view, initialUnread("1", item(6).id));
  assertDivider(view, null);
  view.setItems(Array.from({ length: 6 }, (_, index) => item(index + 1)));
  await refreshHistory(view);
  assertDivider(view, item(6).id);
});

test("moving and removing a divider preserves the reader's article position and does not reload messages", async t => {
  const view = await fixture(t, { observer: false });
  for (let index = 0; index < 5; index++) view.setMessageRect(item(index + 1).id, () => {
    const divider = view.history.querySelector<HTMLElement>("[data-unread-divider]")?.dataset.unreadDivider;
    const beforeDivider = divider ? Array.from({ length: 5 }, (_, ordinal) => item(ordinal + 1).id).indexOf(divider) : Infinity;
    return view.rectangle(100 + index * 100 + (index >= beforeDivider ? 32 : 0) - view.history.scrollTop, 100);
  });
  await act(async () => { view.history.scrollTop = 250; view.history.dispatchEvent(new view.dom.window.Event("scroll")); await flush(); });
  const article = view.history.querySelector<HTMLElement>(`article[data-message-id="${item(3).id}"]`)!;
  const top = article.getBoundingClientRect().top, queries = view.queries.length;
  await refreshUnread(view, initialUnread("2", item(4).id));
  assertDivider(view, item(4).id);
  assert.equal(article.getBoundingClientRect().top, top);
  await refreshUnread(view, initialUnread("0"));
  assertDivider(view, null);
  assert.equal(article.getBoundingClientRect().top, top);
  assert.equal(view.queries.length, queries);
});

test("outer page scrolling before a boundary update never becomes a conversation scroll adjustment", async t => {
  const view = await fixture(t, { observer: false });
  await act(async () => { view.history.scrollTop = 250; view.history.dispatchEvent(new view.dom.window.Event("scroll")); await flush(); });
  view.setHistoryTop(35);
  await refreshUnread(view, initialUnread("2", item(4).id));
  assertDivider(view, item(4).id);
  assert.equal(view.history.scrollTop, 250);
  view.setHistoryTop(200);
  await refreshUnread(view, initialUnread("0"));
  assertDivider(view, null);
  assert.equal(view.history.scrollTop, 250);
});

test("same-frame resize and message reflow before a remote boundary update never become a conversation scroll adjustment", async t => {
  const view = await fixture(t, { observer: false });
  let reflow = 0;
  for (let index = 0; index < 5; index++) view.setMessageRect(item(index + 1).id, () => view.rectangle(
    100 + index * 100 + (index > 0 ? reflow : 0) - view.history.scrollTop, 100 + (index === 0 ? reflow : 0),
  ));
  await act(async () => { view.history.scrollTop = 250; view.history.dispatchEvent(new view.dom.window.Event("scroll")); await flush(); });
  reflow = 60;
  view.setHistoryRect({ width: 580 });
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("resize")); await flush(); });
  await refreshUnread(view, initialUnread("2", item(4).id));
  assertDivider(view, item(4).id);
  assert.equal(view.history.scrollTop, 250, "Earlier layout reflow must not be compensated as a divider movement");
  reflow = 100;
  await refreshUnread(view, initialUnread("0"));
  assertDivider(view, null);
  assert.equal(view.history.scrollTop, 250, "A message reflow without a resize event must also retain conversation scroll");
});
