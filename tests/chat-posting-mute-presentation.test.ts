import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { ManagedMemberDetail, ManagedMemberPage, ManagedMemberSummary } from "../shared/chat-room-member-management";
import type { ManagedPostingMuteCapability, ManagedPostingMuteReview, PostingMuteStatus } from "../shared/chat-room-posting-mutes";
import type { ChatRoom, RoomPolicyContext } from "../src/lib/chat-rooms/types";
import { canSendRoomMessage } from "../src/lib/chat-rooms/permissions";
import { createMemberManagementController } from "../src/lib/chat-rooms/client/member-management-controller";
import { postingMuteDate, postingMuteLabel } from "../src/lib/chat-rooms/client/posting-mutes";
import { ManagedMemberDetails, ManagedMemberList } from "../src/components/chat-member-management/presentation";
import { PostingModerationControls } from "../src/components/chat-member-management/posting-actions";

const roomId = "11111111-1111-4111-8111-111111111111", memberRef = `v1.${"a".repeat(100)}`, now = "2026-12-20T12:00:00.000Z";
const noMute: PostingMuteStatus = { muted: false, expiresAt: null, serverNow: now };
const temporary: PostingMuteStatus = { muted: true, expiresAt: "2026-12-20T12:15:00.000Z", serverNow: now };
const indefinite: PostingMuteStatus = { muted: true, expiresAt: null, serverNow: now };
const member = (status: ManagedMemberSummary["membershipStatus"], postingMute: PostingMuteStatus | undefined = noMute): ManagedMemberSummary => ({ memberRef,
  displayName: "Fictional member", roomRole: "member", membershipStatus: status, joinedAt: now, ...(postingMute ? { postingMute } : {}) });
const detailFor = (value: ManagedMemberSummary): ManagedMemberDetail => ({ ...value, leftAt: value.membershipStatus === "left" ? now : null,
  effectiveRestrictionStatus: value.membershipStatus === "banned" || value.membershipStatus === "removed" || value.membershipStatus === "restricted" ? value.membershipStatus : null,
  higherAuthorityRestriction: false, restrictions: [] });
const pageFor = (value: ManagedMemberSummary, status: ManagedMemberPage["room"]["status"] = "active"): ManagedMemberPage => ({
  room: { id: roomId, name: "Fictional room", status, maxMembers: 100, authority: "room_owner", ...(value.postingMute ? { postingMutesEnabled: true } : {}) },
  summary: { total: 1, active: Number(value.membershipStatus === "active"), left: Number(value.membershipStatus === "left"), banned: Number(value.membershipStatus === "banned"), removed: Number(value.membershipStatus === "removed"), restricted: Number(value.membershipStatus === "restricted") },
  items: [value], nextCursor: null });
const flush = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };
function documentFor(t: TestContext, markup: string) { const dom = new JSDOM(markup); t.after(() => dom.window.close()); return dom.window.document; }
function field(document: Document, label: string) { return [...document.querySelectorAll("dt")].find(element => element.textContent === label)?.nextElementSibling?.textContent; }
function presentations(t: TestContext, value: ManagedMemberSummary, expected: string) {
  const list = documentFor(t, renderToStaticMarkup(createElement(ManagedMemberList, { items: [value], select: () => undefined })));
  assert([...list.querySelectorAll("thead th")].some(element => element.textContent === "Posting mute"));
  assert.equal(list.querySelector("tbody td:nth-of-type(3)")?.textContent, expected);
  assert.equal(field(list, "Posting mute"), expected, "Mobile definition list must use the same mute-specific heading/value.");
  const details = documentFor(t, renderToStaticMarkup(createElement(ManagedMemberDetails, { detail: detailFor(value) })));
  assert.equal(field(details, "Posting mute"), expected);
  for (const document of [list, details]) {
    assert(!/\bAllowed\b|Posting allowed/i.test(document.body.textContent ?? ""));
    assert(![...document.querySelectorAll("thead th, dt")].some(element => element.textContent === "Posting"));
  }
}

for (const status of ["active", "banned", "removed", "restricted", "left"] as const) test(`${status} member without a mute has accurate desktop, mobile and detail labels`, t => {
  assert.equal(postingMuteLabel(noMute), "No active mute"); presentations(t, member(status), "No active mute");
});

for (const [name, status, expected] of [["temporary", temporary, `Muted until ${postingMuteDate(temporary.expiresAt!)}`], ["indefinite", indefinite, "Muted indefinitely"]] as const)
  test(`${name} authoritative mute keeps the established date/time formatting in every presentation`, t => { assert.equal(postingMuteLabel(status), expected); presentations(t, member("active", status), expected); });

test("disabled posting mutes do not introduce columns, mobile fields or detail controls", t => {
  const disabled: ManagedMemberSummary = { memberRef, displayName: "Fictional member", roomRole: "member", membershipStatus: "banned", joinedAt: now };
  const list = documentFor(t, renderToStaticMarkup(createElement(ManagedMemberList, { items: [disabled], select: () => undefined })));
  const details = documentFor(t, renderToStaticMarkup(createElement(ManagedMemberDetails, { detail: detailFor(disabled) })));
  assert(![...list.querySelectorAll("th, dt"), ...details.querySelectorAll("dt")].some(element => element.textContent === "Posting mute"));
  assert(!list.body.textContent?.includes("No active mute")); assert(!details.body.textContent?.includes("No active mute"));
});

function policy(roomChanges: Partial<ChatRoom>): RoomPolicyContext {
  return { actor: { userId: "viewer", identityId: "viewer", role: "student", ageCategory: "adult", messagingStatus: "enabled", tutorVerificationStatus: "unverified", activeBan: false },
    owner: { userId: "owner", identityId: "owner", role: "tutor", ageCategory: "adult", messagingStatus: "enabled", tutorVerificationStatus: "verified", activeBan: false },
    room: { id: roomId, ownershipType: "tutor", ownerIdentityId: "owner", createdByIdentityId: "owner", name: "Fictional room", description: null, rules: null, subject: null, educationLevel: null,
      visibility: "public", audience: "adults", status: "active", postingMode: "all_members", maxMembers: 100, nextMessageSequence: "1", version: "0", createdAt: now, updatedAt: now, archivedAt: null, expiresAt: null, ...roomChanges },
    membership: { roomId, identityId: "viewer", membershipRole: "member", membershipStatus: "active", membershipGeneration: "0", version: "0", restrictionRevision: "0", joinedAt: now, leftAt: null,
      historyStartSequence: "1", lastReadSequence: "0", lastReadAt: null, createdAt: now, updatedAt: now }, now: Date.parse(now), blockConflict: false, expectedGeneration: "0", postingMute: noMute };
}
for (const [name, changes] of [["locked", { status: "locked" }], ["moderator-only posting", { postingMode: "moderators_only" }]] as const)
  test(`${name} room can deny posting while its member correctly has no active mute`, t => { assert.equal(canSendRoomMessage(policy(changes)).allowed, false); presentations(t, member("active"), "No active mute"); });

test("a successful authoritative refresh replaces an expired temporary mute without a local timer", async t => {
  let current = member("active", temporary), reads = 0;
  const controller = createMemberManagementController({ api: { list: async () => { reads++; return pageFor(current); }, detail: async () => detailFor(current) }, query: { roomId } });
  t.after(() => controller.stop()); controller.start(); controller.resume(); await flush();
  presentations(t, controller.getSnapshot().page!.items[0], `Muted until ${postingMuteDate(temporary.expiresAt!)}`);
  current = member("active", { ...noMute, serverNow: "2026-12-20T12:15:01.000Z" }); controller.refresh(); await flush();
  assert.equal(reads, 2); presentations(t, controller.getSnapshot().page!.items[0], "No active mute");
});

const capability: ManagedPostingMuteCapability = { action: "revoke", token: `v1.${"b".repeat(100)}`, authority: "room_owner", expiresAt: null };
function reviewFor(detail: ManagedMemberDetail, status: PostingMuteStatus): ManagedPostingMuteReview { return { detail, postingMute: status, layers: status.muted ? [{ authority: "room_owner", imposedAt: now, expiresAt: status.expiresAt }] : [], higherAuthorityMute: false,
  actions: status.muted ? [capability] : [], reasonCodes: ["harassment"], durations: [] }; }
test("posting moderation panel identifies mute status rather than effective posting permission", t => {
  const detail = detailFor(member("banned")), controller = createMemberManagementController({ api: { list: async () => pageFor(detail), detail: async () => detail }, query: { roomId } });
  const state = { ...controller.getSnapshot(), access: "ready" as const, page: pageFor(detail), detail, selectedRef: memberRef, postingReview: reviewFor(detail, noMute) };
  const document = documentFor(t, renderToStaticMarkup(createElement(PostingModerationControls, { state, controller, canAct: () => true, saved: () => undefined })));
  assert(document.querySelector('[aria-label="Authorised posting mutes"]')); assert.match(document.body.textContent ?? "", /Posting mute: No active mute/); assert(!/\bAllowed\b/.test(document.body.textContent ?? ""));
});
test("unmute confirmation names only the selected mute and preserves other restriction warnings", t => {
  const detail = detailFor(member("banned", indefinite)), controller = createMemberManagementController({ api: { list: async () => pageFor(detail), detail: async () => detail }, query: { roomId } });
  const state = { ...controller.getSnapshot(), access: "ready" as const, page: pageFor(detail), detail, selectedRef: memberRef, postingReview: reviewFor(detail, indefinite),
    postingConfirmation: { capability, duration: "15_minutes" as const, reasonCode: "harassment" as const, notes: "", confirmed: true, clientActionId: "operation" } };
  const document = documentFor(t, renderToStaticMarkup(createElement(PostingModerationControls, { state, controller, canAct: () => true, saved: () => undefined })));
  assert.match(document.body.textContent ?? "", /Only the selected posting mute will be removed/); assert.match(document.body.textContent ?? "", /Membership restrictions, other posting mutes and room permissions/);
});
test("successful mute removal confirms only that mute while banned membership remains", async t => {
  let current = detailFor(member("banned", indefinite));
  const controller = createMemberManagementController({ query: { roomId }, api: { list: async () => pageFor(current, "locked"), detail: async () => current,
    postingReview: async () => reviewFor(current, current.postingMute!), postingAct: async () => { current = detailFor(member("banned")); return { detail: current, review: reviewFor(current, noMute), idempotent: false, outcome: "revoked" }; } } });
  t.after(() => controller.stop()); controller.start(); controller.resume(); await flush(); await controller.detail(memberRef);
  controller.beginPostingAction(capability); controller.updatePostingAction({ reasonCode: "harassment", confirmed: true }); assert.equal(await controller.confirmPostingAction(), true);
  assert.match(controller.getSnapshot().notice, /Posting mute (?:cleared|removed)\./); assert(!/can (?:now )?post|permission (?:restored|granted)|\bAllowed\b/i.test(controller.getSnapshot().notice));
  assert.equal(controller.getSnapshot().detail?.membershipStatus, "banned"); presentations(t, current, "No active mute");
});
