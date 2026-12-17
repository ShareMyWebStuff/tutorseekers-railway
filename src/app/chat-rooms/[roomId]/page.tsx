import { Suspense } from "react";
import { redirect } from "next/navigation";
import { RoomDetails, UnavailableWithDeparture } from "@/components/chat-directory/presentation";
import { DirectorySessionBoundary } from "@/components/chat-directory/session-boundary";
import { readRoomWorkflow, requireRoomWorkflow } from "@/components/chat-directory/workflow-server";
import { requireRoomDirectory } from "@/lib/chat-rooms/directory-server";
import { parseDirectorySearchParams } from "@/lib/chat-rooms/directory-validation";
import type { DirectoryQuery } from "@/lib/chat-rooms/directory-types";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import { MessagingError } from "@/lib/messaging/types";
import Loading from "../loading";
import RoomUnavailable from "../not-found";

export const metadata = { title: "Room details | TutorSeekers", robots: { index: false, follow: false } };
type Props = { params: Promise<{ roomId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

async function Details({ params, searchParams }: Props) {
  const { actor, repository, membershipRepository, access, scope } = await requireRoomDirectory();
  // Missing and denied resources are expected results, not render failures.
  // With Cache Components this request-time check follows the streamed shell
  // (HTTP 200); render the same safe state without aborting its Suspense tree.
  const { roomId } = await params;
  let returnQuery: DirectoryQuery;
  try { returnQuery = parseDirectorySearchParams(await searchParams); }
  catch { returnQuery = { tab: "my-rooms" as const }; }
  const unavailable = async () => {
    try {
      await membershipRepository.getDepartureAction(actor, { roomId });
      return <DirectorySessionBoundary key={scope} scope={scope}><UnavailableWithDeparture roomId={roomId} query={returnQuery} /></DirectorySessionBoundary>;
    } catch (error) {
      if (error instanceof ChatRoomError && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
      if (error instanceof ChatRoomError && ((error.code === "UNAVAILABLE" && error.reason !== undefined) || ["NOT_AUTHORIZED", "INVALID_INPUT"].includes(error.code))) return <RoomUnavailable />;
      throw new Error("Chat rooms are temporarily unavailable. Please try again.");
    }
  };
  if (!access.eligible) return unavailable();
  let room;
  try { room = await repository.getRoomDetails(actor, { roomId }); }
  catch (error) {
    if ((error instanceof MessagingError || error instanceof ChatRoomError) && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
    if (error instanceof ChatRoomError && (error.reason === "ROOM_UNAVAILABLE" || ["NOT_AUTHORIZED", "INVALID_INPUT"].includes(error.code))) return unavailable();
    throw new Error("Chat rooms are temporarily unavailable. Please try again.");
  }
  const actions = await membershipRepository.getRoomActions(actor, { roomIds: [room.id] });
  if (!actions[room.id]) return unavailable();
  const workflow = await requireRoomWorkflow();
  const [requestResult, countResult] = await Promise.all([
    readRoomWorkflow(workflow.repository.getRoomRequestActions(workflow.actor, { roomIds: [room.id] })),
    readRoomWorkflow(workflow.repository.listMyInvitations(workflow.actor, { limit: 1 })),
  ]);
  if (requestResult.kind !== "ready" || countResult.kind !== "ready" || !requestResult.value[room.id]) return unavailable();
  return <DirectorySessionBoundary key={scope} scope={scope}><RoomDetails room={room} query={returnQuery} actions={actions[room.id]} requestActions={requestResult.value[room.id]} invitationCount={countResult.value.pendingCount} /></DirectorySessionBoundary>;
}

export default function RoomDetailsPage(props: Props) {
  return <Suspense fallback={<Loading />}><Details {...props} /></Suspense>;
}
