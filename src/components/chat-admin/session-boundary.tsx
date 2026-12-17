"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { Button } from "../ui/button";

const AdminScope = createContext<string | null>(null);
export function useChatAdminScope(): string {
  const scope = useContext(AdminScope);
  if (!scope) throw new Error("Administration session is unavailable.");
  return scope;
}

/** Server-rendered metadata and pending forms belong to one session. Existing
 * auth invalidation signals discard them before an account switch can reuse it. */
export function AdminSessionBoundary({ scope, children }: { scope: string; children: ReactNode }) {
  const [state, setState] = useState<"ready" | "checking" | "denied">("ready");
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let stopped = false;
    let suspensionPending = false;
    let request: AbortController | undefined;
    let generation = 0;
    const mask = (next: "checking" | "denied") => { if (container.current) { container.current.hidden = true; container.current.inert = true; } setState(next); };
    const check = async (invalidated = false) => {
      if (stopped || suspensionPending || document.visibilityState === "hidden" && !invalidated) return;
      if (request && !invalidated) return;
      request?.abort();
      const ownGeneration = ++generation;
      const controller = request = new AbortController();
      if (invalidated) mask("checking");
      try {
        // A routine provider bootstrap emits revalidate too. Compare the live
        // scope before deciding that the document belongs to another account.
        const response = await fetch("/api/admin/chat-rooms/authority", { cache: "no-store", credentials: "same-origin", signal: controller.signal });
        const body: unknown = response.ok ? await response.json() : null;
        if (stopped || ownGeneration !== generation) return;
        if (!response.ok || !body || typeof body !== "object" || !("scope" in body)) { mask("denied"); return; }
        if (body.scope !== scope) {
          mask("denied");
          window.location.replace(window.location.pathname + window.location.search);
          return;
        }
        if (container.current) { container.current.hidden = false; container.current.inert = false; }
        setState("ready");
      } catch { if (!stopped && ownGeneration === generation) mask("denied"); }
      finally { if (ownGeneration === generation) request = undefined; }
    };
    const unsubscribe = subscribeLocalAuthInvalidation(action => {
      if (action === "suspend") { suspensionPending = true; generation++; request?.abort(); request = undefined; mask("checking"); }
      else { suspensionPending = false; void check(true); }
    });
    const restored = (event: PageTransitionEvent) => { if (event.persisted) { mask("checking"); window.location.reload(); } };
    const visible = () => { void check(); };
    window.addEventListener("pageshow", restored);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    void check();
    return () => { stopped = true; request?.abort(); unsubscribe(); window.removeEventListener("pageshow", restored); window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible); };
  }, [scope]);
  return <AdminScope.Provider value={scope}>
    {state === "checking" && <p role="status" className="px-5 py-8">Checking administration access…</p>}
    {state === "denied" && <div role="alert" className="mx-auto max-w-xl space-y-4 px-5 py-12"><h1 className="text-2xl font-semibold">Administration access needs checking</h1><p>Your session may have changed or administration is temporarily unavailable. Reload to check your current access.</p><Button onClick={() => window.location.reload()}>Check access again</Button></div>}
    {state !== "denied" && <div ref={container} hidden={state !== "ready"} inert={state !== "ready"}>{children}</div>}
  </AdminScope.Provider>;
}
