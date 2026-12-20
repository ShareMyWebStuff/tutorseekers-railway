import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { BrowserContext, Page, Response as BrowserResponse } from "playwright-core";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { adminBrowserFixture, privacyMessage, untilAdmin } from "./chat-admin-browser-fixture.js";
import { recoverManagementAuthority } from "./chat-management-recovery.js";

const overview = "/admin/chat-rooms";
const endpoint = "/api/admin/chat-rooms";
const denied = (error: unknown) => error instanceof ChatRoomError && ["NOT_AUTHORIZED", "UNAVAILABLE", "CONFLICT"].includes(error.code);

async function noHorizontalOverflow(page: Page) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "The page has horizontal viewport overflow.");
}

test("TS-CHAT-002 administrator workflows Aâ€“O against real Next.js, Better Auth and PostgreSQL", { timeout: 480_000 }, async t => {
  const fixture = await adminBrowserFixture(t);
  const admin = await fixture.signIn("admin");
  const scopes = new WeakMap<BrowserContext, string>();
  const authorizeContext = async (context: BrowserContext) => {
    const response = await context.request.get(`${fixture.web.origin}${endpoint}/authority`);
    assert.equal(response.status(), 200);
    const value = await response.json() as { authorized: boolean; scope: string };
    assert(value.authorized && typeof value.scope === "string" && value.scope.length > 20);
    scopes.set(context, value.scope); return value.scope;
  };
  const adminScope = await authorizeContext(admin.context);
  const goto = async (page: Page, path: string, ready: "administrator" | "denied" = "administrator") => {
    const pathname = new URL(path, fixture.web).pathname;
    let authority: BrowserResponse | undefined;
    let navigationStatus: number | null = null;
    const received = (response: BrowserResponse) => {
      if (new URL(response.url()).pathname === `${endpoint}/authority` && response.request().method() === "GET") authority = response;
    };
    page.on("response", received);
    try {
      const navigation = await page.goto(`${fixture.web.origin}${path}`);
      navigationStatus = navigation?.status() ?? null;
      if (ready === "denied") {
        await page.getByRole("heading", { level: 1, name: "This page is unavailable", exact: true }).waitFor();
        return;
      }
      await page.waitForURL(url => url.pathname === pathname);
      const heading = pathname.endsWith("/new") ? "Create a chat room" : pathname.endsWith("/edit") ? "Edit room" : pathname === overview ? "Chat room management" : (await fixture.room(pathname.split("/").at(-1)!)).name;
      await untilAdmin(async () => await page.getByRole("heading", { name: heading, exact: true }).isVisible() && authority !== undefined, "The rendered administration page did not establish its heading and current authority.", 20_000);
      assert(authority);
      assert.equal(authority.status(), 200, "The rendered administration page must finish its authoritative current-session check.");
      if (pathname.endsWith("/new") || pathname.endsWith("/edit")) {
        await untilAdmin(async () => await page.getByLabel("Description", { exact: false }).isEditable(), "The rendered administration form did not become usable.");
      }
    } catch (error) {
      const state = await page.evaluate(() => {
        const text = document.querySelector("main")?.textContent ?? "";
        return { loading: text.includes("Loading chat room administration"), genericFailure: text.includes("Something went wrong") || text.includes("Administration is temporarily unavailable"), alert: Boolean(document.querySelector('[role="alert"]')) };
      }).catch(() => ({ unavailableDuringNavigation: true }));
      console.log("Sanitized administrator navigation readiness:", { navigationStatus, authorityStatus: authority?.status() ?? null, state });
      throw error;
    } finally {
      page.off("response", received);
    }
  };
  const detail = (page: Page, id: string) => goto(page, `${overview}/${id}`);
  const request = (context: BrowserContext, path: string, method: string, data?: unknown) => context.request.fetch(`${fixture.web.origin}${path}`, { method, data, headers: { Origin: fixture.web.origin, ...(scopes.has(context) ? { "X-Chat-Administration-Scope": scopes.get(context)! } : {}) } });
  const status = async (page: Page, roomId: string, label: string, nextStatus: string, screenshot?: string) => {
    await page.getByRole("button", { name: label, exact: true }).click();
    const dialog = page.getByRole("alertdialog"); await dialog.waitFor();
    assert(await dialog.getAttribute("aria-labelledby"), "The confirmation dialog must have an accessible name.");
    assert(await dialog.getAttribute("aria-describedby"), "The confirmation dialog must describe its consequences.");
    if (label === "Restore room" && await dialog.getByLabel("Restore as", { exact: false }).count()) await dialog.getByLabel("Restore as", { exact: false }).selectOption(nextStatus);
    if (screenshot) await fixture.screenshot(page, screenshot);
    const received = page.waitForResponse(response => new URL(response.url()).pathname === `${endpoint}/${roomId}/status` && response.request().method() === "POST");
    await dialog.getByRole("button", { name: label, exact: true }).click();
    assert.equal((await received).status(), 200);
    await untilAdmin(async () => (await fixture.room(roomId)).status === nextStatus, "The lifecycle transaction did not persist.");
    await dialog.waitFor({ state: "hidden" });
    await page.getByText(nextStatus[0].toUpperCase() + nextStatus.slice(1), { exact: true }).first().waitFor();
  };
  let createdId = "";
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(name.slice(0, 1)); throw error; }
  });

  await scenario("A administrator dashboard entry point and authoritative overview", async () => {
    await admin.page.getByRole("heading", { name: "Administration", exact: true }).waitFor();
    await fixture.screenshot(admin.page, "01-administrator-dashboard-1440");
    await admin.page.getByRole("link", { name: "Manage chat rooms", exact: true }).click();
    await admin.page.waitForURL(`${fixture.web.origin}${overview}`);
    await admin.page.getByRole("heading", { name: "Chat room management", exact: true }).waitFor();
    const result = await request(admin.context, endpoint, "GET"); assert.equal(result.status(), 200);
    assert(result.headers()["cache-control"]?.includes("no-store"));
    const body = await result.json() as { statistics: { totalRooms: number }; page: { items: unknown[] } };
    const count = await fixture.pool.query<{ amount: string }>("SELECT count(*)::text AS amount FROM chat_room");
    assert.equal(body.statistics.totalRooms, Number(count.rows[0].amount));
    assert(body.page.items.length <= 25);
    await fixture.screenshot(admin.page, "02-room-overview-1440");
  });

  await scenario("B student, tutor, guardian and anonymous direct access is denied without metadata", async () => {
    for (const key of ["student", "tutor", "guardian"] as const) {
      const member = await fixture.signIn(key);
      assert.equal(await member.page.getByRole("link", { name: "Manage chat rooms", exact: true }).count(), 0);
      assert.equal(await member.page.getByRole("heading", { name: "Administration", exact: true }).count(), 0);
      for (const path of [overview, `${overview}/new`, `${overview}/${fixture.rooms.tutorPrivate.id}`, `${overview}/${fixture.rooms.tutorPrivate.id}/edit`]) {
        await goto(member.page, path, "denied");
        assert(!(await member.page.locator("main").innerText()).includes(fixture.rooms.tutorPrivate.name));
        assert.equal(await member.page.getByRole("heading", { name: "Chat room management", exact: true }).count(), 0);
      }
      for (const path of [endpoint, `${endpoint}/${fixture.rooms.tutorPrivate.id}`, `${endpoint}/${fixture.rooms.tutorPrivate.id}/audit`]) {
        const result = await request(member.context, path, "GET"); assert.equal(result.status(), 403);
        const text = await result.text(); assert(!text.includes(fixture.rooms.tutorPrivate.name) && !text.includes(fixture.rooms.tutorPrivate.id));
      }
      const result = await request(member.context, endpoint, "POST", { requestId: randomUUID(), name: "Denied creation", status: "draft" }); assert.equal(result.status(), 403);
      const mutation = await request(member.context, `${endpoint}/${fixture.rooms.tutorPrivate.id}/status`, "POST", { expectedVersion: "0", status: "suspended", confirmed: true }); assert.equal(mutation.status(), 403);
    }
    const anonymous = await fixture.browser.newContext();
    try {
      const page = await anonymous.newPage(); await page.goto(`${fixture.web.origin}${overview}`);
      await page.waitForURL(url => url.pathname === "/account");
      // Cache Components can retain a hidden account form. Require the unique
      // visible password control without selecting retained hidden route DOM.
      const password = page.locator('input[type="password"]').filter({ visible: true });
      await password.waitFor(); assert.equal(await password.count(), 1);
      assert.equal(new URL(page.url()).pathname, "/account");
      assert.equal((await request(anonymous, endpoint, "GET")).status(), 401);
      assert.equal((await request(anonymous, endpoint, "POST", { requestId: randomUUID(), name: "Denied anonymous", status: "draft" })).status(), 401);
    } finally { await anonymous.close(); }
  });

  await scenario("C create a platform draft once and retain draft/discovery behavior after refresh", async () => {
    await goto(admin.page, `${overview}/new`);
    await admin.page.getByRole("heading", { name: "Create a chat room", exact: true }).waitFor();
    await fixture.screenshot(admin.page, "04-create-room-1440");
    await admin.page.getByLabel("Room name", { exact: false }).fill("Browser-created draft room");
    await admin.page.getByLabel("Description", { exact: false }).fill("Fictional browser draft description.");
    await admin.page.getByLabel("Subject", { exact: false }).fill("Mathematics");
    await admin.page.getByLabel("Education level", { exact: false }).fill("GCSE");
    await admin.page.getByLabel("Visibility", { exact: false }).selectOption("public");
    const received = admin.page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === "POST");
    await admin.page.getByRole("button", { name: "Save as draft", exact: true }).click();
    const response = await received; assert.equal(response.status(), 201);
    const value = await response.json() as { room: { id: string } }; createdId = value.room.id;
    await admin.page.waitForURL(url => url.pathname === `${overview}/${createdId}`);
    await admin.page.getByText("Draft", { exact: true }).first().waitFor();
    await admin.page.reload(); await admin.page.getByText("Draft", { exact: true }).first().waitFor();
    await admin.page.getByText("Room created as draft", { exact: true }).first().waitFor();
    const saved = await fixture.room(createdId); assert.equal(saved.ownershipType, "platform"); assert.equal(saved.ownerIdentityId, null);
    assert.equal(saved.createdByIdentityId, fixture.members.admin.identityId);
    const discovery = await fixture.repository.discoverRooms(fixture.members.student.actor, { limit: 100 });
    assert(!discovery.items.some(room => room.id === createdId));
    await assert.rejects(() => fixture.repository.joinRoom(fixture.members.student.actor, { roomId: createdId }), denied);
  });

  await scenario("D deliberate draft publication enables eligible public discovery", async () => {
    await detail(admin.page, createdId);
    await status(admin.page, createdId, "Publish room", "active");
    const discovery = await fixture.repository.discoverRooms(fixture.members.student.actor, { limit: 100 });
    assert(discovery.items.some(room => room.id === createdId));
    await fixture.screenshot(admin.page, "06-room-detail-1440");
  });

  await scenario("E edit name, description and capacity with immutable ownership preserved", async () => {
    const before = await fixture.room(fixture.rooms.editable.id);
    await goto(admin.page, `${overview}/${before.id}/edit`);
    await admin.page.getByLabel("Room name", { exact: false }).fill("Updated browser room name");
    await admin.page.getByLabel("Description", { exact: false }).fill("Updated persisted fictional description.");
    await admin.page.getByLabel("Maximum members", { exact: false }).fill("600");
    await fixture.screenshot(admin.page, "07-edit-room-1440");
    await admin.page.getByRole("button", { name: "Save changes", exact: true }).click();
    await admin.page.waitForURL(url => url.pathname === `${overview}/${before.id}`);
    await admin.page.reload(); await admin.page.getByRole("heading", { name: "Updated browser room name", exact: true }).waitFor();
    const after = await fixture.room(before.id);
    assert.equal(after.description, "Updated persisted fictional description."); assert.equal(after.maxMembers, 600);
    for (const key of ["id", "ownershipType", "ownerIdentityId", "createdByIdentityId", "createdAt", "nextMessageSequence"] as const) assert.equal(after[key], before[key]);
  });

  await scenario("F accessible validation preserves valid input for invalid name, capacity and expiry", async () => {
    await goto(admin.page, `${overview}/new`);
    await admin.page.getByLabel("Description", { exact: false }).fill("Keep this valid description after every error.");
    const submit = admin.page.getByRole("button", { name: "Save as draft", exact: true });
    const saveAndError = async () => {
      const response = admin.page.waitForResponse(value => new URL(value.url()).pathname === endpoint && value.request().method() === "POST");
      await submit.click(); assert.equal((await response).status(), 400);
      await admin.page.getByRole("alert").first().waitFor();
    };
    await saveAndError();
    assert.equal(await admin.page.getByLabel("Room name", { exact: false }).getAttribute("aria-invalid"), "true");
    assert.equal(await admin.page.getByLabel("Description", { exact: false }).inputValue(), "Keep this valid description after every error.");
    await fixture.screenshot(admin.page, "05-validation-error-1440");
    await admin.page.getByLabel("Room name", { exact: false }).fill("Retained valid name");
    await admin.page.getByLabel("Maximum members", { exact: false }).fill("0");
    await saveAndError();
    assert.equal(await admin.page.getByLabel("Maximum members", { exact: false }).getAttribute("aria-invalid"), "true");
    assert.equal(await admin.page.getByLabel("Room name", { exact: false }).inputValue(), "Retained valid name");
    await admin.page.getByLabel("Maximum members", { exact: false }).fill("500");
    await admin.page.getByLabel("Expiry date and time (UTC)", { exact: false }).fill("2000-01-01T00:00");
    await saveAndError();
    assert.equal(await admin.page.getByLabel("Expiry date and time (UTC)", { exact: false }).getAttribute("aria-invalid"), "true");
    assert.equal(await admin.page.getByLabel("Description", { exact: false }).inputValue(), "Keep this valid description after every error.");
    assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE name=$1', ["Retained valid name"])).rowCount, 0);
  });

  await scenario("F2 temporary authority failures retain administrator creation identity and edit version", async () => {
    await goto(admin.page, `${overview}/new`);
    await admin.page.getByLabel("Room name", { exact: false }).fill("Corrective administrator recovery draft");
    await admin.page.getByLabel("Description", { exact: false }).fill("Administrator unsaved text survives operational authority failures.");
    const attempts: { requestId?: unknown }[] = [];
    const creation = async (route: import("playwright-core").Route) => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      attempts.push(route.request().postDataJSON() as { requestId?: unknown });
      if (attempts.length === 1) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "UNAVAILABLE", message: "Controlled creation interruption before persistence." } }) });
      } else await route.continue();
    };
    await admin.page.route(`${fixture.web.origin}${endpoint}`, creation);
    try {
      const first = admin.page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === "POST");
      await admin.page.getByRole("button", { name: "Save as draft", exact: true }).click();
      assert.equal((await first).status(), 503);
      await admin.page.getByRole("alert").first().waitFor();
      assert.equal(typeof attempts[0]?.requestId, "string");
      await recoverManagementAuthority(admin.page, `${endpoint}/authority`, 429);
      await recoverManagementAuthority(admin.page, `${endpoint}/authority`, 503);
      const saved = admin.page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === "POST");
      await admin.page.getByRole("button", { name: "Save as draft", exact: true }).click();
      const response = await saved;
      assert.equal(response.status(), 201);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1].requestId, attempts[0].requestId, "Temporary recovery replaced the original creation request identifier.");
      const value = await response.json() as { room: { id: string } };
      await admin.page.waitForURL(url => url.pathname === `${overview}/${value.room.id}`);
      await admin.page.getByText("Room created as draft", { exact: true }).first().waitFor();
    } finally {
      await admin.page.unroute(`${fixture.web.origin}${endpoint}`, creation);
    }

    const before = await fixture.room(fixture.rooms.editable.id);
    await goto(admin.page, `${overview}/${before.id}/edit`);
    const retained = "Administrator edit remains based on its original room version.";
    await admin.page.getByLabel("Description", { exact: false }).fill(retained);
    await recoverManagementAuthority(admin.page, `${endpoint}/authority`, 503, async () => {
      await fixture.repository.updateRoom(fixture.members.admin.actor, { roomId: before.id, expectedVersion: before.version, description: "Independent persisted edit during administrator authority interruption." });
    });
    const conflicted = admin.page.waitForResponse(response => new URL(response.url()).pathname === `${endpoint}/${before.id}` && response.request().method() === "PATCH");
    await admin.page.getByRole("button", { name: "Save changes", exact: true }).click();
    assert.equal((await conflicted).status(), 409);
    await admin.page.getByRole("alert").filter({ hasText: /updated by another administrator/i }).waitFor();
    assert.equal(await admin.page.getByLabel("Description", { exact: false }).inputValue(), retained);
    assert.equal((await fixture.room(before.id)).description, "Independent persisted edit during administrator authority interruption.");
  });

  await scenario("G lock retains permitted reads and denies sending/joining until deliberate unlock", async () => {
    const id = fixture.rooms.tutorPublic.id;
    await detail(admin.page, id); await status(admin.page, id, "Lock room", "locked", "08-lock-confirmation-1440");
    await fixture.repository.listMessages(fixture.members.student.actor, { roomId: id, expectedGeneration: fixture.studentMembership.membershipGeneration });
    await assert.rejects(() => fixture.repository.persistMessage(fixture.members.student.actor, { roomId: id, expectedGeneration: fixture.studentMembership.membershipGeneration, body: "Denied locked message" }), denied);
    await assert.rejects(() => fixture.repository.joinRoom(fixture.members.joiningStudent.actor, { roomId: id }), denied);
    await status(admin.page, id, "Unlock room", "active");
    await fixture.repository.persistMessage(fixture.members.student.actor, { roomId: id, expectedGeneration: fixture.studentMembership.membershipGeneration, body: "Fictional eligible message after unlock", clientMessageId: randomUUID() });
    await fixture.repository.joinRoom(fixture.members.joiningStudent.actor, { roomId: id });
  });

  await scenario("H suspend tutor room, deny owner reversal and preserve independent restrictions on restoration", async () => {
    const id = fixture.rooms.tutorPublic.id;
    const restrictionBefore = await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1', [id]);
    await detail(admin.page, id); await status(admin.page, id, "Suspend room", "suspended", "09-suspend-confirmation-1440");
    const current = await fixture.room(id);
    assert.equal(await admin.page.getByRole("button", { name: "Archive room", exact: true }).count(), 0);
    const projection = await request(admin.context, `${endpoint}/${id}`, "GET");
    assert.equal(projection.status(), 200);
    assert(!(await projection.json() as { room: { availableTransitions: string[] } }).room.availableTransitions.includes("archived"));
    const auditBefore = (await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [id])).rows;
    const rejectedArchive = await request(admin.context, `${endpoint}/${id}/status`, "POST", { expectedVersion: current.version, status: "archived", confirmed: true });
    assert.equal(rejectedArchive.status(), 400);
    assert.equal((await rejectedArchive.json() as { error: { code: string } }).error.code, "NOT_AVAILABLE");
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [id])).rows, auditBefore);
    assert.equal((await fixture.room(id)).status, "suspended");
    await assert.rejects(() => fixture.repository.changeRoomStatus(fixture.members.tutor.actor, { roomId: id, expectedVersion: current.version, status: "active" }), denied);
    await assert.rejects(() => fixture.repository.updateRoom(fixture.members.tutor.actor, { roomId: id, expectedVersion: current.version, name: "Denied suspended owner edit" }), denied);
    await assert.rejects(() => fixture.repository.listMessages(fixture.members.student.actor, { roomId: id, expectedGeneration: fixture.studentMembership.membershipGeneration }), denied);
    await status(admin.page, id, "Restore room", "active");
    const restrictionAfter = await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1', [id]);
    assert.deepEqual(restrictionAfter.rows, restrictionBefore.rows);
    await assert.rejects(() => fixture.repository.joinRoom(fixture.members.guardian.actor, { roomId: id }), denied);
  });

  await scenario("I archive and restore without losing ownership, membership or message records", async () => {
    const id = fixture.rooms.tutorPublic.id;
    const before = await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [id]);
    const messagesBefore = await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY id', [id]);
    await detail(admin.page, id); await status(admin.page, id, "Archive room", "archived", "10-archive-confirmation-1440");
    assert(!(await fixture.repository.discoverRooms(fixture.members.student.actor, { limit: 100 })).items.some(room => room.id === id));
    await status(admin.page, id, "Restore room", "active");
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [id])).rows, before.rows);
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY id', [id])).rows, messagesBefore.rows);
    await fixture.screenshot(admin.page, "11-audit-history-1440");
  });

  await scenario("J search, combined filters, clearing and stable identical-name pagination", async () => {
    await goto(admin.page, `${overview}?search=Mathematics&ownership=platform&visibility=public&status=active`);
    await admin.page.getByRole("heading", { name: "Chat room management", exact: true }).waitFor();
    const result = await request(admin.context, `${endpoint}?search=Mathematics&ownership=platform&visibility=public&status=active`, "GET");
    const value = await result.json() as { page: { items: { id: string; name: string; subject: string | null; ownershipType: string; visibility: string; status: string }[] } };
    assert.deepEqual(value.page.items.map(item => item.id).sort(), [createdId, fixture.rooms.mathematics.id].sort(), "Search must match both the room name and another room's subject.");
    assert(value.page.items.every(item => item.ownershipType === "platform" && item.visibility === "public" && item.status === "active" && /Mathematics/i.test(`${item.name} ${item.subject ?? ""}`)));
    await admin.page.getByRole("link", { name: "Clear filters", exact: true }).click();
    await admin.page.waitForURL(url => url.pathname === overview && !url.search);
    const ids: string[] = []; let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ search: "Pagination ordering fixture", sort: "name_asc", limit: "7" }); if (cursor) query.set("cursor", cursor);
      const page = await request(admin.context, `${endpoint}?${query}`, "GET"); assert.equal(page.status(), 200);
      const body = await page.json() as { page: { items: { id: string }[]; nextCursor: string | null } };
      ids.push(...body.page.items.map(item => item.id)); cursor = body.page.nextCursor;
    } while (cursor);
    assert.equal(ids.length, 28); assert.equal(new Set(ids).size, 28);
    await goto(admin.page, `${overview}?search=NoSuchRoomFixtureNeverExists`);
    await admin.page.getByRole("heading", { name: "No rooms match your search", exact: true }).waitFor();
    await fixture.screenshot(admin.page, "12-empty-search-1440");
  });

  await scenario("K two independent administrators receive an accessible stale conflict and keep unsaved input", async () => {
    const other = await fixture.signIn("secondAdmin"); const id = fixture.rooms.editable.id;
    await authorizeContext(other.context);
    const switched = await other.context.request.post(`${fixture.web.origin}${endpoint}`, { data: { requestId: randomUUID(), name: "Cross-session scope denied", status: "draft" }, headers: { Origin: fixture.web.origin, "X-Chat-Administration-Scope": adminScope } });
    assert.equal(switched.status(), 401, "An administrator session cannot replay another session's authority scope.");
    await goto(admin.page, `${overview}/${id}/edit`); await goto(other.page, `${overview}/${id}/edit`);
    const initialURL = other.page.url(); const originalDocument = await other.page.evaluate(() => performance.timeOrigin);
    await other.page.getByLabel("Description", { exact: false }).fill("Unsaved input survives same-session revalidation.");
    const originalField = await other.page.getByLabel("Description", { exact: false }).elementHandle(); assert(originalField);
    const revalidated = other.page.waitForResponse(response => new URL(response.url()).pathname === `${endpoint}/authority` && response.request().method() === "GET");
    await other.page.evaluate(() => window.dispatchEvent(new CustomEvent("tutorseekers:authentication-invalidation", { detail: { version: 1, action: "revalidate" } })));
    assert.equal((await revalidated).status(), 200);
    await untilAdmin(async () => await other.page.getByLabel("Description", { exact: false }).isEditable(), "Same-session revalidation did not restore the existing form.");
    assert.equal(other.page.url(), initialURL); assert.equal(await other.page.evaluate(() => performance.timeOrigin), originalDocument, "Routine same-session revalidation must not reload the document.");
    assert.equal(await other.page.getByLabel("Description", { exact: false }).inputValue(), "Unsaved input survives same-session revalidation.");
    assert(await other.page.getByLabel("Description", { exact: false }).evaluate((node, original) => node === original, originalField), "Revalidation must preserve the controlled form element.");
    await originalField.dispose();
    await admin.page.getByLabel("Description", { exact: false }).fill("Administrator A wins optimistic concurrency.");
    await admin.page.getByRole("button", { name: "Save changes", exact: true }).click();
    await admin.page.waitForURL(url => url.pathname === `${overview}/${id}`);
    await other.page.getByLabel("Description", { exact: false }).fill("Administrator B unsaved input must survive.");
    await other.page.getByRole("button", { name: "Save changes", exact: true }).click();
    await other.page.getByRole("alert").filter({ hasText: /updated by another administrator/i }).waitFor();
    assert.equal(await other.page.getByLabel("Description", { exact: false }).inputValue(), "Administrator B unsaved input must survive.");
    assert.equal((await fixture.room(id)).description, "Administrator A wins optimistic concurrency.");
    await fixture.screenshot(other.page, "14-stale-version-conflict-1440");
  });

  await scenario("L current authority, suspension and session revocation deny stale tabs and direct requests", async () => {
    const other = await fixture.signIn("secondAdmin"); const id = fixture.rooms.editable.id;
    await goto(other.page, `${overview}/${id}/edit`); const before = await fixture.room(id);
    await other.page.getByLabel("Description", { exact: false }).fill("Revoked stale update must never persist.");
    await fixture.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [fixture.members.secondAdmin.userId]);
    const received = other.page.waitForResponse(response => new URL(response.url()).pathname === `${endpoint}/${id}` && response.request().method() === "PATCH");
    await other.page.getByRole("button", { name: "Save changes", exact: true }).click(); assert.equal((await received).status(), 403);
    assert.equal((await fixture.room(id)).version, before.version);
    assert.equal((await request(other.context, `${endpoint}/${id}/audit`, "GET")).status(), 403);
    await fixture.pool.query('UPDATE "user" SET role=\'admin\',banned=true WHERE id=$1', [fixture.members.secondAdmin.userId]);
    assert([401, 403].includes((await request(other.context, endpoint, "GET")).status()));
    await fixture.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [fixture.members.secondAdmin.userId]);
    await fixture.pool.query('DELETE FROM session WHERE "userId"=$1', [fixture.members.secondAdmin.userId]);
    assert.equal((await request(other.context, endpoint, "GET")).status(), 401);
    assert.equal((await fixture.room(id)).version, before.version);
  });

  await scenario("M durable creation retry produces one private platform room and one creation audit", async () => {
    const payload = { requestId: randomUUID(), name: "Browser idempotent private room", status: "active", visibility: "private" };
    const first = await request(admin.context, endpoint, "POST", payload); assert.equal(first.status(), 201);
    const second = await request(admin.context, endpoint, "POST", payload); assert.equal(second.status(), 200);
    const a = await first.json() as { room: { id: string }; idempotent: boolean }; const b = await second.json() as typeof a;
    assert.equal(a.room.id, b.room.id); assert.equal(a.idempotent, false); assert.equal(b.idempotent, true);
    assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE name=$1', [payload.name])).rowCount, 1);
    assert.equal((await fixture.pool.query('SELECT id FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [a.room.id])).rowCount, 1);
    const audit = await fixture.pool.query<{ metadata: { status: string } }>('SELECT metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [a.room.id]);
    assert.deepEqual(audit.rows[0].metadata, { status: "active" });
    await detail(admin.page, a.room.id);
    await admin.page.getByText("Room created and published", { exact: true }).first().waitFor();
    assert(!(await fixture.repository.discoverRooms(fixture.members.student.actor, { limit: 100 })).items.some(room => room.id === a.room.id));
    const forged = await request(admin.context, endpoint, "POST", { ...payload, requestId: randomUUID(), ownerIdentityId: fixture.members.tutor.identityId }); assert.equal(forged.status(), 400);
    const crossOrigin = await admin.context.request.post(`${fixture.web.origin}${endpoint}`, { data: { ...payload, requestId: randomUUID() }, headers: { Origin: "https://untrusted.example.test" } }); assert.equal(crossOrigin.status(), 403);
  });

  await scenario("N six widths, long content, keyboard focus and accessible confirmation dialogs", async () => {
    const widths = [320, 375, 768, 1024, 1440, 1920];
    // Four fresh pages each need their existing SSR and client-authority read.
    // Reserve one additional focus check for each dialog entry and exit. This
    // geometry scenario must not inherit A-M's nearly exhausted read window.
    const readLimit = 120, requiredReadHeadroom = 4 * 2 + widths.length * 2;
    const readBudget = async () => (await fixture.pool.query<{ requestCount: number; windowExpiresAt: string; serverNow: string; remainingSeconds: number }>(`
      WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now)
      SELECT "requestCount","windowExpiresAt"::text AS "windowExpiresAt",now::text AS "serverNow",
        GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-now))))::int AS "remainingSeconds"
      FROM chat_room_admin_rate_limit CROSS JOIN moment
      WHERE "userId"=$1 AND action='admin-read'`, [fixture.members.admin.userId])).rows[0];
    const currentBudget = await readBudget();
    const waitSeconds = currentBudget && currentBudget.requestCount > readLimit - requiredReadHeadroom ? currentBudget.remainingSeconds : 0;
    assert(Number.isSafeInteger(waitSeconds) && waitSeconds >= 0 && waitSeconds <= 60, "The authoritative administrator read window exceeds the bounded fixture budget.");
    console.log("Scoped administrator responsive read pacing:", {
      requestCount: currentBudget?.requestCount ?? 0, limit: readLimit, requiredReadHeadroom,
      windowExpiresAt: currentBudget?.windowExpiresAt ?? null, serverNow: currentBudget?.serverNow ?? null, waitSeconds,
    });
    if (waitSeconds > 0) {
      // Only the owned database's actual expiry permits this wait. Neither the
      // quota row, production limit nor any entered form is changed or retried.
      await new Promise<void>(resolveDelay => setTimeout(resolveDelay, waitSeconds * 1_000));
      const afterWait = await readBudget();
      assert(!afterWait || afterWait.remainingSeconds === 0 || afterWait.requestCount <= readLimit - requiredReadHeadroom, "The responsive scenario did not acquire its required administrator read headroom.");
    }
    await goto(admin.page, overview);
    for (const width of widths) {
      await admin.page.setViewportSize({ width, height: 1000 });
      await admin.page.getByRole("heading", { name: "Chat room management", exact: true }).waitFor(); await noHorizontalOverflow(admin.page);
      await fixture.screenshot(admin.page, width === 320 ? "03-room-overview-mobile-320" : `responsive-overview-${width}`);
    }
    await detail(admin.page, fixture.rooms.long.id);
    for (const width of widths) {
      await admin.page.setViewportSize({ width, height: 1000 }); await noHorizontalOverflow(admin.page);
      await admin.page.getByRole("button", { name: "Lock room", exact: true }).click();
      const dialog = admin.page.getByRole("alertdialog"); await dialog.waitFor(); await noHorizontalOverflow(admin.page);
      assert(await dialog.evaluate(node => node.contains(document.activeElement)), "Focus must enter the dialog.");
      await admin.page.keyboard.press("Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement)), "Tab focus must remain inside the confirmation dialog.");
      await admin.page.keyboard.press("Shift+Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement)), "Reverse Tab focus must remain inside the confirmation dialog.");
      await fixture.screenshot(admin.page, `responsive-lock-dialog-${width}`);
      await admin.page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
      assert(await admin.page.getByRole("button", { name: "Lock room", exact: true }).evaluate(node => node === document.activeElement), "Dismissal must return focus to the lifecycle trigger.");
    }
    await goto(admin.page, `${overview}/new`);
    for (const width of widths) {
      await admin.page.setViewportSize({ width, height: 1000 }); await noHorizontalOverflow(admin.page);
      await fixture.screenshot(admin.page, `responsive-create-${width}`);
    }
    await admin.page.setViewportSize({ width: 1440, height: 1000 }); await detail(admin.page, fixture.rooms.unavailable.id);
    await admin.page.getByText(/verification|eligibility|owner unavailable/i).first().waitFor();
    await fixture.screenshot(admin.page, "13-unavailable-tutor-room-1440");
  });

  await scenario("O administrator responses and private-room DOM exclude message bodies and personal read state", async () => {
    const id = fixture.rooms.tutorPrivate.id;
    const before = await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [id]);
    const response = await admin.page.goto(`${fixture.web.origin}${overview}/${id}`); assert(response);
    await admin.page.getByRole("heading", { name: fixture.rooms.tutorPrivate.name, exact: true }).waitFor();
    const payloads = [await response.text(), await admin.page.locator("main").innerText()];
    for (const path of [`${endpoint}/${id}`, `${endpoint}/${id}/audit`]) {
      const value = await request(admin.context, path, "GET"); assert.equal(value.status(), 200); payloads.push(await value.text());
    }
    for (const value of payloads) {
      assert(!value.includes(privacyMessage));
      for (const forbidden of ["lastReadSequence", "lastReadAt", "historyStartSequence", "nextMessageSequence", "ownerIdentityId", "createdByIdentityId"]) assert(!value.includes(forbidden), `An administration payload disclosed ${forbidden}.`);
      for (const member of Object.values(fixture.members)) assert(!value.includes(member.email), "An administration payload disclosed a private email address.");
    }
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [id])).rows, before.rows);
    assert.equal((await fixture.pool.query('SELECT 1 FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [id, fixture.members.admin.identityId])).rowCount, 0);
    await assert.rejects(() => fixture.repository.listMessages(fixture.members.admin.actor, { roomId: id, expectedGeneration: "0" }), denied);
    assert.equal(fixture.pageErrors(), 0, "The browser emitted an uncaught page error.");
  });
});


