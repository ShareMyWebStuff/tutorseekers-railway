import assert, { AssertionError } from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { Page, Response, Route } from "playwright-core";
import { waitForAccountPageReady, type AccountPageControls } from "./account-page-readiness.js";

/** Chat fixture sign-in starts only after an actual authoritative anonymous
 * session check. An observed auth rate limit may retry the blank account page;
 * no populated management page or successful sign-in is repeated here. */
export async function waitForManagementAccountReady(page: Page, web: URL): Promise<AccountPageControls> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let limited: Response | undefined;
    const received = (response: Response) => {
      const address = new URL(response.url());
      if (address.origin === web.origin && address.pathname === "/api/auth/get-session"
        && response.request().method() === "GET" && response.status() === 429) limited = response;
    };
    page.on("response", received);
    try {
      return await waitForAccountPageReady(page, web);
    } catch (error) {
      const authoritativeLimit = error instanceof AssertionError && error.actual === 429 && error.expected === 200
        && error.message.includes("Authoritative signed-out session verification did not succeed.");
      if (!limited || !authoritativeLimit || attempt === 3) throw error;
      const current = new URL(page.url());
      assert(current.origin === web.origin && current.pathname === "/account", "Authentication retry must stay on the blank account page.");
      const raw = limited.headers()["retry-after"] ?? limited.headers()["x-retry-after"];
      assert(raw, "The observed authentication rate limit has no retry deadline.");
      const seconds = /^[0-9]+(?:\.[0-9]+)?$/.test(raw.trim())
        ? Number(raw)
        : Math.max(0, Math.ceil((Date.parse(raw) - Date.now()) / 1_000));
      assert(Number.isFinite(seconds) && seconds >= 0 && seconds <= 61, "The observed authentication retry deadline exceeds the bounded fixture budget.");
      console.log("Chat account readiness retry:", { attempt: attempt + 1, status: 429, retryAfterSeconds: seconds });
      await new Promise<void>(resolveDelay => setTimeout(resolveDelay, Math.max(1, seconds) * 1_000));
      await page.reload({ waitUntil: "domcontentloaded" });
    } finally {
      page.off("response", received);
    }
  }
  throw new Error("The bounded chat account-readiness retry budget was exhausted.");
}

/** The application still performs the successful current-session check against
 * the real server. Only one operational failure response is injected. */
export async function recoverManagementAuthority(
  page: Page,
  authorityPath: string,
  status: 429 | 503,
  whileUnavailable?: () => Promise<void>,
) {
  const description = page.getByLabel("Description", { exact: false });
  const expected = await description.inputValue();
  const field = await description.elementHandle();
  const form = await description.evaluateHandle(node => node.closest("form"));
  assert(field);
  const origin = new URL(page.url()).origin;
  const url = `${origin}${authorityPath}**`;
  let failed = false;
  let failureStarted = 0;
  let successfulRequestStarted = 0;
  let mutationRequests = 0;
  let accepted: Response | undefined;
  const observed = (request: import("playwright-core").Request) => {
    if (new URL(request.url()).pathname.startsWith(authorityPath.replace(/\/authority$/, ""))
      && ["POST", "PATCH"].includes(request.method())) mutationRequests++;
  };
  const handler = async (route: Route) => {
    if (!failed) {
      failed = true;
      failureStarted = performance.now();
      await route.fulfill({ status, headers: {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-store",
        ...(status === 429 ? { "Retry-After": "1" } : {}),
      }, body: JSON.stringify({ error: { code: status === 429 ? "RATE_LIMITED" : "UNAVAILABLE" } }) });
      return;
    }
    successfulRequestStarted = performance.now();
    await route.continue();
  };
  const received = (response: Response) => {
    if (failed && new URL(response.url()).pathname === authorityPath && response.status() === 200) accepted = response;
  };
  await page.route(url, handler);
  page.on("request", observed);
  page.on("response", received);
  try {
    const rejected = page.waitForResponse(response => new URL(response.url()).pathname === authorityPath && response.status() === status);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("tutorseekers:authentication-invalidation", { detail: { version: 1, action: "revalidate" } })));
    await rejected;
    await page.getByRole("status").filter({ hasText: "We couldn't check your access just now." }).waitFor();
    assert(await field.evaluate(node => node.isConnected && node.getClientRects().length === 0 && Boolean(node.closest("[inert]"))));
    assert(await field.evaluate(node => Boolean(node.closest('[aria-hidden="true"]'))));
    assert(!await description.isVisible());
    const retry = page.getByRole("button", { name: "Retry access check", exact: true });
    assert.equal(await retry.isDisabled(), status === 429);
    await page.keyboard.press("Tab");
    assert(await form.evaluate(node => node instanceof HTMLFormElement && !node.contains(document.activeElement)));
    await form.evaluate(node => {
      if (!(node instanceof HTMLFormElement)) throw new Error("The retained management form is unavailable.");
      node.requestSubmit();
    });
    if (whileUnavailable) await whileUnavailable();
    if (status === 503) await retry.click();
    // A real server-side rate deadline may also be encountered by recovery;
    // retain the same page/form while the bounded client retry honours it.
    await description.waitFor({ state: "visible", timeout: 90_000 });
    assert(accepted && accepted.status() === 200, "Recovery must use a real successful authority response.");
    assert.equal(await description.inputValue(), expected);
    assert(await field.evaluate(node => node.isConnected && node === document.querySelector("#description")), "Temporary recovery replaced the controlled form field.");
    assert.equal(mutationRequests, 0, "A masked management form submitted a mutation.");
    if (status === 429) assert(successfulRequestStarted - failureStarted >= 1_000, "Authority recovery ignored Retry-After.");
  } finally {
    page.off("request", observed);
    page.off("response", received);
    await page.unroute(url, handler);
    await field.dispose();
    await form.dispose();
  }
}
