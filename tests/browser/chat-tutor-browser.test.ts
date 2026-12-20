import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { APIResponse, BrowserContext, Page, Response as BrowserResponse } from "playwright-core";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { honourTutorRetryAfter, tutorBrowserFixture, tutorPrivateBody, untilTutor } from "./chat-tutor-browser-fixture.js";
import { recoverManagementAuthority } from "./chat-management-recovery.js";
import { runTutorNavigation, tutorHeadingOrRateLimit, tutorNavigationResponses } from "./chat-tutor-navigation.js";

const overview = "/tutor/chat-rooms";
const api = "/api/tutor/chat-rooms";
const adminApi = "/api/admin/chat-rooms";
const denied = (error: unknown) => error instanceof ChatRoomError && ["NOT_AUTHORIZED", "UNAVAILABLE", "CONFLICT"].includes(error.code);
const noOverflow = async (page: Page) => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Tutor management has page-level horizontal overflow.");

test("TS-CHAT-003 tutor workflows A–S use real Next.js, Better Auth and PostgreSQL", { timeout: 900_000 }, async t => {
  const fixture = await tutorBrowserFixture(t);
  const tutor = await fixture.signIn("tutor");
  const scopes = new WeakMap<BrowserContext, string>();
  const request = async (context: BrowserContext, path: string, method = "GET", data?: unknown, scope = scopes.get(context), expectedRateLimit = false): Promise<APIResponse> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await context.request.fetch(fixture.web.origin + path, { method, data, headers: { Origin: fixture.web.origin, ...(scope ? { "X-Chat-Tutor-Scope": scope } : {}) } });
      if (response.status() !== 429 || expectedRateLimit) return response;
      await honourTutorRetryAfter(response);
    }
    throw new Error("Observed tutor HTTP retry deadlines exceeded the bounded attempt budget.");
  };
  const scope = async (context: BrowserContext) => {
    const response = await request(context, `${api}/authority`); assert.equal(response.status(), 200);
    const result = await response.json() as { authorized: boolean; scope: string };
    assert(result.authorized && /^[A-Za-z0-9_-]{43}$/.test(result.scope)); scopes.set(context, result.scope); return result.scope;
  };
  await scope(tutor.context);
  const goto = async (page: Page, path: string, kind: "owned" | "denied" = "owned") => {
    const current = new URL(path, fixture.web);
    let recovery: Readonly<{ attempt: number; phase: string; source?: string }> | undefined;
    return runTutorNavigation<BrowserResponse>(async attempt => {
      const observed = tutorNavigationResponses<BrowserResponse>(fixture.web.origin, `${api}/authority`);
      const received = (response: BrowserResponse) => { observed.receive(response); };
      const rateLimited = (response: BrowserResponse, phase: string) => {
        recovery = { attempt: attempt + 1, phase, source: observed.limitSource }; return response;
      };
      page.on("response", received);
      try {
        await page.goto(current.href);
        await page.waitForURL(url => url.pathname === current.pathname && url.search === current.search);
        const heading = kind === "denied" ? page.getByRole("heading", { level: 1, name: /unavailable|not found|access/i })
          : page.getByRole("heading", { level: 1, name: current.pathname === overview ? "My Teaching Rooms" : current.pathname.endsWith("/new") ? "Create a teaching room" : current.pathname.endsWith("/edit") ? "Edit teaching room" : (await fixture.room(current.pathname.split("/").at(-1)!)).name, exact: true });
        const earlyLimit = await tutorHeadingOrRateLimit(() => heading.isVisible(), () => observed.limited, untilTutor);
        if (earlyLimit) return rateLimited(earlyLimit, "heading");
        if (kind === "denied") { await heading.waitFor(); return undefined; }
        const desktopSignOut = page.getByRole("button", { name: "Sign Out", exact: true });
        const mobileAccountMenu = page.getByRole("button", { name: "Open account menu", exact: true });
        await untilTutor(async () => Boolean(observed.limited) || Boolean(observed.authority && (observed.authority.status() !== 200 || await desktopSignOut.isVisible() || await mobileAccountMenu.isVisible())), "Tutor navigation did not establish current authority and an authenticated navbar.");
        const limited = observed.limited;
        if (limited) {
          // This fresh GET has no entered form values to lose. Only its actual
          // server deadline permits another bounded navigation attempt.
          return rateLimited(limited, "authority");
        }
        const authority = observed.authority;
        assert(authority); assert.equal(authority.status(), 200);
        await heading.waitFor();
        if (await mobileAccountMenu.isVisible()) {
          // The narrow authenticated navbar keeps Sign Out inside its menu.
          // Verify the real action without ending this retained session.
          await mobileAccountMenu.click();
          const mobileSignOut = page.getByRole("menuitem", { name: "Sign Out", exact: true });
          await mobileSignOut.waitFor();
          await page.keyboard.press("Escape");
          await mobileSignOut.waitFor({ state: "hidden" });
          await untilTutor(() => mobileAccountMenu.evaluate(node => node === document.activeElement), "The mobile account menu did not return keyboard focus to its trigger.");
        }
        if (current.pathname.endsWith("/new") || current.pathname.endsWith("/edit")) await untilTutor(() => page.getByLabel("Description", { exact: false }).isEditable(), "Tutor form did not become usable.");
        return undefined;
      } finally { page.off("response", received); }
    }, async response => {
      const retryAfterSeconds = Number(response.headers()["retry-after"] ?? response.headers()["x-retry-after"]);
      assert(Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0 && retryAfterSeconds <= 61);
      console.log("Tutor navigation observed quota recovery:", JSON.stringify({ ...recovery, status: response.status(), retryAfterSeconds }));
      await honourTutorRetryAfter(response);
    });
  };
  const detail = (page: Page, id: string) => goto(page, `${overview}/${id}`);
  const mutate = async (page: Page, path: string, method: string, press: () => Promise<void>) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const received = page.waitForResponse(value => new URL(value.url()).pathname === path && value.request().method() === method);
      await press(); const response = await received;
      if (response.status() !== 429) return response;
      await page.getByRole("alert").first().waitFor(); await honourTutorRetryAfter(response);
    }
    throw new Error("Observed tutor form retry deadlines exceeded the bounded attempt budget.");
  };
  const save = (page: Page, action: "Save as draft" | "Create and publish" | "Save changes", roomId?: string) => mutate(page, roomId ? `${api}/${roomId}` : api, roomId ? "PATCH" : "POST", async () => {
    await page.getByRole("button", { name: action, exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    if (action === "Create and publish") await dialog.getByRole("button", { name: action, exact: true }).click();
    else if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Apply changes", exact: true }).click();
  });
  const lifecycle = async (page: Page, id: string, label: string, status: string, image?: string) => {
    const response = await mutate(page, `${api}/${id}/status`, "POST", async () => {
      await page.getByRole("button", { name: label, exact: true }).click(); const dialog = page.getByRole("alertdialog"); await dialog.waitFor();
      assert(await dialog.getAttribute("aria-labelledby")); assert(await dialog.getAttribute("aria-describedby"));
      if (image) await fixture.screenshot(page, image);
      await dialog.getByRole("button", { name: label, exact: true }).click();
    });
    assert.equal(response.status(), 200); assert.equal((await fixture.room(id)).status, status);
    await page.getByText(status[0].toUpperCase() + status.slice(1), { exact: true }).first().waitFor();
  };
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(name.slice(0, 1)).catch(() => t.diagnostic("Sanitized fixture diagnostics were unavailable.")); throw error; }
  });
  let draftId = "", privateId = "", publicId = "";

  await scenario("A eligible tutor dashboard and owner-scoped real overview", async () => {
    await tutor.page.getByRole("heading", { name: "My Teaching Rooms", exact: true }).waitFor(); await fixture.screenshot(tutor.page, "01-eligible-tutor-dashboard-1440");
    await tutor.page.getByRole("link", { name: "Manage my rooms", exact: true }).click(); await tutor.page.waitForURL(url => url.pathname === overview);
    await tutor.page.getByRole("heading", { level: 1, name: "My Teaching Rooms", exact: true }).waitFor();
    const response = await request(tutor.context, api); assert.equal(response.status(), 200); assert(response.headers()["cache-control"]?.includes("no-store"));
    const body = await response.json() as { statistics: { totalRooms: number; activeMemberships: number }; page: { items: { id: string }[] } };
    const counts = await fixture.pool.query<{ rooms: number; memberships: number }>('SELECT (SELECT count(*)::int FROM chat_room WHERE "ownerIdentityId"=$1) AS rooms,(SELECT count(*)::int FROM chat_room_member m JOIN chat_room r ON r.id=m."roomId" WHERE r."ownerIdentityId"=$1 AND r.status<>\'suspended\' AND m."membershipStatus"=\'active\') AS memberships', [fixture.members.tutor.identityId]);
    assert.equal(body.statistics.totalRooms, counts.rows[0].rooms); assert.equal(body.statistics.activeMemberships, counts.rows[0].memberships);
    assert(!body.page.items.some(value => value.id === fixture.rooms.otherPrivate.id || value.id === fixture.rooms.platform.id));
    await fixture.screenshot(tutor.page, "03-my-teaching-rooms-1440");
  });
  await scenario("B unverified tutor has explanatory dashboard and denied direct creation", async () => {
    const member = await fixture.signIn("unverifiedTutor"); await member.page.getByRole("heading", { name: "Teaching rooms", exact: true }).waitFor();
    assert.equal(await member.page.getByRole("link", { name: "Manage my rooms", exact: true }).count(), 0); await fixture.screenshot(member.page, "02-unverified-tutor-dashboard-1440");
    await goto(member.page, `${overview}/new`, "denied");
    const response = await request(member.context, api, "POST", { requestId: randomUUID(), name: "Denied unverified creation", status: "draft" }); assert.equal(response.status(), 403);
    assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE name=$1', ["Denied unverified creation"])).rowCount, 0);
  });
  await scenario("C student guardian and administrator cannot obtain tutor authority", async () => {
    for (const key of ["student", "guardian", "admin"] as const) {
      const member = await fixture.signIn(key); assert.equal(await member.page.getByRole("link", { name: "Manage my rooms", exact: true }).count(), 0);
      await goto(member.page, `${overview}/${fixture.rooms.private.id}`, "denied");
      const response = await request(member.context, `${api}/${fixture.rooms.private.id}`); assert.equal(response.status(), 403);
      const body = await response.text(); assert(!body.includes(fixture.rooms.private.name) && !body.includes(fixture.rooms.private.id));
    }
    assert.equal((await tutor.context.request.get(fixture.web.origin + adminApi)).status(), 403);
  });
  await scenario("D verified tutor with no rooms sees first-room onboarding", async () => {
    const empty = await fixture.signIn("emptyTutor"); await scope(empty.context); await goto(empty.page, overview);
    await empty.page.getByRole("heading", { name: "Create your first teaching room", exact: true }).waitFor(); await fixture.screenshot(empty.page, "04-empty-teaching-rooms-1440");
    await empty.page.getByRole("link", { name: "Create your first room", exact: true }).click(); await empty.page.getByRole("heading", { name: "Create a teaching room", exact: true }).waitFor();
  });
  await scenario("E draft creation persists tutor ownership and one compulsory owner slot", async () => {
    const empty = await fixture.signIn("emptyTutor"); await goto(empty.page, `${overview}/new`); await fixture.screenshot(empty.page, "06-create-teaching-room-1440");
    assert(await empty.page.getByRole("radio", { name: /^Private/ }).isChecked());
    await empty.page.getByLabel("Room name", { exact: false }).fill("Browser tutor draft"); const response = await save(empty.page, "Save as draft"); assert.equal(response.status(), 201);
    draftId = (await response.json() as { room: { id: string } }).room.id; await empty.page.waitForURL(url => url.pathname === `${overview}/${draftId}`);
    await empty.page.reload(); await empty.page.getByText("Draft", { exact: true }).first().waitFor();
    const room = await fixture.room(draftId); assert.equal(room.ownershipType, "tutor"); assert.equal(room.ownerIdentityId, fixture.members.emptyTutor.identityId); assert.equal(room.createdByIdentityId, room.ownerIdentityId);
    assert.deepEqual((await fixture.pool.query('SELECT metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [draftId])).rows, [{ metadata: { status: "draft" } }]);
    const owner = await fixture.pool.query('SELECT "identityId","membershipStatus" FROM chat_room_member WHERE "roomId"=$1', [draftId]); assert.deepEqual(owner.rows, [{ identityId: fixture.members.emptyTutor.identityId, membershipStatus: "active" }]);
    await fixture.screenshot(empty.page, "09-created-draft-room-1440");
  });
  await scenario("F explicit private publication remains private and owned", async () => {
    const other = await fixture.signIn("tutorB"); await scope(other.context); await goto(other.page, `${overview}/new`);
    await other.page.getByLabel("Room name", { exact: false }).fill("Browser private teaching room"); await fixture.screenshot(other.page, "07-visibility-selection-1440");
    const response = await save(other.page, "Create and publish"); assert.equal(response.status(), 201); privateId = (await response.json() as { room: { id: string } }).room.id;
    await other.page.waitForURL(url => url.pathname === `${overview}/${privateId}`); await other.page.getByText("Active", { exact: true }).first().waitFor();
    assert.equal((await fixture.room(privateId)).visibility, "private"); assert(!(await fixture.repository.discoverRooms(fixture.members.student.actor, { limit: 100 })).items.some(room => room.id === privateId));
    assert.deepEqual((await fixture.pool.query('SELECT metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [privateId])).rows, [{ metadata: { status: "active" } }]);
    await fixture.screenshot(other.page, "10-active-private-room-1440");
    const list = await request(other.context, `${api}?search=Browser%20private%20teaching%20room`); assert.equal((await list.json() as { page: { items: { id: string }[] } }).page.items[0].id, privateId);
  });
  await scenario("G public adult room is recognised by canonical eligible discovery", async () => {
    const other = await fixture.signIn("tutorB"); await goto(other.page, `${overview}/new`); await other.page.getByLabel("Room name", { exact: false }).fill("Browser public teaching room");
    await other.page.getByRole("radio", { name: /^Public/ }).check(); await other.page.getByLabel("Audience", { exact: false }).selectOption("adults");
    const response = await save(other.page, "Create and publish"); assert.equal(response.status(), 201); publicId = (await response.json() as { room: { id: string } }).room.id;
    assert((await fixture.repository.discoverRooms(fixture.members.student.actor, { limit: 100 })).items.some(room => room.id === publicId));
  });
  await scenario("H owned configuration persists without changing ownership or history", async () => {
    const before = await fixture.room(fixture.rooms.editable.id); await goto(tutor.page, `${overview}/${before.id}/edit`);
    for (const [label, value] of [["Room name", "Edited tutor room"], ["Description", "Saved teaching-room description."], ["Subject", "Physics"], ["Room rules", "Be respectful and stay on subject."], ["Maximum members", "40"]]) await tutor.page.getByLabel(label, { exact: false }).fill(value);
    await fixture.screenshot(tutor.page, "11-edit-teaching-room-1440"); assert.equal((await save(tutor.page, "Save changes", before.id)).status(), 200);
    await tutor.page.waitForURL(url => url.pathname === `${overview}/${before.id}`); await tutor.page.reload(); await tutor.page.getByRole("heading", { name: "Edited tutor room", exact: true }).waitFor();
    const after = await fixture.room(before.id); assert.equal(after.description, "Saved teaching-room description."); assert.equal(after.subject, "Physics"); assert.equal(after.maxMembers, 40);
    for (const key of ["ownerIdentityId", "createdByIdentityId", "ownershipType", "createdAt", "nextMessageSequence"] as const) assert.equal(after[key], before[key]);
  });
  await scenario("H2 temporary authority failures retain tutor creation identity and the original edit version", async () => {
    await goto(tutor.page, `${overview}/new`);
    await tutor.page.getByLabel("Room name", { exact: false }).fill("Corrective tutor recovery draft");
    await tutor.page.getByLabel("Description", { exact: false }).fill("Tutor unsaved text survives operational authority failures.");
    const attempts: { requestId?: unknown }[] = [];
    const creation = async (route: import("playwright-core").Route) => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      attempts.push(route.request().postDataJSON() as { requestId?: unknown });
      if (attempts.length === 1) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "UNAVAILABLE", message: "Controlled creation interruption before persistence." } }) });
      } else await route.continue();
    };
    await tutor.page.route(`${fixture.web.origin}${api}`, creation);
    try {
      assert.equal((await save(tutor.page, "Save as draft")).status(), 503);
      await tutor.page.getByRole("alert").first().waitFor();
      assert.equal(typeof attempts[0]?.requestId, "string");
      await recoverManagementAuthority(tutor.page, `${api}/authority`, 429);
      await recoverManagementAuthority(tutor.page, `${api}/authority`, 503);
      const response = await save(tutor.page, "Save as draft");
      assert.equal(response.status(), 201);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1].requestId, attempts[0].requestId, "Temporary recovery replaced the original tutor creation identifier.");
      const value = await response.json() as { room: { id: string } };
      await tutor.page.waitForURL(url => url.pathname === `${overview}/${value.room.id}`);
      assert.deepEqual((await fixture.pool.query('SELECT metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [value.room.id])).rows, [{ metadata: { status: "draft" } }]);
    } finally {
      await tutor.page.unroute(`${fixture.web.origin}${api}`, creation);
    }

    const before = await fixture.room(fixture.rooms.editable.id);
    await goto(tutor.page, `${overview}/${before.id}/edit`);
    const retained = "Tutor edit remains based on its original room version.";
    await tutor.page.getByLabel("Description", { exact: false }).fill(retained);
    await recoverManagementAuthority(tutor.page, `${api}/authority`, 503, async () => {
      await fixture.repository.updateRoom(fixture.members.admin.actor, { roomId: before.id, expectedVersion: before.version, description: "Independent persisted edit during tutor authority interruption." });
    });
    assert.equal((await save(tutor.page, "Save changes", before.id)).status(), 409);
    await tutor.page.getByRole("alert").filter({ hasText: /changed since you opened/i }).waitFor();
    assert.equal(await tutor.page.getByLabel("Description", { exact: false }).inputValue(), retained);
    assert.equal((await fixture.room(before.id)).description, "Independent persisted edit during tutor authority interruption.");
  });

  await scenario("I validation reports useful field errors and preserves valid input", async () => {
    await goto(tutor.page, `${overview}/new`); await tutor.page.getByLabel("Description", { exact: false }).fill("Retain this valid tutor description.");
    assert.equal((await save(tutor.page, "Save as draft")).status(), 400); await tutor.page.getByRole("alert").first().waitFor(); assert.equal(await tutor.page.getByLabel("Room name", { exact: false }).getAttribute("aria-invalid"), "true");
    await fixture.screenshot(tutor.page, "08-tutor-validation-errors-1440"); await tutor.page.getByLabel("Room name", { exact: false }).fill("Valid retained tutor name");
    await tutor.page.getByLabel("Maximum members", { exact: false }).fill("101"); assert.equal((await save(tutor.page, "Save as draft")).status(), 400);
    await tutor.page.getByLabel("Maximum members", { exact: false }).fill("30"); await tutor.page.getByLabel("Expiry date and time (UTC)", { exact: false }).fill("2000-01-01T00:00"); assert.equal((await save(tutor.page, "Save as draft")).status(), 400);
    assert.equal(await tutor.page.getByLabel("Description", { exact: false }).inputValue(), "Retain this valid tutor description."); assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE name=$1', ["Valid retained tutor name"])).rowCount, 0);
  });
  await scenario("J deliberate lock and unlock recheck the current owner policy", async () => {
    await detail(tutor.page, fixture.rooms.public.id); await lifecycle(tutor.page, fixture.rooms.public.id, "Lock room", "locked", "12-lock-confirmation-1440"); await lifecycle(tutor.page, fixture.rooms.public.id, "Unlock room", "active");
  });
  await scenario("K archive and restore retain memberships restrictions and message records", async () => {
    const id = fixture.rooms.public.id; const before = await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [id]); const layers = await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1 ORDER BY "identityId",authority', [id]);
    const messages = await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY id', [id]); assert(messages.rowCount);
    await detail(tutor.page, id); await lifecycle(tutor.page, id, "Archive room", "archived", "13-archive-confirmation-1440"); await lifecycle(tutor.page, id, "Restore room", "active");
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [id])).rows, before.rows); assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1 ORDER BY "identityId",authority', [id])).rows, layers.rows);
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY id', [id])).rows, messages.rows);
    await assert.rejects(() => fixture.repository.joinRoom(fixture.members.guardian.actor, { roomId: id }), denied);
  });
  await scenario("L foreign tutor and platform IDs are concealed for pages and direct mutations", async () => {
    for (const room of [fixture.rooms.otherPrivate, fixture.rooms.platform]) {
      const before = await fixture.room(room.id); await goto(tutor.page, `${overview}/${room.id}`, "denied"); await goto(tutor.page, `${overview}/${room.id}/edit`, "denied");
      for (const [path, method, data] of [[`${api}/${room.id}`, "GET", undefined], [`${api}/${room.id}`, "PATCH", { expectedVersion: before.version, patch: { name: "Cross-owner denied" } }], [`${api}/${room.id}/status`, "POST", { expectedVersion: before.version, status: "archived", confirmed: true }]] as const) {
        const response = await request(tutor.context, path, method, data); assert.equal(response.status(), 404); const value = await response.text(); assert(!value.includes(room.name) && !value.includes(room.id));
      }
      assert.equal((await fixture.room(room.id)).version, before.version);
    }
  });
  await scenario("M administrator suspension defeats the open tutor form and exposes only the safe summary", async () => {
    const id = fixture.rooms.suspensionRace.id; await goto(tutor.page, `${overview}/${id}/edit`); await tutor.page.getByLabel("Description", { exact: false }).fill("Must not save across platform suspension.");
    const opened = await fixture.room(id);
    const admin = await fixture.signIn("admin"); await admin.page.goto(`${fixture.web.origin}/admin/chat-rooms/${id}`); await admin.page.getByRole("button", { name: "Suspend room", exact: true }).click();
    await admin.page.getByRole("alertdialog").getByRole("button", { name: "Suspend room", exact: true }).click(); await untilTutor(async () => (await fixture.room(id)).status === "suspended", "The real administrator suspension did not commit.");
    const current = await fixture.room(id); const response = await request(tutor.context, `${api}/${id}`, "PATCH", { expectedVersion: opened.version, patch: { description: "Must not save across platform suspension." } }); assert.equal(response.status(), 403);
    assert.equal((await fixture.room(id)).description, current.description); await detail(tutor.page, id); await tutor.page.getByRole("heading", { name: "Room suspended", exact: true }).waitFor();
    assert.equal(await tutor.page.getByRole("link", { name: "Edit room", exact: true }).count(), 0); await fixture.screenshot(tutor.page, "14-administrator-suspended-room-1440");
    const summary = await request(tutor.context, `${api}/${id}`); assert.equal(summary.status(), 200); const body = await summary.json() as { room: Record<string, unknown> }; assert.deepEqual(Object.keys(body.room).sort(), ["kind", "id", "name", "status", "availability"].sort());
  });
  await scenario("N verification loss denies retained creation and management without changing stored ownership", async () => {
    await goto(tutor.page, `${overview}/${fixture.rooms.editable.id}/edit`); const before = await fixture.room(fixture.rooms.editable.id);
    await fixture.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [fixture.members.tutor.userId]);
    try {
      assert.equal((await request(tutor.context, api, "POST", { requestId: randomUUID(), name: "Denied after verification loss", status: "draft" })).status(), 403);
      assert.equal((await request(tutor.context, `${api}/${before.id}`, "PATCH", { expectedVersion: before.version, patch: { description: "Denied revoked verification" } })).status(), 403);
      assert.equal((await fixture.room(before.id)).version, before.version);
      await tutor.page.evaluate(() => window.dispatchEvent(new CustomEvent("tutorseekers:authentication-invalidation", { detail: { version: 1, action: "revalidate" } })));
      await tutor.page.getByRole("alert").first().waitFor();
      // Confirmed denial clears the form. Inspect one DOM snapshot so its
      // unmount cannot race separate locator visibility/evaluation calls.
      await untilTutor(() => tutor.page.evaluate(() => document.querySelector("#description") === null
        && ![...document.querySelectorAll("button")].some(button => button.getClientRects().length > 0 && button.textContent?.trim() === "Save changes")),
      "Confirmed eligibility loss did not clear the protected tutor form.");
    } finally {
      await fixture.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'verified\' WHERE "userId"=$1', [fixture.members.tutor.userId]);
    }
  });
  await scenario("P a lost successful creation response safely replays one room owner membership and audit", async () => {
    const other = await fixture.signIn("tutorB"); await goto(other.page, `${overview}/new`); await other.page.getByLabel("Room name", { exact: false }).fill("Lost-response durable tutor room");
    let settle: (value: { response: APIResponse; roomId?: string }) => void = () => undefined;
    const intercept = async (route: import("playwright-core").Route) => {
      const response = await route.fetch();
      if (response.status() !== 201) { await route.fulfill({ response }); settle({ response }); return; }
      const body = await response.json() as { room: { id: string } };
      await route.abort("failed"); settle({ response, roomId: body.room.id });
    };
    await other.page.route(`${fixture.web.origin}${api}`, intercept);
    let created: string | undefined;
    try {
      for (let attempt = 0; attempt < 4 && !created; attempt++) {
        const outcome = new Promise<{ response: APIResponse; roomId?: string }>(resolveOutcome => { settle = resolveOutcome; }); await other.page.getByRole("button", { name: "Save as draft", exact: true }).click();
        const result = await outcome; if (result.roomId) created = result.roomId; else { await other.page.getByRole("alert").first().waitFor(); await honourTutorRetryAfter(result.response); }
      }
      assert(created); await other.page.getByRole("alert").first().waitFor();
    } finally { await other.page.unroute(`${fixture.web.origin}${api}`, intercept); }
    assert.equal(await other.page.getByLabel("Room name", { exact: false }).inputValue(), "Lost-response durable tutor room");
    const retry = await save(other.page, "Save as draft"); assert.equal(retry.status(), 200); assert.equal((await retry.json() as { room: { id: string }; idempotent: boolean }).room.id, created);
    assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE name=$1', ["Lost-response durable tutor room"])).rowCount, 1); assert.equal((await fixture.pool.query('SELECT 1 FROM chat_room_member WHERE "roomId"=$1', [created])).rowCount, 1); assert.equal((await fixture.pool.query('SELECT 1 FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [created])).rowCount, 1);
  });
  await scenario("Q administrator-first concurrent edit produces a conflict and preserves unsaved tutor input", async () => {
    const id = fixture.rooms.conflict.id; await goto(tutor.page, `${overview}/${id}/edit`); await tutor.page.getByLabel("Description", { exact: false }).fill("Unsaved tutor configuration must survive.");
    const admin = await fixture.signIn("admin"); await admin.page.goto(`${fixture.web.origin}/admin/chat-rooms/${id}/edit`); await admin.page.getByLabel("Description", { exact: false }).fill("Administrator configuration wins.");
    await admin.page.getByRole("button", { name: "Save changes", exact: true }).click(); await untilTutor(async () => (await fixture.room(id)).description === "Administrator configuration wins.", "The administrator's actual edit did not commit.");
    assert.equal((await save(tutor.page, "Save changes", id)).status(), 409); await tutor.page.getByRole("alert").filter({ hasText: /room has changed/i }).waitFor();
    assert.equal(await tutor.page.getByLabel("Description", { exact: false }).inputValue(), "Unsaved tutor configuration must survive."); assert.equal((await fixture.room(id)).description, "Administrator configuration wins."); await fixture.screenshot(tutor.page, "16-concurrent-edit-conflict-1440");
  });
  await scenario("R owned search filters stable keysets and clearing never expose another owner's rooms", async () => {
    await goto(tutor.page, `${overview}?search=mathematics&status=active&visibility=public`); await tutor.page.getByRole("link", { name: "Clear filters", exact: true }).click(); await tutor.page.waitForURL(url => url.pathname === overview && !url.search);
    const ids: string[] = []; let cursor: string | null = null;
    do { const query = new URLSearchParams({ search: "Stable tutor pagination fixture", sort: "name_asc", limit: "7" }); if (cursor) query.set("cursor", cursor); const response = await request(tutor.context, `${api}?${query}`); assert.equal(response.status(), 200); const body = await response.json() as { page: { items: { id: string }[]; nextCursor: string | null } }; ids.push(...body.page.items.map(room => room.id)); cursor = body.page.nextCursor; } while (cursor);
    assert.equal(ids.length, 24); assert.equal(new Set(ids).size, 24); assert(!ids.includes(fixture.rooms.otherPrivate.id));
    const response = await request(tutor.context, `${api}?search=Morgan`); assert.equal((await response.json() as { page: { items: unknown[] } }).page.items.length, 0);
  });
  await scenario("S six widths keyboard dialogs content privacy and context-owned 200-percent reflow", async () => {
    const widths = [320, 375, 768, 1024, 1440, 1920]; await goto(tutor.page, overview);
    for (const width of widths) { await tutor.page.setViewportSize({ width, height: 1000 }); await noOverflow(tutor.page); await fixture.screenshot(tutor.page, width === 320 ? "05-mobile-overview-320" : `responsive-overview-${width}`, false); }
    await detail(tutor.page, fixture.rooms.long.id);
    for (const width of widths) {
      await tutor.page.setViewportSize({ width, height: 1000 }); await noOverflow(tutor.page); if (width === 320) await fixture.screenshot(tutor.page, "17-mobile-room-management-320");
      const trigger = tutor.page.getByRole("button", { name: "Lock room", exact: true }); await trigger.click(); const dialog = tutor.page.getByRole("alertdialog"); await dialog.waitFor();
      assert(await dialog.evaluate(node => node.contains(document.activeElement))); await tutor.page.keyboard.press("Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement))); await tutor.page.keyboard.press("Shift+Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement)));
      await noOverflow(tutor.page); await fixture.screenshot(tutor.page, `responsive-dialog-${width}`, false); await tutor.page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" }); assert(await trigger.evaluate(node => node === document.activeElement));
    }
    await goto(tutor.page, `${overview}/new`); for (const width of widths) { await tutor.page.setViewportSize({ width, height: 1000 }); await noOverflow(tutor.page); await fixture.screenshot(tutor.page, `responsive-create-${width}`); }
    const reflow = await fixture.browser.newContext({ viewport: { width: 720, height: 500 }, deviceScaleFactor: 2, storageState: await tutor.context.storageState() });
    try { const page = await reflow.newPage(); fixture.observe(page); for (const [path, image] of [[overview, "overview"], [`${overview}/new`, "create"], [`${overview}/${fixture.rooms.long.id}`, "detail"]]) { await goto(page, path); assert.deepEqual(await page.evaluate(() => ({ width: innerWidth, height: innerHeight, density: devicePixelRatio, cssZoom: getComputedStyle(document.documentElement).zoom })), { width: 720, height: 500, density: 2, cssZoom: "1" }); await noOverflow(page); await fixture.screenshot(page, `zoom-reflow-200-${image}`, image !== "overview"); } await page.getByRole("button", { name: "Lock room", exact: true }).click(); const dialog = page.getByRole("alertdialog"); await dialog.waitFor(); const box = await dialog.boundingBox(); assert(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 721 && box.y + box.height <= 501); await fixture.screenshot(page, "zoom-reflow-200-lock-dialog", false); await page.keyboard.press("Escape"); }
    finally { await reflow.close(); }
    await tutor.page.setViewportSize({ width: 1440, height: 1000 }); await untilTutor(async () => (await fixture.pool.query<{ expired: boolean }>('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [fixture.rooms.expired.id])).rows[0].expired, "The expiry fixture did not reach its authoritative deadline.");
    await detail(tutor.page, fixture.rooms.expired.id); await fixture.screenshot(tutor.page, "15-expired-room-1440");
    const before = await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [fixture.rooms.private.id]); const response = await tutor.page.goto(`${fixture.web.origin}${overview}/${fixture.rooms.private.id}`); assert(response);
    await tutor.page.getByRole("heading", { name: fixture.rooms.private.name, exact: true }).waitFor(); const payload = await request(tutor.context, `${api}/${fixture.rooms.private.id}`); const texts = [await response.text(), await payload.text(), await tutor.page.locator("main").innerText()];
    for (const value of texts) { assert(!value.includes(tutorPrivateBody)); for (const field of ["lastReadSequence", "historyStartSequence", "nextMessageSequence", "ownerIdentityId", "createdByIdentityId", "actorIdentityId"]) assert(!value.includes(field)); for (const member of Object.values(fixture.members)) assert(!value.includes(member.email)); }
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [fixture.rooms.private.id])).rows, before.rows);
    const admin = await fixture.signIn("admin"); await admin.page.goto(`${fixture.web.origin}/admin/chat-rooms`); await admin.page.getByRole("heading", { name: "Chat room management", exact: true }).waitFor(); await admin.page.getByRole("button", { name: "Sign Out", exact: true }).waitFor(); await fixture.screenshot(admin.page, "18-existing-administrator-overview-1440"); assert.equal(fixture.diagnostics.pageErrors, 0);
  });
  // This genuine account switch ends Tutor A's retained session. Run it last
  // so no additional Tutor A login is needed to complete other scenarios.
  await scenario("O actual account switching cannot submit the prior tutor's retained creation form", async () => {
    const marker = "Retained previous-session tutor form", requestId = randomUUID();
    await goto(tutor.page, `${overview}/new`); const name = tutor.page.getByLabel("Room name", { exact: false }); await name.fill(marker);
    const retainedField = await name.elementHandle(); assert(retainedField);
    const previousScope = scopes.get(tutor.context); assert(previousScope);
    const [revalidated] = await Promise.all([
      tutor.page.waitForResponse(value => new URL(value.url()).pathname === `${api}/authority` && value.request().method() === "GET"),
      tutor.page.evaluate(() => window.dispatchEvent(new CustomEvent("tutorseekers:authentication-invalidation", { detail: { version: 1, action: "revalidate" } }))),
    ]);
    let verified = revalidated;
    if (verified.status() === 429) {
      const retrySeconds = Number(verified.headers()["retry-after"]);
      assert(Number.isFinite(retrySeconds) && retrySeconds >= 0 && retrySeconds <= 61, "The authority rate limit must provide a bounded server deadline.");
      await name.waitFor({ state: "hidden" });
      // Keep the entered form: the application owns its Retry-After recovery.
      // This bound comes from that response plus its bounded request timeout.
      verified = await tutor.page.waitForResponse(value => new URL(value.url()).pathname === `${api}/authority`
        && value.request().method() === "GET" && value.status() !== 429, { timeout: (Math.max(5, retrySeconds) + 15) * 1_000 });
    }
    assert.equal(verified.status(), 200);
    assert.equal((await verified.json() as { scope: string }).scope, previousScope);
    await name.waitFor({ state: "visible" }); assert.equal(await name.inputValue(), marker);
    assert(await retainedField.evaluate(node => node.isConnected && node === document.querySelector("#name")), "Benign tutor revalidation replaced the controlled form.");
    const switching = await tutor.context.newPage(); fixture.observe(switching);
    let originalAuthority: BrowserResponse | undefined;
    const authorityStatuses: { status: number; retryAfterSeconds: number | null }[] = [];
    const observeOriginalAuthority = (response: BrowserResponse) => {
      if (new URL(response.url()).pathname !== `${api}/authority` || response.request().method() !== "GET") return;
      originalAuthority = response;
      const retryAfter = Number(response.headers()["retry-after"]);
      authorityStatuses.push({ status: response.status(), retryAfterSeconds: response.status() === 429 && Number.isSafeInteger(retryAfter) ? retryAfter : null });
    };
    tutor.page.on("response", observeOriginalAuthority);
    try {
      let authenticated = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        let sessionRateLimit: BrowserResponse | undefined;
        const received = (response: BrowserResponse) => { if (new URL(response.url()).pathname === "/api/auth/get-session" && response.status() === 429) sessionRateLimit = response; };
        switching.on("response", received);
        try {
          await switching.goto(`${fixture.web.origin}/help`); await switching.getByRole("heading", { name: "Help", exact: true }).waitFor();
          await untilTutor(async () => Boolean(sessionRateLimit) || await switching.getByRole("button", { name: "Sign Out", exact: true }).isVisible(), "The account-switch tab did not establish an authenticated navbar.");
          if (sessionRateLimit) { await honourTutorRetryAfter(sessionRateLimit); continue; }
          authenticated = true; break;
        } finally { switching.off("response", received); }
      }
      assert(authenticated, "The account-switch tab exhausted the bounded observed authentication retry budget.");
      // Mounting the authenticated public tab broadcasts a real revalidation.
      // Wait for that original document's authority result and safe unmasking.
      await untilTutor(async () => {
        if (originalAuthority && originalAuthority.status() !== 200) throw new Error(`The original tutor form authority returned HTTP ${originalAuthority.status()} before account switching; see sanitized retry diagnostics.`);
        return Boolean(originalAuthority) && await name.isVisible();
      }, "The same-session original tutor form did not finish cross-tab revalidation.");
      assert(originalAuthority); const authorityBody = await originalAuthority.json() as { scope?: unknown };
      assert(authorityBody.scope === previousScope, "Cross-tab readiness changed the original tutor session scope.");
      assert.equal(await name.inputValue(), marker);
      assert(await retainedField.evaluate(node => node.isConnected && node === document.querySelector("#name")), "Cross-tab benign revalidation replaced the retained controlled form.");
      await switching.getByRole("button", { name: "Sign Out", exact: true }).click(); await switching.waitForURL(url => url.pathname === "/account");
      await untilTutor(() => retainedField.evaluate(node => !node.isConnected || node.getClientRects().length === 0 || Boolean(node.closest("[inert]"))).catch(() => true), "Cross-tab sign-out left Tutor A's retained field usable.");
      await fixture.authenticate(switching, "tutorB");
      await untilTutor(async () => {
        for (const field of await tutor.page.getByLabel("Room name", { exact: false }).all()) if (await field.isVisible() && await field.inputValue() === marker) return false;
        return retainedField.evaluate(node => !node.isConnected || node.getClientRects().length === 0 || Boolean(node.closest("[inert]"))).catch(() => true);
      }, "The prior tutor's unsaved form remained visible after cross-tab account switching.");
      const response = await request(tutor.context, api, "POST", { requestId, name: marker, status: "draft" }, previousScope); assert.equal(response.status(), 401);
      assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE name=$1', [marker])).rowCount, 0);
    } catch (error) {
      console.log("Sanitized tutor account-switch authority:", JSON.stringify({ responses: authorityStatuses, retainedFieldVisible: await name.isVisible().catch(() => false), checking: await tutor.page.getByRole("status").filter({ hasText: "Checking teaching room access" }).isVisible().catch(() => false), denied: await tutor.page.getByRole("alert").isVisible().catch(() => false) }));
      throw error;
    } finally { tutor.page.off("response", observeOriginalAuthority); await switching.close(); }
  });
});
