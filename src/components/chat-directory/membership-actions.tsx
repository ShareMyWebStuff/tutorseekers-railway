"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, LogOut, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RoomConfirmDialog } from "@/components/chat-rooms/confirm-dialog";
import { useDirectorySessionActions } from "./membership-context";

function failureMessage(status: number, code?: string): string {
  if (code === "CAPACITY_EXCEEDED") return "This room has just become full. Refresh to see the latest information.";
  if (status === 409) return "Your membership has changed. Refresh the room to see the latest information.";
  if (status === 429) return "There have been too many membership requests. Please wait before trying again.";
  if (status === 401 || status === 403) return "Your session or room permissions have changed. Refresh to check your current access.";
  if (status === 404) return "This room is unavailable or you no longer have access.";
  return "We couldn't confirm the membership change. You can safely try this same action again.";
}

function useMembershipRequest(action: "join" | "leave", roomId: string, token: string) {
  const session = useDirectorySessionActions();
  // A request always uses the action the member actually saw. A successful
  // server refresh replaces this keyed component, never silently rebases a
  // failed/retried request onto a newer membership.
  const [originalToken] = useState(token);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  useEffect(() => {
    if (!session.ready) request.current?.abort();
    return () => { request.current?.abort(); };
  }, [session.ready]);
  const submit = async (): Promise<boolean> => {
    if (submitting.current || !session.ready || !session.canAct()) return false;
    submitting.current = true;
    setPending(true);
    setError("");
    const controller = new AbortController();
    request.current = controller;
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(`/api/chat-rooms/${roomId}/${action}`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: originalToken }),
      });
      if ([401, 403, 404].includes(response.status)) {
        if (session.canAct()) { session.clearProtectedRoom(); window.location.reload(); }
        return false;
      }
      const body: unknown = await response.json();
      if (!session.canAct() || controller.signal.aborted) return false;
      const value = body && typeof body === "object" ? body as { ok?: unknown; result?: { membership?: unknown; idempotent?: unknown }; error?: { code?: string } } : null;
      if (response.status !== 200 || value?.ok !== true || value.result?.membership !== (action === "join" ? "joined" : "left") || typeof value.result.idempotent !== "boolean") {
        setError(failureMessage(response.status, value?.error?.code));
        return false;
      }
      return true;
    } catch {
      if (session.canAct()) setError("We couldn't confirm the membership change. You can safely try this same action again.");
      return false;
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) request.current = null;
      submitting.current = false;
      setPending(false);
    }
  };
  return { submit, pending, error, session };
}

export function JoinRoomButton({ roomId, roomName, token, chatHref }: { roomId: string; roomName: string; token: string; chatHref?: string }) {
  const router = useRouter();
  const { submit, pending, error, session } = useMembershipRequest("join", roomId, token);
  const [joined, setJoined] = useState(false);
  return <div className="space-y-3">
    {joined ? <div className="space-y-2"><span className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold"><Check className="size-4" aria-hidden="true" />Joined</span>{chatHref && <Button asChild className="min-h-11 w-full"><a href={chatHref}>Open chat</a></Button>}</div>
      : <Button type="button" className="min-h-11 w-full gap-2" disabled={pending || !session.ready} aria-busy={pending} onClick={async () => {
        if (await submit()) {
          if (!session.canAct()) return;
          setJoined(true);
          session.announce(`You have joined ${roomName}.`, chatHref ? { href: chatHref, label: "Open chat" } : undefined);
          router.refresh();
        }
      }}><Plus className="size-4" aria-hidden="true" />{pending ? "Joining…" : "Join room"}</Button>}
    {error && <div role="alert" className="space-y-2 text-sm text-destructive"><p>{error}</p><Button variant="outline" className="min-h-11" onClick={() => window.location.reload()}>Refresh room information</Button></div>}
  </div>;
}

export function LeaveRoomButton({ roomId, token, roomName, moderator = false, requiresInvitation = false, returnHref }: {
  roomId: string; token: string; roomName?: string; moderator?: boolean; requiresInvitation?: boolean; returnHref: string;
}) {
  const { submit, pending, error, session } = useMembershipRequest("leave", roomId, token);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const description = "You will lose access to this room's messages. If you join again, you will only see messages available from your new membership."
    + (requiresInvitation || !roomName ? " A new invitation or approval may be needed to return to a private or approval-required room." : "")
    + (moderator ? " Your moderator permissions will be lost." : "");
  return <div className="space-y-3">
    <Button ref={trigger} type="button" variant="outline" className="min-h-11 gap-2" disabled={pending || !session.ready} onClick={() => { if (session.canAct()) setOpen(true); }}><LogOut className="size-4" aria-hidden="true" />Leave room</Button>
    {session.ready && <RoomConfirmDialog open={open} onOpenChange={setOpen} title="Leave this room?" description={description} confirmLabel="Leave room" pending={pending} destructive returnFocusRef={trigger}
      onConfirm={async () => {
        if (await submit()) {
          if (!session.canAct()) return;
          // Clear the protected subtree and its portal before changing the URL.
          // The return target is built only from validated directory criteria.
          session.clearProtectedRoom();
          window.location.replace(returnHref + "#room-left");
        }
      }}>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}</RoomConfirmDialog>}
    {error && !open && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}

export function MembershipCursorRecovery({ href }: { href: string }) {
  const session = useDirectorySessionActions();
  useEffect(() => {
    let stopped = false;
    if (session.membershipChanged && !session.noticeAction && session.canAct()) {
      queueMicrotask(() => {
        if (!stopped && session.canAct()) {
          session.clearProtectedRoom();
          window.location.replace(href + "#room-joined");
        }
      });
    }
    return () => { stopped = true; };
  }, [href, session]);
  return null;
}
