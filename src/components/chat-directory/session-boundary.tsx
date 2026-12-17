"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { authClient } from "@/lib/auth-client";
import { subscribeLocalAuthInvalidation } from "@/components/realtime/auth-invalidation";
import { Button } from "@/components/ui/button";

async function sessionScope(userId: string, sessionId: string): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(["chat-directory-v1", userId, sessionId]));
  const digest = await crypto.subtle.digest("SHA-256", input);
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** These read-only pages use full server navigation rather than retained RSC
 * page data. Returning to a hidden/BFCache page rechecks all current authority.
 * This boundary shares existing auth signals and opens no connection or poll. */
export function DirectorySessionBoundary({ scope, children }: { scope: string; children: ReactNode }) {
  const session = authClient.useSession();
  const [state, setState] = useState<"checking" | "ready" | "unavailable">("checking");
  const container = useRef<HTMLDivElement>(null);
  const suspended = useRef(false);
  const needsFreshRequest = useRef(false);
  const validatedIdentity = useRef<string | null>(null);
  const reloadPending = useRef(false);
  const currentScope = useRef(scope);
  const userId = session.data?.user.id;
  const sessionId = session.data?.session.id;
  const pending = session.isPending;
  const failed = !!session.error;
  const denied = session.error?.status === 401 || session.error?.status === 403;

  useLayoutEffect(() => {
    let stopped = false;
    const conceal = () => {
      const content = container.current;
      if (content) {
        content.hidden = true;
        content.inert = true;
        content.setAttribute("aria-hidden", "true");
      }
    };
    const reload = () => {
      conceal();
      if (!reloadPending.current) {
        reloadPending.current = true;
        window.location.reload();
      }
    };
    const observedIdentity = userId && sessionId ? JSON.stringify([userId, sessionId]) : null;
    if (currentScope.current !== scope || denied
      || (validatedIdentity.current && observedIdentity && validatedIdentity.current !== observedIdentity)
      || (!pending && !failed && (!userId || !sessionId))) {
      reload();
    } else if (failed) {
      conceal();
      // An unavailable session check never restores protected cached content.
      queueMicrotask(() => { if (!stopped) setState("unavailable"); });
    } else if (!pending && userId && sessionId && !suspended.current && !needsFreshRequest.current) {
      void sessionScope(userId, sessionId).then(observed => {
        if (stopped || suspended.current || needsFreshRequest.current) return;
        if (observed !== currentScope.current) reload();
        else { validatedIdentity.current = observedIdentity; setState("ready"); }
      }).catch(() => { if (!stopped) setState("unavailable"); });
    }
    return () => { stopped = true; };
  }, [scope, userId, sessionId, pending, failed, denied]);

  useLayoutEffect(() => {
    const conceal = () => {
      const content = container.current;
      if (content) {
        content.hidden = true;
        content.inert = true;
        content.setAttribute("aria-hidden", "true");
      }
    };
    const reload = () => {
      conceal();
      if (!reloadPending.current) {
        reloadPending.current = true;
        window.location.reload();
      }
    };
    const unsubscribe = subscribeLocalAuthInvalidation(action => {
      if (action === "suspend") {
        suspended.current = true;
        conceal();
        flushSync(() => setState("checking"));
      } else if (suspended.current) reload();
    });
    const pagehide = () => { needsFreshRequest.current = true; conceal(); };
    const pageshow = (event: PageTransitionEvent) => { if (event.persisted) reload(); };
    const blur = () => { needsFreshRequest.current = true; };
    const focus = () => { if (needsFreshRequest.current) reload(); };
    const visibility = () => {
      if (document.visibilityState === "hidden") { needsFreshRequest.current = true; conceal(); }
      else if (needsFreshRequest.current) reload();
    };
    window.addEventListener("pagehide", pagehide);
    window.addEventListener("pageshow", pageshow);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("pageshow", pageshow);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  return <>
    {state !== "ready" && <div role="status" className="mx-auto w-full max-w-xl space-y-4 px-5 py-12">
      <p>{state === "unavailable" ? "We couldn't check your session just now. Reload to check your current chat room access." : "Checking your chat room access…"}</p>
      <Button type="button" className="min-h-11" onClick={() => window.location.reload()}>Check access again</Button>
    </div>}
    <div ref={container} hidden={state !== "ready"} inert={state !== "ready"} aria-hidden={state !== "ready" ? true : undefined}>{children}</div>
  </>;
}
