"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { Button } from "../ui/button";

const ManagementScope = createContext<string | null>(null);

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
  const [state, setState] = useState<"ready" | "checking" | "denied">("ready");
  const sameDocumentScope = scope === documentScope;
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stopped = false;
    let suspensionPending = false;
    let request: AbortController | undefined;
    let generation = 0;
    const mask = (next: "checking" | "denied") => {
      if (container.current) {
        container.current.hidden = true;
        container.current.inert = true;
      }
      setState(next);
    };
    const reloadCurrentPage = () => {
      mask("denied");
      window.location.replace(window.location.pathname + window.location.search);
    };
    if (!sameDocumentScope) {
      reloadCurrentPage();
      return;
    }
    const check = async (invalidated = false) => {
      if (stopped || suspensionPending || document.visibilityState === "hidden" && !invalidated) return;
      if (request && !invalidated) return;
      request?.abort();
      const ownGeneration = ++generation;
      const controller = request = new AbortController();
      if (invalidated) mask("checking");
      try {
        const response = await fetch(authorityUrl, {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        });
        const body: unknown = response.ok ? await response.json() : null;
        if (stopped || ownGeneration !== generation) return;
        if (!response.ok || !body || typeof body !== "object" || !("scope" in body)) {
          mask("denied");
          return;
        }
        if (body.scope !== documentScope
          || expectedRoomKind !== undefined && (!("roomKind" in body) || body.roomKind !== expectedRoomKind)) {
          reloadCurrentPage();
          return;
        }
        if (container.current) {
          container.current.hidden = false;
          container.current.inert = false;
        }
        setState("ready");
      } catch {
        if (!stopped && ownGeneration === generation) mask("denied");
      } finally {
        if (ownGeneration === generation) request = undefined;
      }
    };
    const unsubscribe = subscribeLocalAuthInvalidation(action => {
      if (action === "suspend") {
        suspensionPending = true;
        generation++;
        request?.abort();
        request = undefined;
        mask("checking");
      } else {
        suspensionPending = false;
        void check(true);
      }
    });
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) {
        mask("checking");
        window.location.reload();
      }
    };
    const visible = () => { void check(); };
    const interval = recheckIntervalMs === undefined ? undefined : setInterval(visible, recheckIntervalMs);
    window.addEventListener("pageshow", restored);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    void check();
    return () => {
      stopped = true;
      request?.abort();
      if (interval !== undefined) clearInterval(interval);
      unsubscribe();
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [authorityUrl, documentScope, expectedRoomKind, recheckIntervalMs, sameDocumentScope]);

  const denied = state === "denied" || !sameDocumentScope;
  return <ManagementScope.Provider value={documentScope}>
    {state === "checking" && !denied && <p role="status" className="px-5 py-8">{checkingMessage}</p>}
    {denied && <div role="alert" className="mx-auto max-w-xl space-y-4 px-5 py-12">
      <h1 className="text-2xl font-semibold">{deniedHeading}</h1>
      <p>{deniedMessage}</p>
      <Button onClick={() => window.location.reload()}>Check access again</Button>
    </div>}
    {!denied && <div ref={container} hidden={state !== "ready"} inert={state !== "ready"}>{children}</div>}
  </ManagementScope.Provider>;
}
