import { Suspense } from "react";
import { notFound } from "next/navigation";
import { AdminBackLink, AdminPage } from "@/components/chat-admin/presentation";
import { RoomForm } from "@/components/chat-admin/room-form";
import { AdminSessionBoundary } from "@/components/chat-admin/session-boundary";
import { requireChatRoomAdministrator } from "@/lib/chat-rooms/admin-service";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "../../loading";

export const metadata = { title: "Edit chat room | TutorSeekers", robots: { index: false, follow: false } };
type Params = Promise<{ roomId: string }>;

async function EditRoom({ params }: { params: Params }) {
  const { actor, repository, scope } = await requireChatRoomAdministrator();
  const { roomId } = await params;
  let room;
  try { room = await repository.getRoomForManagement(actor, { roomId }); }
  catch (error) { if (error instanceof ChatRoomError && (error.code === "INVALID_INPUT" || (error.code === "UNAVAILABLE" && error.reason === "ROOM_UNAVAILABLE"))) notFound(); throw error; }
  return <AdminSessionBoundary scope={scope}><AdminPage><div className="mx-auto max-w-3xl space-y-6"><div><AdminBackLink href={`/admin/chat-rooms/${encodeURIComponent(room.id)}`}>Back to room details</AdminBackLink><h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">Edit room</h1><p className="mt-3 break-words text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">Update settings for <span className="font-semibold text-foreground">{room.name}</span>. {room.ownershipType === "tutor" ? "Tutor ownership is retained." : "Platform ownership is retained."}</p></div><RoomForm key={`${room.id}:${room.version}`} room={room} /></div></AdminPage></AdminSessionBoundary>;
}

export default function EditChatRoomPage({ params }: { params: Params }) {
  return <Suspense fallback={<Loading />}><EditRoom params={params} /></Suspense>;
}
