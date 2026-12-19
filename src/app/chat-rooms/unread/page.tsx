/* eslint-disable @next/next/no-html-link-for-pages -- Protected unread navigation deliberately requests current server authority. */
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { DirectoryPage, DirectoryIneligible } from "@/components/chat-directory/presentation";
import { DirectorySessionBoundary } from "@/components/chat-directory/session-boundary";
import { UnreadRoomList } from "@/components/chat-unread/unread-room-list";
import { getAuthDatabasePool } from "@/lib/auth";
import { requireRoomDirectory } from "@/lib/chat-rooms/directory-server";
import { createRoomUnreadRepository } from "@/lib/chat-rooms/unread-repository";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import type { RoomUnreadRoomPage } from "../../../../shared/chat-room-unread";

export const metadata = { title: "Unread Chat Rooms | TutorSeekers", robots: { index: false, follow: false } };
type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

async function Rooms({ searchParams }: Props) {
  const { actor, access, scope } = await requireRoomDirectory(), raw = await searchParams;
  let invalid = Object.keys(raw).some(key => key !== "cursor" && raw[key] !== undefined)
    || raw.cursor !== undefined && (typeof raw.cursor !== "string" || !/^v1\.[A-Za-z0-9_-]{40,1500}$/.test(raw.cursor));
  let denied = !access.eligible, page: RoomUnreadRoomPage | undefined;
  if (!denied && !invalid) {
    try { page = await createRoomUnreadRepository(getAuthDatabasePool()).list(actor, typeof raw.cursor === "string" ? { cursor: raw.cursor } : {}); }
    catch (error) {
      if (error instanceof ChatRoomError && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
      if (error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED") denied = true;
      else if (error instanceof ChatRoomError && error.code === "INVALID_INPUT") invalid = true;
      else throw new Error("Unread chat rooms are temporarily unavailable. Please try again.");
    }
  }
  return <DirectorySessionBoundary key={scope} scope={scope}><DirectoryPage>
    <a href="/chat-rooms" className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">Back to Chat Rooms</a>
    <div className="space-y-3"><h1 className="text-3xl font-semibold tracking-tight">Rooms with unread messages</h1><p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">Your currently readable joined conversations, including archived rooms with unread history.</p></div>
    {denied ? <DirectoryIneligible /> : invalid ? <section role="status" className="space-y-4 rounded-xl border border-border p-6"><p>Room availability has changed or this page link is invalid.</p><a href="/chat-rooms/unread" className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">Start from the first unread page</a></section>
      : page && <UnreadRoomList page={page} hasCursor={typeof raw.cursor === "string"} />}
  </DirectoryPage></DirectorySessionBoundary>;
}

export default function UnreadRoomsPage(props: Props) {
  return <Suspense fallback={<div role="status" className="mx-auto max-w-xl px-5 py-12">Loading unread rooms…</div>}><Rooms {...props} /></Suspense>;
}
