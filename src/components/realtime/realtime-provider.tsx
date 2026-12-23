"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { parseRetryAfterMs } from "../../lib/realtime/retry";
import { authClient } from "../../lib/auth-client";
import { createRealtimeController, type RealtimeAuthentication } from "../../lib/realtime/connection-controller";
import { getRealtimeClientConfig } from "../../lib/realtime/config";
import { RealtimeControllerProvider } from "./realtime-bindings";
import { createAuthInvalidationChannel, publishLocalAuthInvalidation, type AuthInvalidationAction, type AuthInvalidationChannel } from "./auth-invalidation";

type BrowserSession = { user: { id: string }; session: { id: string; expiresAt: Date | string | number } } | null | undefined;

function authenticatedSession(data: BrowserSession): RealtimeAuthentication {
  if (!data) return { status: "unauthenticated" };
  const expiresAt = data.session.expiresAt instanceof Date ? data.session.expiresAt.getTime() : new Date(data.session.expiresAt).getTime();
  if (!data.user.id || !data.session.id || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return { status: "unauthenticated" };
  return { status: "authenticated", userId: data.user.id, sessionId: data.session.id, expiresAt };
}

function identityKey(authentication: RealtimeAuthentication): string | null {
  return authentication.status === "authenticated" ? JSON.stringify([authentication.userId, authentication.sessionId, authentication.expiresAt]) : null;
}

function useOwnedController(revalidateSession: (signal: AbortSignal) => Promise<RealtimeAuthentication>) {
  return useState(() => createRealtimeController({
    configuration: getRealtimeClientConfig(),
    revalidateSession,
    diagnostic: process.env.NODE_ENV === "development" ? (event) => console.debug("[realtime]", event) : undefined,
  }))[0];
}

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const session = authClient.useSession();
  const authentication = useMemo<RealtimeAuthentication>(() => {
    if (session.error) return { status: session.error.status === 401 ? "unauthenticated" : "error" };
    if (session.data) return authenticatedSession(session.data);
    return { status: session.isPending || session.isRefetching ? "loading" : "unauthenticated" };
  }, [session.data, session.error, session.isPending, session.isRefetching]);
  const confirmedIdentity = useRef<string | null>(null);
  const refetchSession = useRef(session.refetch);
  const externalSuspension = useRef(false);
  const channel = useRef<AuthInvalidationChannel | null>(null);
  const publishedAccount = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (authentication.status === "authenticated" || authentication.status === "unauthenticated") confirmedIdentity.current = identityKey(authentication);
    refetchSession.current = session.refetch;
  }, [authentication, session.refetch]);

  const revalidateSession = useCallback(async (signal: AbortSignal): Promise<RealtimeAuthentication> => {
    let retryAfterMs: number | undefined;
    const response = await authClient.getSession({
      query: { disableCookieCache: true },
      fetchOptions: {
        signal,
        onResponse({ response }) {
          if (response.status !== 429) return;
          const headers = response.headers;
          retryAfterMs = parseRetryAfterMs(headers.get("retry-after") ?? headers.get("x-retry-after"), Date.now(), 1000);
        },
      },
    });
    if (signal.aborted) return { status: "loading" };
    if (retryAfterMs !== undefined) return { status: "error", retryAfterMs };
    if (response.error) return { status: response.error.status === 401 ? "unauthenticated" : "error" };
    const current = authenticatedSession(response.data);
    if (identityKey(current) !== confirmedIdentity.current) {
      // Synchronize Better Auth's supported React session atom before accepting
      // a connection for a newly observed account/session or renewed expiry.
      await refetchSession.current({ query: { disableCookieCache: true } });
    }
    return signal.aborted ? { status: "loading" } : current;
  }, []);
  const controller = useOwnedController(revalidateSession);

  const onAuthInvalidation = useCallback((action: AuthInvalidationAction) => {
    if (channel.current) channel.current.publish(action);
    else publishLocalAuthInvalidation(action);
  }, []);
  useEffect(() => {
    const ownedChannel = createAuthInvalidationChannel((action) => {
      if (action === "suspend") {
        externalSuspension.current = true;
        controller.suspendForSignOut();
      } else if (externalSuspension.current) {
        externalSuspension.current = false;
        void controller.recoverAfterSignOutFailure().catch(() => undefined);
      } else {
        // An account change can have completed in another document while this
        // document was loading. Routine refresh preserves a healthy socket.
        void refetchSession.current({ query: { disableCookieCache: true } }).catch(() => undefined);
      }
    });
    channel.current = ownedChannel;
    const resumeSuspendedTab = () => {
      if (!externalSuspension.current) return;
      externalSuspension.current = false;
      void controller.recoverAfterSignOutFailure().catch(() => undefined);
    };
    window.addEventListener("focus", resumeSuspendedTab);
    window.addEventListener("pageshow", resumeSuspendedTab);
    return () => {
      channel.current = null;
      ownedChannel.close();
      window.removeEventListener("focus", resumeSuspendedTab);
      window.removeEventListener("pageshow", resumeSuspendedTab);
    };
  }, [controller]);

  const accountKey = authentication.status === "authenticated" ? JSON.stringify([authentication.userId, authentication.sessionId]) : authentication.status === "unauthenticated" ? "anonymous" : null;
  useEffect(() => {
    // Completing Google authentication replaces the whole document; this
    // nonsensitive signal also wakes tabs suspended before that navigation.
    if (accountKey === null || publishedAccount.current === accountKey) return;
    publishedAccount.current = accountKey;
    channel.current?.publish("revalidate");
  }, [accountKey]);

  return <RealtimeControllerProvider controller={controller} authentication={authentication} onAuthInvalidation={onAuthInvalidation}>{children}</RealtimeControllerProvider>;
}
