import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { ManagerWorkflowSections, MemberWorkflowSections, RoomRequestControls, workflowHref } from "../src/components/chat-directory/workflow-presentation";
import { DirectorySections } from "../src/components/chat-directory/presentation";
import type { RoomInvitationSummary, RoomRequestSummary } from "../src/lib/chat-rooms/invitation-types";

const roomId = "11111111-1111-4111-8111-111111111111";
const router: AppRouterInstance = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, bfcacheId: "workflow-ssr" };
const documentFor = (element: ReactElement) => new JSDOM(renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router }, element))).window.document;
const when = "2026-12-17T12:00:00.000Z";
const room = { id: roomId, name: "Private mathematics study", hostName: "Jane Smith", description: "A private invitation description", subject: "Mathematics", educationLevel: "GCSE", visibility: "private" as const };
const request: RoomRequestSummary = { id: "request-id", roomId, status: "pending", requestedAt: when, decidedAt: null, room, applicantName: "Alex Student", accountType: "student", cancelToken: "cancel-token", approveToken: "approve-token", declineToken: "decline-token" };
const invitation: RoomInvitationSummary = { id: "invitation-id", roomId, status: "pending", createdAt: when, expiresAt: "2026-12-24T12:00:00.000Z", room, recipientName: "Alex Student", accountType: "student", acceptToken: "accept-token", declineToken: "decline-token", revokeToken: "revoke-token" };

test("approval controls distinguish new requests, pending consent and declined cooldown", () => {
  const fresh = documentFor(RoomRequestControls({ roomId, actions: { requestToken: "request-token", pendingRequest: null, cooldownUntil: null } }));
  assert.equal(fresh.querySelector("button")?.textContent, "Request to join");
  assert(!fresh.body.textContent?.includes("Joined"));
  const pending = documentFor(RoomRequestControls({ roomId, actions: { requestToken: null, pendingRequest: request, cooldownUntil: null } }));
  assert(pending.body.textContent?.includes("Request pending"));
  assert.equal(pending.querySelector("button")?.textContent, "Cancel request");
  assert(!pending.body.textContent?.includes("Request to join"));
  const cooldown = documentFor(RoomRequestControls({ roomId, actions: { requestToken: null, pendingRequest: null, cooldownUntil: when } }));
  assert(cooldown.querySelector("time")); assert.equal(cooldown.querySelectorAll("button").length, 0);
});

test("recipient invitation details are limited to authorised room information with explicit acceptance", () => {
  const doc = documentFor(MemberWorkflowSections({ invitations: { items: [invitation], nextCursor: null, pendingCount: 1 }, requests: { items: [], nextCursor: null, pendingCount: 0 }, query: {} }));
  assert.equal(doc.querySelector('[aria-labelledby="received-invitations-heading"] h2')?.textContent, "Received invitations");
  assert(doc.body.textContent?.includes("1 current actionable invitation."));
  for (const safe of [room.name, room.hostName, room.description, room.subject, room.educationLevel]) assert(doc.body.textContent?.includes(safe));
  assert.deepEqual([...doc.querySelectorAll("button")].map(button => button.textContent), ["Accept invitation", "Decline invitation"]);
  assert(!doc.documentElement.outerHTML.includes("accept-token"));
  assert.equal(doc.querySelectorAll("textarea,input").length, 0);
  const unavailable = documentFor(MemberWorkflowSections({ invitations: { items: [{ ...invitation, room: null, recipientName: "private@example.test" }], nextCursor: null, pendingCount: 0 }, requests: { items: [], nextCursor: null, pendingCount: 0 }, query: {} }));
  assert.equal(unavailable.querySelector("h3")?.textContent, "Room unavailable");
  assert(!unavailable.body.textContent?.includes(room.name)); assert(!unavailable.body.textContent?.includes("private@example.test"));
  assert.deepEqual([...unavailable.querySelectorAll("button")].map(button => button.textContent), ["Decline invitation"]);
});

test("terminal workflow records never display pending mutation controls", () => {
  const doc = documentFor(MemberWorkflowSections({ invitations: { items: [{ ...invitation, status: "revoked" }], nextCursor: null, pendingCount: 0 }, requests: { items: [{ ...request, status: "cancelled" }], nextCursor: null, pendingCount: 0 }, query: {} }));
  assert.equal(doc.querySelectorAll("button").length, 0);
  assert(doc.body.textContent?.includes("Revoked")); assert(doc.body.textContent?.includes("Cancelled"));
});

test("manager sections expose bounded safe names and separate invitation consent from approval", () => {
  const doc = documentFor(ManagerWorkflowSections({ roomId, base: `/tutor/chat-rooms/${roomId}`, query: { recipientSearch: "Alex" }, requests: { items: [request], nextCursor: "next-requests", pendingCount: 1 }, invitations: { items: [invitation], nextCursor: "next-invitations", pendingCount: 1 }, recipients: { items: [{ displayName: "Alex Student", accountType: "student", inviteToken: "recipient-token" }], nextCursor: null } }));
  assert.equal(doc.querySelector('[aria-labelledby="membership-requests-heading"] h2')?.textContent, "Membership requests");
  assert.equal(doc.querySelector('[aria-labelledby="manager-invitations-heading"] h2')?.textContent, "Invitations");
  const form = doc.querySelector('form[aria-label="Invite members"]')!;
  assert.equal(form.getAttribute("method"), "get"); assert.equal(form.getAttribute("action"), `/tutor/chat-rooms/${roomId}`);
  assert.equal(form.querySelector('input[name="recipientSearch"]')?.getAttribute("type"), "search");
  for (const label of ["Approve", "Decline", "Send invitation", "Revoke invitation"]) assert([...doc.querySelectorAll("button")].some(button => button.textContent === label));
  assert(!doc.documentElement.outerHTML.includes("recipient-token"));
  for (const protectedField of ["identityId", "userId", "membershipGeneration", "lastReadSequence"]) assert(!doc.documentElement.outerHTML.includes(protectedField));
  assert(!doc.body.textContent?.includes(room.description));
  const full = documentFor(ManagerWorkflowSections({ roomId, base: `/tutor/chat-rooms/${roomId}`, query: { recipientSearch: "Alex" }, requests: { items: [], nextCursor: null, pendingCount: 0 }, invitations: { items: [], nextCursor: null, pendingCount: 0 }, recipients: { items: [{ displayName: "Alex Student", accountType: "student", inviteToken: "must-not-be-actionable" }], nextCursor: null }, recipientFull: true }));
  assert(full.body.textContent?.includes("This room is currently full. No invitation has been sent."));
  assert.equal([...full.querySelectorAll("button")].some(button => button.textContent === "Send invitation"), false);
});

test("workflow navigation preserves validated directory state and scopes independent pagination", () => {
  const query = { tab: "tutors" as const, q: "Café & algebra", subject: "Mathematics", level: "GCSE", membership: "not_joined" as const, sort: "oldest" as const, cursor: "v1." + "a".repeat(80) };
  const nav = documentFor(DirectorySections({ tab: "invitations", query, invitationCount: 2 }));
  const tutor = [...nav.querySelectorAll("a")].find(link => link.textContent === "Tutor Rooms")!;
  const target = new URL(tutor.getAttribute("href")!, "https://example.test");
  assert.equal(target.pathname, "/chat-rooms"); assert.equal(target.searchParams.get("cursor"), query.cursor); assert.equal(target.searchParams.get("q"), query.q);
  const mine = new URL([...nav.querySelectorAll("a")].find(link => link.textContent === "My Rooms")!.getAttribute("href")!, "https://example.test");
  assert.equal(mine.searchParams.get("membership"), null); assert.equal(mine.searchParams.get("cursor"), null);
  assert(nav.querySelector('[aria-label="Invitations, 2 actionable invitations"]'));
  const href = workflowHref("/chat-rooms/invitations", { ...query, invitationCursor: "old-invitations", requestCursor: "old-requests" }, { invitationCursor: "next-invitations" });
  const page = new URL(href, "https://example.test");
  assert.equal(page.searchParams.get("q"), query.q); assert.equal(page.searchParams.get("requestCursor"), "old-requests"); assert.equal(page.searchParams.get("invitationCursor"), "next-invitations");
});
