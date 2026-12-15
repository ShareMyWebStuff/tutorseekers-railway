import assert from "node:assert/strict";
import type { Locator, Page } from "playwright-core";

export type AccountPageControls = Readonly<{ form: Locator; email: Locator; password: Locator; submit: Locator }>;

async function untilReady(condition: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 20_000;
  while (!await condition()) {
    assert(Date.now() < deadline, description);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

// Only a fresh blank page starts a navigation here. Sign-out callers observe
// their own response/navigation first; an existing account document is awaited.
// Visible role anchors exclude Account forms preserved by Cache Components.
export async function waitForAccountPageReady(page: Page, web: URL, options: { signedOut?: boolean } = {}): Promise<AccountPageControls> {
  let phase = "account-origin";
  try {
    assert(!web.username && !web.password && ["http:", "https:"].includes(web.protocol), "The account fixture origin is invalid.");
    if (page.url() === "about:blank") await page.goto(new URL("/account", web).href, { waitUntil: "domcontentloaded" });
    else assert(new URL(page.url()).origin === web.origin, "Account readiness encountered an unexpected origin.");
    phase = "account-navigation";
    await page.waitForURL((url) => url.origin === web.origin && url.pathname === "/account", { waitUntil: "domcontentloaded" });
    phase = "visible-account-form";
    const submit = page.getByRole("button", { name: /^(?:Sign in with email|Create account with email)$/ });
    await submit.waitFor({ state: "visible" });
    const form = submit.locator("xpath=ancestor::form[1]");
    assert.equal(await form.count(), 1, "The visible account submit control did not identify one form.");
    const email = form.getByLabel("Email", { exact: true }); const password = form.getByLabel("Password", { exact: true });
    await email.waitFor({ state: "visible" }); await password.waitFor({ state: "visible" });
    await untilReady(async () => await email.isEditable() && await password.isEditable() && await submit.isEnabled() && await form.getAttribute("aria-busy") !== "true", "The visible account form did not become usable.");
    assert(await page.evaluate(() => navigator.onLine), "The account fixture is still offline.");
    if (options.signedOut !== false) {
      phase = "signed-out-interface";
      const header = page.locator("header");
      await untilReady(async () => await header.getByRole("link", { name: "Sign In", exact: true }).isVisible() && await header.getByRole("link", { name: "Dashboard", exact: true }).count() === 0 && await header.getByRole("link", { name: /^Messages/ }).count() === 0 && await header.getByRole("button", { name: "Sign Out", exact: true }).count() === 0, "The signed-out account interface did not finish clearing authenticated navigation.");
      phase = "authoritative-signed-out-session";
      // One actual browser request, not repeated auth polling. Only booleans
      // leave the browser, even when an unexpected active session is returned.
      const session = await page.evaluate(async () => {
        const response = await fetch("/api/auth/get-session?disableCookieCache=true", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10_000) });
        const value: unknown = await response.json();
        return { status: response.status, anonymous: value === null, online: navigator.onLine };
      });
      assert.equal(session.status, 200, "Authoritative signed-out session verification did not succeed.");
      assert(session.online && session.anonymous, "The account form is not backed by an authoritative signed-out session.");
    }
    return { form, email, password, submit };
  } catch (error) {
    const current = new URL(page.url());
    console.log("Sanitized account readiness failure:", { phase, expectedOrigin: web.origin, originMatches: current.origin === web.origin, accountPath: current.pathname === "/account", pageClosed: page.isClosed(), browserVersion: page.context().browser()?.version() ?? "unavailable" });
    throw error;
  }
}
