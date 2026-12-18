import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";

const room = { id: "11111111-1111-4111-8111-111111111111", name: "Mathematics & problem solving" };

async function membershipControl(t: TestContext, action: "join" | "leave" = "join", chatHref?: string) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/chat-rooms?tab=community" });
  const globals = {
    window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element, Document: dom.window.Document, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  // Radix must select its browser layout effect after installing the DOM.
  const { JoinRoomButton, LeaveRoomButton } = await import("../src/components/chat-directory/membership-actions");
  const { DirectorySessionActionsContext, DirectoryMembershipNotice } = await import("../src/components/chat-directory/membership-context");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  let ready = true, allowed = true, refreshes = 0;
  let liveGuard: (() => boolean) | undefined;
  const notices: string[] = [];
  let noticeAction: Readonly<{ href: string; label: string }> | undefined;
  const requests: { url: string; body: { token: string }; signal: AbortSignal }[] = [];
  let respond = async (): Promise<Response> => Response.json({ ok: true, result: { membership: action === "join" ? "joined" : "left", idempotent: false } });
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    requests.push({ url: String(args[0]), body: JSON.parse(args[1]!.body as string), signal: args[1]!.signal as AbortSignal });
    return respond();
  });
  const router: AppRouterInstance = { back() {}, forward() {}, refresh() { refreshes++; }, push() {}, replace() {}, prefetch() {}, bfcacheId: "controlled-membership" };
  const render = async (token = "original-displayed-action-token", active = true) => {
    ready = active; allowed = active;
    const child = action === "join" ? createElement(JoinRoomButton, { roomId: room.id, roomName: room.name, token, chatHref })
      : createElement(LeaveRoomButton, { roomId: room.id, roomName: room.name, token, moderator: true, requiresInvitation: true, returnHref: "/chat-rooms?tab=my-rooms" });
    await act(async () => {
      root.render(createElement(AppRouterContext.Provider, { value: router }, createElement(DirectorySessionActionsContext.Provider, {
        value: { ready, canAct: () => liveGuard ? liveGuard() : allowed, clearProtectedRoom() { allowed = false; }, announce(message, nextAction) { notices.push(message); noticeAction = nextAction; }, notice: "", membershipChanged: false },
      }, child)));
    });
  };
  t.after(async () => {
    await act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await render();
  const click = async (button: HTMLButtonElement) => { await act(async () => { button.click(); }); };
  const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(node => node.textContent === label)!;
  const removeJoinedCard = async () => { await act(async () => { root.render(createElement(DirectorySessionActionsContext.Provider, { value: { ready, canAct: () => allowed, clearProtectedRoom() {}, announce() {}, notice: notices.at(-1) ?? "", noticeAction, membershipChanged: true } }, createElement(DirectoryMembershipNotice))); }); };
  return { dom, requests, notices, render, click, button, removeJoinedCard, refreshes: () => refreshes, guard: (next: () => boolean) => { liveGuard = next; }, respond: (next: typeof respond) => { respond = next; } };
}

test("joining prevents duplicate clicks and refreshes only after confirmed success", async t => {
  const view = await membershipControl(t);
  let complete!: (response: Response) => void;
  view.respond(() => new Promise(resolve => { complete = resolve; }));
  const join = view.button("Join room");
  await act(async () => { join.click(); join.click(); });
  assert.equal(view.requests.length, 1);
  assert.equal(join.disabled, true);
  assert.equal(join.getAttribute("aria-busy"), "true");
  assert.deepEqual(view.requests[0].body, { token: "original-displayed-action-token" });
  await act(async () => { complete(Response.json({ ok: true, result: { membership: "joined", idempotent: false } })); });
  assert.equal(view.refreshes(), 1);
  assert.deepEqual(view.notices, [`You have joined ${room.name}.`]);
  assert(view.dom.window.document.body.textContent?.includes("Joined"));
});

test("a lost response retries the original displayed action and never reports false success", async t => {
  const view = await membershipControl(t);
  view.respond(async () => { throw new TypeError("Controlled lost response"); });
  await view.click(view.button("Join room"));
  assert.equal(view.refreshes(), 0); assert.equal(view.notices.length, 0);
  assert(view.dom.window.document.querySelector('[role="alert"]')?.textContent?.includes("safely try this same action again"));
  await view.render("a-new-server-token-must-not-rebase-the-original-action");
  view.respond(async () => Response.json({ ok: true, result: { membership: "joined", idempotent: true } }));
  await view.click(view.button("Join room"));
  assert.equal(view.requests.length, 2);
  assert.equal(view.requests[1].body.token, view.requests[0].body.token);
  assert.equal(view.refreshes(), 1); assert.equal(view.notices.length, 1);
});

test("joining from Not joined results retains Open chat with validated return criteria after the card disappears", async t => {
  const href = `/chat-rooms/${room.id}/chat?tab=community&q=Mathematics&membership=not_joined&sort=name_asc`;
  const view = await membershipControl(t, "join", href);
  await view.click(view.button("Join room"));
  await view.removeJoinedCard();
  assert.equal(view.button("Join room"), undefined);
  const open = [...view.dom.window.document.querySelectorAll("a")].find(anchor => anchor.textContent === "Open chat")!;
  assert.equal(open.getAttribute("href"), href);
  assert(view.dom.window.document.querySelector('[role="status"]')?.textContent?.includes(`You have joined ${room.name}.`));
});

test("leave confirmation explains history, approval and moderator loss; cancellation and concealment send no mutation", async t => {
  const view = await membershipControl(t, "leave");
  await view.click(view.button("Leave room"));
  let dialog = view.dom.window.document.querySelector('[role="alertdialog"]');
  assert(dialog);
  for (const text of ["Leave this room?", "new membership", "new invitation or approval", "moderator permissions will be lost"]) assert(dialog.textContent?.includes(text));
  await view.click(view.button("Cancel"));
  assert.equal(view.requests.length, 0);
  assert.equal(view.dom.window.document.querySelector('[role="alertdialog"]'), null);
  await view.click(view.button("Leave room"));
  dialog = view.dom.window.document.querySelector('[role="alertdialog"]');
  assert(dialog);
  const staleConfirm = [...dialog.querySelectorAll("button")].find(node => node.textContent === "Leave room")!;
  await view.render("original-displayed-action-token", false);
  assert.equal(view.dom.window.document.querySelector('[role="alertdialog"]'), null, "A portal must be concealed with its protected parent.");
  await view.click(staleConfirm);
  assert.equal(view.requests.length, 0);
});

test("a successful response cannot update or refresh a session invalidated before the action continuation", async t => {
  const view = await membershipControl(t);
  let checks = 0;
  // Submission and response validation succeed, then the original document's
  // live authority is revoked before the caller applies its success effects.
  view.guard(() => ++checks <= 2);
  await view.click(view.button("Join room"));
  assert.equal(view.requests.length, 1);
  assert(checks >= 3);
  assert.equal(view.refreshes(), 0);
  assert.equal(view.notices.length, 0);
  assert(!view.dom.window.document.body.textContent?.includes("Joined"));
});

