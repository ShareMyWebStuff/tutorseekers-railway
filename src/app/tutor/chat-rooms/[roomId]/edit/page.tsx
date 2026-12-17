import { Suspense } from "react";
import { notFound } from "next/navigation";
import { RoomBackLink, RoomPage } from "@/components/chat-rooms/presentation";
import { SuspendedTutorRoom } from "@/components/chat-tutor/room-detail";
import { TutorRoomForm } from "@/components/chat-tutor/room-form";
import { TutorSessionBoundary } from "@/components/chat-tutor/session-boundary";
import { requireChatRoomTutor } from "@/lib/chat-rooms/tutor-service";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "../../loading";

export const metadata = { title: "Edit teaching room | TutorSeekers", robots: { index: false, follow: false } };
type Params = Promise<{ roomId: string }>;

async function EditTeachingRoom({ params }: { params: Params }) {
  const { actor, repository, scope } = await requireChatRoomTutor();
  const { roomId } = await params;
  let room;
  try {
    room = await repository.getTutorRoomForManagement(actor, { roomId });
  } catch (error) {
    if (error instanceof ChatRoomError && (error.code === "INVALID_INPUT" || (error.code === "UNAVAILABLE" && error.reason === "ROOM_UNAVAILABLE"))) notFound();
    throw error;
  }
  return <TutorSessionBoundary scope={scope} roomId={room.id} roomKind={room.kind}><RoomPage>
    {room.kind === "suspended" ? <SuspendedTutorRoom room={room} /> : <div className="mx-auto max-w-3xl space-y-6">
      <div><RoomBackLink href={`/tutor/chat-rooms/${encodeURIComponent(room.id)}`}>Back to room details</RoomBackLink><h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">Edit teaching room</h1><p className="mt-3 break-words text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">Update the settings for <span className="font-semibold text-foreground">{room.name}</span>.</p></div>
      <TutorRoomForm key={room.id} room={room} />
    </div>}
  </RoomPage></TutorSessionBoundary>;
}

export default function EditTeachingRoomPage({ params }: { params: Params }) {
  return <Suspense fallback={<Loading />}><EditTeachingRoom params={params} /></Suspense>;
}
