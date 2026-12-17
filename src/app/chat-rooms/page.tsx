import { Suspense } from "react";
import { redirect } from "next/navigation";
import { DirectoryHeading, DirectoryIneligible, DirectoryPage, DirectoryResults, DirectorySections, InvalidDirectoryQuery } from "@/components/chat-directory/presentation";
import { DirectorySessionBoundary } from "@/components/chat-directory/session-boundary";
import { requireRoomDirectory } from "@/lib/chat-rooms/directory-server";
import { parseDirectorySearchParams } from "@/lib/chat-rooms/directory-validation";
import type { DirectoryQuery } from "@/lib/chat-rooms/directory-types";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "./loading";

export const metadata = { title: "Chat Rooms | TutorSeekers", robots: { index: false, follow: false } };
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function Directory({ searchParams }: { searchParams: SearchParams }) {
  const { actor, repository, access, scope } = await requireRoomDirectory();
  let currentAccess = access;
  let query: DirectoryQuery = { tab: "my-rooms" };
  let invalid = false;
  try { query = parseDirectorySearchParams(await searchParams); }
  catch (error) {
    if (!(error instanceof ChatRoomError) || error.code !== "INVALID_INPUT") throw new Error("Chat rooms are temporarily unavailable.");
    invalid = true;
  }
  const page = access.eligible && !invalid ? await repository.listRooms(actor, query).catch(error => {
    if (error instanceof ChatRoomError && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
    if (error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED") {
      currentAccess = { eligible: false, canManageTutorRooms: false, canManagePlatformRooms: false };
      return null;
    }
    if (error instanceof ChatRoomError && error.code === "INVALID_INPUT") { invalid = true; return null; }
    throw new Error("Chat rooms are temporarily unavailable. Please try again.");
  }) : null;
  return <DirectorySessionBoundary key={scope} scope={scope}><DirectoryPage>
    <DirectoryHeading access={currentAccess} />
    {currentAccess.eligible ? <><DirectorySections tab={query.tab ?? "my-rooms"} />{invalid ? <InvalidDirectoryQuery tab={query.tab ?? "my-rooms"} /> : page && <DirectoryResults page={page} query={query} />}</> : <DirectoryIneligible />}
  </DirectoryPage></DirectorySessionBoundary>;
}

export default function ChatRoomsPage({ searchParams }: { searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><Directory searchParams={searchParams} /></Suspense>;
}
