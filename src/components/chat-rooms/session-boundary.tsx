"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { Button } from "../ui/button";

const ManagementScope = createContext<string | null>(null);
const ManagementPresentationReady = createContext(true);

/** Presentation only: portals must follow the same concealment as the form. */
export function useRoomManagementPresentationReady(): boolean {
  return useContext(ManagementPresentationReady);
}

export function useRoomManagementScope(): string {
  const scope = useContext(ManagementScope);
  if (!scope) throw new Error("Room management session is unavailable.");
  return scope;
}

type Props = {
  scope: string;
  authorityUrl: string;
  expectedRoomKind?: "manageable" | "suspended";
  checkingMessage: string;
  deniedHeading: string;
  deniedMessage: string;
  recheckIntervalMs?: number;
  children: ReactNode;
};

type AuthorityState =
  | Readonly<{ status: "ready" | "checking" | "denied" }>
  | Readonly<{ status: "temporarily_unavailable"; retryAt: number; retryBlocked: boolean }>;

type AuthorityResult =
  | Readonly<{ kind: "ready" | "denied" | "changed" | "cancelled" }>
  | Readonly<{ kind: "temporary"; retryAt?: number }>;

const requestTimeoutMs = 10_000;
const retryDelaysMs = [5_000, 15_000, 30_000, 60_000] as const;

function retryAfterDeadline(value: string | null, now: number): number {
  if (!value) return now;
  const seconds = /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
  const deadline = Number.isFinite(seconds) ? now + seconds * 1_000 : Date.parse(value);
  return Number.isFinite(deadline) && deadline > now ? deadline : now;
}

function validAuthority(body: unknown): body is { authorized: true; scope: string; roomKind?: "manageable" | "suspended" } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (!("authorized" in body) || body.authorized !== true || !("scope" in body)) return false;
  if (typeof body.scope !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.scope)) return false;
  if (Object.keys(body).some(key => !["authorized", "scope", "roomKind"].includes(key))) return false;
  return !("roomKind" in body) || body.roomKind === "manageable" || body.roomKind === "suspended";
}

/** Presentation fence shared by two independently authorized server surfaces.
 * It never supplies roles or ownership. The original document scope remains
 * fixed even if a retained React tree receives another session's RSC props. */
export function RoomManagementSessionBoundary({
  scope,
  authorityUrl,
  expectedRoomKind,
  checkingMessage,
  deniedHeading,
  deniedMessage,
  recheckIntervalMs,
  children,
}: Props) {
  const [documentScope] = useState(scope);
  const [state, setState] = useState<AuthorityState>({ status: "ready" });
  const access = useRef<AuthorityState>(state);
  const [formGeneration, setFormGeneration] = useState(0);
  const sameDocumentScope = scope === documentScope;
  const container = useRef<HTMLDivElement>(null);
  const retry = useRef<() => void>(() => undefined);

  useEffect(() => {
    let stopped = false;
    let terminal = false;
    let suspensionPending = false;
    let request: AbortController | undefined;
    let cancelDeadline: (() => void) | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let periodicTimer: ReturnType<typeof setInterval> | undefined;
    let retryAt = 0;
    let serverRetryAt = 0;
    let failures = 0;
    let generation = 0;
    const update = (next: AuthorityState) => {
      access.current = next;
      if (container.current) {
        const concealed = next.status !== "ready";
        container.current.hidden = concealed;
        container.current.inert = concealed;
        if (concealed) {
          container.current.setAttribute("aria-hidden", "true");
          const focused = document.activeElement;
          if (focused instanceof HTMLElement && container.current.contains(focused)) focused.blur();
        } else {
          container.current.removeAttribute("aria-hidden");
        }
      }
      setState(next);
    };
    const clearRetry = () => {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    const cancelRequest = () => {
      generation++;
      cancelDeadline?.();
      cancelDeadline = undefined;
      request?.abort();
      request = undefined;
    };
    const deny = () => {
      terminal = true;
      clearRetry();
      cancelRequest();
      if (periodicTimer !== undefined) clearInterval(periodicTimer);
      periodicTimer = undefined;
      update({ status: "denied" });
      // This also clears state if suspend/revalidate events were React-batched.
      setFormGeneration(value => value + 1);
    };
    const reloadCurrentPage = () => {
      deny();
      window.location.replace(window.location.pathname + window.location.search);
    };
    const scheduleRetry = () => {
      clearRetry();
      if (stopped || terminal || suspensionPending) return;
      const now = Date.now();
      const nextDeadline = serverRetryAt > now ? Math.min(serverRetryAt, retryAt) : retryAt;
      const delay = document.visibilityState === "hidden" && nextDeadline <= now
        ? 60_000
        : Math.min(60_000, Math.max(1, nextDeadline - now));
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (Date.now() < retryAt || document.visibilityState === "hidden") {
          // Refresh the Retry button when the server deadline expires without
          // reducing the longer automatic backoff or polling a hidden tab.
          if (access.current.status === "temporarily_unavailable") update({ ...access.current, retryBlocked: Date.now() < serverRetryAt });
          scheduleRetry();
        } else void check();
      }, delay);
    };
    const unavailable = (retryAfter = 0) => {
      const delay = retryDelaysMs[Math.min(failures, retryDelaysMs.length - 1)];
      failures++;
      serverRetryAt = retryAfter;
      retryAt = Math.max(Date.now() + delay, serverRetryAt);
      update({ status: "temporarily_unavailable", retryAt: serverRetryAt, retryBlocked: Date.now() < serverRetryAt });
      scheduleRetry();
    };
    const check = async (invalidated = false, manual = false) => {
      if (stopped || terminal || suspensionPending || document.visibilityState === "hidden" && !invalidated) return;
      if (Date.now() < serverRetryAt || !manual && Date.now() < retryAt) {
        scheduleRetry();
        return;
      }
      if (request) {
        if (!invalidated) return;
        cancelRequest();
      }
      clearRetry();
      const ownGeneration = ++generation;
      const controller = request = new AbortController();
      if (invalidated || access.current.status !== "ready") update({ status: "checking" });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<AuthorityResult>(resolve => {
        timeout = setTimeout(() => {
          resolve({ kind: "temporary" });
          controller.abort();
        }, requestTimeoutMs);
        cancelDeadline = () => {
          clearTimeout(timeout);
          resolve({ kind: "cancelled" });
        };
      });
      const load = async (): Promise<AuthorityResult> => {
        try {
          const response = await fetch(authorityUrl, {
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          });
          if ([401, 403, 404].includes(response.status)) return { kind: "denied" };
          if (response.status !== 200) return { kind: "temporary", ...(response.status === 429 ? { retryAt: retryAfterDeadline(response.headers.get("Retry-After"), Date.now()) } : {}) };
          const body: unknown = await response.json();
          if (!validAuthority(body)) return { kind: "temporary" };
          if (expectedRoomKind !== undefined && body.roomKind === undefined) return { kind: "temporary" };
          if (body.scope !== documentScope || expectedRoomKind !== undefined && body.roomKind !== expectedRoomKind) return { kind: "changed" };
          return { kind: "ready" };
        } catch {
          return { kind: "temporary" };
        }
      };
      try {
        const result = await Promise.race([load(), deadline]);
        if (stopped || ownGeneration !== generation) return;
        if (result.kind === "denied") deny();
        else if (result.kind === "changed") reloadCurrentPage();
        else if (result.kind === "temporary") unavailable(result.retryAt);
        else if (result.kind === "ready") {
          failures = 0;
          retryAt = 0;
          serverRetryAt = 0;
          clearRetry();
          update({ status: "ready" });
          startPeriodicChecks();
        }
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (ownGeneration === generation) {
          cancelDeadline = undefined;
          request = undefined;
        }
      }
    };
    retry.current = () => { void check(true, true); };
    if (!sameDocumentScope) {
      reloadCurrentPage();
      return;
    }
    const unsubscribe = subscribeLocalAuthInvalidation(action => {
      if (action === "suspend") {
        suspensionPending = true;
        deny();
      } else {
        if (suspensionPending) terminal = false;
        suspensionPending = false;
        void check(true);
      }
    });
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) {
        deny();
        window.location.reload();
      }
    };
    const visible = () => { void check(); };
    const startPeriodicChecks = () => {
      if (periodicTimer === undefined && recheckIntervalMs !== undefined) periodicTimer = setInterval(visible, recheckIntervalMs);
    };
    startPeriodicChecks();
    window.addEventListener("pageshow", restored);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    void check();
    return () => {
      stopped = true;
      clearRetry();
      cancelRequest();
      retry.current = () => undefined;
      if (periodicTimer !== undefined) clearInterval(periodicTimer);
      unsubscribe();
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [authorityUrl, documentScope, expectedRoomKind, recheckIntervalMs, sameDocumentScope]);

  const denied = state.status === "denied" || !sameDocumentScope;
  const concealed = state.status !== "ready" || !sameDocumentScope;
  const preventConcealedAction = (event: SyntheticEvent) => {
    if (!sameDocumentScope || access.current.status !== "ready") {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  return <ManagementScope.Provider value={documentScope}>
    <ManagementPresentationReady.Provider value={!concealed}>
    {state.status === "checking" && !denied && <p role="status" className="px-5 py-8">{checkingMessage}</p>}
    {state.status === "temporarily_unavailable" && !denied && <div role="status" className="mx-auto max-w-xl space-y-4 px-5 py-12">
      <p>We couldn&apos;t check your access just now. Your unsaved changes have been kept. We&apos;ll try again shortly.</p>
      <Button disabled={state.retryBlocked} onClick={() => retry.current()}>Retry access check</Button>
    </div>}
    {denied && <div role="alert" className="mx-auto max-w-xl space-y-4 px-5 py-12">
      <h1 className="text-2xl font-semibold">{deniedHeading}</h1>
      <p>{deniedMessage}</p>
      <Button onClick={() => window.location.reload()}>Check access again</Button>
    </div>}
    {!denied && <div key={formGeneration} ref={container} hidden={concealed} inert={concealed} aria-hidden={concealed ? true : undefined} onSubmitCapture={preventConcealedAction} onClickCapture={preventConcealedAction}>{children}</div>}
    </ManagementPresentationReady.Provider>
  </ManagementScope.Provider>;
}
