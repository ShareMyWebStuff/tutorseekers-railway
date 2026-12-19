import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { DirectoryHeading, DirectoryResults, DirectorySections, InvalidDirectoryQuery, RoomCard, RoomDetails, SelfDeparturePage, directoryHref } from "../src/components/chat-directory/presentation";
import { DirectorySearchControls } from "../src/components/chat-directory/search-controls";
import { DirectorySearchField } from "../src/components/chat-directory/search-field";
import type { DirectoryRoomDetail, DirectoryRoomSummary } from "../src/lib/chat-rooms/directory-types";

const room: DirectoryRoomSummary = {
  id: "11111111-1111-4111-8111-111111111111", name: "Mathematics & problem solving", description: "A safe <script>plain text</script> description.",
  subject: "Mathematics", educationLevel: "GCSE", ownershipType: "tutor", hostName: "Jane Smith", visibility: "private", status: "active",
  activeMembers: 30, maxMembers: 30, joined: true, availability: "joined",
};
const documentFor = (markup: string) => new JSDOM(markup).window.document;
const cursor = "v1." + "a".repeat(80);

test("room cards identify each View room action and show joined, private and full independently", () => {
  const doc = documentFor(renderToStaticMarkup(RoomCard({ room, query: { tab: "my-rooms", cursor } })));
  const article = doc.querySelector("article")!;
  const heading = doc.querySelector("h3")!;
  assert.equal(article.getAttribute("aria-labelledby"), heading.id);
  assert.equal(heading.textContent, room.name);
  const view = doc.querySelector<HTMLAnchorElement>('a[aria-label^="View "]')!;
  assert.equal(view.getAttribute("aria-label"), `View ${room.name} room`);
  const url = new URL(view.href, "https://example.test");
  assert.equal(url.pathname, `/chat-rooms/${room.id}`);
  assert.equal(url.searchParams.get("tab"), "my-rooms");
  assert.equal(url.searchParams.get("cursor"), cursor);
  const chat = [...doc.querySelectorAll("a")].find(link => link.textContent === "Open chat")!;
  assert.equal(new URL(chat.href, "https://example.test").pathname, `/chat-rooms/${room.id}/chat`);
  assert.equal(new URL(chat.href, "https://example.test").searchParams.get("cursor"), cursor);
  for (const label of ["Joined", "Private", "Full", "30 of 30 members", "Hosted by Jane Smith"]) assert(doc.body.textContent?.includes(label));
  assert.equal(doc.querySelector("script"), null);
  assert.equal(doc.querySelectorAll("button").length, 0);
});

test("directory links provide real selected section navigation and a bounded-page return", () => {
  const doc = documentFor(renderToStaticMarkup(DirectorySections({ tab: "community" })));
  assert.equal(doc.querySelector("nav")?.getAttribute("aria-label"), "Room sections");
  assert.deepEqual([...doc.querySelectorAll("a")].map(link => link.textContent), ["My Rooms", "Community Rooms", "Tutor Rooms", "Invitations", "Rooms with unread messages"]);
  assert.equal(doc.querySelector('[aria-current="page"]')?.textContent, "Community Rooms");
  assert.equal(doc.querySelectorAll('[aria-current="page"]').length, 1);
  const unread = [...doc.querySelectorAll("a")].find(link => link.textContent === "Rooms with unread messages")!;
  assert.equal(unread.getAttribute("href"), "/chat-rooms/unread");
  assert.equal(unread.hasAttribute("aria-current"), false);
  assert.equal(unread.hasAttribute("target"), false, "Unread navigation must remain in the current browsing context.");
  const result = documentFor(renderToStaticMarkup(DirectoryResults({ page: { items: [], nextCursor: null }, query: { tab: "tutors", cursor } })));
  assert(result.body.textContent?.includes("There are no more rooms on this page."));
  const first = [...result.querySelectorAll("a")].find(link => link.textContent === "First page")!;
  assert.equal(first.getAttribute("href"), "/chat-rooms?tab=tutors");
  assert.equal(directoryHref({ tab: "community", q: "a&tab=tutors" }), "/chat-rooms?tab=community&q=a%26tab%3Dtutors");
  assert.throws(() => directoryHref({ tab: "community", cursor: "a&tab=tutors" }));
});

test("directory management shortcuts require their separately supplied current authority", () => {
  const ordinary = documentFor(renderToStaticMarkup(DirectoryHeading({ access: { eligible: true, canManageTutorRooms: false, canManagePlatformRooms: false } })));
  assert.equal(ordinary.querySelectorAll("a").length, 0);
  const tutor = documentFor(renderToStaticMarkup(DirectoryHeading({ access: { eligible: true, canManageTutorRooms: true, canManagePlatformRooms: false } })));
  assert.equal(tutor.querySelector("a")?.getAttribute("href"), "/tutor/chat-rooms");
  const administrator = documentFor(renderToStaticMarkup(DirectoryHeading({ access: { eligible: false, canManageTutorRooms: false, canManagePlatformRooms: true } })));
  assert.equal(administrator.querySelector("a")?.getAttribute("href"), "/admin/chat-rooms");
});

test("room details preserve the directory return and present locked read-only information without chat controls", () => {
  const detail: DirectoryRoomDetail = { ...room, status: "locked", availability: "locked", audience: "adults", postingMode: "all_members", rules: "Be kind.\nDiscuss learning.", expiresAt: null, canManage: false };
  const doc = documentFor(renderToStaticMarkup(RoomDetails({ room: detail, query: { tab: "my-rooms", cursor } })));
  assert.equal(doc.querySelector("h1")?.textContent, room.name);
  assert.equal(doc.querySelector("a")?.getAttribute("href"), `/chat-rooms?tab=my-rooms&cursor=${cursor}`);
  assert(doc.body.textContent?.includes("Read only while this room is locked"));
  assert(doc.body.textContent?.includes(detail.rules!));
  assert.equal(doc.querySelectorAll("textarea,input,button").length, 0);
  assert.equal([...doc.querySelectorAll("a")].some(link => link.textContent === "Manage room"), false);
});

test("search controls submit explicit GET criteria without a stale cursor and expose only section-compatible controls", () => {
  const options = { subjects: ["Mathematics", "Économie"], levels: ["GCSE"], subjectsTruncated: true, levelsTruncated: false };
  const query = { tab: "community" as const, q: "Algebra", subject: "Mathematics", level: "GCSE", availability: "available" as const, visibility: "public" as const, membership: "not_joined" as const, sort: "oldest" as const, cursor };
  const doc = documentFor(renderToStaticMarkup(DirectorySearchControls({ query, options })));
  const form = doc.querySelector("form")!;
  assert.equal(form.getAttribute("method"), "get");
  assert.equal(form.getAttribute("action"), "/chat-rooms");
  assert.equal(form.querySelector('[name="cursor"]'), null);
  assert.equal(form.querySelector<HTMLInputElement>('[name="q"]')?.value, "Algebra");
  assert.equal(form.querySelector('input[type="search"]')?.getAttribute("aria-describedby"), "directory-search-hint");
  assert(doc.querySelector("summary")?.textContent?.startsWith("Filters"));
  assert(doc.querySelector("details")?.hasAttribute("open"));
  assert.equal(form.querySelector('[name="visibility"] option[value="private"]'), null);
  assert.equal(form.querySelectorAll("datalist option").length, 3);
  for (const name of ["subject", "level"]) assert.equal(form.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.maxLength, 1000, "Metadata fields must permit the server's full raw Unicode input bound before NFC normalization.");
  assert(doc.body.textContent?.includes("Suggestions show up to 50 values per field"));
  const remove = doc.querySelector('a[aria-label="Remove Subject: Mathematics"]')!;
  const after = new URL(remove.getAttribute("href")!, "https://example.test").searchParams;
  assert.equal(after.get("subject"), null);
  assert.equal(after.get("q"), "Algebra"); assert.equal(after.get("level"), "GCSE"); assert.equal(after.get("availability"), "available"); assert.equal(after.get("membership"), "not_joined"); assert.equal(after.get("sort"), "oldest"); assert.equal(after.get("cursor"), null);
  for (const clear of [...doc.querySelectorAll("a")].filter(link => link.textContent === "Clear all")) assert.equal(clear.getAttribute("href"), "/chat-rooms?tab=community");
  const mine = documentFor(renderToStaticMarkup(DirectorySearchControls({ query: { tab: "my-rooms" }, options })));
  assert.equal(mine.querySelector('[name="membership"]'), null);
  assert(mine.querySelector('[name="visibility"] option[value="private"]'));
});

test("filtered pagination, details and stale-cursor recovery retain every validated criterion", () => {
  const query = { tab: "tutors" as const, q: "Économie & algebra", subject: "Mathematics", level: "GCSE", visibility: "public" as const, availability: "available" as const, membership: "not_joined" as const, sort: "oldest" as const, cursor };
  const nextCursor = "v1." + "b".repeat(80);
  const results = documentFor(renderToStaticMarkup(DirectoryResults({ page: { items: [{ ...room, joined: false, visibility: "public", status: "active", activeMembers: 1 }], nextCursor }, query })));
  const expected = new URL(directoryHref(query), "https://example.test").searchParams;
  for (const link of results.querySelectorAll("a")) {
    const url = new URL(link.getAttribute("href")!, "https://example.test");
    for (const [key, value] of expected) if (key !== "cursor") assert.equal(url.searchParams.get(key), value);
    if (link.textContent?.includes("First page")) assert.equal(url.searchParams.get("cursor"), null);
    if (link.textContent?.includes("Next page")) assert.equal(url.searchParams.get("cursor"), nextCursor);
  }
  assert(results.body.textContent?.includes("Showing 1 room on this page. More results are available."));
  const stale = documentFor(renderToStaticMarkup(InvalidDirectoryQuery({ tab: "tutors", query })));
  const reset = new URL(stale.querySelector("a")!.getAttribute("href")!, "https://example.test");
  for (const [key, value] of expected) assert.equal(reset.searchParams.get(key), key === "cursor" ? null : value);
  const detail: DirectoryRoomDetail = { ...room, audience: "adults", postingMode: "all_members", rules: null, expiresAt: null, canManage: false };
  const page = documentFor(renderToStaticMarkup(RoomDetails({ room: detail, query })));
  assert.equal(page.querySelector("a")?.getAttribute("href"), directoryHref(query));
});

test("search no-results differs from an empty section and section navigation clears incompatible filters", () => {
  const doc = documentFor(renderToStaticMarkup(DirectoryResults({ page: { items: [], nextCursor: null }, query: { tab: "community", q: "Missing keyword" } })));
  assert.equal(doc.querySelector("h3")?.textContent, "No rooms match your search");
  assert.equal(doc.querySelector("a")?.textContent, "Clear search and filters");
  assert.equal(doc.querySelector("a")?.getAttribute("href"), "/chat-rooms?tab=community");
  const sections = documentFor(renderToStaticMarkup(DirectorySections({ tab: "my-rooms", query: { tab: "my-rooms", q: "Science", visibility: "private", subject: "Physics", sort: "oldest", cursor } })));
  const href = [...sections.querySelectorAll("a")].find(link => link.textContent === "Community Rooms")!.getAttribute("href")!;
  const next = new URL(href, "https://example.test").searchParams;
  assert.equal(next.get("tab"), "community"); assert.equal(next.get("visibility"), null); assert.equal(next.get("cursor"), null);
  assert.equal(next.get("q"), "Science"); assert.equal(next.get("subject"), "Physics"); assert.equal(next.get("sort"), "oldest");
});

test("the actual search input accepts 100 canonical Unicode characters and rejects 101", async t => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/chat-rooms" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  t.after(async () => {
    await act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await act(async () => { root.render(createElement(DirectorySearchField, { value: "" })); });
  const input = dom.window.document.querySelector("input")!;
  for (const value of ["😀".repeat(100), "e\u0301".repeat(100), "\u1100\u1161\u11a8".repeat(100), "  " + "a".repeat(100) + "  ", "a  b"]) {
    assert(value.length <= input.maxLength, "The native UTF-16 guard must allow valid normalized Unicode searches.");
    await act(async () => { input.value = value; input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
    assert.equal(input.validity.customError, false, `A valid canonical search was blocked (${value.length} UTF-16 units).`);
    assert.equal(input.getAttribute("aria-invalid"), null);
  }
  await act(async () => { input.value = "a".repeat(101); input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  assert.equal(input.validity.customError, true);
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert(dom.window.document.getElementById("directory-search-hint")?.textContent?.includes("Use 100 characters or fewer."));
  await act(async () => { input.value = ""; input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  assert.equal(input.validity.customError, false);
  assert(dom.window.document.getElementById("directory-search-hint")?.textContent?.includes("0/100 characters"));
});


test("minimal departure renders no protected room metadata and owner details omit leaving", () => {
  const minimal = documentFor(renderToStaticMarkup(SelfDeparturePage({ roomId: room.id, action: { leaveToken: "opaque-action", moderator: true }, query: { tab: "my-rooms" } })));
  assert.equal(minimal.querySelector("h1")?.textContent, "Leave a room");
  assert(minimal.body.textContent?.includes("Leave room"));
  for (const hidden of [room.name, room.description!, room.subject!, room.hostName, "30 of 30", "Private"]) assert(!minimal.body.textContent?.includes(hidden));
  const detail: DirectoryRoomDetail = { ...room, audience: "adults", postingMode: "all_members", rules: null, expiresAt: null, canManage: true };
  const owner = documentFor(renderToStaticMarkup(RoomDetails({ room: detail, query: {}, actions: { joinToken: null, leaveToken: "must-not-render-for-owner", moderator: false, requiresInvitation: true, owner: true } })));
  assert.equal([...owner.querySelectorAll("button")].some(node => node.textContent === "Leave room"), false);
  assert([...owner.querySelectorAll("a")].some(node => node.textContent === "Manage room"));
  const ownerActions = { joinToken: null, leaveToken: null, moderator: false, requiresInvitation: true, owner: true };
  const ownerCard = documentFor(renderToStaticMarkup(RoomCard({ room, query: { tab: "my-rooms" }, actions: ownerActions })));
  const manage = [...ownerCard.querySelectorAll("a")].find(node => node.textContent === "Manage room");
  assert.equal(manage?.getAttribute("href"), `/tutor/chat-rooms/${room.id}`);
  const ordinaryCard = documentFor(renderToStaticMarkup(RoomCard({ room, query: { tab: "my-rooms" }, actions: { ...ownerActions, owner: false } })));
  assert.equal([...ordinaryCard.querySelectorAll("a")].some(node => node.textContent === "Manage room"), false);
});

