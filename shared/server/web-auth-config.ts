/** Shared with runtime auth initialization; never includes values in errors. */
export function readAuthEnvironment(env: Readonly<Record<string, string | undefined>>) {
  const { DATABASE_URL, BETTER_AUTH_URL, BETTER_AUTH_SECRET } = env;
  if (!DATABASE_URL || !BETTER_AUTH_URL || !BETTER_AUTH_SECRET || BETTER_AUTH_SECRET.length < 32) {
    throw new Error("Configure DATABASE_URL, BETTER_AUTH_URL and a BETTER_AUTH_SECRET of at least 32 characters.");
  }
  return { DATABASE_URL, BETTER_AUTH_URL, BETTER_AUTH_SECRET };
}
