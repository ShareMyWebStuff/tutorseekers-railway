"use client";

import { useCallback, useMemo, type ReactNode } from "react";
import { authClient } from "../../lib/auth-client";
import { UnreadCountBoundary } from "./unread-count-bindings";
import type { RecoveryDiagnostic } from "../../lib/messaging/client/messaging-recovery-controller";

function recoveryDiagnostic(event: RecoveryDiagnostic) {
  if (process.env.NODE_ENV === "development") console.debug("[messaging-recovery]", event);
}

export function UnreadMessageCountProvider({ children }: { children: ReactNode }) {
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  const sessionId = session.data?.session.id;
  const unauthorized = session.error?.status === 401 || session.error?.status === 403;
  const refetch = session.refetch;
  const identity = useMemo(() => !session.isPending && !unauthorized && userId && sessionId ? { userId, sessionId } : null, [session.isPending, unauthorized, userId, sessionId]);
  const confirmSession = useCallback(async (signal: AbortSignal) => {
    const response = await authClient.getSession({ query: { disableCookieCache: true }, fetchOptions: { signal } });
    if (signal.aborted) throw new DOMException("Authentication check cancelled", "AbortError");
    if (response.error && response.error.status !== 401 && response.error.status !== 403) throw new Error("Session temporarily unavailable");
    const sameIdentity = !response.error && response.data?.user.id === userId && response.data?.session.id === sessionId;
    if (!sameIdentity) await refetch({ query: { disableCookieCache: true } });
    if (signal.aborted) throw new DOMException("Authentication check cancelled", "AbortError");
    return response.data && !response.error ? { userId: response.data.user.id, sessionId: response.data.session.id } : null;
  }, [refetch, userId, sessionId]);
  return <UnreadCountBoundary identity={identity} confirmSession={confirmSession} diagnostic={recoveryDiagnostic}>{children}</UnreadCountBoundary>;
}
