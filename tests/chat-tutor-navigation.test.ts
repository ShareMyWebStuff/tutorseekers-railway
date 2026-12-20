import assert from "node:assert/strict";
import { test } from "node:test";
import { runTutorNavigation, tutorHeadingOrRateLimit, tutorNavigationResponses } from "./browser/chat-tutor-navigation";

const origin = "http://localhost:3000", authorityPath = "/api/tutor/chat-rooms/authority";
const response = (status: number, path = authorityPath, source = origin, method = "GET") => ({ status: () => status, url: () => source + path, request: () => ({ method: () => method }) });
const once = async (condition: () => boolean | Promise<boolean>, _message: string, timeout: number) => { assert.equal(timeout, 20_000); assert(await condition()); };

test("a masked tutor heading yields to its observed quota deadline before a fresh authorised navigation", async () => {
  const events: string[] = []; let navigations = 0, deadlineHonoured = false;
  await runTutorNavigation(async () => {
    const state = tutorNavigationResponses<ReturnType<typeof response>>(origin, authorityPath); navigations++;
    if (!deadlineHonoured) state.receive(response(429)); else state.receive(response(200));
    const limited = await tutorHeadingOrRateLimit(async () => { events.push("heading"); assert(deadlineHonoured, "A masked heading must not be required ahead of the observed retry deadline."); return true; }, () => state.limited, once);
    if (limited) return limited;
    assert.equal(state.authority?.status(), 200); events.push("authorised"); return undefined;
  }, async received => { assert.equal(received.status(), 429); events.push("deadline"); deadlineHonoured = true; });
  assert.equal(navigations, 2); assert.deepEqual(events, ["deadline", "heading", "authorised"]);
});

test("later authority success cannot erase a previously observed same-navigation deadline", () => {
  const state = tutorNavigationResponses<ReturnType<typeof response>>(origin, authorityPath), limited = response(429), success = response(200);
  state.receive(limited); state.receive(success); assert.equal(state.authority, success); assert.equal(state.limited, limited); assert.equal(state.limitSource, "authority");
});

test("a newer authority denial or unrelated failure cannot be hidden behind an older quota", () => {
  for (const status of [401, 403, 404, 503]) {
    const state = tutorNavigationResponses<ReturnType<typeof response>>(origin, authorityPath), current = response(status);
    state.receive(response(429)); state.receive(current);
    assert.equal(state.authority, current); assert.equal(state.limited, undefined);
  }
});

test("an authenticated ready heading succeeds once without another navigation or retry", async () => {
  let attempts = 0, retries = 0;
  await runTutorNavigation(async () => { attempts++; assert.equal(await tutorHeadingOrRateLimit(async () => true, () => undefined, once), undefined); return undefined; }, async () => { retries++; });
  assert.equal(attempts, 1); assert.equal(retries, 0);
});

test("unrelated origins, methods and non-quota failures cannot authorise a navigation retry", async () => {
  const state = tutorNavigationResponses<ReturnType<typeof response>>(origin, authorityPath);
  for (const item of [response(429, authorityPath, "http://unrelated.example"), response(429, authorityPath, origin, "POST"), response(503), response(429, "/api/other")]) state.receive(item);
  assert.equal(state.limited, undefined); const failure = new Error("The expected heading remained unavailable after an unrelated service failure.");
  let attempts = 0, retries = 0;
  await assert.rejects(runTutorNavigation(async () => { attempts++; throw failure; }, async () => { retries++; }), error => error === failure);
  assert.equal(attempts, 1); assert.equal(retries, 0);
});

test("the existing three-attempt quota budget remains bounded and never resets application limits", async () => {
  let attempts = 0, deadlines = 0;
  await assert.rejects(runTutorNavigation(async () => { attempts++; return response(429); }, async () => { deadlines++; }), /bounded safe navigation budget/);
  assert.equal(attempts, 3); assert.equal(deadlines, 3);
});

test("a changed identity or failed authority assertion propagates without automatic navigation", async () => {
  let attempts = 0, retries = 0; const failure = new Error("The current authority scope differs from the retained document.");
  await assert.rejects(runTutorNavigation(async () => { attempts++; throw failure; }, async () => { retries++; }), error => error === failure);
  assert.equal(attempts, 1); assert.equal(retries, 0);
});

test("session quota observation takes precedence over requiring a hidden heading", async () => {
  const state = tutorNavigationResponses<ReturnType<typeof response>>(origin, authorityPath), limited = response(429, "/api/auth/get-session"); state.receive(limited);
  assert.equal(state.limitSource, "session"); assert.equal(await tutorHeadingOrRateLimit(async () => { throw new Error("The hidden heading was required too early."); }, () => state.limited, once), limited);
});
