import { randomUUID } from "node:crypto";
import { Suspense } from "react";
import { AdminBackLink, AdminPage } from "@/components/chat-admin/presentation";
import { RoomForm } from "@/components/chat-admin/room-form";
import { AdminSessionBoundary } from "@/components/chat-admin/session-boundary";
import { requireChatRoomAdministrator } from "@/lib/chat-rooms/admin-service";
import Loading from "../loading";

export const metadata = { title: "Create a chat room | TutorSeekers", robots: { index: false, follow: false } };

async function CreateRoom() {
  const { scope } = await requireChatRoomAdministrator();
  return <AdminSessionBoundary scope={scope}><AdminPage><div className="mx-auto max-w-3xl space-y-6"><div><AdminBackLink /><h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">Create a chat room</h1><p className="mt-3 text-sm leading-relaxed text-muted-foreground sm:text-base">Create a community room for eligible TutorSeekers members.</p></div><RoomForm requestId={randomUUID()} /></div></AdminPage></AdminSessionBoundary>;
}

export default function NewChatRoomPage() {
  return <Suspense fallback={<Loading />}><CreateRoom /></Suspense>;
}
