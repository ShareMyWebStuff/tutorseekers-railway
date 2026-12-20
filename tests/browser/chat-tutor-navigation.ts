import assert from "node:assert/strict";

type NavigationResponse = Readonly<{ url(): string; status(): number; request(): Readonly<{ method(): string }> }>;
type WaitForCondition = (condition: () => boolean | Promise<boolean>, message: string, timeout: number) => Promise<void>;

/** Tutor-entry-only observations: a later successful response cannot erase an
 * already observed quota deadline from this page's current navigation. */
export function tutorNavigationResponses<Response extends NavigationResponse>(origin: string, authorityPath: string) {
  let authority: Response | undefined, authorityLimit: Response | undefined, sessionLimit: Response | undefined;
  return {
    receive(response: Response) {
      const address = new URL(response.url());
      if (address.origin !== origin || response.request().method() !== "GET") return;
      if (address.pathname === authorityPath) { authority = response; if (response.status() === 429) authorityLimit ??= response; }
      if (address.pathname === "/api/auth/get-session" && response.status() === 429) sessionLimit ??= response;
    },
    get authority() { return authority; },
    get limited() {
      // A subsequent actual denial or unrelated service failure must win over
      // an older quota observation; it cannot justify another fresh document.
      if (authority && authority.status() !== 200 && authority.status() !== 429) return undefined;
      return sessionLimit ?? authorityLimit;
    },
    get limitSource() { return sessionLimit ? "session" : authorityLimit ? "authority" : undefined; },
  };
}

/** The session boundary hides the heading during an operational failure.
 * Observe an actual current-navigation 429 before requiring that heading. */
export async function tutorHeadingOrRateLimit<Response>(visible: () => Promise<boolean>, limited: () => Response | undefined, wait: WaitForCondition): Promise<Response | undefined> {
  let observed: Response | undefined;
  await wait(async () => {
    observed = limited();
    return observed !== undefined || await visible();
  }, "Tutor navigation did not expose its heading or an observed rate-limit response.", 20_000);
  return observed ?? limited();
}

/** Only a confirmed 429 permits another fresh read. All assertion, identity,
 * permission and unrelated service failures propagate without generic retry. */
export async function runTutorNavigation<Response extends Readonly<{ status(): number }>>(
  attempt: (index: number) => Promise<Response | undefined>, honourDeadline: (response: Response) => Promise<void>,
): Promise<void> {
  for (let index = 0; index < 3; index++) {
    const limited = await attempt(index);
    if (!limited) return;
    assert.equal(limited.status(), 429, "Only an observed navigation rate limit permits a fresh GET.");
    await honourDeadline(limited);
  }
  throw new Error("Observed session retry deadlines exceeded the bounded safe navigation budget.");
}
