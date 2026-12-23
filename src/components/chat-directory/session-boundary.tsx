"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { authClient } from "@/lib/auth-client";
import { subscribeLocalAuthInvalidation } from "@/components/realtime/auth-invalidation";
import { Button } from "@/components/ui/button";
import { DirectorySessionActionsContext } from "./membership-context";

async function sessionScope(userId: string, sessionId: string): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(["chat-directory-v1", userId, sessionId]));
  const digest = await crypto.subtle.digest("SHA-256", input);
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Opening an opaque chat shell may retain this directory in Next Activity.
 * On history restoration fetch fresh server authority before exposing it.
 * This boundary shares existing auth signals and opens no connection or poll. */
export function DirectorySessionBoundary({ scope, children }: { scope: string; children: ReactNode }) {
  const session = authClient.useSession();
  const [state, setState] = useState<"checking" | "ready" | "unavailable" | "cleared">("checking");
  const [documentScope] = useState(scope);
  const [confirmedIdentity, setConfirmedIdentity] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [noticeAction, setNoticeAction] = useState<Readonly<{ href: string; label: string }> | undefined>();
  const [membershipChanged, setMembershipChanged] = useState(false);
  const actionsAllowed = useRef(false);
  const container = useRef<HTMLDivElement>(null);
  const suspended = useRef(false);
  const needsFreshRequest = useRef(false);
  const validatedIdentity = useRef<string | null>(null);
  const reloadPending = useRef(false);
  const userId = session.data?.user.id;
  const sessionId = session.data?.session.id;
  const pending = session.isPending;
  const failed = !!session.error;
  const denied = session.error?.status === 401 || session.error?.status === 403;

  useLayoutEffect(() => {
    let stopped = false;
    const conceal = () => {
      actionsAllowed.current = false;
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
    if (needsFreshRequest.current || documentScope !== scope || denied
      || (validatedIdentity.current && observedIdentity && validatedIdentity.current !== observedIdentity)
      || (!pending && !failed && (!userId || !sessionId))) {
      reload();
    } else if (failed) {
      conceal();
      // An unavailable session check never restores protected cached content.
      queueMicrotask(() => { if (!stopped) setState(current => current === "cleared" ? current : "unavailable"); });
    } else if (!pending && userId && sessionId && !suspended.current && !needsFreshRequest.current) {
      void sessionScope(userId, sessionId).then(observed => {
        if (stopped || suspended.current || needsFreshRequest.current) return;
        if (observed !== documentScope) reload();
        else { validatedIdentity.current = observedIdentity; actionsAllowed.current = true; setConfirmedIdentity(observedIdentity); setState("ready"); }
      }).catch(() => { if (!stopped) setState(current => current === "cleared" ? current : "unavailable"); });
    }
    return () => { stopped = true; };
  }, [scope, documentScope, userId, sessionId, pending, failed, denied]);

  useLayoutEffect(() => {
    const conceal = () => {
      actionsAllowed.current = false;
      const content = container.current;
      if (content) {
        content.hidden = true;
        content.inert = true;
        content.setAttribute("aria-hidden", "true");
      }
      // Portals live outside the content wrapper and must close at the same
      // synchronous boundary as the protected controls inside it.
      flushSync(() => setState(current => current === "cleared" ? current : "checking"));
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
      } else if (suspended.current) reload();
    });
    const pagehide = () => { needsFreshRequest.current = true; conceal(); };
    const pageshow = (event: PageTransitionEvent) => { if (event.persisted) reload(); };
    const blur = () => { needsFreshRequest.current = true; actionsAllowed.current = false; };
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
      // Layout effects disconnect when Activity hides the route. A retained
      // directory contains server-projected membership and must not be reused.
      if (validatedIdentity.current) {
        needsFreshRequest.current = true;
        actionsAllowed.current = false;
        setState("cleared");
      }
      unsubscribe();
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("pageshow", pageshow);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  const ready = state === "ready" && documentScope === scope && !failed
    && !!userId && !!sessionId && confirmedIdentity === JSON.stringify([userId, sessionId]);
  return <DirectorySessionActionsContext.Provider value={{
    ready,
    canAct: () => actionsAllowed.current && !suspended.current && !needsFreshRequest.current && !reloadPending.current,
    clearProtectedRoom: () => { actionsAllowed.current = false; suspended.current = true; flushSync(() => { setNotice(""); setNoticeAction(undefined); setState("cleared"); }); },
    announce: (message, action) => { if (actionsAllowed.current) { setNotice(message); setNoticeAction(action); setMembershipChanged(true); } },
    notice,
    noticeAction,
    membershipChanged,
  }}>
    {state !== "ready" && <div role="status" className="mx-auto w-full max-w-xl space-y-4 px-5 py-12">
      <p>{state === "unavailable" ? "We couldn't check your session just now. Reload to check your current chat room access." : "Checking your chat room access…"}</p>
      <Button type="button" className="min-h-11" onClick={() => window.location.reload()}>Check access again</Button>
    </div>}
    {state !== "cleared" && <div ref={container} hidden={!ready} inert={!ready} aria-hidden={!ready ? true : undefined}>{children}</div>}
  </DirectorySessionActionsContext.Provider>;
}
