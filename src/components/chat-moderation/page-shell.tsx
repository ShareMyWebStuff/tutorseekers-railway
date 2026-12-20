import "server-only";
import { headers } from "next/headers";
import { notFound, redirect, unstable_rethrow } from "next/navigation";
import { getRoomModerationService } from "../../lib/chat-rooms/moderation-service";
import { getChatRoomAdministratorService } from "../../lib/chat-rooms/admin-service";
import { getMessagingActorIdentity } from "../../lib/messaging/actor";
import { MessagingError } from "../../lib/messaging/types";
import { ChatRoomError } from "../../lib/chat-rooms/types";
import { validateModerationQueue } from "../../lib/chat-rooms/moderation-validation";
import { StaleModerationCursorError } from "../../lib/chat-rooms/moderation-pagination";
import { ModerationWorkspace } from "./workspace";
import type { RoomModerationQueueInput } from "../../../shared/chat-room-moderation";

export async function ModerationPageShell({ administrator = false, roomId, caseId, search = {} }: { administrator?: boolean; roomId?: string; caseId?: string; search?: Record<string, string | string[] | undefined> }) {
  let owner: { userId: string; sessionId: string } | null = null;
  let query: RoomModerationQueueInput | null = null, invalidFilters = false;
  let paginationRecovered = false;
  try {
    const requestHeaders = await headers();
    if (administrator) await getChatRoomAdministratorService(requestHeaders);
    const { actor, repository } = await getRoomModerationService(requestHeaders), identity = getMessagingActorIdentity(actor);
    const rate = await repository.rateLimit(actor);
    if (rate.allowed) {
      try { query = validateModerationQueue({ ...Object.fromEntries(Object.entries(search).filter(([, value]) => value !== undefined)), ...(roomId ? { roomId } : {}) }); }
      catch { invalidFilters = true; }
    // These metadata-only reads establish route authority. No evidence, report
    // explanation or internal free text enters HTML, RSC props or prefetch.
      if (query) {
        if (query.view === "safeguarding" && !administrator) throw new ChatRoomError("NOT_AUTHORIZED");
        if (caseId) await repository.getCase(actor, { caseId, ...(roomId ? { roomId } : {}) });
        else {
          try { await repository.queue(actor, query); }
          catch (error) {
            if (!(error instanceof StaleModerationCursorError) || !query.cursor) throw error;
            // A fresh rate check and repository transaction repeat all authority
            // checks. Never recover invalid integrity/scope or recurse on failure.
            query = { ...query, cursor: undefined };
            const recoveryRate = await repository.rateLimit(actor);
            if (!recoveryRate.allowed) throw new ChatRoomError("UNAVAILABLE");
            await repository.queue(actor, query);
            paginationRecovered = true;
          }
        }
        owner = identity;
      }
    }
  } catch (error) {
    unstable_rethrow(error);
    if ((error instanceof ChatRoomError || error instanceof MessagingError) && error.code === "AUTHENTICATION_REQUIRED") redirect("/account?returnTo=chat-rooms");
    if (error instanceof ChatRoomError && (error.code === "NOT_AUTHORIZED" || error.code === "INVALID_INPUT" || error.reason !== undefined)) notFound();
  }
  if (invalidFilters) return <section className="mx-auto max-w-3xl space-y-4 px-5 py-10"><h1 className="text-2xl font-semibold">Report filters are invalid</h1><a className="underline" href={administrator ? "/admin/chat-rooms/reports" : `/chat-rooms/${roomId}/moderation`}>Reset report filters</a></section>;
  if (!owner || !query) return <Unavailable />;
  return <ModerationWorkspace userId={owner.userId} sessionId={owner.sessionId} roomId={roomId} caseId={caseId} administrator={administrator} query={query} paginationRecovered={paginationRecovered} />;
}
function Unavailable() { return <section role="status" className="mx-auto max-w-3xl space-y-4 px-5 py-10"><h1 className="text-2xl font-semibold">Message reports are temporarily unavailable</h1><p>We couldn’t verify current moderation access. No protected evidence has been loaded.</p><a href="/dashboard" className="underline">Back to dashboard</a></section>; }
