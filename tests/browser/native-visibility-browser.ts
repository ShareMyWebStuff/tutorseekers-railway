import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { chromium, type Browser, type ConnectOverCDPTransport } from "playwright-core";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";

const delay = (milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds));
const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
async function deadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_done, fail) => {
      timer = setTimeout(() => fail(new Error("Native visibility cleanup exceeded its time limit.")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs: number, message: string) {
  const until = performance.now() + timeoutMs;
  while (!await check()) {
    if (performance.now() >= until) throw new Error(message);
    await delay(25);
  }
}
async function opened(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((done, fail) => {
    const complete = (error?: Error) => {
      clearTimeout(timer); socket.removeEventListener("open", onOpen); socket.removeEventListener("error", onError);
      if (error) fail(error); else done();
    };
    const onOpen = () => complete(), onError = () => complete(new Error("The owned native CDP transport did not open."));
    const timer = setTimeout(() => complete(new Error("The owned native CDP transport exceeded its deadline.")), 3_000);
    socket.addEventListener("open", onOpen, { once: true }); socket.addEventListener("error", onError, { once: true });
  });
}

/**
 * Playwright enables focus emulation on its own target session. Disabling it
 * on a separate newCDPSession does not undo that agent's forced visibility.
 * This public transport changes only that focus-enable command, leaving real
 * document visibility, native events, authentication and all other CDP intact.
 */
export async function launchNativeVisibilityBrowser(executablePath: string): Promise<{
  browser: Browser;
  close(): Promise<void>;
  getDiagnostics(): Readonly<{ focusCommandsRewritten: number; headless: true; nativeVisibility: true }>;
}> {
  const project = process.env.CHAT_ATTACHMENT_TEST_PROJECT;
  const ownedRoot = project && /^chat-security-[a-f0-9]{24}$/.test(project) && basename(tmpdir()) === project
    ? resolve(tmpdir(), "native-visibility-profiles")
    : resolve(__dirname, "../../dist/ts-rt-009/native-visibility-profiles");
  await mkdir(ownedRoot, { recursive: true });
  const profile = await mkdtemp(join(ownedRoot, "browser-"));
  const verifyProfile = () => {
    const local = relative(ownedRoot, resolve(profile));
    if (!local || local.startsWith("..") || isAbsolute(local)) throw new Error("The native visibility profile escaped its owned test directory.");
  };
  verifyProfile();
  let child: ChildProcess | undefined, browser: Browser | undefined, socket: WebSocket | undefined, endpoint: string | undefined;
  let childFailed = false, focusCommandsRewritten = 0, closing: Promise<void> | undefined;
  const stopChild = async () => {
    if (!child || exited(child) || child.pid === undefined) return;
    const owned = child;
    if (endpoint) {
      const control = new WebSocket(endpoint);
      try {
        await opened(control);
        control.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        await waitUntil(() => exited(owned), 3_000, "The native browser did not stop after its close command.");
      } catch { /* Always attempt the owned process-tree fallback below. */ }
      finally { control.close(); }
    }
    if (!exited(owned)) {
      if (process.platform === "win32") {
        const pid = owned.pid;
        if (!Number.isSafeInteger(pid) || pid === undefined || pid <= 0) throw new Error("The owned browser process identifier is invalid.");
        await new Promise<void>((done, fail) => execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3_000 }, (error) => {
          if (error && !exited(owned)) fail(new Error("The owned native browser process tree could not stop.")); else done();
        }));
      } else owned.kill("SIGKILL");
      await waitUntil(() => exited(owned), 3_000, "The owned native browser process remained alive.");
    }
  };
  const close = () => closing ??= cleanupBrowserFixture([
    { name: "native visibility Playwright connection", run: () => browser ? deadline(browser.close(), 3_000) : undefined },
    { name: "native visibility CDP connection", run: () => socket?.close() },
    { name: "native visibility browser process", run: stopChild },
    { name: "native visibility owned profile", run: async () => { verifyProfile(); await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } },
  ]);
  try {
    // Match Playwright's default for this owned local test browser: the managed
    // Windows environment denies GPU sandbox startup and crashes without it.
    child = spawn(executablePath, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "about:blank"], { windowsHide: true, stdio: "ignore" });
    child.once("error", () => { childFailed = true; });
    await waitUntil(async () => {
      if (childFailed || exited(child!)) throw new Error("The owned native visibility browser could not launch.");
      try {
        const [port, target] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split("\n");
        if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535 || [3_000, 3_001].includes(Number(port)) || !/^\/devtools\/browser\/[a-z0-9-]+$/i.test(target ?? "")) return false;
        endpoint = `ws://127.0.0.1:${port}${target}`; return true;
      } catch { return false; }
    }, 7_000, "The native visibility browser did not publish its local CDP endpoint.");
    socket = new WebSocket(endpoint!);
    await opened(socket);
    const connectedSocket = socket;
    const transport: ConnectOverCDPTransport = {
      send(message: object) {
        const command = message as { method?: unknown; params?: { enabled?: unknown } };
        if (command.method === "Emulation.setFocusEmulationEnabled" && command.params?.enabled === true) {
          focusCommandsRewritten++;
          connectedSocket.send(JSON.stringify({ ...message, params: { ...command.params, enabled: false } }));
        } else connectedSocket.send(JSON.stringify(message));
      },
      close: () => connectedSocket.close(),
    };
    connectedSocket.addEventListener("message", (event) => {
      try { transport.onmessage?.(JSON.parse(String(event.data)) as object); }
      catch { connectedSocket.close(); }
    });
    connectedSocket.addEventListener("close", () => transport.onclose?.());
    browser = await chromium.connectOverCDP(transport, { timeout: 7_000, isLocal: true });
    return { browser, close, getDiagnostics: () => ({ focusCommandsRewritten, headless: true, nativeVisibility: true }) };
  } catch (error) { return withBrowserCleanup(async () => { throw error; }, [{ name: "native visibility setup", run: close }]); }
}
