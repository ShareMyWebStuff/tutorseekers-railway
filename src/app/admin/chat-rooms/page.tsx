import { Suspense } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AdminBackLink, AdminPage } from "@/components/chat-admin/presentation";
import { RoomFilters, RoomResults, RoomStatistics } from "@/components/chat-admin/room-overview";
import { AdminSessionBoundary } from "@/components/chat-admin/session-boundary";
import { requireChatRoomAdministrator } from "@/lib/chat-rooms/admin-service";
import { parseAdminRoomSearchParams } from "@/lib/chat-rooms/admin-validation";
import type { AdminRoomQuery } from "@/lib/chat-rooms/admin-types";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import Loading from "./loading";

export const metadata = { title: "Chat room management | TutorSeekers", robots: { index: false, follow: false } };
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function RoomOverview({ searchParams }: { searchParams: SearchParams }) {
  const { actor, repository, scope } = await requireChatRoomAdministrator();
  let query: AdminRoomQuery = {};
  let invalid = false;
  try { query = parseAdminRoomSearchParams(await searchParams); }
  catch (error) { if (!(error instanceof ChatRoomError) || error.code !== "INVALID_INPUT") throw error; invalid = true; }
  const [statistics, page] = await Promise.all([
    repository.getAdminRoomStatistics(actor),
    invalid ? Promise.resolve(null) : repository.listRoomsForAdministration(actor, query),
  ]);
  return <AdminSessionBoundary scope={scope}><AdminPage>
    <Link href="/admin/chat-rooms/reports" prefetch={false} className="inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4">Review message reports</Link>
    <div><AdminBackLink href="/dashboard">Back to dashboard</AdminBackLink><div className="mt-3 flex flex-col justify-between gap-5 sm:flex-row sm:items-start"><div className="min-w-0 space-y-2"><p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Administration</p><h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Chat room management</h1><p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">Create and manage community rooms, oversee tutor rooms and review room activity.</p></div><Button asChild className="min-h-11 self-start"><Link href="/admin/chat-rooms/new" prefetch={false}><Plus className="size-4" aria-hidden="true" />Create room</Link></Button></div></div>
    <RoomStatistics statistics={statistics} />
    <RoomFilters query={query} invalid={invalid} />
    {page && <RoomResults page={page} query={query} />}
  </AdminPage></AdminSessionBoundary>;
}

export default function ChatRoomManagementPage({ searchParams }: { searchParams: SearchParams }) {
  return <Suspense fallback={<Loading />}><RoomOverview searchParams={searchParams} /></Suspense>;
}
