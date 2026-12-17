import { randomUUID } from "node:crypto";
import { Suspense } from "react";
import { RoomBackLink, RoomPage } from "@/components/chat-rooms/presentation";
import { TutorRoomForm } from "@/components/chat-tutor/room-form";
import { TutorSessionBoundary } from "@/components/chat-tutor/session-boundary";
import { requireChatRoomTutor } from "@/lib/chat-rooms/tutor-service";
import Loading from "../loading";

export const metadata = { title: "Create a teaching room | TutorSeekers", robots: { index: false, follow: false } };

async function CreateTeachingRoom() {
  const { scope } = await requireChatRoomTutor();
  return <TutorSessionBoundary scope={scope}><RoomPage><div className="mx-auto max-w-3xl space-y-6">
    <div><RoomBackLink href="/tutor/chat-rooms">Back to My Teaching Rooms</RoomBackLink><h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">Create a teaching room</h1><p className="mt-3 text-sm leading-relaxed text-muted-foreground sm:text-base">Set up a dedicated space for your study group or class.</p></div>
    <TutorRoomForm key="new-teaching-room" requestId={randomUUID()} />
  </div></RoomPage></TutorSessionBoundary>;
}

export default function NewTeachingRoomPage() {
  return <Suspense fallback={<Loading />}><CreateTeachingRoom /></Suspense>;
}
