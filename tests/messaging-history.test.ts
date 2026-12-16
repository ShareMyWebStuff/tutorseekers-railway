import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Activity, act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { MessagingConversation, MessagingMessage } from "../shared/messaging.js";
import { MessageHistory } from "../src/components/messaging/message-history.js";
import type { MessagingReceiptWitness } from "../shared/messaging-receipts.js";

type Rectangle = { left: number; top: number; width: number; height: number };
type MessageBounds = { start: Rectangle; end: Rectangle };
const point = (left: number, top: number): Rectangle => ({ left, top, width: 1, height: 1 });

async function historyFixture(t: TestContext, sequences: readonly string[] = ["1", "2"]) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/messages" });
  const observers: { targets: Set<Element>; intersect(): void }[] = [];
  class Observer {
    readonly targets = new Set<Element>();
    constructor(private readonly callback: IntersectionObserverCallback) { observers.push(this); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    intersect() {
      // Deliberately report intersection even outside the document viewport:
      // component geometry must still prevent consuming an unseen message.
      const entries = [...this.targets].map((target) => ({ target, isIntersecting: true, intersectionRatio: 1 })) as IntersectionObserverEntry[];
      this.callback(entries, this as unknown as IntersectionObserver);
    }
  }
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 300 });
  Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 200 });
  let visibility = "visible";
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, get: () => visibility });
  const rootBounds: Rectangle = { left: 0, top: 0, width: 600, height: 500 };
  const bounds = new Map<string, MessageBounds>(sequences.map((sequence, index) => [sequence, { start: point(20, 20 + index * 70), end: point(20, 60 + index * 70) }]));
  t.mock.method(dom.window.HTMLElement.prototype, "getBoundingClientRect", function (this: HTMLElement) {
    const rectangle = this.getAttribute("aria-label") === "Message history" ? rootBounds : bounds.get(this.dataset.readSequence ?? "")?.[this.dataset.readPoint === "start" ? "start" : "end"] ?? point(2_000, 2_000);
    return new dom.window.DOMRect(rectangle.left, rectangle.top, rectangle.width, rectangle.height);
  });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const id = randomUUID();
  const conversation: MessagingConversation = { id, subject: "Fictional history geometry", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: "2026-12-14T12:00:00.000000Z", unreadCount: String(sequences.length), archived: false, canReply: true, lastReadSequence: "0", readAccessGeneration: "0" };
  const messages: MessagingMessage[] = sequences.map((sequence) => ({ id: randomUUID(), conversationId: id, sequence, body: "A fictional incoming message", createdAt: "2026-12-14T12:00:00.000000Z", sender: { userId: "fictional-tutor", name: "Fictional Tutor", role: "tutor", isCurrentUser: false } }));
  const reads: string[] = [];
  const readProofs: (readonly MessagingReceiptWitness[])[] = [];
  let receiptProofs: ReadonlyMap<string, MessagingReceiptWitness> = new Map();
  const noop = () => undefined;
  const render = async (mode: "visible" | "hidden" = "visible") => {
    const history = createElement(MessageHistory, { conversation, messages, receiptProofs, nextCursor: null, direction: "older", readReady: true, loadingPage: false, pageError: null, onLoadPage: noop, onRefresh: noop, onRead: async (sequence, proofs) => { reads.push(sequence); readProofs.push(proofs ?? []); return { lastReadSequence: sequence, unreadCount: "0" }; } });
    // Activity's type requires children in its props for createElement.
    // eslint-disable-next-line react/no-children-prop
    await act(async () => root.render(createElement(Activity, { mode, children: history })));
  };
  let mounted = true;
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => root.unmount()); } };
  t.after(async () => {
    await unmount(); dom.window.close();
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  });
  return {
    container, window: dom.window, bounds, reads, readProofs, render, unmount,
    proof: (sequence: string, value: MessagingReceiptWitness) => { receiptProofs = new Map([...receiptProofs, [messages.find((message) => message.sequence === sequence)!.id, value]]); },
    visibility: (value: "visible" | "hidden") => { visibility = value; dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange")); },
    measure: () => { dom.window.dispatchEvent(new dom.window.Event("scroll")); for (const observer of observers) observer.intersect(); },
    tick: async (milliseconds: number) => { await act(async () => { t.mock.timers.tick(milliseconds); await Promise.resolve(); }); },
  };
}

test("an OFF witness captured at the first visible sentinel cannot be upgraded before the second sentinel", async (t) => {
  const view = await historyFixture(t, ["1"]);
  const off = { proof: "original-off-generation", fromSequence: "1", toSequence: "1" };
  view.proof("1", off); view.bounds.set("1", { start: point(20, 20), end: point(20, 250) }); await view.render(); view.measure();
  await view.tick(500); assert.deepEqual(view.reads, []);
  view.proof("1", { ...off, proof: "newly-enabled-generation" }); await view.render();
  view.bounds.set("1", { start: point(20, 20), end: point(20, 60) }); view.measure(); await view.tick(450);
  assert.deepEqual(view.reads, ["1"]); assert.deepEqual(view.readProofs, [[off]]);
});

test("a later proof cannot replace evidence already captured by the450ms read timer", async (t) => {
  const view = await historyFixture(t, ["1"]);
  const original = { proof: "first-on-generation", fromSequence: "1", toSequence: "1" };
  view.proof("1", original); await view.render(); view.measure(); await view.tick(200);
  view.proof("1", { ...original, proof: "after-off-and-on-generation" }); await view.render(); view.measure(); await view.tick(450);
  assert.deepEqual(view.reads, ["1"]); assert.deepEqual(view.readProofs, [[original]]);
});

test("studying a long loaded message retains its same-consent witness after a long elapsed interval", async (t) => {
  const view = await historyFixture(t, ["1"]);
  const original = { proof: "same-current-consent-session", fromSequence: "1", toSequence: "1" };
  view.proof("1", original); view.bounds.set("1", { start: point(20, 20), end: point(20, 250) }); await view.render(); view.measure();
  await view.tick(600_000); assert.deepEqual(view.reads, []);
  view.bounds.set("1", { start: point(20, 20), end: point(20, 60) }); view.measure(); await view.tick(450);
  assert.deepEqual(view.reads, ["1"]); assert.deepEqual(view.readProofs, [[original]]);
});

for (const hiddenBy of ["aria-hidden", "inert", "document"] as const) {
  test(`incoming messages under ${hiddenBy} cannot advance until presented visibly`, async (t) => {
    const view = await historyFixture(t);
    if (hiddenBy === "document") view.visibility("hidden");
    else view.container.setAttribute(hiddenBy, hiddenBy === "aria-hidden" ? "true" : "");
    await view.render();
    view.measure();
    await view.tick(1_000);
    assert.deepEqual(view.reads, []);
    if (hiddenBy === "document") view.visibility("visible");
    else view.container.removeAttribute(hiddenBy);
    view.measure();
    await view.tick(449);
    assert.deepEqual(view.reads, []);
    await view.tick(1);
    assert.deepEqual(view.reads, ["2"]);
  });
}

for (const outside of ["below", "right"] as const) {
  test(`an observer intersection ${outside} the viewport cannot consume incoming history`, async (t) => {
    const view = await historyFixture(t, ["1"]);
    view.bounds.set("1", outside === "below" ? { start: point(20, 250), end: point(20, 290) } : { start: point(350, 20), end: point(350, 60) });
    await view.render();
    view.measure();
    await view.tick(1_000);
    assert.deepEqual(view.reads, []);
    view.bounds.set("1", { start: point(20, 20), end: point(20, 60) });
    view.measure();
    await view.tick(450);
    assert.deepEqual(view.reads, ["1"]);
  });
}

test("visible incoming progress is batched for 450ms and requires both ends of each message", async (t) => {
  const view = await historyFixture(t);
  view.bounds.set("2", { start: point(20, 100), end: point(20, 250) });
  await view.render();
  await view.tick(300);
  assert.deepEqual(view.reads, []);
  view.bounds.set("2", { start: point(20, 100), end: point(20, 140) });
  view.measure();
  await view.tick(449);
  assert.deepEqual(view.reads, [], "Freshly displayed progress must replace the earlier pending batch");
  await view.tick(1);
  assert.deepEqual(view.reads, ["2"]);
  view.measure();
  await view.tick(1_000);
  assert.deepEqual(view.reads, ["2"], "Unchanged visible progress must not duplicate the read mutation");
});

test("a pending read cannot fire after the history becomes inert or unmounts", async (t) => {
  const view = await historyFixture(t, ["1"]);
  await view.render();
  await view.tick(300);
  view.container.setAttribute("inert", "");
  await view.tick(150);
  assert.deepEqual(view.reads, []);
  view.container.removeAttribute("inert");
  view.measure();
  await view.tick(300);
  await view.unmount();
  await view.tick(150);
  assert.deepEqual(view.reads, []);
});

test("React Activity hiding cancels pending read work until history becomes visible again", async (t) => {
  const view = await historyFixture(t, ["1"]);
  await view.render();
  await view.tick(300);
  await view.render("hidden");
  view.measure();
  await view.tick(1_000);
  assert.deepEqual(view.reads, []);
  await view.render("visible");
  await view.tick(449);
  assert.deepEqual(view.reads, []);
  await view.tick(1);
  assert.deepEqual(view.reads, ["1"]);
});
