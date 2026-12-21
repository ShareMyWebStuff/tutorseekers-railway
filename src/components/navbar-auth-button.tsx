"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { DropdownMenu } from "radix-ui";
import { Menu } from "lucide-react";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { useRealtimeAuthLifecycle } from "@/hooks/use-realtime-auth-lifecycle";
import { useUnreadMessageCount } from "@/hooks/messaging/use-unread-count";
import { unreadBadge } from "@/lib/messaging/client/unread-count";
import { UnreadMessageBadge } from "@/components/messaging/unread-message-badge";
import { clearPushBeforeAuthenticationChange } from "@/lib/push/client/auth-cleanup";
import { GroupUnreadBadge, useChatUnread } from "@/components/chat-unread/unread-provider";
import { groupUnreadBadge } from "@/lib/chat-rooms/client/unread-summary";
import { useSafeguardingAlerts } from "@/components/chat-notifications/safeguarding-alerts";
import { safeguardingDashboard } from "../../shared/chat-safeguarding-alerts";

export function NavbarAuthButton() {
  const realtime = useRealtimeAuthLifecycle();
  const { unreadMessages } = useUnreadMessageCount();
  const { total: unreadGroupMessages } = useChatUnread();
  const safeguarding = useSafeguardingAlerts(), protectedCount = safeguarding.summary?.outstanding ?? null;
  const safeguardingLabel = protectedCount === null ? "Safeguarding, count temporarily unavailable" : `Safeguarding, ${protectedCount} outstanding protected investigations`;
  const { data: session, isPending } = authClient.useSession();
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");
  const pathname = usePathname() ?? "";
  const navigation = [
    { href: "/dashboard", label: "Dashboard" },
    { href: "/messages", label: "Messages" },
    { href: "/chat-rooms", label: "Chat Rooms" },
    { href: "/lessons", label: "Lessons" },
    ...(safeguarding.verified ? [{ href: safeguardingDashboard, label: "Safeguarding" }] : []),
  ];
  const current = (href: string) => pathname === href || pathname.startsWith(href + "/");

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
        <>
          <div className="hidden max-w-full flex-wrap justify-end gap-2 lg:flex">
            {navigation.map(({ href, label }) => <Button key={href} asChild variant="ghost" size="lg" className={`min-h-11 ${current(href) ? "bg-secondary font-semibold" : ""}`}>
              {href === safeguardingDashboard ? <a href={href} aria-label={safeguardingLabel} data-safeguarding-count={protectedCount ?? ""}>{label}{protectedCount !== "0" && <GroupUnreadBadge count={protectedCount} />}</a> : href === "/chat-rooms" ? <a href={href} aria-current={current(href) ? "page" : undefined} aria-label={groupUnreadBadge(unreadGroupMessages).label} data-chat-unread-count={unreadGroupMessages ?? ""}>{label}<GroupUnreadBadge count={unreadGroupMessages} /></a> : <Link href={href} aria-current={current(href) ? "page" : undefined} aria-label={href === "/messages" ? unreadBadge(unreadMessages).label : undefined}>{label}{href === "/messages" && <UnreadMessageBadge count={unreadMessages} />}</Link>}
            </Button>)}
            <Button type="button" variant="outline" size="lg" className="min-h-11" onClick={signOut} disabled={signingOut} aria-busy={signingOut}>{signingOut ? "Signing out…" : "Sign Out"}</Button>
          </div>
          <div className="lg:hidden">
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild><Button variant="outline" className="min-h-11 gap-2" aria-label="Open account menu"><Menu className="size-4" aria-hidden="true" />Menu</Button></DropdownMenu.Trigger>
              <DropdownMenu.Portal><DropdownMenu.Content align="end" sideOffset={8} className="z-50 min-w-52 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-1.5 shadow-lg">
                {navigation.map(({ href, label }) => <DropdownMenu.Item key={href} asChild className="flex min-h-11 items-center gap-2 rounded-lg px-3 py-2 text-sm outline-none focus:bg-secondary data-highlighted:bg-secondary">
                  <a href={href} aria-current={current(href) ? "page" : undefined} aria-label={href === safeguardingDashboard ? safeguardingLabel : href === "/messages" ? unreadBadge(unreadMessages).label : href === "/chat-rooms" ? groupUnreadBadge(unreadGroupMessages).label : undefined} data-safeguarding-count={href === safeguardingDashboard ? protectedCount ?? "" : undefined} data-chat-unread-count={href === "/chat-rooms" ? unreadGroupMessages ?? "" : undefined} className={current(href) ? "bg-secondary font-semibold" : undefined}>{label}{href === "/messages" && <UnreadMessageBadge count={unreadMessages} />}{href === "/chat-rooms" && <GroupUnreadBadge count={unreadGroupMessages} />}{href === safeguardingDashboard && protectedCount !== "0" && <GroupUnreadBadge count={protectedCount} />}</a>
                </DropdownMenu.Item>)}
                <DropdownMenu.Separator className="my-1 h-px bg-border" />
                <DropdownMenu.Item asChild className="flex min-h-11 w-full items-center rounded-lg px-3 py-2 text-left text-sm outline-none focus:bg-secondary data-highlighted:bg-secondary"><button type="button" onClick={signOut} disabled={signingOut} aria-busy={signingOut}>{signingOut ? "Signing out…" : "Sign Out"}</button></DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </>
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
