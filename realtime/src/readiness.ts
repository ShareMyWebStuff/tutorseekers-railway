import type { AuthenticationStore } from "./auth/store";

// Coalesce simultaneous probes and cache for two seconds. This is independent
// from the process-only /health endpoint and never reveals database errors.
export function createReadinessCheck(store: AuthenticationStore, isAvailable: () => boolean) {
  let checkedAt = -Infinity;
  let result = false;
  let pending: Promise<boolean> | undefined;
  return async (): Promise<boolean> => {
    if (!isAvailable()) return false;
    if (Date.now() - checkedAt < 2_000) return result;
    pending ??= store.readiness().catch(() => false).then((ready) => {
      result = ready;
      checkedAt = Date.now();
      return ready;
    }).finally(() => { pending = undefined; });
    return (await pending) && isAvailable();
  };
}
