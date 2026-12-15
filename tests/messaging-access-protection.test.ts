import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { createSelectedDraftAccessGate } from "../src/lib/messaging/client/selected-draft-access-gate.js";
import { MessageHistory } from "../src/components/messaging/message-history.js";
import type { MessagingConversation, MessagingMessage } from "../shared/messaging.js";

test("unresolved selected access is protected within one bounded grace period despite repeated invalidations", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = createSelectedDraftAccessGate(); const owner = {};
  t.after(() => gate.reset());
  gate.mark(owner, "A", 1); assert.equal(gate.isHistoryMasked(owner, "A"), false);
  t.mock.timers.tick(500); gate.mark(owner, "A", 2); t.mock.timers.tick(249);
  assert.equal(gate.isHistoryMasked(owner, "A"), false); t.mock.timers.tick(1);
  assert.equal(gate.isHistoryMasked(owner, "A"), true); assert.equal(gate.isHistoryMasked(owner, "B"), false);
  gate.release(owner, "A", 1); assert.equal(gate.isHistoryMasked(owner, "A"), true);
  gate.release(owner, "A", 2); assert.equal(gate.isHistoryMasked(owner, "A"), false);
});

test("temporary selected validation failures protect content immediately while old scopes cannot affect a replacement", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = createSelectedDraftAccessGate(); const old = {}; const current = {}; t.after(() => gate.reset());
  gate.mark(old, "A", 1); gate.protect(old, "A", 1); assert.equal(gate.isHistoryMasked(old, "A"), true);
  gate.reset(); gate.mark(current, "B", 1); gate.protect(old, "A", 1);
  assert.equal(gate.isHistoryMasked(current, "B"), false); gate.release(current, "B", 1); t.mock.timers.tick(10_000);
  assert.equal(gate.isHistoryMasked(current, "B"), false); assert.equal(gate.isPending(current, "B"), false);
});

test("history protection removes message DOM and read observation then restores authorized content and scroll", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost:3000/messages" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client"); const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    const viewport = this.closest<HTMLElement>('[aria-label="Message history"]');
    const message = this.closest<HTMLElement>("[data-message-sequence]");
    return message && viewport ? new dom.window.DOMRect(0, (Number(message.dataset.messageSequence) - 1) * 100 - viewport.scrollTop, 300, 100) : new dom.window.DOMRect(0, 0, 300, 320);
  };
  const conversation: MessagingConversation = { id: randomUUID(), subject: "Fictional protected conversation", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: null, unreadCount: "0", archived: false, canReply: true, lastReadSequence: "0", readAccessGeneration: "0" };
  const messages: MessagingMessage[] = Array.from({ length: 20 }, (_, index) => ({ id: randomUUID(), conversationId: conversation.id, sequence: String(index + 1), body: "Fictional authorized history", createdAt: "2026-12-15T12:00:00Z", sender: { userId: "tutor", name: "Fictional tutor", role: "tutor", isCurrentUser: false } }));
  let readRequests = 0; const render = async (accessPending: boolean) => { await act(async () => root.render(createElement(MessageHistory, { conversation, messages, accessPending, nextCursor: null, direction: "older", readReady: true, loadingPage: false, pageError: null, onLoadPage: () => undefined, onRefresh: () => undefined, onRead: async () => { readRequests++; return null; } }))); };
  await render(false); const viewport = container.querySelector<HTMLElement>('[aria-label="Message history"]')!;
  Object.defineProperties(viewport, { clientHeight: { configurable: true, get: () => 320 }, scrollHeight: { configurable: true, get: () => container.querySelectorAll("[data-message-id]").length * 100 || 320 } });
  viewport.scrollTop = 240; await act(async () => viewport.dispatchEvent(new dom.window.Event("scroll")));
  await render(true); assert.equal(container.querySelectorAll("[data-message-id]").length, 0); assert(!container.textContent?.includes(messages[0].body));
  viewport.scrollTop = 0; await act(async () => viewport.dispatchEvent(new dom.window.Event("scroll"))); assert.equal(readRequests, 0);
  await render(false); assert.equal(container.querySelectorAll("[data-message-id]").length, 20); assert.equal(viewport.scrollTop, 240);
});
