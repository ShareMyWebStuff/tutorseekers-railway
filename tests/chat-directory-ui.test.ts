import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { DirectoryHeading, DirectoryResults, DirectorySections, RoomCard, RoomDetails, directoryHref } from "../src/components/chat-directory/presentation";
import type { DirectoryRoomDetail, DirectoryRoomSummary } from "../src/lib/chat-rooms/directory-types";

const room: DirectoryRoomSummary = {
  id: "11111111-1111-4111-8111-111111111111", name: "Mathematics & problem solving", description: "A safe <script>plain text</script> description.",
  subject: "Mathematics", educationLevel: "GCSE", ownershipType: "tutor", hostName: "Jane Smith", visibility: "private", status: "active",
  activeMembers: 30, maxMembers: 30, joined: true, availability: "joined",
};
const documentFor = (markup: string) => new JSDOM(markup).window.document;

test("room cards identify each View room action and show joined, private and full independently", () => {
  const doc = documentFor(renderToStaticMarkup(RoomCard({ room, query: { tab: "my-rooms", cursor: "opaque-page" } })));
  const article = doc.querySelector("article")!;
  const heading = doc.querySelector("h3")!;
  assert.equal(article.getAttribute("aria-labelledby"), heading.id);
  assert.equal(heading.textContent, room.name);
  const view = doc.querySelector("a")!;
  assert.equal(view.getAttribute("aria-label"), `View ${room.name} room`);
  const url = new URL(view.href, "https://example.test");
  assert.equal(url.pathname, `/chat-rooms/${room.id}`);
  assert.equal(url.searchParams.get("tab"), "my-rooms");
  assert.equal(url.searchParams.get("cursor"), "opaque-page");
  for (const label of ["Joined", "Private", "Full", "30 of 30 members", "Hosted by Jane Smith"]) assert(doc.body.textContent?.includes(label));
  assert.equal(doc.querySelector("script"), null);
  assert.equal(doc.querySelectorAll("button").length, 0);
});

test("directory links provide real selected section navigation and a bounded-page return", () => {
  const doc = documentFor(renderToStaticMarkup(DirectorySections({ tab: "community" })));
  assert.equal(doc.querySelector("nav")?.getAttribute("aria-label"), "Room sections");
  assert.deepEqual([...doc.querySelectorAll("a")].map(link => link.textContent), ["My Rooms", "Community Rooms", "Tutor Rooms"]);
  assert.equal(doc.querySelector('[aria-current="page"]')?.textContent, "Community Rooms");
  const result = documentFor(renderToStaticMarkup(DirectoryResults({ page: { items: [], nextCursor: null }, query: { tab: "tutors", cursor: "original" } })));
  assert(result.body.textContent?.includes("There are no more rooms on this page."));
  const first = [...result.querySelectorAll("a")].find(link => link.textContent === "First page")!;
  assert.equal(first.getAttribute("href"), "/chat-rooms?tab=tutors");
  assert.equal(directoryHref({ tab: "community", cursor: "a&tab=tutors" }), "/chat-rooms?tab=community&cursor=a%26tab%3Dtutors");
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
  const doc = documentFor(renderToStaticMarkup(RoomDetails({ room: detail, query: { tab: "my-rooms", cursor: "original-page" } })));
  assert.equal(doc.querySelector("h1")?.textContent, room.name);
  assert.equal(doc.querySelector("a")?.getAttribute("href"), "/chat-rooms?tab=my-rooms&cursor=original-page");
  assert(doc.body.textContent?.includes("Read only while this room is locked"));
  assert(doc.body.textContent?.includes(detail.rules!));
  assert.equal(doc.querySelectorAll("textarea,input,button").length, 0);
  assert.equal([...doc.querySelectorAll("a")].some(link => link.textContent === "Manage room"), false);
});

