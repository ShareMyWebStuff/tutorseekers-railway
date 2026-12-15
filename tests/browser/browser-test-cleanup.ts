export type BrowserCleanupStep = Readonly<{ name: string; run(): unknown | Promise<unknown> }>;

class BrowserFixtureCleanupError extends AggregateError {
  constructor(readonly failures: readonly Error[]) {
    super(failures, "Browser fixture cleanup failed; every independent cleanup step was attempted.");
  }
}

function cleanupKind(error: unknown): string {
  if (error instanceof Error && error.message === "Realtime shutdown exceeded its time limit.") return "shutdown-deadline";
  if (error instanceof Error && error.message === "Realtime resource cleanup failed.") return "service-resource-cleanup";
  if (error instanceof Error && ["Error", "AssertionError", "TimeoutError", "AbortError", "TypeError", "AggregateError"].includes(error.name)) {
    const code = "code" in error && typeof error.code === "string" && ["ECONNREFUSED", "ECONNRESET", "EADDRINUSE", "EPIPE", "ERR_SERVER_NOT_RUNNING", "ERR_ASSERTION"].includes(error.code) ? `/${error.code}` : "";
    return `${error.name}${code}`;
  }
  return "unknown-error";
}

// Step names are static fixture phases, never resource identifiers or URLs.
// Teardown stays ordered, but one rejection cannot strand independent resources.
export async function cleanupBrowserFixture(steps: readonly BrowserCleanupStep[]): Promise<void> {
  const failures: Error[] = [];
  for (const step of steps) {
    try { await step.run(); }
    catch (error) {
      if (error instanceof BrowserFixtureCleanupError) failures.push(...error.failures.map((failure) => new Error(`${step.name}: ${failure.message}`)));
      else failures.push(new Error(`${step.name}: ${cleanupKind(error)}`));
    }
  }
  if (failures.length) throw new BrowserFixtureCleanupError(failures);
}

export async function withBrowserCleanup<Result>(operation: () => Promise<Result>, steps: readonly BrowserCleanupStep[]): Promise<Result> {
  let outcome: { ok: true; value: Result } | { ok: false; error: unknown };
  try { outcome = { ok: true, value: await operation() }; }
  catch (error) { outcome = { ok: false, error }; }
  try { await cleanupBrowserFixture(steps); }
  catch (cleanupError) {
    if (!outcome.ok) throw new AggregateError([outcome.error, cleanupError], "Browser scenario and cleanup both failed.");
    throw cleanupError;
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
