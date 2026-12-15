import assert from "node:assert/strict";
import type { Page, Request as BrowserRequest } from "playwright-core";
import { isMessagingSyncResponse, messagingSyncCursorHeader, type MessagingSyncResponse } from "../../shared/messaging-sync.js";
import { messagingExpectedUserHeader } from "../../shared/messaging.js";
import { authorizedDraft, bounded, until } from "./messaging-browser-fixture.js";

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
  await until(() => member.recovery.active() === 0 && member.recovery.parsing() === 0, "The previous recovery request did not settle before the controlled setup snapshot.");
  const before = member.recovery.statistics.requests;
  await member.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
  await recoveryReady(member, { afterRequest: before });
  if (expectedDraft !== undefined) await authorizedDraft(member.page, expectedDraft);
  return { requests: member.recovery.statistics.requests, pages: member.recovery.pages.length, postApplicationSuccessor: true };
}
