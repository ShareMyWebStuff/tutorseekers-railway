import "server-only";
import { DirectorySessionBoundary } from "../chat-directory/session-boundary";
import { getMemberManagementPageContext } from "../../lib/chat-rooms/member-management-service";
import { parseManagedMemberSearchParams } from "../../lib/chat-rooms/member-management-validation";
import { MemberManagementWorkspace } from "./workspace";

export type MemberManagementRouteProps = { params: Promise<{ roomId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };
export async function MemberManagementPageShell({ params, searchParams, surface }: MemberManagementRouteProps & { surface: "admin" | "tutor" | "room" }) {
  const { roomId } = await params;
  const context = await getMemberManagementPageContext(roomId, surface);
  const href = surface === "admin" ? `/admin/chat-rooms/${roomId}/members` : surface === "tutor" ? `/tutor/chat-rooms/${roomId}/members` : `/chat-rooms/${roomId}/members/manage`;
  const backHref = surface === "admin" ? `/admin/chat-rooms/${roomId}` : surface === "tutor" ? `/tutor/chat-rooms/${roomId}` : `/chat-rooms/${roomId}/chat`;
  let query;
  try { query = parseManagedMemberSearchParams(roomId, await searchParams); }
  catch { return <section className="mx-auto max-w-3xl space-y-4 px-5 py-10"><h1 className="text-2xl font-semibold">Member filters are invalid</h1><p>Clear the filters to check current room members.</p><a href={href} className="inline-flex min-h-11 items-center underline">Reset member filters</a></section>; }
  // Protected members/counts load only after current client session checks.
  return <DirectorySessionBoundary scope={context.scope}><MemberManagementWorkspace roomId={context.roomId} scope={context.scope} query={query} href={href} backHref={backHref} backLabel={surface === "room" ? "Back to room chat" : "Back to room management"} /></DirectorySessionBoundary>;
}
export function MemberManagementLoading() { return <p role="status" className="mx-auto max-w-3xl px-5 py-10">Checking member management access…</p>; }
