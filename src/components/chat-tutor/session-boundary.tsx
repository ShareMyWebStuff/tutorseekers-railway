"use client";

import type { ReactNode } from "react";
import { RoomManagementSessionBoundary, useRoomManagementScope } from "../chat-rooms/session-boundary";

export const useChatTutorScope = useRoomManagementScope;

export function TutorSessionBoundary({ scope, roomId, roomKind, children }: {
  scope: string;
  roomId?: string;
  roomKind?: "manageable" | "suspended";
  children: ReactNode;
}) {
  const query = roomId ? "?" + new URLSearchParams({ roomId }).toString() : "";
  return <RoomManagementSessionBoundary
    scope={scope}
    authorityUrl={"/api/tutor/chat-rooms/authority" + query}
    expectedRoomKind={roomKind}
    recheckIntervalMs={30_000}
    checkingMessage="Checking teaching room access…"
    deniedHeading="Teaching room access needs checking"
    deniedMessage="Your session or teaching room permissions may have changed. Reload to check your current access."
  >{children}</RoomManagementSessionBoundary>;
}
