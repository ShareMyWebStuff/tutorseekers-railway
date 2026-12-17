import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type Page, type WebSocketRoute } from "playwright-core";
import { performanceRetryAfter } from "./client.js";
import type { PerformanceContext } from "./context.js";
import type { preparePerformanceCohort } from "./runner.js";
import { historyWindowLimit } from "../../src/lib/messaging/client/live-state.js";

const requestCounts = () => ({ history: 0, list: 0, unread: 0, receipts: 0, ticket: 0, assets: 0, other: 0, admissionRejected: 0, cancelledRequests: 0 });
const failureCounts = () => ({ unexpectedRequests: 0, unexpectedApiResponses: 0, requestFailures: 0, externalRequests: 0, pageErrors: 0 });
type DomAudit = Readonly<{ renderedRows: number; uniqueIds: number; duplicateIds: number; invalidSequences: number; nonIncreasingSequences: number }>;
type ViewportAudit = { viewport: { width: number; height: number }; requestCounts: ReturnType<typeof requestCounts>; failures: ReturnType<typeof failureCounts>; lastDomAudit: DomAudit | null; peakRenderedMessages: number; olderPages: number; initialRenderMs: number | null; incomingDomMs: number | null; composerFocused: boolean | null; composerValueLength: number | null; geometry: { viewport: number; content: number } | null; websocketConnectionsObserved: number; unexpectedWebsocketOrigins: number };
type BrowserFailure = Readonly<{ phase: string; check: string; category: "cancelled" | "correctness-assertion-failed" | "browser-operation-failed" }>;
export type BrowserMessageRow = Readonly<{ id: string; sequence: string }>;
type SnapshotOptions = Readonly<{ previousFirstId?: string | null; requiredId?: string }>;

// Standalone browser-realm callback: copy attributes in the same synchronous
// read that establishes nonempty readiness. Access fences may remove rows on
// the next render, so a separate attached-LI wait cannot own this snapshot.
export function collectBrowserMessageSnapshot(options: SnapshotOptions): BrowserMessageRow[] | false {
  const list = document.querySelector<HTMLElement>('ol[aria-label="Conversation messages"]');
  if (!list || getComputedStyle(list).visibility === "hidden") return false;
  const rectangle = list.getBoundingClientRect(); if (rectangle.width <= 0 || rectangle.height <= 0) return false;
  const rows = Array.from(list.querySelectorAll<HTMLElement>("li[data-message-id]")).map(node => ({ id: node.dataset.messageId!, sequence: node.dataset.messageSequence! }));
  if (!rows.length || options.previousFirstId !== undefined && rows[0].id === options.previousFirstId || options.requiredId !== undefined && !rows.some(row => row.id === options.requiredId)) return false;
  return rows;
}

export async function waitForBrowserMessageSnapshot(page: Pick<Page, "waitForFunction">, timeoutMs: number, options: SnapshotOptions = {}) {
  assert(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30000, "browser-existing-readiness-deadline");
  const handle = await page.waitForFunction(collectBrowserMessageSnapshot, options, { timeout: timeoutMs });
  try { return await handle.jsonValue() as BrowserMessageRow[]; } finally { await handle.dispose(); }
}

export async function guardBrowserWebSocket(route: Pick<WebSocketRoute, "url" | "connectToServer" | "close">, allowedOrigins: readonly string[], denied: () => void) {
  let allowed = false;
  try {
    const url = new URL(route.url());
    if (["ws:", "wss:"].includes(url.protocol) && !url.username && !url.password && !url.hash) {
      url.protocol = url.protocol === "wss:" ? "https:" : "http:"; allowed = allowedOrigins.includes(url.origin);
    }
  } catch { /* Malformed targets fail closed without retaining their URL. */ }
  if (!allowed) { denied(); await route.close({ code: 1008, reason: "Owned realtime origin required." }); return false; }
  // Installed Playwright dispatches this into the originating frame and calls
  // new NativeWebSocket(originalURL, originalProtocols). No header/auth rewrite
  // or message handler is installed; both directions retain default forwarding.
  route.connectToServer(); return true;
}

export async function runBrowserPerformance(context: PerformanceContext, cohort: Awaited<ReturnType<typeof preparePerformanceCohort>>) {
  const samples: unknown[] = [], hot = context.handle.dataset.hotConversation;
  let browser: Browser | undefined, browserVersion: string | undefined, phase = "browser-executable", check = "browser-installed-executable";
  let failure: BrowserFailure | undefined, lastViewportAudit: ViewportAudit | null = null, websocketOriginFailed = false, browserClosed = false;
  const stage = (nextPhase: string, nextCheck = nextPhase) => { phase = nextPhase; check = nextCheck; };
  const failed = (error: unknown, failedPhase = phase, failedCheck = check) => { failure ??= { phase: failedPhase, check: failedCheck, category: context.signal.aborted ? "cancelled" : error instanceof assert.AssertionError ? "correctness-assertion-failed" : "browser-operation-failed" }; };
  try {
  const candidates = [process.env.PERF_BROWSER_EXECUTABLE, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].filter((value): value is string => !!value);
  let executablePath: string | undefined; for (const candidate of candidates) { try { await access(candidate); executablePath = candidate; break; } catch { /* Try installed browsers, never download a browser. */ } }
  assert(executablePath, "browser-installed-executable");
  stage("browser-launch"); browser = await chromium.launch({ executablePath, headless: true });
  const recipient = context.handle.dataset.actors.find(actor => actor.userId === hot.recipientUserId)!, sender = cohort.clients.get(hot.senderUserId)!;
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 320, height: 850 }]) {
      stage("viewport-setup");
      const counts = requestCounts(), failures = failureCounts(), ws = { connections: 0 };
      lastViewportAudit = { viewport, requestCounts: counts, failures, lastDomAudit: null, peakRenderedMessages: 0, olderPages: 0, initialRenderMs: null, incomingDomMs: null, composerFocused: null, composerValueLength: null, geometry: null, websocketConnectionsObserved: 0, unexpectedWebsocketOrigins: 0 };
      const owned: BrowserContext = await browser.newContext({ viewport });
      try {
        await owned.route("**/*", route => { const url = new URL(route.request().url()); if ([context.config.webOrigin, ...context.config.realtimeOrigins].includes(url.origin) || ["data:", "blob:"].includes(url.protocol)) return route.continue(); failures.externalRequests++; return route.abort(); });
        await owned.routeWebSocket(/.*/, route => guardBrowserWebSocket(route, context.config.realtimeOrigins, () => { websocketOriginFailed = true; failures.externalRequests++; lastViewportAudit!.unexpectedWebsocketOrigins++; }));
        stage("credential-authentication", "browser-credential-authentication");
        for (let attempt = 0; ; attempt++) {
          const response = await owned.request.post(`${context.config.webOrigin}/api/auth/sign-in/email`, { headers: { Origin: context.config.webOrigin }, data: { email: recipient.email, password: context.handle.password } });
          if (response.status() === 429 && attempt < 10) { const wait = performanceRetryAfter(response.headers()["retry-after"] ?? null); await response.dispose(); await pause(wait, undefined, { signal: context.signal }); continue; }
          assert.equal(response.status(), 200, "browser-credential-authentication"); await response.dispose(); break;
        }
        const page = await owned.newPage();
        page.on("pageerror", () => failures.pageErrors++);
        page.on("request", request => { const path = new URL(request.url()).pathname; if (/\/api\/messaging\/conversations\/[^/]+\/messages$/.test(path)) counts.history++; else if (path === "/api/messaging/conversations") counts.list++; else if (path.includes("unread-count")) counts.unread++; else if (path.includes("receipts")) counts.receipts++; else if (path === "/api/realtime/ticket") counts.ticket++; else if (path.startsWith("/_next/") || /\.(?:png|svg|woff2?)$/.test(path)) counts.assets++; else counts.other++; });
        page.on("response", response => { const status = response.status(), path = new URL(response.url()).pathname; if (status === 429) counts.admissionRejected++; else if (status >= 500) failures.unexpectedRequests++; else if (status >= 400 && (path.startsWith("/api/messaging/") || path.startsWith("/api/realtime/"))) failures.unexpectedApiResponses++; });
        page.on("requestfailed", request => { const reason = request.failure()?.errorText ?? ""; if (/ERR_ABORTED|NS_BINDING_ABORTED/.test(reason)) counts.cancelledRequests++; else failures.requestFailures++; });
        page.on("websocket", socket => {
          const url = new URL(socket.url()); url.protocol = url.protocol === "wss:" ? "https:" : "http:";
          try { assert(context.config.realtimeOrigins.includes(url.origin), "browser-websocket-origin"); }
          catch { websocketOriginFailed = true; if (lastViewportAudit) lastViewportAudit.unexpectedWebsocketOrigins++; return; }
          ws.connections++; if (lastViewportAudit) lastViewportAudit.websocketConnectionsObserved = ws.connections;
        });
        await page.addInitScript(() => {
          const state = { supported: false, count: 0, totalMs: 0, maximumMs: 0 };
          (window as Window & { __performanceLongTasks?: typeof state }).__performanceLongTasks = state;
          try { new PerformanceObserver(list => { for (const item of list.getEntries()) { state.count++; state.totalMs += item.duration; state.maximumMs = Math.max(state.maximumMs, item.duration); } }).observe({ type: "longtask", buffered: true }); state.supported = true; } catch { /* Unsupported remains explicit; zero observations are not inferred. */ }
        });
        stage("initial-navigation", "browser-first-message-body-attached");
        const began = performance.now(); await page.goto(`${context.config.webOrigin}/messages?conversation=${hot.id}`, { waitUntil: "domcontentloaded", timeout: 30000 });
        const list = page.getByRole("list", { name: "Conversation messages", exact: true });
        const initialRows = await waitForBrowserMessageSnapshot(page, 30000);
        const initialRenderMs = performance.now() - began;
        lastViewportAudit.initialRenderMs = initialRenderMs;
        const initialNavigation = await page.evaluate(() => ({ paints: performance.getEntriesByType("paint").map(item => ({ name: item.name, startTimeMs: item.startTime })), navigation: performance.getEntriesByType("navigation").map(item => ({ domContentLoadedMs: (item as PerformanceNavigationTiming).domContentLoadedEventEnd, durationMs: item.duration })) }));
        const audit = (rows: readonly BrowserMessageRow[]) => {
          const uniqueIds = new Set(rows.map(row => row.id)).size;
          const sequences = rows.map(row => { try { return BigInt(row.sequence); } catch { return null; } });
          let nonIncreasingSequences = 0;
          for (let index = 1; index < sequences.length; index++) if (sequences[index] !== null && sequences[index - 1] !== null && sequences[index]! <= sequences[index - 1]!) nonIncreasingSequences++;
          lastViewportAudit!.lastDomAudit = { renderedRows: rows.length, uniqueIds, duplicateIds: rows.length - uniqueIds, invalidSequences: sequences.filter(value => value === null).length, nonIncreasingSequences };
          check = "browser-rendered-history-window-bound"; assert(rows.length > 0 && rows.length <= historyWindowLimit, check);
          check = "browser-rendered-message-identifiers-unique"; assert.equal(rows.length, uniqueIds, check);
          check = "browser-message-sequence-order";
          for (let index = 1; index < rows.length; index++) assert(BigInt(rows[index].sequence) > BigInt(rows[index - 1].sequence), check);
          return rows.length;
        };
        stage("initial-dom-audit");
        let peakRenderedMessages = audit(initialRows), olderPages = 0;
        lastViewportAudit.peakRenderedMessages = peakRenderedMessages;
        for (let index = 0; index < 8; index++) {
          stage("history-pagination", "browser-earlier-window-progress");
          const button = page.getByRole("button", { name: "Load earlier messages", exact: true }); if (!await button.isVisible()) break;
          const before = await list.locator("li[data-message-id]").first().getAttribute("data-message-id"); await button.click();
          const olderRows = await waitForBrowserMessageSnapshot(page, 20000, { previousFirstId: before });
          peakRenderedMessages = Math.max(peakRenderedMessages, audit(olderRows)); olderPages++;
          lastViewportAudit.peakRenderedMessages = peakRenderedMessages; lastViewportAudit.olderPages = olderPages;
        }
        // Return to the actual latest window before measuring a live DOM insert.
        stage("latest-window-navigation", "browser-latest-message-body-attached");
        await page.goto(`${context.config.webOrigin}/messages?conversation=${hot.id}`, { waitUntil: "domcontentloaded" }); await waitForBrowserMessageSnapshot(page, 30000);
        stage("live-dom-insertion", "browser-live-message-inserted-once");
        const liveStarted = performance.now(), sent = await sender.send(hot.id, "Synthetic browser reconciliation and bounded rendering message.");
        const liveRows = await waitForBrowserMessageSnapshot(page, 30000, { requiredId: sent.message.id }); assert.equal(liveRows.filter(row => row.id === sent.message.id).length, 1, check); const incomingDomMs = performance.now() - liveStarted;
        lastViewportAudit.incomingDomMs = incomingDomMs;
        stage("live-dom-audit");
        peakRenderedMessages = Math.max(peakRenderedMessages, audit(liveRows));
        lastViewportAudit.peakRenderedMessages = peakRenderedMessages;
        const reply = page.getByRole("textbox", { name: "Write a reply", exact: true });
        stage("composer-availability", "browser-composer-enabled-and-editable");
        await page.waitForFunction(() => {
          const element = document.querySelector('form[aria-label="Reply"] textarea');
          return element instanceof HTMLTextAreaElement && !element.disabled && !element.readOnly;
        }, undefined, { timeout: 30000 });
        stage("composer-focus", "browser-composer-focused");
        await reply.focus(); lastViewportAudit.composerFocused = await reply.evaluate(element => element === document.activeElement); assert(lastViewportAudit.composerFocused, check);
        stage("composer-keystroke", "browser-composer-single-keystroke");
        await reply.press("A"); const composerValue = await reply.inputValue(); lastViewportAudit.composerValueLength = composerValue.length; assert.equal(composerValue, "A", check);
        stage("viewport-geometry", "browser-no-horizontal-overflow");
        const geometry = await page.evaluate(() => ({ viewport: window.innerWidth, content: document.documentElement.scrollWidth })); lastViewportAudit.geometry = geometry; assert(geometry.content <= geometry.viewport + 1, check);
        const browserMetrics = await page.evaluate(() => { const state = (window as Window & { __performanceLongTasks?: { supported: boolean; count: number; totalMs: number; maximumMs: number } }).__performanceLongTasks; return { phase: "latest-window-live-reconciliation", longTasksSupported: state?.supported === true, longTasks: state?.supported ? state : null }; });
        stage("request-audit", "browser-no-unexpected-requests-or-page-errors");
        assert.equal(failures.externalRequests + failures.pageErrors + failures.unexpectedRequests + failures.unexpectedApiResponses + failures.requestFailures, 0, check);
        stage("websocket-audit", "browser-websocket-origin"); assert.equal(websocketOriginFailed, false, check);
        samples.push({ viewport, initialRenderMs, initialRenderScope: "navigation-to-first-real-message-body-DOM-attached", initialNavigation, incomingDomMs, peakRenderedMessages, historyWindowLimit, olderPages, requestCounts: counts, failures, websocketConnectionsObserved: ws.connections, connectionMode: ws.connections ? "websocket-observed" : "http-reconciliation-fallback", browserMetrics, duplicateRenderedMessages: 0, keyboardComposerUsable: true, keyboardMeasurementScope: "programmatic-focus-and-one-keystroke", keyboardTabNavigation: "not-measured", focusPreservation: "not-measured", caretSelectionPreservation: "not-measured", horizontalOverflow: false, scrollAnchorPreservation: "not-measured", browserProcessMemoryAndCpu: "not-measured" });
      } catch (error) { failed(error); }
      finally { try { await owned.close(); } catch (error) { failed(error, "viewport-cleanup", "browser-context-close"); } }
      if (failure) break;
    }
    stage("websocket-audit", "browser-websocket-origin"); assert.equal(websocketOriginFailed, false, check);
    stage("browser-version"); browserVersion = await browser.version();
  } catch (error) { failed(error); }
  finally { if (browser) { try { await browser.close(); browserClosed = true; } catch (error) { failed(error, "browser-cleanup", "browser-process-close"); } } }
  if (failure) return { partial: true, successful: false, correctnessVerification: "NOT VERIFIED", samples, failedPhase: failure.phase, failure, lastViewportAudit, browserClosed, datasetHistoryMessages: hot.messageCount, renderedDomMeasured: !!lastViewportAudit?.lastDomAudit, caretRevocationIssue: "not-resolved-by-this-workload" };
  return { browser: browserVersion, datasetHistoryMessages: hot.messageCount, samples, renderedDomMeasured: true, physicalMobileDevice: false, caretRevocationIssue: "not-resolved-by-this-workload", successful: true, correctnessVerification: "VERIFIED", browserClosed };
}
