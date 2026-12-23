import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, appendFile, mkdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { bundledDefinitions, requiredTests } from "./chat-attachment-checks";

const windows = process.platform === "win32";
const github = process.env.GITHUB_ACTIONS === "true";
const started = performance.now();
const seconds = (since: number) => Math.round((performance.now() - since) / 1000);
const nonce = () => randomBytes(12).toString("hex");
const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// Only emit known failure categories and source locations. Raw subprocess
// output may contain cookies, SQL, credentials, object paths or page text.
function diagnostics(output: string) {
  const locations = output.match(/[a-z0-9-]+(?:\.test)?\.tsx?(?::\d+:\d+|\(\d+,\d+\): error TS\d+)/gi);
  const categories = ["Command failed", "Failed to type check", "Compilation failed", "timeout", "timed out", "unhealthy", "connection refused", "denied",
    "no space left", "rate limit", "429", "stale", "not found", "failed to solve", "ERR_ASSERTION",
    "strict mode violation", "browserType.launch", "profile directory", "ProcessSingleton", "SingletonSocket",
    "socket path", "path too long", "sandbox", "shared libraries", "SIGTRAP", "SIGABRT", "ECONNREFUSED", "ERR_TEST_FAILURE", "ENOENT", "EADDRINUSE", "EACCES"];
  const phases = ["attachment objects", "tutor-web", "tutor-schema", "tutor-browser", "room-live-role",
    "room-live-realtime", "native visibility", "moderation native", "shutdown-deadline", "AbortError",
    "Attachment browser security checks complete", "Sanitised room realtime shutdown", "Tutor browser runtime"];
  const observed = phases.filter(phase => output.includes(phase));
  const found = categories.filter(label => output.toLowerCase().includes(label.toLowerCase()));
  const failed = [...output.matchAll(/^not ok (\d+) - ([a-zA-Z ,.-]{1,120})\r?$/gm)].map(m => m[2]);
  return [...new Set([...failed, ...observed, ...found, ...locations ?? []])].slice(0, 15).join(", ");
}

type Options = { timeout?: number; cleanup?: boolean; quiet?: boolean };
async function run(name: string, cmd: string, args: string[], env: NodeJS.ProcessEnv, options: Options = {}) {
  if (!options.cleanup && shutdown.signal.aborted) throw Error("Interrupted");
  const start = performance.now();
  if (!options.quiet) console.log(`[${seconds(started)}s] ${name}`);
  const child = spawn(cmd, args, { env, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "", timedOut = false;
  const collect = (data: Buffer) => { output = (output + data.toString("utf8")).slice(-256000); };
  child.stdout!.on("data", collect);
  child.stderr!.on("data", (data: Buffer) => { errors = (errors + data.toString("utf8")).slice(-32000); });
  const terminate = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (windows) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    else {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
    }
  };
  const timer = setTimeout(() => { timedOut = true; terminate(); }, (options.timeout ?? 60) * 1000);
  if (!options.cleanup) shutdown.signal.addEventListener("abort", terminate, { once: true });
  try {
    const code = await new Promise<number | null>((done, reject) => {
      child.once("error", () => reject(Error(`Cannot launch ${name}`)));
      child.once("close", done);
    });
    if (code !== 0 || timedOut) {
      const reason = timedOut ? "timeout" : shutdown.signal.aborted ? "interrupted" : `exit ${code}`;
      throw Error(`${name} failed after ${seconds(start)}s (${reason}) ${diagnostics(output + "\n" + errors)}`);
    }
    if (!options.quiet) console.log(`Completed ${name} in ${seconds(start)}s`);
    return name === "sigtool" ? output + "\n" + errors : output;
  } finally {
    clearTimeout(timer);
    shutdown.signal.removeEventListener("abort", terminate);
  }
}

async function browserPath() {
  const explicit = process.env.CHAT_TUTOR_BROWSER_EXECUTABLE;
  const candidates = explicit ? [explicit] : [chromium.executablePath(),
    ...(windows ? ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"] : [])];
  for (const path of candidates) {
    try { await access(path); return resolve(path); } catch { /* Try the next known installation. */ }
  }
  throw Error("Install Chromium with node node_modules/playwright-core/cli.js install --no-shell chromium or set CHAT_TUTOR_BROWSER_EXECUTABLE");
}

async function webPorts() {
  const servers = [createServer(), createServer()];
  try {
    return await Promise.all(servers.map(server => new Promise<number>((done, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") done(addr.port);
        else reject(Error("Loopback port reservation failed"));
      });
    })));
  } finally {
    for (const server of servers) server.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const cleanup = args[0] === "--cleanup";
  const assurance = args[0] === "--assurance";
  const project = cleanup ? args[1] : "chat-security-" + nonce();
  if (!/^chat-security-[a-f0-9]{24}$/.test(project) || args.length !== (cleanup ? 2 : assurance || args[0] === "--with-db" ? 1 : 0))
    throw Error("Expected --assurance, --with-db or --cleanup followed by the generated project ID");
  if (process.versions.node.split(".")[0] !== "24") throw Error("Use Node.js 24");
  if (process.env.NODE_ENV === "production" || Object.keys(process.env).some(k => /^RAILWAY_/.test(k) && process.env[k]))
    throw Error("Refusing to run attachment fixtures in production");
  if (process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT) throw Error("Use a local Docker context without endpoint overrides");
  const base: NodeJS.ProcessEnv = { NODE_ENV: "test", ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|HOME|USERPROFILE|SystemRoot|ComSpec|PATHEXT|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|USER|USERNAME|ProgramFiles|ProgramFiles\(x86\)|XDG_RUNTIME_DIR)$/i.test(key))) };
  const context = await run("Docker context", "docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], base);
  if (!/^(unix|npipe):\/\//.test(context.trim())) throw Error("A local Docker socket is required");
  const password = randomBytes(32).toString("hex"), accessKey = nonce(), secretKey = randomBytes(32).toString("hex");
  if (github) for (const value of [password, accessKey, secretKey]) console.log("::add-mask::" + value);
  const composeEnv = { ...base, COMPOSE_DISABLE_ENV_FILE: "1", ATTACHMENT_TEST_PASSWORD: password,
    CHAT_STORAGE_ACCESS_KEY_ID: accessKey, CHAT_STORAGE_SECRET_ACCESS_KEY: secretKey,
    CHAT_MINIO_PORT: "0", CHAT_ATTACHMENT_SCANNER_PORT: "0" };
  const compose = (name: string, args: string[], options?: Options) =>
    run(name, "docker", ["compose", "-p", project, "-f", "compose.attachments.yaml", "-f", "compose.attachments.ci.yaml", ...args], composeEnv, options);
  const port = async (service: string, internal: number) => {
    const mapped = await compose("Check " + service + " binding", ["port", service, String(internal)], { quiet: true });
    const match = /^127\.0\.0\.1:(\d+)$/.exec(mapped.trim());
    if (!match || !Number(match[1])) throw Error("Expected one loopback binding for " + service);
    return match[1];
  };

  const root = resolve("dist");
  await mkdir(root, { recursive: true });
  if (await realpath(root) !== resolve(await realpath("."), "dist")) throw Error("Refusing redirected dist directory");
  const artifacts = resolve(root, project);
  // Linux Chromium creates its singleton socket underneath TMPDIR. A nested
  // checkout can exhaust sockaddr_un before Chrome opens its first page.
  const temp = process.platform === "linux" ? resolve("/tmp", project) : artifacts;
  const dispose = async () => {
    try {
      await compose("Remove " + project, ["down", "--volumes", "--remove-orphans", "--timeout", "10"], { cleanup: true, timeout: 90 });
    } finally {
      for (const path of new Set([temp, artifacts])) {
        await rm(path, { recursive: true, force: true, maxRetries: 4 });
      }
    }
  };
  if (cleanup) return dispose();

  const npm = process.env.npm_execpath;
  if (!npm) throw Error("Run npm run chat:test:attachments:ci from the project root");
  const executable = await browserPath();
  await run("Docker Compose", "docker", ["compose", "version"], base);
  await run("Docker engine", "docker", ["info", "--format", "{{.ServerVersion}}"], base);
  await mkdir(temp, { mode: 0o700 });
  try {
    if (artifacts !== temp) await mkdir(artifacts, { mode: 0o700 });
    console.log("Disposable Compose project " + project);
    if (github && process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `project=${project}\n`);
    await compose("Build MinIO", ["build", "minio"], { timeout: 720 });
    const scannerTool = (tool: string, ...args: string[]) => compose(tool,
      ["run", "--rm", "--no-deps", "-T", "--entrypoint", tool, "scanner", ...args], { timeout: 240 });
    const signature = await scannerTool("sigtool", "--info", "/var/lib/clamav/daily.cvd");
    if (!bundledDefinitions(signature)) await scannerTool("freshclam", "--foreground", "--stdout");
    await compose("Wait for PostGIS, MinIO and ClamAV", ["up", "-d", "--no-build", "--wait", "--wait-timeout", "240"], { timeout: 360 });
    const dbPort = await port("postgres", 5432), minio = await port("minio", 9000), scanner = await port("scanner", 3310);
    const [web, realtime] = await webPorts();
    const database = `postgresql://attachment_test:${password}@127.0.0.1:${dbPort}/tutorseekers_chat_test`;
    const live = "http://localhost:" + realtime;
    const env = { ...base, NODE_ENV: "production" as const, TMP: temp, TEMP: temp, TMPDIR: temp, NO_COLOR: "1", NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_REALTIME_URL: live, NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY: "", WEB_PUSH_ENABLED: "false",
      DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/unconfigured_test", WEB_PUSH_DATABASE_URL: "",
      EMAIL_NOTIFICATIONS_ENABLED: "false", EMAIL_PROVIDER: "log", RESEND_API_KEY: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "",
      BETTER_AUTH_URL: "http://127.0.0.1:" + web, BETTER_AUTH_SECRET: randomBytes(32).toString("hex") };
    if (github) console.log("::add-mask::" + env.BETTER_AUTH_SECRET);
    const services = { ...env, NODE_ENV: "test" as const, CHAT_TEST_DATABASE_URL: database, CHAT_ATTACHMENT_WORKER_DATABASE_URL: database,
      CHAT_ATTACHMENT_TEST_PROJECT: project, CHAT_LIVE_BROWSER_WEB_URL: env.BETTER_AUTH_URL, CHAT_LIVE_BROWSER_REALTIME_URL: live,
      CHAT_GROUP_QUALIFICATION: assurance ? "1" : "0",
      CHAT_LIVE_BROWSER_SCREENSHOTS: resolve(artifacts, "browser"), CHAT_TUTOR_BROWSER_EXECUTABLE: executable,
      CHAT_ATTACHMENTS_ENABLED: "true", CHAT_ATTACHMENT_DELIVERY_ENABLED: "true", CHAT_ATTACHMENT_INTEGRATION: "isolated",
      CHAT_ATTACHMENT_SCANNER_HOST: "127.0.0.1", CHAT_ATTACHMENT_SCANNER_PORT: scanner, CHAT_ATTACHMENT_SCAN_TIMEOUT_SECONDS: "60",
      CHAT_STORAGE_ENDPOINT: "http://127.0.0.1:" + minio, CHAT_STORAGE_PROVIDER: "s3", CHAT_STORAGE_REGION: "us-east-1",
      CHAT_STORAGE_FORCE_PATH_STYLE: "true", CHAT_STORAGE_ACCESS_KEY_ID: accessKey, CHAT_STORAGE_SECRET_ACCESS_KEY: secretKey,
      CHAT_STORAGE_QUARANTINE_BUCKET: project + "-test-quarantine", CHAT_STORAGE_PUBLISHED_BUCKET: project + "-test-approved" };
    const script = (name: string, environment: NodeJS.ProcessEnv, timeout: number, ...args: string[]) =>
      run(name, process.execPath, [npm, "run", name, ...args], environment, { timeout });
    await script("chat:attachments:buckets", services, 45);
    await script("chat:attachments:worker", services, 30, "--", "health");
    const suite = async (kind: string, minimum: number) => {
      const command = kind === "assurance" ? "chat:test:assurance:db" : "chat:test:attachments:" + kind;
      const output = await script(command, services, 300);
      const count = requiredTests(output, minimum);
      if (assurance) for (const match of output.matchAll(/^# group-perf ([a-zA-Z]{2,32})=(\d+\.\d{2})\r?$/gm))
        console.log("group-perf", match[1], match[2]);
      if (kind === "browser" && !output.includes("Attachment browser security checks complete"))
        throw Error("Browser did not reach the final evidence checks");
      console.log(`${kind} passed ${count} tests with no skips`);
    };
    if (assurance) await suite("assurance", 4);
    if (args[0] === "--with-db") await suite("db", 19);
    await suite("storage", 4);
    await suite("monitor", 2);
    await script("build", env, 300);
    await script("realtime:build", env, 120);
    await suite("browser", 1);
  } catch (error) {
    try {
      const status = await compose("Service status", ["ps", "-a", "--format", "{{.Service}} {{.State}} {{.Health}}"], { cleanup: true, timeout: 10 });
      for (const line of status.split(/\r?\n/)) if (/^(minio|scanner|postgres) [a-z ]+$/.test(line)) console.error(line);
      const logs = await compose("Check container failure categories", ["logs", "--no-color", "--tail", "30"],
        { cleanup: true, quiet: true, timeout: 10 });
      const hints = diagnostics(logs);
      if (hints) console.error("Container diagnostics", hints);
    } catch { console.error("Service diagnostics unavailable"); }
    throw error;
  } finally {
    await dispose();
    console.log(`Attachment integration elapsed ${seconds(started)}s including cleanup`);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Attachment security check failed");
  process.exitCode = 1;
});
