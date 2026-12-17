"use client";

import { createContext, useContext, useEffect, useState } from "react";

export type DirectorySessionActions = Readonly<{
  ready: boolean;
  canAct(): boolean;
  clearProtectedRoom(): void;
  announce(message: string): void;
  notice: string;
  membershipChanged: boolean;
}>;

const inactive: DirectorySessionActions = { ready: false, canAct: () => false, clearProtectedRoom() {}, announce() {}, notice: "", membershipChanged: false };
export const DirectorySessionActionsContext = createContext<DirectorySessionActions>(inactive);
export const useDirectorySessionActions = () => useContext(DirectorySessionActionsContext);

export function DirectoryMembershipNotice() {
  const { notice } = useDirectorySessionActions();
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
  return notice || returned ? <p role="status" className="rounded-xl border border-emerald-800/20 bg-emerald-50 p-4 text-sm text-emerald-950">{notice || returned}</p> : null;
}
