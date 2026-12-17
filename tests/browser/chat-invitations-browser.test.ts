import assert from "node:assert/strict";
import { test } from "node:test";
import type { APIResponse, BrowserContext, Page, Response as BrowserResponse, Route } from "playwright-core";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { tutorRoomRateLimits } from "../../src/lib/chat-rooms/tutor-repository.js";
import { invitationsBrowserFixture } from "./chat-invitations-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";

type Action = "request" | "cancel-request" | "approve-request" | "decline-request" | "invite" | "revoke-invitation" | "accept-invitation" | "decline-invitation";
type ActionBody = { token: string };
const directory = "/chat-rooms";
const invitations = "/chat-rooms/invitations";
const actionPath = (id: string, action: Action) => `/api/chat-rooms/${id}/admissions/${action}`;
const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const row = (page: Page, section: string, name: string) => region(page, section).getByRole("article").filter({ hasText: name });
const noOverflow = async (page: Page) => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Invitation or approval controls overflow the page.");

test("TS-CHAT-007 invitations and approvals require real consent, current authority and PostgreSQL", { timeout: 900_000 }, async t => {
  const fixture = await invitationsBrowserFixture(t);
  const student = await fixture.signIn("student");
  const tutor = await fixture.signIn("tutor");
  const rooms = fixture.workflowRooms;
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(`invitations-${name.split(" ", 1)[0]}`).catch(() => t.diagnostic("Sanitised invitation diagnostics were unavailable.")); throw error; }
  });
  const managementReadHeadroom = async (phase: string) => {
    const current = (await fixture.pool.query<{ requestCount: number; remainingSeconds: number }>('SELECT "requestCount",GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "remainingSeconds" FROM chat_room_tutor_rate_limit WHERE "userId"=$1 AND action=\'tutor-read\'', [fixture.members.tutor.userId])).rows[0];
    if (!current || current.remainingSeconds === 0 || current.requestCount < tutorRoomRateLimits.readDefault - 6) return;
    assert(Number.isSafeInteger(current.remainingSeconds) && current.remainingSeconds > 0 && current.remainingSeconds <= 60);
    // A manager page, its authority check and a mutation's RSC refresh share
    // the existing tutor read quota. Leave bounded headroom for those reads
    // and the existing authority poll, using only the owned DB's real window.
    // Neither the counter nor any limit, clock or membership state is changed.
    console.log("Scoped manager read pacing:", { phase, requestCount: current.requestCount, limit: tutorRoomRateLimits.readDefault, remainingSeconds: current.remainingSeconds });
    await new Promise<void>(done => setTimeout(done, current.remainingSeconds * 1_000));
  };
  const goto = async (page: Page, path: string, title: string | RegExp, manager = false) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (manager && new URL(path, fixture.web).pathname.startsWith("/tutor/chat-rooms/")) await managementReadHeadroom("manager navigation");
      let limited: BrowserResponse | undefined;
      const received = (response: BrowserResponse) => {
        const pathname = new URL(response.url()).pathname;
        if (response.status() === 429 && (pathname === "/api/auth/get-session" || /\/api\/(?:tutor|admin)\/chat-rooms\/authority$/.test(pathname))) limited = response;
      };
      page.on("response", received);
      try {
        await page.goto(new URL(path, fixture.web).href);
        const serverUnavailable = page.getByRole("heading", { level: 1, name: "Your teaching rooms are temporarily unavailable", exact: true });
        await untilTutor(async () => Boolean(limited) || (manager && await serverUnavailable.isVisible()) || (await page.getByRole("heading", { level: 1, name: title, exact: true }).isVisible() && (await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible() || await page.getByRole("button", { name: "Open account menu", exact: true }).isVisible()) && (!manager || await region(page, "Membership requests").isVisible())), "The workflow page did not establish authenticated current authority.");
        if (limited) { await honourTutorRetryAfter(limited); continue; }
        if (manager && await serverUnavailable.isVisible()) {
          const current = new URL(page.url());
          assert(current.pathname.startsWith("/tutor/chat-rooms/"));
          const budget = (await fixture.pool.query<{ action: string; requestCount: number; remainingSeconds: number }>('SELECT action,"requestCount",GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "remainingSeconds" FROM chat_room_tutor_rate_limit WHERE "userId"=$1', [fixture.members.tutor.userId])).rows;
          const probe = await page.context().request.get(`${fixture.web.origin}/api/tutor/chat-rooms/authority?${new URLSearchParams({ roomId: current.pathname.split("/").at(-1)! })}`);
          console.log("Sanitised manager SSR readiness:", JSON.stringify({ probeStatus: probe.status(), budget }));
          assert.equal(probe.status(), 429, "The manager SSR failure was not confirmed as rate limiting; it must not be hidden by a retry.");
          await honourTutorRetryAfter(probe);
          continue;
        }
        return;
      } finally { page.off("response", received); }
    }
    throw new Error("Workflow navigation exhausted the bounded observed session retry budget.");
  };
  const inbox = (page: Page) => goto(page, invitations, "Invitations");
  const manage = (page: Page, key: string, kind = "tutor") => goto(page, `/${kind}/chat-rooms/${rooms[key].id}`, rooms[key].name, true);
  const list = (page: Page, key: string, tab = "tutors") => goto(page, `${directory}?${new URLSearchParams({ tab, q: rooms[key].name })}`, "Chat Rooms");
  const recipientSearch = async (page: Page, operation: () => Promise<void>) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (new URL(page.url()).pathname.startsWith("/tutor/chat-rooms/")) await managementReadHeadroom("recipient lookup");
      let limited: BrowserResponse | undefined, loaded = false;
      const received = (response: BrowserResponse) => {
        const pathname = new URL(response.url()).pathname;
        if (response.status() === 429 && (pathname === "/api/auth/get-session" || /\/api\/(?:tutor|admin)\/chat-rooms\/authority$/.test(pathname))) limited = response;
      };
      const ready = () => { loaded = true; };
      page.on("response", received); page.on("domcontentloaded", ready);
      try {
        if (attempt === 0) await operation(); else await page.reload();
        await untilTutor(async () => Boolean(limited) || (loaded && await region(page, "Invitations").isVisible()), "The submitted recipient lookup did not establish current management authority.");
        if (!limited) return;
        // Only the submitted read-only URL is replayed, after an actual 429.
        // No mutation, populated unsaved form or successful login is repeated.
        await honourTutorRetryAfter(limited);
      } finally { page.off("response", received); page.off("domcontentloaded", ready); }
    }
    throw new Error("Recipient lookup exhausted its bounded observed rate-limit deadlines.");
  };
  const mutate = async (page: Page, roomId: string, action: Action, press: () => Promise<void>): Promise<BrowserResponse> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (new URL(page.url()).pathname.startsWith("/tutor/chat-rooms/")) await managementReadHeadroom("manager action");
      let response: BrowserResponse | undefined;
      const received = (value: BrowserResponse) => { if (new URL(value.url()).pathname === actionPath(roomId, action) && value.request().method() === "POST") response = value; };
      page.on("response", received);
      try {
        await press(); await untilTutor(() => Boolean(response), "The workflow control did not submit its original authenticated action.");
        assert(response);
        if (response.status() !== 429) return response;
        await honourTutorRetryAfter(response);
      } finally { page.off("response", received); }
    }
    throw new Error("Workflow mutation retries exceeded their bounded actual rate-limit deadlines.");
  };
  const succeeded = async (response: BrowserResponse, status: string) => {
    assert.equal(response.status(), 200);
    const body = await response.json() as { ok?: boolean; result?: { status?: string } };
    assert(body.ok && body.result?.status === status);
    const submitted: unknown = response.request().postDataJSON();
    assert(submitted && typeof submitted === "object");
    assert.deepEqual(Object.keys(submitted), ["token"]);
  };
  const post = async (context: BrowserContext, roomId: string, action: Action, body: ActionBody): Promise<APIResponse> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await context.request.post(fixture.web.origin + actionPath(roomId, action), { headers: { Origin: fixture.web.origin }, data: body });
      if (response.status() !== 429) return response;
      await honourTutorRetryAfter(response);
    }
    throw new Error("Workflow HTTP retries exceeded their bounded actual rate-limit deadlines.");
  };
  const confirm = async (page: Page, title: string, label: string) => {
    const dialog = page.getByRole("alertdialog", { name: title, exact: true }); await dialog.waitFor();
    assert(await dialog.getAttribute("aria-describedby"));
    await dialog.getByRole("button", { name: label, exact: true }).click();
  };
  const request = async (key: string, page = student.page) => {
    await list(page, key);
    const response = await mutate(page, rooms[key].id, "request", () => page.getByRole("article").filter({ hasText: rooms[key].name }).getByRole("button", { name: "Request to join", exact: true }).click());
    await succeeded(response, "pending");
    await untilTutor(async () => (await fixture.request(rooms[key].id))?.status === "pending", "The membership request did not persist.");
    assert.equal(await fixture.member(rooms[key].id), null);
    await page.getByText("Request pending", { exact: true }).first().waitFor();
    return response;
  };
  const noHistory = async (key: string, account: "student" | "guardian" = "student") => {
    assert.equal(await fixture.member(rooms[key].id, account), null);
    await assert.rejects(() => fixture.repository.listMessages(fixture.members[account].actor, { roomId: rooms[key].id, expectedGeneration: "0" }), error => error instanceof ChatRoomError && ["NOT_AUTHORIZED", "UNAVAILABLE"].includes(error.code));
  };
  const approve = async (key: string, page = tutor.page) => {
    await manage(page, key);
    const applicant = row(page, "Membership requests", fixture.name("student")); await applicant.waitFor();
    const response = await mutate(page, rooms[key].id, "approve-request", async () => {
      if (!await page.getByRole("alertdialog", { name: "Approve this request?", exact: true }).isVisible()) await applicant.getByRole("button", { name: "Approve", exact: true }).click();
      await confirm(page, "Approve this request?", "Approve request");
    });
    await succeeded(response, "approved");
  };
  const invite = async (key: string, account: "student" | "guardian" = "student", page = tutor.page) => {
    await manage(page, key);
    const section = region(page, "Invitations");
    const summary = section.locator("summary").filter({ hasText: /^Invite members/ });
    if (await summary.locator("..").getAttribute("open") === null) await summary.click();
    const form = section.getByRole("form", { name: "Invite members", exact: true });
    await form.getByLabel("Find eligible members", { exact: true }).fill(fixture.name(account));
    await recipientSearch(page, () => form.getByRole("button", { name: "Search members", exact: true }).click());
    const candidate = row(page, "Invitations", fixture.name(account)).filter({ has: page.getByRole("button", { name: "Send invitation", exact: true }) });
    await candidate.waitFor();
    const text = await candidate.innerText();
    assert(!text.includes(fixture.members[account].email) && !text.includes(fixture.members[account].identityId));
    const response = await mutate(page, rooms[key].id, "invite", () => candidate.getByRole("button", { name: "Send invitation", exact: true }).click());
    await succeeded(response, "pending");
    assert.equal((await fixture.invitation(rooms[key].id, account))?.status, "pending");
    assert.equal(await fixture.member(rooms[key].id, account), null, "Sending an invitation forced a membership without consent.");
  };
  const respond = async (key: string, action: "accept-invitation" | "decline-invitation", page = student.page) => {
    const label = action === "accept-invitation" ? "Accept invitation" : "Decline invitation";
    const invitation = row(page, "Received invitations", rooms[key].name); await invitation.waitFor();
    const response = await mutate(page, rooms[key].id, action, async () => {
      await invitation.getByRole("button", { name: label, exact: true }).click();
      const dialog = page.getByRole("alertdialog");
      if (await dialog.isVisible()) await dialog.getByRole("button", { name: label, exact: true }).click();
    });
    await succeeded(response, action === "accept-invitation" ? "accepted" : "declined");
    return response;
  };
  const captureAccept = async (key: string) => {
    await inbox(student.page);
    const invitation = row(student.page, "Received invitations", rooms[key].name); await invitation.waitFor();
    const url = fixture.web.origin + actionPath(rooms[key].id, "accept-invitation");
    let captured: ActionBody | undefined;
    const capture = async (route: Route) => {
      const body: unknown = route.request().postDataJSON();
      assert(body && typeof body === "object" && "token" in body && typeof body.token === "string");
      captured = { token: body.token };
      // Capture the real displayed consent capability while simulating only a
      // transport failure. No server permission or business response is mocked.
      await route.abort("failed");
    };
    await student.page.route(url, capture);
    try {
      await invitation.getByRole("button", { name: "Accept invitation", exact: true }).click();
      await untilTutor(() => Boolean(captured), "The invitation response did not retain its original capability.");
      await invitation.getByRole("alert").waitFor();
    } finally { await student.page.unroute(url, capture); }
    assert(captured); assert.equal(await fixture.member(rooms[key].id), null);
    return captured;
  };

  await scenario("A a pending application grants no membership or history and tutor approval creates ordinary membership", async () => {
    await request("approve"); await noHistory("approve");
    await inbox(student.page);
    await row(student.page, "My membership requests", rooms.approve.name).waitFor();
    assert(!(await student.page.locator("body").innerText()).includes("Protected fictional history published before admission."));
    await approve("approve");
    const member = await fixture.member(rooms.approve.id); assert(member);
    assert.equal(member.membershipStatus, "active"); assert.equal(member.membershipRole, "member");
    assert.equal((await fixture.request(rooms.approve.id))?.status, "approved");
    assert.equal(member.historyStartSequence, "2");
    const current = await fixture.send(rooms.approve.id, "Only this new approved-admission message is available.");
    const history = await fixture.repository.listMessages(fixture.members.student.actor, { roomId: rooms.approve.id, expectedGeneration: member.membershipGeneration });
    assert.deepEqual(history.items.map(message => message.id), [current.message.id]);
    await list(student.page, "approve", "my-rooms");
    await student.page.getByRole("article").filter({ hasText: rooms.approve.name }).waitFor();
    await fixture.screenshot(student.page, "01-approved-membership-1440");
  });

  await scenario("B tutor decline creates no membership and records one terminal application", async () => {
    await request("declineRequest"); await manage(tutor.page, "declineRequest");
    const applicant = row(tutor.page, "Membership requests", fixture.name("student"));
    const response = await mutate(tutor.page, rooms.declineRequest.id, "decline-request", async () => {
      if (!await tutor.page.getByRole("alertdialog", { name: "Decline this request?", exact: true }).isVisible()) await applicant.getByRole("button", { name: "Decline", exact: true }).click();
      await confirm(tutor.page, "Decline this request?", "Decline request");
    });
    await succeeded(response, "declined"); await noHistory("declineRequest");
    assert.equal((await fixture.request(rooms.declineRequest.id))?.status, "declined");
    await list(student.page, "declineRequest");
    assert.equal(await student.page.getByRole("button", { name: "Request to join", exact: true }).count(), 0);
  });

  await scenario("C members cancel only their own pending request without admission", async () => {
    await request("cancelRequest"); await inbox(student.page);
    const application = row(student.page, "My membership requests", rooms.cancelRequest.name);
    const response = await mutate(student.page, rooms.cancelRequest.id, "cancel-request", () => application.getByRole("button", { name: "Cancel request", exact: true }).click());
    await succeeded(response, "cancelled"); await noHistory("cancelRequest");
    assert.equal((await fixture.request(rooms.cancelRequest.id))?.status, "cancelled");
    await manage(tutor.page, "cancelRequest");
    assert.equal(await region(tutor.page, "Membership requests").getByRole("button", { name: "Approve", exact: true }).count(), 0);
  });

  await scenario("D private invitations require explicit acceptance and establish a fresh history boundary", async () => {
    await invite("accept"); await noHistory("accept");
    const members = await fixture.pool.query('SELECT count(*)::int AS amount FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [rooms.accept.id]);
    assert.equal(members.rows[0].amount, 1, "An outstanding invitation reserved or created membership.");
    await inbox(student.page);
    const invitation = row(student.page, "Received invitations", rooms.accept.name); await invitation.waitFor();
    assert((await invitation.innerText()).includes(rooms.accept.description!));
    assert(!(await invitation.innerText()).includes("Protected fictional history published before admission."));
    await fixture.screenshot(student.page, "02-private-invitation-1440");
    await goto(student.page, `${directory}/${rooms.accept.id}`, "This room is unavailable");
    assert(!(await student.page.locator("body").innerText()).includes(rooms.accept.name));
    await inbox(student.page); await respond("accept", "accept-invitation");
    const member = await fixture.member(rooms.accept.id); assert(member);
    assert.equal(member.membershipRole, "member"); assert.equal(member.historyStartSequence, "2");
    assert.equal((await fixture.invitation(rooms.accept.id))?.status, "accepted");
    await list(student.page, "accept", "my-rooms");
    await student.page.getByRole("article").filter({ hasText: rooms.accept.name }).waitFor();
  });

  await scenario("E declining an invitation records consent refusal without creating membership", async () => {
    await invite("declineInvitation"); await inbox(student.page);
    await respond("declineInvitation", "decline-invitation");
    assert.equal((await fixture.invitation(rooms.declineInvitation.id))?.status, "declined");
    await noHistory("declineInvitation");
  });

  await scenario("F manager revocation prevents the originally displayed invitation from being accepted", async () => {
    await invite("revoke");
    const original = await captureAccept("revoke");
    await manage(tutor.page, "revoke");
    const invitation = row(tutor.page, "Invitations", fixture.name("student"));
    const response = await mutate(tutor.page, rooms.revoke.id, "revoke-invitation", async () => {
      if (!await tutor.page.getByRole("alertdialog", { name: "Revoke this invitation?", exact: true }).isVisible()) await invitation.getByRole("button", { name: "Revoke invitation", exact: true }).click();
      await confirm(tutor.page, "Revoke this invitation?", "Revoke invitation");
    });
    await succeeded(response, "revoked");
    const rejected = await post(student.context, rooms.revoke.id, "accept-invitation", original);
    assert.equal(rejected.status(), 409);
    assert.equal((await fixture.invitation(rooms.revoke.id))?.status, "revoked");
    await noHistory("revoke");
  });

  await scenario("G another account cannot view or accept a recipient's private invitation", async () => {
    await invite("isolation");
    const original = await captureAccept("isolation");
    const guardian = await fixture.signIn("guardian");
    await inbox(guardian.page);
    const html = await guardian.context.request.get(fixture.web.origin + invitations);
    assert.equal(html.status(), 200);
    for (const body of [await guardian.page.locator("body").innerText(), await html.text()]) for (const forbidden of [rooms.isolation.name, rooms.isolation.description!, fixture.members.student.email, fixture.members.student.identityId]) assert(!body.includes(forbidden), "An unrelated account received private invitation information.");
    const refused = await post(guardian.context, rooms.isolation.id, "accept-invitation", original);
    assert.equal(refused.status(), 409);
    assert.equal(await fixture.member(rooms.isolation.id, "guardian"), null);
    assert.equal(await fixture.member(rooms.isolation.id), null);
    assert.equal((await fixture.invitation(rooms.isolation.id))?.status, "pending");
    await inbox(student.page); await respond("isolation", "accept-invitation");
    assert.equal((await fixture.member(rooms.isolation.id))?.membershipStatus, "active");
    assert.equal(await fixture.member(rooms.isolation.id, "guardian"), null);
  });

  await scenario("H current administrator suspension defeats an earlier acceptance capability", async () => {
    await invite("suspend"); const original = await captureAccept("suspend");
    const before = await fixture.room(rooms.suspend.id);
    await fixture.repository.changeRoomStatus(fixture.members.admin.actor, { roomId: before.id, expectedVersion: before.version, status: "suspended" });
    const refused = await post(student.context, rooms.suspend.id, "accept-invitation", original);
    assert([403, 404, 409].includes(refused.status()));
    assert(!(await refused.text()).includes(before.name));
    await noHistory("suspend");
    await inbox(student.page);
    assert(!(await region(student.page, "Received invitations").innerText()).includes(before.name));
    assert.equal(await region(student.page, "Received invitations").getByRole("button", { name: "Accept invitation", exact: true }).count(), 0);
  });

  await scenario("I mobile approval and invitation controls support keyboard confirmation without overflow", async () => {
    await student.page.setViewportSize({ width: 375, height: 1000 });
    await tutor.page.setViewportSize({ width: 375, height: 1000 });
    await list(student.page, "mobileRequest");
    const requestButton = student.page.getByRole("button", { name: "Request to join", exact: true });
    await requestButton.focus();
    const submitted = await mutate(student.page, rooms.mobileRequest.id, "request", () => student.page.keyboard.press("Enter"));
    await succeeded(submitted, "pending"); await noHistory("mobileRequest");
    await manage(tutor.page, "mobileRequest");
    const applicant = row(tutor.page, "Membership requests", fixture.name("student"));
    const approveButton = applicant.getByRole("button", { name: "Approve", exact: true });
    await approveButton.focus(); await tutor.page.keyboard.press("Enter");
    const dialog = tutor.page.getByRole("alertdialog", { name: "Approve this request?", exact: true }); await dialog.waitFor();
    await tutor.page.keyboard.press("Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement)));
    await noOverflow(tutor.page); await fixture.screenshot(tutor.page, "03-mobile-approval-375");
    await tutor.page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
    await untilTutor(() => approveButton.evaluate(node => node === document.activeElement), "Closing approval confirmation lost keyboard focus.");
    await approve("mobileRequest");
    await invite("mobileInvitation", "guardian");
    const guardian = await fixture.signIn("guardian"); await guardian.page.setViewportSize({ width: 375, height: 1000 });
    await inbox(guardian.page); await noOverflow(guardian.page);
    await fixture.screenshot(guardian.page, "04-mobile-invitation-375");
    const accepted = row(guardian.page, "Received invitations", rooms.mobileInvitation.name).getByRole("button", { name: "Accept invitation", exact: true });
    await accepted.focus();
    const response = await mutate(guardian.page, rooms.mobileInvitation.id, "accept-invitation", () => guardian.page.keyboard.press("Enter"));
    await succeeded(response, "accepted");
    assert.equal((await fixture.member(rooms.mobileInvitation.id, "guardian"))?.membershipRole, "member");
    for (const width of [320, 768, 1440]) {
      await guardian.page.setViewportSize({ width, height: 1000 }); await inbox(guardian.page); await noOverflow(guardian.page);
    }
  });
  assert.equal(fixture.diagnostics.pageErrors, 0, "Invitation workflows emitted uncaught JavaScript errors.");
  assert.equal(fixture.directoryPageErrors.length, 0);
});
