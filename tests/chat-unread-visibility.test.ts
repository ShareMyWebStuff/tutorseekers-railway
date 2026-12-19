import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { fixture, initialUnread, item, flush } from "./chat-unread-react-fixture";

type View = Awaited<ReturnType<typeof fixture>>;
const deadline = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)); await flush(); }); };
const focus = async (view: View) => { view.history.scrollTop = 0; view.history.focus(); await view.observe(); };
const unchanged = async (view: View) => {
  await deadline();
  assert.equal(view.writes.length, 0, "No automatic read may cross the 500ms coalescing deadline");
  assert.match(view.dom.window.document.querySelector('[aria-label="Room unread messages"]')!.textContent!, /1 unread message/);
};

test("one visible vertical pixel never automatically reads a message", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setHistoryTop(view.dom.window.innerHeight - 1);
  view.history.scrollTop = 0;
  view.history.focus();
  await view.observe();
  await deadline();
  assert.equal(view.writes.length, 0, "A one-pixel strip cannot advance the authoritative unread cursor");
  assert.match(view.dom.window.document.querySelector('[aria-label="Room unread messages"]')!.textContent!, /1 unread message/);
});

for (const [name, vertical, horizontal] of [
  ["one visible horizontal pixel", 100, 1], ["10 percent vertical", 10, 600], ["59 percent vertical", 59, 600],
  ["insufficient horizontal coverage", 100, 359],
] as const) test(`${name} cannot automatically advance unread state`, async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setHistoryRect({ top: view.dom.window.innerHeight - vertical, left: view.dom.window.innerWidth - horizontal });
  await focus(view); await unchanged(view);
});

for (const [name, vertical, horizontal] of [
  ["exactly 60 percent vertical and horizontal", 60, 360], ["more than 60 percent", 61, 361], ["fully visible", 100, 600],
] as const) test(`${name} advances the genuinely visible peer`, async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setHistoryRect({ top: view.dom.window.innerHeight - vertical, left: view.dom.window.innerWidth - horizontal });
  await focus(view); await view.eventually(() => view.writes.length === 1);
  assert.deepEqual(view.writes, [{ ids: [item(1).id] }]);
});

test("conversation almost entirely above the viewport cannot advance", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setHistoryTop(-199); await focus(view); await unchanged(view);
});

test("ancestor scroll clipping applies to both axes", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  const ancestor = view.history.parentElement!;
  ancestor.style.overflow = "hidden";
  Object.defineProperty(ancestor, "getBoundingClientRect", { configurable: true, value: () => view.rectangle(100, 59, 0, 359) });
  Object.defineProperty(ancestor, "clientHeight", { configurable: true, value: 59 });
  Object.defineProperty(ancestor, "clientWidth", { configurable: true, value: 359 });
  await focus(view); await unchanged(view);
});

for (const [name, apply] of [
  ["hidden", (element: HTMLElement) => { element.hidden = true; }],
  ["inert", (element: HTMLElement) => { element.setAttribute("inert", ""); }],
  ["transparent", (element: HTMLElement) => { element.style.opacity = "0.0"; }],
  ["display:none", (element: HTMLElement) => { element.style.display = "none"; }],
  ["visibility:hidden", (element: HTMLElement) => { element.style.visibility = "hidden"; }],
] as const) test(`${name} ancestor prevents automatic reading`, async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  apply(view.history.parentElement!); await focus(view); await unchanged(view);
});

test("zero-sized conversation has no readable viewport", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setHistoryRect({ height: 0 }); await focus(view); await unchanged(view);
});

test("unfocused document does not automatically read", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setFocused(false); await focus(view); await unchanged(view);
});

test("focus outside the conversation does not automatically read", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  const outside = view.dom.window.document.createElement("button"); view.dom.window.document.body.append(outside); outside.focus();
  await view.observe(); await unchanged(view);
});

test("outer document scroll rechecks a previously clipped conversation", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setHistoryTop(view.dom.window.innerHeight - 1); await focus(view); await unchanged(view);
  view.setHistoryTop(100);
  await act(async () => { view.dom.window.document.dispatchEvent(new view.dom.window.Event("scroll")); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

test("browser resize independently rechecks the exact visibility threshold", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setViewport(600, 159); await focus(view); await unchanged(view);
  view.setViewport(600, 160);
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("resize")); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

test("history and message resize observers re-evaluate changed dimensions", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setMessageRect(item(1).id, () => view.rectangle(100, 400));
  await focus(view); await unchanged(view);
  view.setMessageRect(item(1).id, () => view.rectangle(100, 100));
  await act(async () => { for (const callback of view.resizeCallbacks) callback([], {} as ResizeObserver); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

for (const [name, viewportWidth, viewportHeight, historyHeight, messageHeight] of [
  ["desktop", 1024, 768, 200, 800], ["mobile", 375, 667, 180, 720],
] as const) test(`${name} oversized messages require contiguous meaningful scroll-through coverage`, async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setViewport(viewportWidth, viewportHeight); view.setHistoryRect({ top: 80, width: viewportWidth, height: historyHeight });
  view.setMessageRect(item(1).id, () => view.rectangle(80 - view.history.scrollTop, messageHeight, 0, viewportWidth));
  await focus(view); await unchanged(view);
  view.history.scrollTop = messageHeight - historyHeight; await view.observe(); await unchanged(view);
  for (let position = historyHeight; position <= messageHeight - historyHeight; position += historyHeight) {
    view.history.scrollTop = position; await view.observe();
  }
  await view.eventually(() => view.writes.length === 1);
  assert.deepEqual(view.writes[0], { ids: [item(1).id] });
});

test("a one-pixel conversation never contributes oversized scroll-through evidence", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setHistoryRect({ top: view.dom.window.innerHeight - 1 });
  view.setMessageRect(item(1).id, () => view.rectangle(view.dom.window.innerHeight - 1 - view.history.scrollTop, 1000));
  await focus(view);
  for (let position = 1; position < 1000; position += 99) { view.history.scrollTop = position; await view.observe(); }
  await unchanged(view);
});

test("an unseen earlier incoming peer blocks a later visible message", async t => {
  const view = await fixture(t, { items: [item(1), item(2)], unread: initialUnread("2") });
  view.history.scrollTop = 100; view.history.focus(); await view.observe(); await deadline();
  assert.equal(view.writes.length, 0);
  view.history.scrollTop = 0; await view.observe(); await view.eventually(() => view.writes.length === 1);
  assert.deepEqual(view.writes[0], { ids: [item(1).id, item(2).id] });
});

test("navigation during pending coalescing cancels the automatic read and every observer", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  await focus(view); await view.unmount(); await deadline();
  assert.equal(view.writes.length, 0); assert.equal(view.callbacks.size, 0); assert.equal(view.resizeCallbacks.size, 0);
});

test("authority loss during pending coalescing prevents a stale automatic read", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  await focus(view); await view.loseAuthority(); await deadline();
  assert.equal(view.writes.length, 0); assert.match(view.dom.window.document.body.textContent!, /Room chat unavailable/);
});

test("a hidden document cancels evidence before the coalescing deadline", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  await focus(view);
  await act(async () => { Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "hidden" }); view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange")); await flush(); });
  await deadline(); assert.equal(view.writes.length, 0);
});

test("focus returning inside the conversation reassesses readable peers", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setFocused(false); await focus(view); await unchanged(view);
  view.setFocused(true);
  await act(async () => { view.history.dispatchEvent(new view.dom.window.FocusEvent("focusin", { bubbles: true })); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

test("scrolling a clipping ancestor independently reassesses newly visible content", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  const ancestor = view.history.parentElement!; let clippedHeight = 59;
  ancestor.style.overflow = "auto";
  Object.defineProperty(ancestor, "getBoundingClientRect", { configurable: true, value: () => view.rectangle(100, clippedHeight) });
  Object.defineProperty(ancestor, "clientHeight", { configurable: true, get: () => clippedHeight });
  Object.defineProperty(ancestor, "clientWidth", { configurable: true, value: 600 });
  await focus(view); await unchanged(view); clippedHeight = 60;
  await act(async () => { ancestor.dispatchEvent(new view.dom.window.Event("scroll")); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

test("message transparency changes trigger measurement without a synthetic intersection", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  const article = view.history.querySelector<HTMLElement>("article")!; article.style.opacity = "0";
  await focus(view); await unchanged(view);
  await act(async () => { article.style.opacity = "1"; await flush(); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

for (const presentation of ["opacity", "visibility", "hidden"] as const) test(`a message wrapper's ${presentation} becoming visible triggers measurement without a synthetic intersection`, async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  const wrapper = view.history.querySelector<HTMLElement>("article")!.parentElement!;
  const hide = (hidden: boolean) => { if (presentation === "hidden") wrapper.hidden = hidden; else wrapper.style[presentation] = presentation === "opacity" ? hidden ? "0" : "1" : hidden ? "hidden" : "visible"; };
  hide(true);
  await focus(view); await unchanged(view);
  await act(async () => { hide(false); await flush(); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

test("zero-sized messages never qualify", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setMessageRect(item(1).id, view.rectangle(100, 0)); await focus(view); await unchanged(view);
});

test("a message's own nonrectangular clip fails closed", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.history.querySelector<HTMLElement>("article")!.style.clipPath = "inset(0 99% 0 0)";
  await focus(view); await unchanged(view);
});

for (const property of ["clipPath", "clip"] as const) test(`the history's own ${property} cannot supply rectangular read evidence`, async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.history.style[property] = property === "clipPath" ? "inset(0 99% 0 0)" : "rect(0px, 1px, 200px, 0px)";
  await focus(view); await unchanged(view);
});

test("tiny oversized viewports cannot turn one-pixel scans into read evidence", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setViewport(375, 1); view.setHistoryRect({ top: 0, width: 375, height: 1 });
  view.setMessageRect(item(1).id, () => view.rectangle(-view.history.scrollTop, 100, 0, 375));
  await focus(view);
  for (let position = 1; position < 100; position++) { view.history.scrollTop = position; await view.observe(); }
  await unchanged(view);
});

test("explicit mark-all remains available when long content cannot be observed", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setMessageRect(item(1).id, view.rectangle(100, 10000));
  await focus(view); await unchanged(view);
  await act(async () => { view.button("Mark all as read").click(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
  assert.deepEqual(view.writes[0], { markAll: "opaque-snapshot-boundary" });
});

test("mobile visual viewport clipping excludes keyboard-covered content", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  view.setViewport(375, 667); view.setHistoryRect({ width: 375 });
  const visual = new view.dom.window.EventTarget();
  Object.defineProperties(visual, { offsetTop: { value: 0 }, offsetLeft: { value: 0 }, width: { value: 375 }, height: { configurable: true, value: 159 } });
  Object.defineProperty(view.dom.window, "visualViewport", { configurable: true, value: visual });
  await focus(view); await unchanged(view);
  Object.defineProperty(visual, "height", { configurable: true, value: 160 });
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("resize")); await view.frame(); await flush(); });
  await view.eventually(() => view.writes.length === 1);
});

for (const boundary of ["style", "wrapper style", "height"] as const) test(`incomplete oversized evidence cannot cross a ${boundary} change`, async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  let messageHeight = 800;
  view.setMessageRect(item(1).id, () => view.rectangle(100 - view.history.scrollTop, messageHeight));
  await focus(view);
  view.history.scrollTop = 200;
  if (boundary !== "height") {
    const article = view.history.querySelector<HTMLElement>("article")!, changed = boundary === "style" ? article : article.parentElement!;
    await act(async () => { changed.style.opacity = ".9"; await flush(); await view.frame(); await flush(); });
  } else { messageHeight = 1000; await view.observe(); }
  for (let position = 200; position <= messageHeight - 200; position += 200) { view.history.scrollTop = position; await view.observe(); }
  await unchanged(view);
  for (let position = 0; position <= messageHeight - 200; position += 200) { view.history.scrollTop = position; await view.observe(); }
  await view.eventually(() => view.writes.length === 1);
});

test("rapid ancestor scroll bursts coalesce measurements and unmount cancels scheduled work", async t => {
  const view = await fixture(t, { items: [item(1)], unread: initialUnread("1") });
  let measurements = 0;
  view.setMessageRect(item(1).id, () => { measurements++; return view.rectangle(100, 100); });
  view.history.focus();
  await act(async () => { for (let index = 0; index < 100; index++) view.history.parentElement!.dispatchEvent(new view.dom.window.Event("scroll")); await view.frame(); await flush(); });
  assert(measurements <= 2, `Expected one coalesced measurement, received ${measurements}`);
  await act(async () => { view.history.dispatchEvent(new view.dom.window.Event("scroll")); await view.unmount(); });
  await deadline(); assert.equal(view.writes.length, 0); assert.equal(view.callbacks.size, 0); assert.equal(view.resizeCallbacks.size, 0);
});
