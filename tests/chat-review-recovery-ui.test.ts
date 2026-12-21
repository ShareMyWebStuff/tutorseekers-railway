import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";

const room: RoomChatRoom = { id: "11111111-1111-4111-8111-111111111111", name: "Protected recovery study", description: null, subject: "Maths", educationLevel: "GCSE", rules: null, visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: false, canManage: false };
const item = { id: "22222222-2222-4222-8222-222222222222", body: "Permitted history stays readable", displayName: "Member", createdAt: "2026-12-17T10:00:00Z", isOwnMessage: false };
const page: RoomMessagePage = { room, items: [item], direction: "initial", visibilityKey: "safe-visibility", olderCursor: null, newerCursor: "opaque-after", rangeBeforeCursor: "opaque-before", rangeAfterCursor: "opaque-after", hasMoreNewer: false };
const userId = "recovery-user", sessionId = "recovery-session";
const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
const flush = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 10)); };
let authFetch: () => Promise<Response>;

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/recovery/chat" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  const authData = { user: { id: userId, name: "Recovery member", email: "recovery@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "public-test-session", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(), updatedAt: new Date() } };
  authFetch = async () => Response.json(authData);
  const sends: { body: string; clientMessageId: string }[] = [];
  let send: () => Promise<Response> = async () => Response.json({ ok: true, result: { message: { ...item, id: crypto.randomUUID(), isOwnMessage: true }, idempotent: false } });
  let reconcile: (ids: readonly string[]) => Promise<Response> = async ids => Response.json({ ok: true, result: { page, allowedIds: ids, reset: false } });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input);
    if (url.includes("get-session")) return authFetch();
    if (url.endsWith("/unread")) return Response.json({ ok: true, unread: { roomId: room.id, count: "0", firstUnreadMessageId: null, firstUnreadCursor: null, readToken: null } });
    if (url.endsWith("/reconcile")) return reconcile((JSON.parse(String(options?.body)) as { ids: string[] }).ids);
    if (options?.method === "POST") { sends.push(JSON.parse(String(options.body))); return send(); }
    throw new Error(`Unexpected protected request: ${url}`);
  });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session;
  atom.set({ ...atom.get(), data: authData, error: null, isPending: false, isRefetching: false });
  const { RoomChatWorkspace } = await import("../src/components/chat-messages/workspace");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  t.after(async () => { await act(async () => { root.unmount(); await flush(); }); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  await act(async () => { root.render(createElement(StrictMode, null, createElement(RoomChatWorkspace, { roomId: room.id, shell: { context: "original-recovery-context", departure: null }, scope, query: { tab: "my-rooms" } }))); await flush(); });
  for (let turn = 0; turn < 100 && !dom.window.document.querySelector("textarea"); turn++) await act(flush);
  const editor = () => dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  assert(editor(), `Workspace not ready: ${dom.window.document.body.textContent}`);
  const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(element => element.textContent === label)!;
  const type = async (value: string) => act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), value); editor().dispatchEvent(new dom.window.Event("input", { bubbles: true })); await flush(); });
  const click = async (label: string) => act(async () => { button(label).click(); await flush(); });
  return { dom, sends, editor, button, type, click, send(value: typeof send) { send = value; }, reconcile(value: typeof reconcile) { reconcile = value; }, async switchAccount() { await act(async () => { atom.set({ ...atom.get(), data: { ...authData, user: { ...authData.user, id: "another-account" } } }); await flush(); }); } };
}

type View = Awaited<ReturnType<typeof fixture>>;
const typedError = (status: number, code: string) => Response.json({ ok: false, error: { code, message: "Controlled typed application rejection." } }, { status, ...(status === 429 ? { headers: { "Retry-After": "1" } } : {}) });
const rejectedGroup = (view: View) => view.dom.window.document.querySelector('[role="group"][aria-label="Rejected messages"]');
async function rejectedAfterEdit(view: View, status = 400, code = "INVALID_INPUT", first = "First message", second = "Second message") {
  let release!: (response: Response) => void;
  view.send(() => new Promise(resolve => { release = resolve; }));
  await view.type(first); await view.click("Send message"); await view.type(second);
  await act(async () => { release(typedError(status, code)); await flush(); });
}

test("actual workspace retains a delayed rejected submission beside the newer editable draft", async t => {
  const view = await fixture(t);
  let release!: (response: Response) => void;
  view.send(() => new Promise(resolve => { release = resolve; }));
  await view.type("First message"); await view.click("Send message");
  await view.type("Second message");
  await act(async () => { release(Response.json({ ok: false, error: { code: "RATE_LIMITED", message: "Please wait before sending again." } }, { status: 429, headers: { "Retry-After": "1" } })); await flush(); });
  assert.equal(view.editor().value, "Second message");
  const rejected = view.dom.window.document.querySelector('[role="group"][aria-label="Rejected messages"]');
  assert(rejected, "The original rejected text needs an accessible recovery interface.");
  assert.match(rejected.textContent!, /First message/);
  assert.equal(view.dom.window.document.querySelector('[aria-label="Unconfirmed messages"]'), null);
  assert.equal(view.sends.length, 1);
});

for (const [status, code] of [[429, "SPAM_DUPLICATE"], [429, "SPAM_BURST"], [400, "CONTENT_LINKS"], [400, "CONTENT_CONTACT"], [400, "CONTENT_PHRASE"], [400, "INVALID_INPUT"], [413, "PAYLOAD_TOO_LARGE"], [409, "IDEMPOTENCY_CONFLICT"]] as const) {
  test(`actual workspace retains a delayed typed ${code} rejection without overwriting the newer draft`, async t => {
    const view = await fixture(t); await rejectedAfterEdit(view, status, code);
    assert.equal(view.editor().value, "Second message");
    assert.match(rejectedGroup(view)!.textContent!, /First message/);
    assert.equal(view.dom.window.document.querySelector('[aria-label="Unconfirmed messages"]'), null);
    assert.equal(view.sends.length, 1);
  });
}

test("restore refuses to overwrite a newer draft and restores only after the user clears the editor", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view);
  await view.click("Restore text");
  assert.equal(view.editor().value, "Second message"); assert.match(rejectedGroup(view)!.textContent!, /First message/);
  assert.match(view.dom.window.document.body.textContent!, /copy|clear/i);
  await view.type(""); await view.click("Restore text");
  assert.equal(view.editor().value, "First message"); assert.equal(rejectedGroup(view), null);
  assert.equal(view.sends.length, 1);
});

test("copy and explicit dismissal are accessible local actions that keep the editable draft", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view);
  const copied: string[] = [];
  Object.defineProperty(view.dom.window.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  const group = rejectedGroup(view)!;
  assert.equal(group.getAttribute("aria-describedby"), "room-rejected-help");
  for (const label of ["Restore text", "Copy text", "Dismiss rejected text"]) {
    const button = view.button(label); assert.equal(button.type, "button"); button.focus(); assert.equal(view.dom.window.document.activeElement, button);
  }
  await view.click("Copy text");
  assert.deepEqual(copied, ["First message"]); assert.equal(view.editor().value, "Second message");
  assert.match(view.dom.window.document.body.textContent!, /text copied/i); assert(rejectedGroup(view));
  await view.click("Dismiss rejected text");
  assert.equal(rejectedGroup(view), null); assert.equal(view.editor().value, "Second message");
  assert.equal(view.sends.length, 1); assert.match(view.dom.window.document.body.textContent!, /does not delete|saved message/i);
});

test("clipboard failure offers manual selection without losing either retained text", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view);
  Object.defineProperty(view.dom.window.navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("Clipboard permission refused"); } } });
  await view.click("Copy text");
  assert.match(view.dom.window.document.body.textContent!, /Select the rejected text and copy it manually/);
  assert.equal(view.editor().value, "Second message"); assert.match(rejectedGroup(view)!.textContent!, /First message/);
  assert.equal(view.sends.length, 1);
});

test("posting withdrawal preserves readable history, rejected text and a selectable current draft", async t => {
  const view = await fixture(t);
  view.reconcile(async ids => Response.json({ ok: true, result: { page: { ...page, room: { ...room, canSend: false, readOnlyMessage: "Only the room tutor can post messages." } }, allowedIds: ids, reset: false } }));
  await rejectedAfterEdit(view, 403, "POSTING_FORBIDDEN");
  assert.match(view.dom.window.document.querySelector('[aria-label="Room message history"]')!.textContent!, /Permitted history stays readable/);
  assert.match(rejectedGroup(view)!.textContent!, /First message/);
  assert.equal(view.editor().value, "Second message"); assert.equal(view.editor().readOnly, true);
  assert.equal(view.dom.window.document.querySelector('label[for="room-readonly-draft"]')!.textContent, "Unsent draft");
  assert.equal(view.button("Send message"), undefined);
  await view.click("Restore text"); assert.equal(view.editor().value, "Second message"); assert.equal(view.sends.length, 1);
});

test("five rejected texts explain the recovery limit and block a new submission before any text is lost", async t => {
  const view = await fixture(t);
  for (let index = 0; index < 5; index++) await rejectedAfterEdit(view, 400, "INVALID_INPUT", `Rejected text ${index}`, `Newer draft ${index}`);
  const group = rejectedGroup(view)!;
  for (let index = 0; index < 5; index++) assert.match(group.textContent!, new RegExp(`Rejected text ${index}`));
  assert.match(group.textContent!, /5 rejected messages[\s\S]*Restore or dismiss/);
  assert.equal(view.dom.window.document.querySelector('[aria-label="Unconfirmed messages"]'), null);
  assert.equal(view.button("Send message").disabled, true);
  await act(async () => { view.editor().dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); await flush(); });
  assert.equal(view.sends.length, 5); assert.equal(view.editor().value, "Newer draft 4");
  await view.click("Dismiss rejected text");
  assert.equal(view.button("Send message").disabled, false); assert.equal(view.sends.length, 5);
});

test("temporary authority failure keeps recovery text inert until verification, then account switching clears every copy", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view);
  view.reconcile(async () => typedError(503, "UNAVAILABLE"));
  await view.click("Refresh messages");
  assert(rejectedGroup(view)!.closest("[hidden][inert]"));
  assert.equal(view.editor().value, "Second message"); assert.match(rejectedGroup(view)!.textContent!, /First message/);
  view.reconcile(async ids => Response.json({ ok: true, result: { page, allowedIds: ids, reset: false } }));
  await view.click("Check access again"); await act(flush);
  assert.equal(rejectedGroup(view)!.closest("[hidden]"), null);
  await view.switchAccount();
  assert.equal(rejectedGroup(view), null); assert.equal(view.editor(), null);
  for (const value of ["First message", "Second message", item.body, room.name]) assert(!view.dom.serialize().includes(value));
});

test("cooldown expiry never submits recovered or newer text automatically", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view, 429, "RATE_LIMITED");
  assert.equal(view.button("Send message").disabled, true);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_050)); await flush(); });
  assert.equal(view.button("Send message").disabled, false); assert.equal(view.sends.length, 1);
  assert.equal(view.editor().value, "Second message"); assert.match(rejectedGroup(view)!.textContent!, /First message/);
});

test("unknown submissions keep their exact UUID and body apart from rejected recovery text", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view);
  view.send(async () => { throw new TypeError("Unknown persistence after transport loss"); });
  await view.type("Unknown saved outcome"); await view.click("Send message");
  const original = view.sends.at(-1)!;
  await view.type("Newer unknown draft"); await view.click("Retry message");
  assert.deepEqual(view.sends.at(-1), original);
  assert.equal(view.editor().value, "Newer unknown draft");
  assert.match(rejectedGroup(view)!.textContent!, /First message/);
  assert.match(view.dom.window.document.querySelector('[aria-label="Unconfirmed messages"]')!.textContent!, /Unknown saved outcome/);
});

test("dismissal during another submission affects only the selected rejected text", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view);
  let release!: (response: Response) => void;
  view.send(() => new Promise(resolve => { release = resolve; }));
  await view.type("Third message"); await view.click("Send message"); await view.type("Fourth message");
  await view.click("Dismiss rejected text");
  assert.equal(rejectedGroup(view), null); assert.equal(view.editor().value, "Fourth message");
  await act(async () => { release(typedError(400, "INVALID_INPUT")); await flush(); });
  assert.equal(view.editor().value, "Fourth message"); assert.match(rejectedGroup(view)!.textContent!, /Third message/);
  assert(!rejectedGroup(view)!.textContent!.includes("First message")); assert.equal(view.sends.length, 2);
});

test("a delayed clipboard result cannot restore protected text or status after account loss", async t => {
  const view = await fixture(t); await rejectedAfterEdit(view);
  let finish!: () => void;
  Object.defineProperty(view.dom.window.navigator, "clipboard", { configurable: true, value: { writeText: () => new Promise<void>(resolve => { finish = resolve; }) } });
  await view.click("Copy text"); await view.switchAccount();
  await act(async () => { finish(); await flush(); });
  assert.equal(view.dom.window.document.querySelector("h1")?.textContent, "Room chat unavailable");
  for (const value of ["First message", "Second message", "text copied", item.body, room.name]) assert(!view.dom.serialize().includes(value));
  assert.equal(rejectedGroup(view), null); assert.equal(view.editor(), null); assert.equal(view.sends.length, 1);
});
