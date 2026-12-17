import { Suspense } from "react";
import { redirect } from "next/navigation";
import { SelfDeparturePage } from "@/components/chat-directory/presentation";
import { DirectorySessionBoundary } from "@/components/chat-directory/session-boundary";
import { requireRoomDirectory } from "@/lib/chat-rooms/directory-server";
import { parseDirectorySearchParams } from "@/lib/chat-rooms/directory-validation";
import type { DirectoryQuery } from "@/lib/chat-rooms/directory-types";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "../../loading";
import RoomUnavailable from "../../not-found";

export const metadata = { title: "Leave a room | TutorSeekers", robots: { index: false, follow: false } };
type Props = { params: Promise<{ roomId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

async function Departure({ params, searchParams }: Props) {
  const { actor, membershipRepository, scope } = await requireRoomDirectory();
  const { roomId } = await params;
  let query: DirectoryQuery;
  try { query = parseDirectorySearchParams(await searchParams); } catch { query = { tab: "my-rooms" }; }
  let action;
  try {
    // This self-only operation deliberately does not require ordinary room
    // discovery, participation eligibility or message-reading authority.
    action = await membershipRepository.getDepartureAction(actor, { roomId });
  } catch (error) {
    if (error instanceof ChatRoomError && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
    if (error instanceof ChatRoomError && ((error.code === "UNAVAILABLE" && error.reason !== undefined) || ["NOT_AUTHORIZED", "INVALID_INPUT"].includes(error.code))) return <RoomUnavailable />;
    throw new Error("Chat rooms are temporarily unavailable. Please try again.");
  }
  return <DirectorySessionBoundary key={scope} scope={scope}><SelfDeparturePage roomId={roomId} action={action} query={query} /></DirectorySessionBoundary>;
}

export default function DeparturePage(props: Props) {
  return <Suspense fallback={<Loading />}><Departure {...props} /></Suspense>;
}
