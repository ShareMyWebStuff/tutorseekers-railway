import type { Page, Route } from "playwright-core";
import { frames, until } from "./messaging-browser-fixture.js";

type Gate = { wait(): Promise<void>; release(): void; completed(): Promise<void>; dispose(): Promise<void> };

/** Hold two actual HTTP authorities without shadowing another route handler. */
export async function holdMessagingAuthority(page: Page, pattern: string): Promise<{ old: Gate; denied: Gate }> {
  let releaseOld!: () => void;
  let releaseDenied!: () => void;
  const oldPromise = new Promise<void>((resolve) => { releaseOld = resolve; });
  const deniedPromise = new Promise<void>((resolve) => { releaseDenied = resolve; });
  const old = { held: 0, settled: 0 };
  const denied = { held: 0, settled: 0 };
  const handler = async (route: Route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.continue();
    const response = await route.fetch();
    const emptySearch = !(request.headers()["x-messaging-search"] ?? "");
    const gate = response.status() === 404 ? denied : response.status() === 200 && emptySearch ? old : null;
    if (gate) {
      gate.held++;
      // Hold every denial, including the filtered check after search changes.
      // A different request must not bypass the intended authority barrier.
      await (gate === old ? oldPromise : deniedPromise);
    }
    try { await route.fulfill({ response }); }
    catch { /* Superseded browser ownership can cancel the actual response. */ }
    finally { if (gate) gate.settled++; }
  };
  await page.route(pattern, handler);
  let disposed = false;
  let disposal: Promise<void> | null = null;
  const dispose = async () => {
    releaseOld(); releaseDenied();
    if (disposed) return;
    if (!disposal) disposal = page.unroute(pattern, handler).then(() => { disposed = true; }, (error: unknown) => { disposal = null; throw error; });
    await disposal;
  };
  return {
    old: {
      release: releaseOld,
      wait: () => until(() => old.held > 0, "The actual authorised selected-summary response was not captured."),
      async completed() { await until(() => old.settled === old.held, "The old authorised summary response handlers did not settle."); await frames(page); },
      dispose,
    },
    denied: {
      release: releaseDenied,
      wait: () => until(() => denied.held > 0, "The actual denied selected-summary response was not captured."),
      async completed() { await until(() => denied.settled === denied.held, "The denied summary response handlers did not settle."); await frames(page); },
      dispose,
    },
  };
}
