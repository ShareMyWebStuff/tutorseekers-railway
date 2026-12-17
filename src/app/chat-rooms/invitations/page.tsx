import { Suspense } from "react";
import { DirectoryHeading, DirectoryIneligible, DirectoryPage, DirectorySections } from "@/components/chat-directory/presentation";
import { DirectorySessionBoundary } from "@/components/chat-directory/session-boundary";
import { MemberWorkflowSections } from "@/components/chat-directory/workflow-presentation";
import { readRoomWorkflow, requireRoomWorkflow, workflowPageQuery, workflowReturnQuery } from "@/components/chat-directory/workflow-server";
import { requireRoomDirectory } from "@/lib/chat-rooms/directory-server";
import Loading from "../loading";

export const metadata = { title: "Invitations | TutorSeekers", robots: { index: false, follow: false } };
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function Invitations({ searchParams }: { searchParams: SearchParams }) {
  const { scope, access } = await requireRoomDirectory();
  const { actor, repository } = await requireRoomWorkflow();
  const raw = await searchParams;
  const { query: workflowQuery, invalid } = workflowPageQuery(raw);
  const returnQuery = workflowReturnQuery(raw);
  const query = { ...returnQuery, ...workflowQuery };
  const [invitationResult, requestResult] = await Promise.all([
    invalid ? Promise.resolve(null) : readRoomWorkflow(repository.listMyInvitations(actor, { ...(query.invitationCursor ? { cursor: query.invitationCursor } : {}) })),
    invalid ? Promise.resolve(null) : readRoomWorkflow(repository.listMyRequests(actor, { ...(query.requestCursor ? { cursor: query.requestCursor } : {}) })),
  ]);
  const denied = invitationResult?.kind === "denied" || requestResult?.kind === "denied";
  const invitations = invitationResult?.kind === "ready" ? invitationResult.value : { items: [], nextCursor: null, pendingCount: 0 };
  const requests = requestResult?.kind === "ready" ? requestResult.value : { items: [], nextCursor: null, pendingCount: 0 };
  return <DirectorySessionBoundary scope={scope} key={scope}><DirectoryPage>
    <DirectoryHeading access={access} title="Invitations" />
    <DirectorySections tab="invitations" query={returnQuery} invitationCount={invitations.pendingCount} />
    {denied ? <DirectoryIneligible /> : <MemberWorkflowSections invitations={invitations} requests={requests} query={query} invalidInvitations={invalid || invitationResult?.kind === "invalid"} invalidRequests={invalid || requestResult?.kind === "invalid"} />}
  </DirectoryPage></DirectorySessionBoundary>;
}

export default function InvitationsPage({ searchParams }: { searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><Invitations searchParams={searchParams} /></Suspense>;
}
