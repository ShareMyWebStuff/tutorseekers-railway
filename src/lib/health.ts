import { performance } from "node:perf_hooks";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export const webLivenessResponse = () => Response.json({ status: "alive", service: "tutorseekers-web" }, { headers });

/** Coalesce physical work even after its bounded HTTP wait has timed out. */
export function createWebReadiness(probe: () => Promise<unknown>, options: Readonly<{
  timeoutMs?: number; cacheMs?: number; now?(): number;
  schedule?(callback: () => void, delay: number): ReturnType<typeof setTimeout>; cancel?(timer: ReturnType<typeof setTimeout>): void;
}> = {}) {
  const timeoutMs = options.timeoutMs ?? 1_000, cacheMs = options.cacheMs ?? 1_000, now = options.now ?? (() => performance.now());
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5_000 || !Number.isInteger(cacheMs) || cacheMs < 0 || cacheMs > 5_000) throw new Error("Invalid web readiness bounds.");
  let cached: { ready: boolean; until: number } | undefined, stopped = false;
  let active: { result: Promise<boolean>; resolve(ready: boolean): void; timer?: ReturnType<typeof setTimeout>; responded: boolean } | undefined;
  const state = () => {
    if (stopped) return Promise.resolve(false);
    if (active) return active.result;
    if (cached && now() < cached.until) return Promise.resolve(cached.ready);
    let resolve!: (ready: boolean) => void;
    const result = new Promise<boolean>(done => { resolve = done; });
    const owner = { result, resolve, responded: false, timer: undefined as ReturnType<typeof setTimeout> | undefined }; active = owner;
    const respond = (ready: boolean) => {
      if (!owner.responded) { owner.responded = true; cached = { ready, until: now() + cacheMs }; owner.resolve(ready); }
    };
    owner.timer = (options.schedule ?? setTimeout)(() => { owner.timer = undefined; respond(false); }, timeoutMs); owner.timer.unref?.();
    const finish = (ready: boolean) => {
      if (owner.timer) (options.cancel ?? clearTimeout)(owner.timer); owner.timer = undefined;
      if (active === owner) active = undefined;
      respond(!stopped && ready);
    };
    void Promise.resolve().then(probe).then(() => finish(true), () => finish(false));
    return result;
  };
  return Object.freeze({
    async ready(): Promise<Response> { const ready = await state(); return Response.json({ status: ready ? "ready" : "unavailable", service: "tutorseekers-web" }, { status: ready ? 200 : 503, headers }); },
    stop() { if (stopped) return; stopped = true; if (active) { if (active.timer) (options.cancel ?? clearTimeout)(active.timer); active.timer = undefined; active.responded = true; active.resolve(false); } },
    diagnostics: () => ({ stopped, inFlight: active !== undefined }),
  });
}

const runtime = globalThis as typeof globalThis & { tutorSeekersWebReadiness?: ReturnType<typeof createWebReadiness> };
export function getWebReadiness() {
  return runtime.tutorSeekersWebReadiness ??= createWebReadiness(async () => {
    const { getAuthDatabasePool } = await import("./auth");
    await getAuthDatabasePool().query("SELECT 1");
  });
}
