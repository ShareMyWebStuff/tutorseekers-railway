"use client";

import { useState } from "react";
import Link from "next/link";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { useRealtimeAuthLifecycle } from "@/hooks/use-realtime-auth-lifecycle";
import { useUnreadMessageCount } from "@/hooks/messaging/use-unread-count";
import { unreadBadge } from "@/lib/messaging/client/unread-count";
import { UnreadMessageBadge } from "@/components/messaging/unread-message-badge";
import { clearPushBeforeAuthenticationChange } from "@/lib/push/client/auth-cleanup";

export function NavbarAuthButton() {
  const realtime = useRealtimeAuthLifecycle();
  const { unreadMessages } = useUnreadMessageCount();
  const { data: session, isPending } = authClient.useSession();
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");

  async function signOut() {
    setSigningOut(true);
    setError("");
    realtime.suspendForSignOut();
    try {
      await clearPushBeforeAuthenticationChange();
      const result = await authClient.signOut();
      if (result.error) throw new Error("Sign-out failed");
      realtime.notifyAuthenticationChanged();
      // Discard preserved account screens and form errors after ending the session.
      window.location.replace("/account");
    } catch {
      await realtime.recoverAfterSignOutFailure().catch(() => undefined);
      setError("Sign out failed. Please try again.");
      setSigningOut(false);
    }
  }

  return (
    <div className="flex min-w-0 max-w-full flex-col items-end gap-2">
      {signingOut || session ? (
        <div className="flex max-w-full flex-wrap justify-end gap-2">
          <Button asChild variant="ghost" size="lg">
            <Link href="/dashboard">Dashboard</Link>
          </Button>
          <Button asChild variant="ghost" size="lg">
            <Link href="/messages" aria-label={unreadBadge(unreadMessages).label}>
              Messages
              <UnreadMessageBadge count={unreadMessages} />
            </Link>
          </Button>
          <Button asChild variant="ghost" size="lg">
            <Link href="/lessons">Lessons</Link>
          </Button>
          <Button type="button" variant="outline" size="lg" onClick={signOut}
            disabled={signingOut} aria-busy={signingOut}>
            {signingOut ? "Signing out…" : "Sign Out"}
          </Button>
        </div>
      ) : isPending ? (
        <Button type="button" variant="outline" size="lg" disabled aria-busy="true">Account</Button>
      ) : (
        <Button asChild variant="outline" size="lg">
          {/* A fresh auth visit clears any previously cached form error. */}
          <a href="/account">Sign In</a>
        </Button>
      )}
      {error && <p role="alert" className="max-w-40 text-right text-sm text-destructive">{error}</p>}
    </div>
  );
}
