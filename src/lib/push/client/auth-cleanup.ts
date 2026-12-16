const owners = new Set<() => Promise<void>>();
export function registerPushAuthenticationCleanup(clear: () => Promise<void>) { owners.add(clear); return () => { owners.delete(clear); }; }

// The browser-local owner must retire before a credential mutation begins.
// Server session deletion independently revokes delivery, even if local storage fails.
export async function clearPushBeforeAuthenticationChange(): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  await Promise.race([Promise.allSettled([...owners].map((clear) => Promise.resolve().then(clear))), new Promise<void>((resolve) => { timer = setTimeout(resolve, 4_000); })]).finally(() => clearTimeout(timer));
}
