import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { MessagingConversation, MessagingMessage } from "../shared/messaging.js";
import { MessageHistory } from "../src/components/messaging/message-history.js";
import { ReplyComposer } from "../src/components/messaging/reply-composer.js";
import { captureHistoryViewport, preserveHistoryViewport } from "../src/lib/messaging/client/history-viewport.js";

const conversationId = "739ad970-23d9-414b-8d0a-5ae30a917e0f";
const participant = { userId: "fixture-tutor", name: "Fictional tutor", role: "tutor" as const, isCurrentUser: false };
const message = (sequence: number, own = false): MessagingMessage => ({ id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`, conversationId, sequence: String(sequence), body: `Fictional message ${sequence}`, createdAt: "2026-12-15T10:00:00.000Z", sender: { ...participant, isCurrentUser: own } });
const range = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, index) => message(start + index));
const conversation: MessagingConversation = { id: conversationId, subject: "Fictional history", conversationType: "direct", status: "active", participants: [participant], preview: null, lastMessageAt: "2026-12-15T10:00:00.000Z", unreadCount: "0", archived: false, lastReadSequence: "20", readAccessGeneration: "0", canReply: true };
const rectangle = (top: number, height: number): DOMRect => ({ top, bottom: top + height, left: 0, right: 600, width: 600, height, x: 0, y: top, toJSON: () => ({}) });

test("pagination anchors the message body when date and sender labels move to an earlier page", () => {
  const dom = new JSDOM('<div id="history"><li data-message-id="fixture-message"><article><p data-message-content>Fictional message</p></article></li></div>');
  try {
    const history = dom.window.document.getElementById("history")!;
    const row = history.querySelector<HTMLElement>("li")!; const article = row.querySelector("article")!;
    const body = article.querySelector("p")!;
    let rowOffset = 80; let dateHeight = 32; let senderHeight = 20;
    history.getBoundingClientRect = () => rectangle(100, 300);
    row.getBoundingClientRect = () => rectangle(100 + rowOffset - history.scrollTop, 120 + dateHeight);
    article.getBoundingClientRect = () => rectangle(100 + rowOffset + dateHeight - history.scrollTop, 120);
    body.getBoundingClientRect = () => rectangle(100 + rowOffset + dateHeight + senderHeight - history.scrollTop, 100);
    const before = body.getBoundingClientRect().top;
    const position = captureHistoryViewport(history);
    rowOffset += 240; dateHeight = 0; senderHeight = 0;
    preserveHistoryViewport(history, position);
    assert.equal(body.getBoundingClientRect().top, before);
  } finally { dom.window.close(); }
});

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/messages", pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previousGlobals = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const frames = new Map<number, FrameRequestCallback>(); let nextFrame = 0;
  dom.window.requestAnimationFrame = (callback) => { frames.set(++nextFrame, callback); return nextFrame; };
  dom.window.cancelAnimationFrame = (id) => { frames.delete(id); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const positions = new WeakMap<HTMLElement, number>();
  const isHistory = (element: HTMLElement) => element.getAttribute("aria-label") === "Message history";
  const prototype = dom.window.HTMLElement.prototype;
  Object.defineProperty(prototype, "clientHeight", { configurable: true, get() { return isHistory(this as HTMLElement) ? 300 : 0; } });
  Object.defineProperty(prototype, "scrollHeight", { configurable: true, get() { return isHistory(this as HTMLElement) ? (this as HTMLElement).querySelectorAll("[data-message-id]").length * 120 + 40 : 64; } });
  Object.defineProperty(prototype, "scrollTop", { configurable: true, get() { return positions.get(this as HTMLElement) ?? 0; }, set(value: number) { const element = this as HTMLElement; positions.set(element, Math.max(0, Math.min(value, element.scrollHeight - element.clientHeight))); } });
  prototype.getBoundingClientRect = function () {
    if (isHistory(this)) return rectangle(100, 300);
    const row = this.closest<HTMLElement>("[data-message-id]");
    const history = row?.closest<HTMLElement>('[aria-label="Message history"]');
    if (!row || !history) return rectangle(0, 0);
    const index = Array.from(history.querySelectorAll("[data-message-id]")).indexOf(row);
    const top = 120 + index * 120 - history.scrollTop;
    return this.hasAttribute("data-read-point") ? rectangle(top + (this.dataset.readPoint === "end" ? 119 : 0), 1) : rectangle(top, 120);
  };
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  const reads: string[] = []; const following: boolean[] = [];
  let currentConversation = conversation;
  let options: Partial<Parameters<typeof MessageHistory>[0]> = {};
  const onRead = async (sequence: string) => { reads.push(sequence); return { lastReadSequence: sequence, unreadCount: "0" }; };
  const onFollowingLatestChanged = (value: boolean) => { following.push(value); };
  const render = async (messages: readonly MessagingMessage[], changes: Partial<Parameters<typeof MessageHistory>[0]> = {}) => {
    options = { ...options, ...changes }; currentConversation = options.conversation ?? currentConversation;
    await act(async () => {
      root.render(createElement("div", null,
        createElement(MessageHistory, { conversation: currentConversation, messages, nextCursor: null, direction: "older", readReady: true, loadingPage: false, pageError: null, onLoadPage: () => undefined, onRefresh: () => undefined, onRead, onFollowingLatestChanged, ...options }),
        createElement(ReplyComposer, { body: "Keep my unsent draft\nand selection", onChange: () => undefined, onSend: async () => undefined, sending: false, error: null })));
    });
  };
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previousGlobals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  return {
    container, reads, following, render,
    history: () => container.querySelector<HTMLElement>('[aria-label="Message history"]')!,
    input: () => container.querySelector<HTMLTextAreaElement>("textarea")!,
    control: () => Array.from(container.querySelectorAll("button")).find((button) => /^(?:[0-9]+ new messages?|New messages)$/.test(button.textContent ?? "")),
    scroll: async (top: number) => { await act(async () => { const history = container.querySelector<HTMLElement>('[aria-label="Message history"]')!; history.scrollTop = top; history.dispatchEvent(new dom.window.Event("scroll")); }); },
    visible: async (value: boolean) => { await act(async () => { Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: value ? "visible" : "hidden" }); dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange")); }); },
    tick: async (milliseconds: number) => { await act(async () => { t.mock.timers.tick(milliseconds); }); },
    frame: async () => { await act(async () => { const history = container.querySelector<HTMLElement>('[aria-label="Message history"]')!; const top = history.scrollTop; for (const [id, callback] of frames) { frames.delete(id); callback(0); } if (history.scrollTop !== top) history.dispatchEvent(new dom.window.Event("scroll")); }); },
  };
}

test("a member following latest sees incoming messages without initial/history replay announcements", async (t) => {
  const view = await fixture(t); await view.render(range(1, 20));
  assert.equal(view.container.querySelector('[data-testid="new-message-announcement"]')?.textContent, "");
  assert.equal(view.history().scrollTop, view.history().scrollHeight - view.history().clientHeight);
  await view.render(range(1, 21), { conversation: { ...conversation, unreadCount: "1" } });
  assert.equal(view.history().scrollTop, view.history().scrollHeight - view.history().clientHeight);
  assert.equal(view.control(), undefined);
  assert.equal(view.container.querySelector('[data-testid="new-message-announcement"]')?.textContent, "New message received.");
  await view.tick(450); assert.deepEqual(view.reads, ["21"]);
});

test("older reading retains its visible anchor and the exact composer node, focus and selection", async (t) => {
  const view = await fixture(t); await view.render(range(1, 20)); await view.scroll(600);
  const input = view.input(); input.focus(); input.setSelectionRange(5, 12);
  const before = view.history().scrollTop;
  await view.render(range(1, 21), { conversation: { ...conversation, unreadCount: "1" } });
  assert.equal(view.history().scrollTop, before);
  assert.equal(view.input(), input); assert.equal(document.activeElement, input); assert.equal(input.selectionStart, 5); assert.equal(input.selectionEnd, 12);
  assert.equal(input.value, "Keep my unsent draft\nand selection");
  assert.equal(view.control()?.textContent, "1 new message");
  await view.tick(1000); assert.deepEqual(view.reads, []);
  await act(async () => { view.control()!.click(); }); await view.frame();
  assert.equal(view.history().scrollTop, view.history().scrollHeight - view.history().clientHeight);
  assert.equal(document.activeElement, view.history());
  assert.equal(view.control(), undefined);
});

test("remote own messages preserve older reading, while a local successful send remains discoverable", async (t) => {
  const view = await fixture(t); await view.render(range(1, 20)); await view.scroll(600);
  const messages = [...range(1, 20), message(21, true)];
  await view.render(messages);
  assert.equal(view.history().scrollTop, 600); assert.equal(view.control(), undefined);
  assert.equal(view.container.querySelector('[data-testid="new-message-announcement"]')?.textContent, "");
  const sent = message(22, true); await view.render([...messages, sent], { ownSentMessageId: sent.id });
  assert.equal(view.history().scrollTop, view.history().scrollHeight - view.history().clientHeight);
});

test("earlier pagination preserves the same visible message offset without announcing loaded history", async (t) => {
  const view = await fixture(t); const detail = { ...conversation, lastReadSequence: "70" };
  await view.render(range(51, 70), { conversation: detail }); await view.scroll(250);
  const row = view.container.querySelector<HTMLElement>(`[data-message-sequence="53"]`)!;
  const offset = row.getBoundingClientRect().top;
  await view.render(range(31, 70));
  assert.equal(row.getBoundingClientRect().top, offset);
  assert.equal(view.history().scrollTop, 2650);
  assert.equal(view.control(), undefined);
  assert.equal(view.container.querySelector('[data-testid="new-message-announcement"]')?.textContent, "");
});

test("hidden arrival neither follows nor marks incoming content read until it is actually displayed", async (t) => {
  const view = await fixture(t); await view.render(range(1, 20)); const before = view.history().scrollTop;
  await view.visible(false); await view.render(range(1, 21), { conversation: { ...conversation, unreadCount: "1" } }); await view.tick(2000);
  assert.equal(view.history().scrollTop, before); assert.deepEqual(view.reads, []); assert.equal(view.control()?.textContent, "1 new message");
  await view.visible(true); await view.tick(500); assert.deepEqual(view.reads, []);
  await act(async () => view.control()!.click()); await view.frame(); await view.tick(450);
  assert.deepEqual(view.reads, ["21"]);
});

test("unknown deferred arrivals use an honest generic control and duplicate renders do not count twice", async (t) => {
  const view = await fixture(t); await view.render(range(1, 20)); await view.scroll(600);
  await view.render(range(1, 21), { hasNewer: true }); await view.render(range(1, 21));
  assert.equal(view.control()?.textContent, "New messages");
  await view.render(range(1, 21), { hasNewer: false }); assert.equal(view.control()?.textContent, "1 new message");
});

test("paging forward from first unread does not announce previously known history as new arrivals", async (t) => {
  const view = await fixture(t); await view.render(range(51, 70), { conversation: { ...conversation, lastReadSequence: "0", unreadCount: "70" }, readReady: false });
  await view.render(range(1, 20), { direction: "newer", nextCursor: "20", readReady: true, hasNewer: true });
  await view.render(range(1, 40), { nextCursor: "40" });
  assert.equal(view.container.querySelector('[data-testid="new-message-announcement"]')?.textContent, "");
  assert.equal(view.control()?.textContent, "New messages");
  await view.render(range(1, 71), { nextCursor: null, hasNewer: false });
  assert.equal(view.container.querySelector('[data-testid="new-message-announcement"]')?.textContent, "New message received.");
});

test("an explicit newer-window jump lands at latest without briefly consuming the unread gap", async (t) => {
  const view = await fixture(t); let release!: () => void; const jump = new Promise<void>((resolve) => { release = resolve; });
  const detail = { ...conversation, lastReadSequence: "0", unreadCount: "71" };
  await view.render(range(51, 70), { conversation: detail, readReady: false });
  await view.render(range(1, 20), { direction: "newer", nextCursor: "20", readReady: true, hasNewer: true, onJumpToLatest: () => jump });
  await act(async () => view.control()!.click());
  await view.render(range(51, 71), { direction: "older", nextCursor: "51", readReady: false, hasNewer: false });
  assert.equal(view.history().scrollTop, view.history().scrollHeight - view.history().clientHeight);
  await view.tick(500); assert.deepEqual(view.reads, []);
  await act(async () => release()); await view.frame();
});
