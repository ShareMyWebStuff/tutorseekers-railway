import { Suspense } from "react";
import { notFound } from "next/navigation";
import { RoomPage } from "@/components/chat-rooms/presentation";
import { SuspendedTutorRoom, TutorRoomDetails } from "@/components/chat-tutor/room-detail";
import { TutorSessionBoundary } from "@/components/chat-tutor/session-boundary";
import { requireChatRoomTutor } from "@/lib/chat-rooms/tutor-service";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "../loading";
import { RoomWorkflowManagement } from "@/components/chat-directory/workflow-server";

export const metadata = { title: "Your teaching room | TutorSeekers", robots: { index: false, follow: false } };
type Params = Promise<{ roomId: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function ManageTeachingRoom({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  const { actor, repository, scope } = await requireChatRoomTutor();
  const { roomId } = await params;
  let room;
  try {
    room = await repository.getTutorRoomForManagement(actor, { roomId });
  } catch (error) {
    if (error instanceof ChatRoomError && (error.code === "INVALID_INPUT" || (error.code === "UNAVAILABLE" && error.reason === "ROOM_UNAVAILABLE"))) notFound();
    throw error;
  }
  const query = await searchParams;
  const success = query.success === "created" || query.success === "updated" || query.success === "status" ? query.success : null;
  return <TutorSessionBoundary scope={scope} roomId={room.id} roomKind={room.kind}><RoomPage>
    {room.kind === "suspended" ? <SuspendedTutorRoom room={room} /> : <TutorRoomDetails room={room} success={success} />}
    {room.kind !== "suspended" && <RoomWorkflowManagement roomId={room.id} surface="tutor" searchParams={searchParams} />}
  </RoomPage></TutorSessionBoundary>;
}

export default function TeachingRoomPage({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><ManageTeachingRoom params={params} searchParams={searchParams} /></Suspense>;
}
