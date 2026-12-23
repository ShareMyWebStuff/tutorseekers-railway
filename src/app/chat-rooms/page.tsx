import { savedMessagesHref } from "../../../shared/chat-bookmarks";
import { Bookmark } from "lucide-react";
import { bookmarkSettings } from "@/lib/chat-rooms/bookmarks";
import { randomUUID } from "node:crypto";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { ChangedDirectoryResults, DirectoryHeading, DirectoryIneligible, DirectoryPage, DirectoryResults, DirectorySections, InvalidDirectoryQuery } from "@/components/chat-directory/presentation";
import { DirectorySessionBoundary } from "@/components/chat-directory/session-boundary";
import { DirectorySearchControls } from "@/components/chat-directory/search-controls";
import { readRoomWorkflow, requireRoomWorkflow } from "@/components/chat-directory/workflow-server";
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
  const { actor, repository, membershipRepository, access, scope } = await requireRoomDirectory();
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
  const [optionsResult, pageResult, workflow] = access.eligible ? await Promise.all([
    readDirectory(repository.getFilterOptions(actor, { tab: query.tab })),
    invalidQuery ? Promise.resolve(null) : readDirectory(repository.listRooms(actor, query)),
    requireRoomWorkflow("chat-rooms", actor),
  ]) : [null, null, null];
  const page = pageResult?.kind === "ready" ? pageResult.value : null;
  const [actionsResult, requestActionsResult, countResult] = await Promise.all([
    page ? readDirectory(membershipRepository.getRoomActions(actor, { roomIds: page.items.map(room => room.id) })) : Promise.resolve(null),
    page && workflow ? readRoomWorkflow(workflow.repository.getRoomRequestActions(workflow.actor, { roomIds: page.items.map(room => room.id) })) : Promise.resolve(null),
    workflow ? readRoomWorkflow(workflow.repository.listMyInvitations(workflow.actor, { limit: 1 })) : Promise.resolve(null),
  ]);
  const denied = optionsResult?.kind === "denied" || pageResult?.kind === "denied" || actionsResult?.kind === "denied" || requestActionsResult?.kind === "denied" || countResult?.kind === "denied";
  const currentAccess = denied ? { eligible: false, canManageTutorRooms: false, canManagePlatformRooms: false } : access;
  const invalid = invalidQuery || optionsResult?.kind === "invalid" || pageResult?.kind === "invalid";
  const options = optionsResult?.kind === "ready" ? optionsResult.value : null;
  const actions = actionsResult?.kind === "ready" ? actionsResult.value : {};
  const requestActions = requestActionsResult?.kind === "ready" ? requestActionsResult.value : {};
  const invitationCount = countResult?.kind === "ready" ? countResult.value.pendingCount : undefined;
  // A second current-authority read can observe a concurrent revocation.
  // Suppress the whole stale page and its metadata suggestions rather than
  // leaking its previous DTOs or filtering a bounded page in JavaScript.
  const changed = !!page && page.items.some(room => !Object.hasOwn(actions, room.id) || !Object.hasOwn(requestActions, room.id));
  // Only a newly executed server projection gets a fresh boundary. A
  // history restore of an old Activity still encounters its cleared gate.
  return <DirectorySessionBoundary key={randomUUID()} scope={scope}><DirectoryPage>
    <DirectoryHeading access={currentAccess} />
    {currentAccess.eligible&&bookmarkSettings()&&<a href={savedMessagesHref} className="inline-flex min-h-11 items-center gap-2 rounded-lg px-2 font-medium underline underline-offset-4">
      <Bookmark className="size-5" aria-hidden="true"/>Saved messages
    </a>}
    {currentAccess.eligible ? <><DirectorySections tab={query.tab ?? "my-rooms"} query={query} invitationCount={invitationCount} />{changed ? <ChangedDirectoryResults query={query} /> : <>{options && <DirectorySearchControls query={query} options={options} />}{invalid ? <InvalidDirectoryQuery tab={query.tab ?? "my-rooms"} query={query} /> : page && <DirectoryResults page={page} query={query} actions={actions} requestActions={requestActions} />}</>}</> : <DirectoryIneligible />}
  </DirectoryPage></DirectorySessionBoundary>;
}

export default function ChatRoomsPage({ searchParams }: { searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><Directory searchParams={searchParams} /></Suspense>;
}
