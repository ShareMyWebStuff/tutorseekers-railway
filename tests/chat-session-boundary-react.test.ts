import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, useState, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation.js";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import type { AdminRoomConfiguration } from "../src/lib/chat-rooms/admin-types.js";
import type { TutorRoomDetail } from "../src/lib/chat-rooms/tutor-types.js";

const originalScope = "a".repeat(43);
const differentScope = "b".repeat(43);
const initialVersion = "7";
const initialRequest = "11111111-1111-4111-8111-111111111111";
const successful = (roomKind?: "manageable" | "suspended") => Response.json({ authorized: true, scope: originalScope, ...(roomKind ? { roomKind } : {}) });
async function flush() {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve();
}

async function fixture(t: TestContext, surface: "admin" | "tutor" = "tutor", roomKind?: "manageable" | "suspended") {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: `http://localhost:3000/${surface === "admin" ? "admin" : "tutor"}/chat-rooms/new` });
  const globals = {
    window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLFormElement: dom.window.HTMLFormElement, Element: dom.window.Element, Document: dom.window.Document,
    Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, MutationObserver: dom.window.MutationObserver,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, getComputedStyle: dom.window.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  // Radix selects its browser layout-effect implementation at module load.
  // Load the actual UI after installing the DOM, including for portal tests.
  const { AdminSessionBoundary } = await import("../src/components/chat-admin/session-boundary.js");
  const { TutorSessionBoundary } = await import("../src/components/chat-tutor/session-boundary.js");
  const { useRoomManagementScope } = await import("../src/components/chat-rooms/session-boundary.js");
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let mounted = true;
  const submissions: unknown[] = [];
  const mutations: { url: string; body: Record<string, unknown> }[] = [];
  let respond: (signal: AbortSignal) => Promise<Response> = async () => successful(roomKind);
  const requests: { signal: AbortSignal; url: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (options.method === "POST" || options.method === "PATCH") {
      mutations.push({ url, body: JSON.parse(options.body as string) });
      return Response.json({ error: { code: "CONFLICT", message: "Controlled stale configuration rejection." } }, { status: 409 });
    }
    const signal = options.signal as AbortSignal;
    requests.push({ signal, url });
    return respond(signal);
  });
  function Form({ version, requestId }: { version: string; requestId: string }) {
    const scope = useRoomManagementScope();
    const [snapshot] = useState({ version, requestId });
    const [value, setValue] = useState("");
    return createElement("form", { onSubmit: (event: import("react").FormEvent) => { event.preventDefault(); submissions.push({ value, ...snapshot, scope }); } },
      createElement("label", null, "Unsaved room name", createElement("input", { name: "name", value, onChange: (event: import("react").ChangeEvent<HTMLInputElement>) => setValue(event.target.value) })),
      createElement("button", { type: "submit" }, "Save probe"));
  }
  const render = async (options: { scope?: string; version?: string; requestId?: string; children?: ReactNode } = {}) => {
    const child = options.children ?? createElement(Form, { version: options.version ?? initialVersion, requestId: options.requestId ?? initialRequest });
    const content = surface === "admin"
      // eslint-disable-next-line react/no-children-prop -- React 19's createElement overload requires this required children prop.
      ? createElement(AdminSessionBoundary, { scope: options.scope ?? originalScope, children: child })
      // eslint-disable-next-line react/no-children-prop -- React 19's createElement overload requires this required children prop.
      : createElement(TutorSessionBoundary, { scope: options.scope ?? originalScope, ...(roomKind ? { roomId: "11111111-1111-4111-8111-111111111111", roomKind } : {}), children: child });
    await act(async () => { root.render(content); await flush(); });
  };
  const unmount = async () => {
    if (mounted) {
      mounted = false;
      await act(async () => { root.unmount(); await flush(); });
    }
  };
  t.after(async () => {
    await unmount();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await render();
  const editor = () => container.querySelector<HTMLInputElement>("input")!;
  const form = () => container.querySelector<HTMLFormElement>("form")!;
  const setValue = async (value: string) => {
    const input = editor();
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await flush();
    });
  };
  return {
    container, dom, requests, submissions, mutations, render, editor, form, setValue, unmount,
    respond: (next: typeof respond) => { respond = next; },
    invalidate: async () => { await act(async () => { publishLocalAuthInvalidation("revalidate"); await flush(); }); },
    suspend: async () => { await act(async () => { publishLocalAuthInvalidation("suspend"); await flush(); }); },
    focus: async () => { await act(async () => { dom.window.dispatchEvent(new dom.window.Event("focus")); await flush(); }); },
    tick: async (milliseconds: number) => { await act(async () => { t.mock.timers.tick(milliseconds); await flush(); }); },
    submit: async () => { await act(async () => { form().requestSubmit(); await flush(); }); },
  };
}

function assertConcealed(view: Awaited<ReturnType<typeof fixture>>) {
  const form = view.form();
  assert(form, "Temporary failures must retain the mounted form.");
  const fence = form.closest<HTMLElement>("[hidden]");
  assert(fence, "Protected content must be hidden.");
  assert(fence.hasAttribute("inert"), "Protected controls must be inert.");
  assert.equal(fence.getAttribute("aria-hidden"), "true");
  assert.match(view.container.textContent!, /couldn't check your access just now/i);
}

for (const surface of ["admin", "tutor"] as const) {
  for (const failure of [429, 500, 502, 503, 504, "network"] as const) {
    test(`${surface} retains the same unsaved form, request and version through ${failure} and same-session recovery`, async t => {
      const view = await fixture(t, surface);
      const original = view.editor();
      await view.setValue("A protected unsaved teaching room");
      view.respond(async () => {
        if (failure === "network") throw new TypeError("Controlled offline request");
        return new Response(null, { status: failure, ...(failure === 429 ? { headers: { "Retry-After": "7" } } : {}) });
      });
      await view.invalidate();
      assertConcealed(view);
      assert.equal(view.editor(), original);
      await view.submit();
      assert.deepEqual(view.submissions, []);
      view.respond(async () => successful());
      await view.tick(failure === 429 ? 7_000 : 5_000);
      assert.equal(view.editor(), original);
      assert.equal(view.editor().value, "A protected unsaved teaching room");
      assert.equal(view.form().closest("[hidden],[inert]"), null);
      await view.render({ version: "99", requestId: "22222222-2222-4222-8222-222222222222" });
      await view.submit();
      assert.deepEqual(view.submissions, [{ value: "A protected unsaved teaching room", version: initialVersion, requestId: initialRequest, scope: originalScope }]);
    });
  }
}

test("authority timeout aborts at ten seconds, preserves the mounted draft and fences a late success", async t => {
  const view = await fixture(t);
  await view.setValue("Kept across timeout");
  const input = view.editor();
  let finish!: (response: Response) => void;
  view.respond(() => new Promise(resolve => { finish = resolve; }));
  await view.invalidate();
  const pending = view.requests.at(-1)!;
  await view.tick(9_999);
  assert.equal(pending.signal.aborted, false);
  await view.tick(1);
  assert.equal(pending.signal.aborted, true);
  assertConcealed(view);
  await act(async () => { finish(successful()); await flush(); });
  assertConcealed(view);
  view.respond(async () => successful());
  await view.tick(5_000);
  assert.equal(view.editor(), input);
  assert.equal(input.value, "Kept across timeout");
  assert.equal(view.form().closest("[hidden],[inert]"), null);
});

const no = () => undefined;
const router: AppRouterInstance = { back: no, forward: no, refresh: no, push: no, replace: no, prefetch: no, bfcacheId: "retained-room-page" };

function configuration(version = initialVersion): AdminRoomConfiguration {
  return {
    id: "11111111-1111-4111-8111-111111111111", ownershipType: "platform", name: "Original room configuration",
    description: null, subject: null, educationLevel: null, visibility: "private", audience: "adults", status: "active",
    postingMode: "all_members", maxMembers: 30, rules: null, version, createdAt: "2026-12-17T12:00:00.000000Z",
    updatedAt: "2026-12-17T12:00:00.000000Z", archivedAt: null, expiresAt: null,
  };
}

function tutorConfiguration(version = initialVersion): TutorRoomDetail {
  return {
    ...configuration(version), ownershipType: "tutor", status: "active", kind: "manageable", availability: "available", activeMembers: 1,
    membershipSummary: { activeMembers: 1, maxMembers: 30, remainingPlaces: 29, moderators: 0 }, availableTransitions: ["locked", "archived"],
  };
}

test("tutor visibility errors describe the native radio group and retain keyboard-focusable choices", async t => {
  const view = await fixture(t, "tutor");
  const { TutorRoomForm } = await import("../src/components/chat-tutor/room-form.js");
  await view.render({ children: createElement(AppRouterContext.Provider, { value: router }, createElement(TutorRoomForm, { requestId: initialRequest })) });
  await view.setValue("Visibility validation example");
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { code: "INVALID_INPUT", message: "Check your room visibility.", fieldErrors: { visibility: "Choose a supported room visibility." } } }, { status: 400 }));
  await view.submit();
  const group = view.container.querySelector<HTMLFieldSetElement>("fieldset#visibility")!;
  assert(group); assert.match(group.querySelector("legend")!.textContent!, /Visibility.*required/);
  assert.equal(group.getAttribute("aria-describedby"), "visibility-hint visibility-error");
  assert.match(view.container.querySelector("#visibility-error")!.textContent!, /Choose a supported room visibility/);
  const choices = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  assert.equal(choices.length, 3); assert.equal(choices.filter(choice => choice.checked).length, 1);
  for (const choice of choices) {
    assert.equal(choice.name, "visibility"); assert.equal(choice.hasAttribute("aria-invalid"), false);
    assert.equal(choice.getAttribute("aria-describedby"), "visibility-error");
    assert(choice.closest("label")?.textContent?.trim()); assert.equal(choice.disabled, false);
    choice.focus(); assert.equal(view.dom.window.document.activeElement, choice);
  }
  await act(async () => { choices[1].click(); await flush(); });
  assert.equal(choices[1].checked, true); assert.equal(choices[0].checked, false);
});

for (const surface of ["admin", "tutor"] as const) {
  test(`${surface} actual edit form keeps its original version after recovery and fresh same-room props`, async t => {
    const view = await fixture(t, surface);
    const { RoomForm } = await import("../src/components/chat-admin/room-form.js");
    const { TutorRoomForm } = await import("../src/components/chat-tutor/room-form.js");
    const content = (version: string) => createElement(AppRouterContext.Provider, { value: router }, surface === "admin"
      ? createElement(RoomForm, { key: configuration().id, room: configuration(version) })
      : createElement(TutorRoomForm, { key: configuration().id, room: tutorConfiguration(version) }));
    await view.render({ children: content(initialVersion) });
    await view.setValue("Unsaved original room version");
    const original = view.editor();
    view.respond(async () => new Response(null, { status: 503 }));
    await view.invalidate();
    assertConcealed(view);
    await view.render({ children: content("99") });
    view.respond(async () => successful());
    await view.tick(5_000);
    assert.equal(view.editor(), original);
    assert.equal(view.editor().value, "Unsaved original room version");
    await view.submit();
    assert.equal(view.mutations.length, 1);
    assert.equal(view.mutations[0].body.expectedVersion, initialVersion);
    assert.match(view.container.textContent!, /Review the latest settings/);
    assert.equal(view.editor().value, "Unsaved original room version");
  });

  test(`${surface} actual creation form preserves the original request UUID and document scope during recovery`, async t => {
    const view = await fixture(t, surface);
    const { RoomForm } = await import("../src/components/chat-admin/room-form.js");
    const { TutorRoomForm } = await import("../src/components/chat-tutor/room-form.js");
    const content = (requestId: string) => createElement(AppRouterContext.Provider, { value: router }, surface === "admin"
      ? createElement(RoomForm, { requestId })
      : createElement(TutorRoomForm, { requestId }));
    await view.render({ children: content(initialRequest) });
    await view.setValue("Unsaved original creation request");
    view.respond(async () => new Response(null, { status: 503 }));
    await view.invalidate();
    await view.render({ children: content("22222222-2222-4222-8222-222222222222") });
    await view.submit();
    assert.equal(view.mutations.length, 0);
    view.respond(async () => successful());
    await view.tick(5_000);
    await view.submit();
    assert.equal(view.mutations.length, 1);
    assert.equal(view.mutations[0].body.requestId, initialRequest);
    assert.equal(view.mutations[0].body.name, "Unsaved original creation request");
  });

  test(`${surface} an open publication portal is concealed during failure and recovery still requires confirmation`, async t => {
    const view = await fixture(t, surface);
    const { RoomForm } = await import("../src/components/chat-admin/room-form.js");
    const { TutorRoomForm } = await import("../src/components/chat-tutor/room-form.js");
    const content = createElement(AppRouterContext.Provider, { value: router }, surface === "admin"
      ? createElement(RoomForm, { requestId: initialRequest })
      : createElement(TutorRoomForm, { requestId: initialRequest }));
    await view.render({ children: content });
    await view.setValue("Protected unpublished room name");
    const originalEditor = view.editor();
    const publish = [...view.form().querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Create and publish")!;
    assert(publish);
    await act(async () => { publish.click(); await flush(); });
    await view.tick(0);
    const dialog = view.dom.window.document.querySelector<HTMLElement>('[role="alertdialog"]');
    assert(dialog, "The regression must open the real body portal before failing authority.");
    assert.equal(view.container.contains(dialog), false);
    assert.match(dialog.textContent!, /Publish this.*room/);
    view.respond(async () => new Response(null, { status: 503 }));
    await view.invalidate();
    await view.tick(0);
    assertConcealed(view);
    assert.equal(view.dom.window.document.querySelector('[role="alertdialog"]'), null);
    const retry = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Retry access check")!;
    assert(retry);
    assert.equal(retry.closest('[aria-hidden="true"],[hidden],[inert]'), null);
    retry.focus();
    assert.equal(view.dom.window.document.activeElement, retry);
    assert.equal(view.mutations.length, 0);
    view.respond(async () => successful());
    await act(async () => { retry.click(); await flush(); });
    await view.tick(0);
    assert.equal(view.editor(), originalEditor);
    assert.equal(view.editor().value, "Protected unpublished room name");
    const recovered = view.dom.window.document.querySelector<HTMLElement>('[role="alertdialog"]');
    assert(recovered);
    assert.equal(view.mutations.length, 0, "Recovery must not publish the retained confirmation automatically.");
    const confirm = [...recovered.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Create and publish")!;
    await act(async () => { confirm.click(); await flush(); });
    assert.equal(view.mutations.length, 1);
    assert.equal(view.mutations[0].body.requestId, initialRequest);
    assert.equal(view.mutations[0].body.status, "active");
  });
}

for (const status of [401, 403, 404]) {
  test(`confirmed HTTP ${status} clears protected state and cancels subsequent checks`, async t => {
    const view = await fixture(t);
    await view.setValue("Must be discarded");
    view.respond(async () => new Response(null, { status }));
    await view.invalidate();
    assert.equal(view.container.querySelector("form"), null);
    assert(view.container.querySelector('[role="alert"]'));
    const count = view.requests.length;
    view.respond(async () => successful());
    await view.tick(120_000);
    await view.focus();
    assert.equal(view.requests.length, count);
    assert.equal(view.container.querySelector("form"), null);
  });
}

test("changed authenticated scope clears the previous account's fields", async t => {
  const view = await fixture(t);
  await view.setValue("Account A private work");
  view.respond(async () => Response.json({ authorized: true, scope: differentScope }));
  await view.invalidate();
  assert.equal(view.container.querySelector("form"), null);
  assert.doesNotMatch(view.container.textContent!, /Account A private work/);
});

test("changed room access or suspension never restores retained editable information", async t => {
  const view = await fixture(t, "tutor", "manageable");
  view.respond(async () => successful("suspended"));
  await view.invalidate();
  assert.equal(view.container.querySelector("form"), null);
});

test("malformed successful responses are unavailable rather than authority", async t => {
  const view = await fixture(t);
  for (const body of [{ scope: originalScope }, { authorized: false, scope: originalScope }, { authorized: true, scope: 3 }, { authorized: true, scope: "short" }, null]) {
    view.respond(async () => Response.json(body));
    await view.invalidate();
    assertConcealed(view);
    view.respond(async () => successful());
    await view.tick(60_000);
  }
});

test("missing expected room kind and unexpected HTTP success remain temporary rather than confirmed denial", async t => {
  const view = await fixture(t, "tutor", "manageable");
  await view.setValue("Not lost to malformed room access");
  const original = view.editor();
  for (const response of [successful(), Response.json({ authorized: true, scope: originalScope, roomKind: "manageable" }, { status: 202 })]) {
    view.respond(async () => response);
    await view.invalidate();
    assertConcealed(view);
    assert.equal(view.editor(), original);
    view.respond(async () => successful("manageable"));
    await view.tick(5_000);
    assert.equal(view.editor().value, "Not lost to malformed room access");
  }
});

test("manual recovery is usable after a temporary failure but cannot bypass Retry-After", async t => {
  const view = await fixture(t, "admin");
  view.respond(async () => new Response(null, { status: 429, headers: { "Retry-After": "1" } }));
  await view.invalidate();
  const button = () => [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === "Retry access check")!;
  assert(button().disabled);
  await view.tick(1_000);
  assert.equal(button().disabled, false);
  view.respond(async () => successful());
  await act(async () => { button().click(); await flush(); });
  assert.equal(view.form().closest("[hidden],[inert]"), null);
});

test("an authority response body that stalls is covered by the request timeout", async t => {
  const view = await fixture(t);
  view.respond(async () => new Response(new ReadableStream({ start() { /* Controlled incomplete JSON body. */ } }), { status: 200 }));
  await view.invalidate();
  await view.tick(10_000);
  assertConcealed(view);
  assert(view.requests.at(-1)!.signal.aborted);
});

test("invalidated requests are aborted and cannot supersede a newer temporary failure", async t => {
  const view = await fixture(t);
  let finish!: (response: Response) => void;
  view.respond(() => new Promise(resolve => { finish = resolve; }));
  await view.invalidate();
  const old = view.requests.at(-1)!;
  view.respond(async () => new Response(null, { status: 503 }));
  await view.invalidate();
  assert(old.signal.aborted);
  assertConcealed(view);
  await act(async () => { finish(successful()); await flush(); });
  assertConcealed(view);
});

test("Retry-After gates manual, focus and periodic checks until its server deadline", async t => {
  const view = await fixture(t);
  view.respond(async () => new Response(null, { status: 429, headers: { "Retry-After": "45" } }));
  await view.invalidate();
  const count = view.requests.length;
  const retry = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Retry access check")!;
  assert(retry.disabled);
  await view.focus();
  await view.tick(44_999);
  assert.equal(view.requests.length, count);
  view.respond(async () => successful());
  await view.tick(1);
  assert.equal(view.requests.length, count + 1);
  assert.equal(view.form().closest("[hidden],[inert]"), null);
});

test("Retry-After HTTP dates longer than one minute are honoured through bounded timer chunks", async t => {
  const view = await fixture(t);
  view.respond(async () => new Response(null, { status: 429, headers: { "Retry-After": new Date(Date.now() + 120_000).toUTCString() } }));
  await view.invalidate();
  const count = view.requests.length;
  await view.tick(60_000);
  await view.focus();
  assert.equal(view.requests.length, count);
  view.respond(async () => successful());
  await view.tick(60_000);
  assert.equal(view.requests.length, count + 1);
});

test("temporary recovery uses increasing bounded delays and success cancels the outstanding retry", async t => {
  const view = await fixture(t, "admin");
  view.respond(async () => new Response(null, { status: 503 }));
  await view.invalidate();
  let count = view.requests.length;
  for (const delay of [5_000, 15_000, 30_000, 60_000, 60_000]) {
    await view.tick(delay - 1);
    assert.equal(view.requests.length, count);
    await view.tick(1);
    assert.equal(view.requests.length, ++count);
  }
  view.respond(async () => successful());
  await view.tick(60_000);
  count = view.requests.length;
  await view.tick(120_000);
  assert.equal(view.requests.length, count);
});

test("focus and periodic signals cannot overlap a pending authority request", async t => {
  const view = await fixture(t);
  let finish!: (response: Response) => void;
  view.respond(() => new Promise(resolve => { finish = resolve; }));
  await view.invalidate();
  const count = view.requests.length;
  await view.focus();
  await view.focus();
  await view.tick(1_000);
  assert.equal(view.requests.length, count);
  await act(async () => { finish(successful()); await flush(); });
});

for (const surface of ["admin", "tutor"] as const) {
  test(`${surface} healthy background authority checks preserve the visible focused editor`, async t => {
    const view = await fixture(t, surface);
    await view.setValue("Still typing while access is checked");
    const editor = view.editor();
    editor.focus();
    editor.setSelectionRange(3, 9);
    let finish!: (response: Response) => void;
    view.respond(() => new Promise(resolve => { finish = resolve; }));
    const count = view.requests.length;
    if (surface === "tutor") await view.tick(30_000);
    else await view.focus();
    assert.equal(view.requests.length, count + 1);
    assert.equal(view.form().closest("[hidden],[inert]"), null);
    assert.equal(view.dom.window.document.activeElement, editor);
    assert.equal(view.editor(), editor);
    await act(async () => { finish(successful()); await flush(); });
    assert.equal(view.dom.window.document.activeElement, editor);
    assert.equal(editor.selectionStart, 3);
    assert.equal(editor.selectionEnd, 9);
    assert.equal(editor.value, "Still typing while access is checked");
  });
}

test("sign-out clears the retained form, aborts its request and fences stale successful responses", async t => {
  const view = await fixture(t);
  let finish!: (response: Response) => void;
  view.respond(() => new Promise(resolve => { finish = resolve; }));
  await view.invalidate();
  const request = view.requests.at(-1)!;
  await view.suspend();
  assert(request.signal.aborted);
  assert.equal(view.container.querySelector("form"), null);
  await act(async () => { finish(successful()); await flush(); });
  assert.equal(view.container.querySelector("form"), null);
});

test("a retained React tree cannot adopt a different session scope through new props", async t => {
  const view = await fixture(t);
  await view.setValue("Old account information");
  await view.render({ scope: differentScope });
  assert.equal(view.container.querySelector("form"), null);
  assert.doesNotMatch(view.container.textContent!, /Old account information/);
});

test("unmount aborts pending checks and removes retry, timeout and periodic timers", async t => {
  const view = await fixture(t);
  view.respond(() => new Promise(() => undefined));
  await view.invalidate();
  const request = view.requests.at(-1)!;
  const count = view.requests.length;
  await view.unmount();
  assert(request.signal.aborted);
  await view.tick(180_000);
  await view.focus();
  assert.equal(view.requests.length, count);
});
