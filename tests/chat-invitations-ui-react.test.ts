import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";

async function fixture(t: TestContext, confirmation = false) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/chat-rooms/invitations" });
  const globals = {
    window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element, Document: dom.window.Document, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  // Radix chooses its browser layout effect at module load.
  const { WorkflowActionButton } = await import("../src/components/chat-directory/workflow-actions");
  const { DirectorySessionActionsContext } = await import("../src/components/chat-directory/membership-context");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  let ready = true, refreshes = 0;
  let guard: (() => boolean) | undefined;
  const notices: string[] = [];
  const requests: { url: string; token: string; signal: AbortSignal }[] = [];
  let respond = async (): Promise<Response> => Response.json({ ok: true, result: { status: confirmation ? "declined" : "pending", idempotent: false } });
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    requests.push({ url: String(args[0]), token: JSON.parse(args[1]!.body as string).token, signal: args[1]!.signal as AbortSignal });
    return respond();
  });
  const router: AppRouterInstance = { back() {}, forward() {}, refresh() { refreshes++; }, push() {}, replace() {}, prefetch() {}, bfcacheId: "controlled-invitation" };
  const render = async (token = "original-workflow-token", active = true) => {
    ready = active;
    const child = createElement(WorkflowActionButton, {
      roomId: "11111111-1111-4111-8111-111111111111", token,
      action: confirmation ? "decline-invitation" : "request", label: confirmation ? "Decline invitation" : "Request to join",
      successMessage: confirmation ? "The invitation has been declined." : "Your request has been sent.",
      ...(confirmation ? { confirmation: { title: "Decline this invitation?", description: "No membership will be created." } } : {}),
    });
    await act(async () => {
      root.render(createElement(AppRouterContext.Provider, { value: router }, createElement(DirectorySessionActionsContext.Provider, {
        value: { ready, canAct: () => guard ? guard() : ready, clearProtectedRoom() {}, announce(message) { notices.push(message); }, notice: "", membershipChanged: false },
      }, child)));
    });
  };
  t.after(async () => {
    await act(async () => { root.unmount(); }); dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  });
  await render();
  const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(node => node.textContent === label)!;
  const click = async (target: HTMLButtonElement) => { await act(async () => { target.click(); }); };
  return { dom, requests, notices, render, button, click, refreshes: () => refreshes, respond: (next: typeof respond) => { respond = next; }, guard: (next: () => boolean) => { guard = next; } };
}

test("membership applications prevent duplicate clicks and never imply active membership", async t => {
  const view = await fixture(t);
  let complete!: (response: Response) => void;
  view.respond(() => new Promise(resolve => { complete = resolve; }));
  const button = view.button("Request to join");
  await act(async () => { button.click(); button.click(); });
  assert.equal(view.requests.length, 1); assert.equal(button.disabled, true); assert.equal(button.getAttribute("aria-busy"), "true");
  assert(view.requests[0].url.endsWith("/admissions/request")); assert.equal(view.requests[0].token, "original-workflow-token");
  await act(async () => { complete(Response.json({ ok: true, result: { status: "pending", idempotent: false } })); });
  assert.equal(view.refreshes(), 1); assert.deepEqual(view.notices, ["Your request has been sent."]);
  assert(!view.dom.window.document.body.textContent?.includes("Joined"));
});

test("lost workflow responses retain the original token and report no false success", async t => {
  const view = await fixture(t);
  view.respond(async () => { throw new TypeError("Controlled lost response"); });
  await view.click(view.button("Request to join"));
  assert.equal(view.refreshes(), 0); assert.equal(view.notices.length, 0);
  assert(view.dom.window.document.querySelector('[role="alert"]')?.textContent?.includes("safely retry"));
  await view.render("new-props-must-not-rebase-the-original-action");
  view.respond(async () => Response.json({ ok: true, result: { status: "pending", idempotent: true } }));
  await view.click(view.button("Request to join"));
  assert.equal(view.requests.length, 2); assert.equal(view.requests[0].token, view.requests[1].token); assert.equal(view.refreshes(), 1);
});

test("account concealment aborts a pending workflow and ignores a late successful response", async t => {
  const view = await fixture(t);
  let complete!: (response: Response) => void;
  view.respond(() => new Promise(resolve => { complete = resolve; }));
  await view.click(view.button("Request to join"));
  await view.render("original-workflow-token", false);
  assert.equal(view.requests[0].signal.aborted, true);
  await act(async () => { complete(Response.json({ ok: true, result: { status: "pending", idempotent: false } })); });
  assert.equal(view.refreshes(), 0); assert.equal(view.notices.length, 0);
});

test("workflow confirmations cancel without mutation and close their portal when access is concealed", async t => {
  const view = await fixture(t, true);
  await view.click(view.button("Decline invitation"));
  assert(view.dom.window.document.querySelector('[role="alertdialog"]'));
  await view.click(view.button("Cancel")); assert.equal(view.requests.length, 0);
  await view.click(view.button("Decline invitation"));
  const dialog = view.dom.window.document.querySelector('[role="alertdialog"]')!;
  const oldConfirm = [...dialog.querySelectorAll("button")].find(button => button.textContent === "Decline invitation")!;
  await view.render("original-workflow-token", false);
  assert.equal(view.dom.window.document.querySelector('[role="alertdialog"]'), null);
  await view.click(oldConfirm); assert.equal(view.requests.length, 0);
});

test("a workflow response cannot announce or refresh after its live session fence changes", async t => {
  const view = await fixture(t);
  let checks = 0;
  view.guard(() => ++checks <= 3);
  await view.click(view.button("Request to join"));
  assert.equal(view.requests.length, 1); assert(checks >= 4); assert.equal(view.refreshes(), 0); assert.equal(view.notices.length, 0);
});
