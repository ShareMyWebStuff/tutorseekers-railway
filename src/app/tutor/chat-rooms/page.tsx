import { Suspense } from "react";
import { RoomBackLink, RoomPage } from "@/components/chat-rooms/presentation";
import { TutorCreateLink, TutorRoomFilters, TutorRoomResults, TutorRoomStatistics } from "@/components/chat-tutor/room-overview";
import { TutorSessionBoundary } from "@/components/chat-tutor/session-boundary";
import { requireChatRoomTutor } from "@/lib/chat-rooms/tutor-service";
import { parseTutorRoomSearchParams } from "@/lib/chat-rooms/tutor-validation";
import type { TutorRoomQuery } from "@/lib/chat-rooms/tutor-types";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "./loading";

export const metadata = { title: "My Teaching Rooms | TutorSeekers", robots: { index: false, follow: false } };
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function TeachingRoomOverview({ searchParams }: { searchParams: SearchParams }) {
  const { actor, repository, scope } = await requireChatRoomTutor();
  let query: TutorRoomQuery = {};
  let invalid = false;
  try {
    query = parseTutorRoomSearchParams(await searchParams);
  } catch (error) {
    if (!(error instanceof ChatRoomError) || error.code !== "INVALID_INPUT") throw error;
    invalid = true;
  }
  const [statistics, page] = await Promise.all([
    repository.getTutorRoomStatistics(actor),
    invalid ? Promise.resolve(null) : repository.listOwnedTutorRooms(actor, query).catch(error => {
      if (!(error instanceof ChatRoomError) || error.code !== "INVALID_INPUT") throw error;
      invalid = true;
      return null;
    }),
  ]);
  return <TutorSessionBoundary scope={scope}><RoomPage>
    <div>
      <RoomBackLink href="/dashboard">Back to dashboard</RoomBackLink>
      <div className="mt-3 flex flex-col justify-between gap-5 sm:flex-row sm:items-start"><div className="min-w-0 space-y-3"><h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">My Teaching Rooms</h1><p className="text-sm leading-relaxed text-muted-foreground sm:text-base">Create and manage your study groups and discussion rooms.</p></div><TutorCreateLink /></div>
    </div>
    <TutorRoomStatistics statistics={statistics} />
    <TutorRoomFilters query={query} invalid={invalid} />
    {page && <TutorRoomResults page={page} query={query} />}
  </RoomPage></TutorSessionBoundary>;
}

export default function TeachingRoomsPage({ searchParams }: { searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><TeachingRoomOverview searchParams={searchParams} /></Suspense>;
}
