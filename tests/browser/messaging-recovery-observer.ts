import assert from "node:assert/strict";
import type { Page, Request as BrowserRequest, Route } from "playwright-core";
import { isMessagingSyncResponse, messagingSyncCursorHeader, type MessagingSyncResponse } from "../../shared/messaging-sync.js";
import { messagingExpectedUserHeader } from "../../shared/messaging.js";
import { authorizedDraft, bounded, until } from "./messaging-browser-fixture.js";
import { withBrowserCleanup } from "./browser-test-cleanup.js";

export function observeRecoveryRequests(page: Page) {
  const active = new Set<BrowserRequest>();
  const requestNumbers = new WeakMap<BrowserRequest, number>();
  const bodies = new Set<Promise<void>>();
  const pages: { requestNumber: number; requestCursor: string | undefined; expectedUser: string | undefined; response: MessagingSyncResponse }[] = [];
  const statistics = { requests: 0, maximumActive: 0, responses: {} as Record<string, number>, navigationEvents: 0, fullReconciliations: 0, maximumPageSize: 0, invalidBodies: 0 };
  const request = (value: BrowserRequest) => {
    if (new URL(value.url()).pathname !== "/api/messaging/sync") return;
    statistics.requests++; requestNumbers.set(value, statistics.requests); active.add(value); statistics.maximumActive = Math.max(statistics.maximumActive, active.size);
  };
  const response = (value: import("playwright-core").Response) => {
    if (new URL(value.url()).pathname !== "/api/messaging/sync") return;
    active.delete(value.request()); statistics.responses[value.status()] = (statistics.responses[value.status()] ?? 0) + 1;
    if (value.status() !== 200) return;
    const body = bounded(value.json(), "A browser recovery response did not finish.").then((data: unknown) => {
      if (!isMessagingSyncResponse(data)) { statistics.invalidBodies++; return; }
      statistics.fullReconciliations += data.requiresFullSync ? 1 : 0; statistics.maximumPageSize = Math.max(statistics.maximumPageSize, data.changes.length);
      if (pages.length === 200) pages.shift();
      pages.push({ requestNumber: requestNumbers.get(value.request()) ?? 0, requestCursor: value.request().headers()[messagingSyncCursorHeader.toLowerCase()], expectedUser: value.request().headers()[messagingExpectedUserHeader.toLowerCase()], response: data });
    }, () => { statistics.invalidBodies++; }).finally(() => { bodies.delete(body); });
    bodies.add(body);
  };
  const failed = (value: BrowserRequest) => { active.delete(value); };
  const navigated = (frame: import("playwright-core").Frame) => { if (frame === page.mainFrame()) statistics.navigationEvents++; };
  page.on("request", request); page.on("response", response); page.on("requestfailed", failed); page.on("framenavigated", navigated);
  return { statistics, pages, active: () => active.size, parsing: () => bodies.size, async dispose() { page.off("request", request); page.off("response", response); page.off("requestfailed", failed); page.off("framenavigated", navigated); await Promise.all(bodies); } };
}

export async function recoveryReady(member: { recovery: ReturnType<typeof observeRecoveryRequests> }, options?: { afterRequest: number }) {
  await until(() => {
    const pages = member.recovery.pages;
    const last = pages.at(-1);
    if (!last || member.recovery.active() !== 0 || member.recovery.parsing() !== 0 || last.response.requiresFullSync || last.response.hasMore || last.response.changes.length !== 0) return false;
    const eligible = pages.filter((page) => page.requestNumber > (options?.afterRequest ?? -1));
    return eligible.some((page, index) => index > 0 && page.requestCursor === eligible[index - 1].response.nextCursor);
  }, "The authenticated snapshot and its actual post-application successor did not become ready.");
  assert.equal(member.recovery.statistics.invalidBodies, 0);
}

// Setup only: never call this after the controlled loss/failure under test.
export async function prepareWorkspaceSnapshot(member: { page: Page; recovery: ReturnType<typeof observeRecoveryRequests> }, expectedDraft?: string) {
  const pattern = "**/api/messaging/sync?*";
  let armed = false; let claimed = false; let held = false; let before = 0; let heldRequest = 0;
  let release!: () => void; let operation: Promise<void> | undefined; let failure: unknown; let failureReported = false;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const handler = async (route: Route) => {
    if (!armed || claimed || route.request().method() !== "GET") return route.fallback();
    claimed = true;
    let actual: Awaited<ReturnType<Route["fetch"]>> | undefined; let fulfilled = false;
    operation = withBrowserCleanup(async () => {
      actual = await route.fetch({ timeout: 10_000 });
      assert.equal(actual.status(), 200, "The real setup recovery response was not successful.");
      heldRequest = member.recovery.statistics.requests;
      assert.equal(heldRequest, before + 1, "The setup gate did not hold the exact next actual recovery request.");
      held = true; await gate;
      await route.fulfill({ response: actual }); fulfilled = true;
    }, [
      { name: "claimed setup recovery request", run: async () => { if (fulfilled) return; try { await bounded(route.abort("failed"), "The owned setup recovery request did not abort.", 1_000); } catch { /* Best effort for this owned route; preserve the original failure. */ } } },
      { name: "setup recovery response buffer", run: () => actual?.dispose() },
    ]);
    // Observe route failures immediately and propagate them from the owning
    // setup operation/cleanup rather than an unhandled routing callback.
    await operation.catch((error: unknown) => { failure = error; });
  };
  await member.page.route(pattern, handler);
  return withBrowserCleanup(async () => {
    await until(() => member.recovery.active() === 0 && member.recovery.parsing() === 0, "The previous recovery request did not settle before the controlled setup snapshot.");
    before = member.recovery.statistics.requests; armed = true;
    await member.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await until(() => { if (failure !== undefined) { failureReported = true; throw failure; } return held; }, "The exact next real setup recovery response was not held.");
    // The second deliberate setup refresh is made while the real response is
    // unavailable to the client. Its full revision must therefore be applied
    // after that response, followed by a genuinely new linked checkpoint.
    await member.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    release();
    assert(operation);
    try { await bounded(operation, "The real setup recovery route did not finish."); }
    catch (error) { failureReported = true; throw error; }
    await recoveryReady(member, { afterRequest: before });
    const applied = member.recovery.pages.find((page) => page.requestNumber === heldRequest);
    assert(applied && member.recovery.pages.some((page) => page.requestNumber > heldRequest && page.requestCursor === applied.response.nextCursor), "The held setup response did not receive its actual post-application successor.");
    if (expectedDraft !== undefined) await authorizedDraft(member.page, expectedDraft);
    return { requests: member.recovery.statistics.requests, pages: member.recovery.pages.length, postApplicationSuccessor: true, beforeRequest: before, heldRequest, deliberateRefreshClicks: 2 };
  }, [
    { name: "setup recovery response gate", run: () => { armed = false; release(); } },
    { name: "setup recovery response handler", run: async () => { if (!operation) return; try { await bounded(operation, "The real setup recovery route did not settle during cleanup."); } catch (error) { if (!failureReported || error !== failure) throw error; } } },
    { name: "setup recovery response route", run: () => member.page.unroute(pattern, handler) },
  ]);
}
