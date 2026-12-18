"use client";

import { createContext, useContext, useEffect, useState } from "react";

export type DirectorySessionActions = Readonly<{
  ready: boolean;
  canAct(): boolean;
  clearProtectedRoom(): void;
  announce(message: string, action?: Readonly<{ href: string; label: string }>): void;
  notice: string;
  noticeAction?: Readonly<{ href: string; label: string }>;
  membershipChanged: boolean;
}>;

const inactive: DirectorySessionActions = { ready: false, canAct: () => false, clearProtectedRoom() {}, announce() {}, notice: "", membershipChanged: false };
export const DirectorySessionActionsContext = createContext<DirectorySessionActions>(inactive);
export const useDirectorySessionActions = () => useContext(DirectorySessionActionsContext);

export function DirectoryMembershipNotice() {
  const { notice, noticeAction } = useDirectorySessionActions();
  const [returned, setReturned] = useState("");
  useEffect(() => {
    let stopped = false;
    // Only a fixed, nonsensitive action category crosses a full navigation.
    // No room metadata, token or user-supplied return URL is retained.
    const message = window.location.hash === "#room-left" ? "You have left the room."
      : window.location.hash === "#room-joined" ? "You have joined the room." : "";
    if (message) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      queueMicrotask(() => { if (!stopped) setReturned(message); });
    }
    return () => { stopped = true; };
  }, []);
  return notice || returned ? <div role="status" className="space-y-3 rounded-xl border border-emerald-800/20 bg-emerald-50 p-4 text-sm text-emerald-950"><p>{notice || returned}</p>{noticeAction && <a href={noticeAction.href} className="inline-flex min-h-11 items-center rounded-lg bg-ink-navy px-4 py-2 font-semibold text-warm-ivory focus-visible:outline-2 focus-visible:outline-offset-2">{noticeAction.label}</a>}</div> : null;
}
