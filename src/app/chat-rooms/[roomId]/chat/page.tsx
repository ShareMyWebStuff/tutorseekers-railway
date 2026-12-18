import { Suspense } from "react";
import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { RoomChatUnavailable, RoomChatWorkspace } from "@/components/chat-messages/workspace";
import { getRoomMessageService } from "@/lib/chat-rooms/message-service";
import { parseDirectorySearchParams, directoryQueryParams } from "@/lib/chat-rooms/directory-validation";
import type { DirectoryQuery } from "@/lib/chat-rooms/directory-types";
import { getMessagingActorIdentity } from "@/lib/messaging/actor";
import { ChatRoomError } from "@/lib/chat-rooms/types";
import { MessagingError } from "@/lib/messaging/types";
import type { RoomChatShell } from "@/lib/chat-rooms/message-types";

export const metadata = { title: "Room chat | TutorSeekers", robots: { index: false, follow: false } };
type Props = { params: Promise<{ roomId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

async function Workspace({ params, searchParams }: Props) {
  const { roomId } = await params;
  let query: DirectoryQuery;
  try { query = parseDirectorySearchParams(await searchParams); } catch { query = { tab: "my-rooms" }; }
  let shell: RoomChatShell | null = null, scope = "";
  try {
    const { actor, repository } = await getRoomMessageService(await headers());
    shell = await repository.openShell(actor, { roomId });
    const identity = getMessagingActorIdentity(actor);
    scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", identity.userId, identity.sessionId])).digest("base64url");
    // This shell contains only opaque credentials. Private metadata and bodies
    // arrive once through the client GET and can be completely cleared there.
  } catch (error) {
    if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
    if (error instanceof ChatRoomError && ((error.code === "UNAVAILABLE" && error.reason !== undefined) || ["NOT_AUTHORIZED", "INVALID_INPUT"].includes(error.code))) {
      shell = null;
    } else {
      throw new Error("Chat rooms are temporarily unavailable. Please try again.");
    }
  }
  const returnParams = directoryQueryParams(query).toString();
  return shell ? <RoomChatWorkspace key={shell.context} roomId={roomId} shell={shell} scope={scope} query={query} />
    : <RoomChatUnavailable href={`/chat-rooms${returnParams ? `?${returnParams}` : ""}`} />;
}

export default function RoomChatPage(props: Props) {
  return <Suspense fallback={<div role="status" className="mx-auto max-w-xl px-5 py-12">Loading room chat…</div>}><Workspace {...props} /></Suspense>;
}
