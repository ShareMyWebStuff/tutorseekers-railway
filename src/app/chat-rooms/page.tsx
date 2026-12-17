import { Suspense } from "react";
import { redirect } from "next/navigation";
import { DirectoryHeading, DirectoryIneligible, DirectoryPage, DirectoryResults, DirectorySections, InvalidDirectoryQuery } from "@/components/chat-directory/presentation";
import { DirectorySessionBoundary } from "@/components/chat-directory/session-boundary";
import { DirectorySearchControls } from "@/components/chat-directory/search-controls";
import { requireRoomDirectory } from "@/lib/chat-rooms/directory-server";
import { parseDirectorySearchParams } from "@/lib/chat-rooms/directory-validation";
import type { DirectoryQuery } from "@/lib/chat-rooms/directory-types";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "./loading";

export const metadata = { title: "Chat Rooms | TutorSeekers", robots: { index: false, follow: false } };
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function readDirectory<T>(operation: Promise<T>) {
  try { return { kind: "ready", value: await operation } as const; }
  catch (error) {
    if (error instanceof ChatRoomError && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
    if (error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED") return { kind: "denied" } as const;
    if (error instanceof ChatRoomError && error.code === "INVALID_INPUT") return { kind: "invalid" } as const;
    throw new Error("Chat rooms are temporarily unavailable. Please try again.");
  }
}

async function Directory({ searchParams }: { searchParams: SearchParams }) {
  const { actor, repository, access, scope } = await requireRoomDirectory();
  let query: DirectoryQuery = { tab: "my-rooms" };
  let invalidQuery = false;
  const raw = await searchParams;
  try { query = parseDirectorySearchParams(raw); }
  catch (error) {
    if (!(error instanceof ChatRoomError) || error.code !== "INVALID_INPUT") throw new Error("Chat rooms are temporarily unavailable.");
    invalidQuery = true;
    // A broken/obsolete cursor can be discarded without losing valid search
    // criteria. Other invalid or duplicate parameters still fail closed.
    try { query = parseDirectorySearchParams({ ...raw, cursor: undefined }); } catch { /* The safe section default remains. */ }
  }
  const [optionsResult, pageResult] = access.eligible ? await Promise.all([
    readDirectory(repository.getFilterOptions(actor, { tab: query.tab })),
    invalidQuery ? Promise.resolve(null) : readDirectory(repository.listRooms(actor, query)),
  ]) : [null, null];
  const denied = optionsResult?.kind === "denied" || pageResult?.kind === "denied";
  const currentAccess = denied ? { eligible: false, canManageTutorRooms: false, canManagePlatformRooms: false } : access;
  const invalid = invalidQuery || optionsResult?.kind === "invalid" || pageResult?.kind === "invalid";
  const options = optionsResult?.kind === "ready" ? optionsResult.value : null;
  const page = pageResult?.kind === "ready" ? pageResult.value : null;
  return <DirectorySessionBoundary key={scope} scope={scope}><DirectoryPage>
    <DirectoryHeading access={currentAccess} />
    {currentAccess.eligible ? <><DirectorySections tab={query.tab ?? "my-rooms"} query={query} />{options && <DirectorySearchControls query={query} options={options} />}{invalid ? <InvalidDirectoryQuery tab={query.tab ?? "my-rooms"} query={query} /> : page && <DirectoryResults page={page} query={query} />}</> : <DirectoryIneligible />}
  </DirectoryPage></DirectorySessionBoundary>;
}

export default function ChatRoomsPage({ searchParams }: { searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><Directory searchParams={searchParams} /></Suspense>;
}
