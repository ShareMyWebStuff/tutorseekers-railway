"use client";

import type { ReactNode } from "react";
import { RoomManagementSessionBoundary, useRoomManagementScope } from "../chat-rooms/session-boundary";

export const useChatAdminScope = useRoomManagementScope;

export function AdminSessionBoundary({ scope, children }: { scope: string; children: ReactNode }) {
  return <RoomManagementSessionBoundary
    scope={scope}
    authorityUrl="/api/admin/chat-rooms/authority"
    checkingMessage="Checking administration access…"
    deniedHeading="Administration access needs checking"
    deniedMessage="Your session may have changed or administration is temporarily unavailable. Reload to check your current access."
  >{children}</RoomManagementSessionBoundary>;
}
