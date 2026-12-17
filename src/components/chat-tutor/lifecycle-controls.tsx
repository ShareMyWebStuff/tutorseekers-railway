"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { RoomConfirmDialog } from "@/components/chat-rooms/confirm-dialog";
import { linkClass } from "@/components/chat-rooms/presentation";
import { readRoomMutation, type RoomMutationError } from "@/components/chat-rooms/form-utils";
import { publishLocalAuthInvalidation } from "@/components/realtime/auth-invalidation";
import type { TutorRoomDetail } from "@/lib/chat-rooms/tutor-types";
import type { RoomStatus } from "@/lib/chat-rooms/types";
import { useChatTutorScope } from "./session-boundary";

type TutorRoomAction = { label: string; status: RoomStatus; description: string };

function tutorRoomActions(room: TutorRoomDetail): TutorRoomAction[] {
  const actions: TutorRoomAction[] = [];
  if (room.availableTransitions.includes("active")) {
    actions.push({
      label: room.status === "draft" ? "Publish room" : room.status === "locked" ? "Unlock room" : "Restore room",
      status: "active",
      description: "The room will become active if you and the room remain eligible. Its visibility is preserved. Existing memberships, restrictions and history boundaries will be retained.",
    });
  }
  if (room.availableTransitions.includes("locked")) {
    actions.push({ label: "Lock room", status: "locked", description: "Existing eligible members will still be able to read permitted messages. New messages and memberships will be disabled." });
  }
  if (room.availableTransitions.includes("archived")) {
    actions.push({ label: "Archive room", status: "archived", description: "The room will close to new messages and memberships. Existing history will be retained according to current access rules. You can restore the room later if it remains eligible." });
  }
  return actions;
}

export function TutorLifecycleControls({ room }: { room: TutorRoomDetail }) {
  const router = useRouter();
  const scope = useChatTutorScope();
  const [action, setAction] = useState<TutorRoomAction | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<RoomMutationError | null>(null);
  const submitting = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const errorSummary = useRef<HTMLDivElement>(null);
  const href = `/tutor/chat-rooms/${encodeURIComponent(room.id)}`;
  const actions = tutorRoomActions(room);

  useEffect(() => { if (error) errorSummary.current?.focus(); }, [error]);

  async function confirm() {
    if (!action || submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/tutor/chat-rooms/${encodeURIComponent(room.id)}/status`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Chat-Tutor-Scope": scope },
        body: JSON.stringify({ expectedVersion: room.version, status: action.status, confirmed: true }),
      });
      const result = await readRoomMutation(response);
      if (result.error || !result.room) {
        setAction(null);
        setError(result.error ?? { code: "UNAVAILABLE", message: "The room status could not be changed. Please try again." });
        if ([401, 403, 404].includes(response.status)) publishLocalAuthInvalidation("revalidate");
        return;
      }
      setAction(null);
      router.replace(`${href}?success=status`);
      router.refresh();
    } catch {
      setAction(null);
      setError({ code: "UNAVAILABLE", message: "The room status could not be changed. Check your connection, then reload the latest room details before trying again." });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <div className="space-y-4">
    {error && <div ref={errorSummary} tabIndex={-1} role="alert" className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <p className="font-semibold">{error.code === "CONFLICT" ? "This room has changed since you opened it. Review the latest settings before trying again." : error.message}</p>
      <a href={href} className={`${linkClass} inline-block min-h-11 py-2`}>Reload latest room details</a>
    </div>}
    <div className="flex flex-wrap gap-3">{actions.map(option => <Button key={option.status} type="button" variant="outline" className="min-h-11" disabled={pending} onClick={event => { trigger.current = event.currentTarget; setAction(option); }}>{option.label}</Button>)}</div>
    {actions.length === 0 && <p className="text-sm text-muted-foreground">No room status changes are currently available.</p>}
    <RoomConfirmDialog open={action !== null} onOpenChange={open => { if (!open && !pending) setAction(null); }}
      title={action ? `${action.label.replace(" room", "")} this room?` : "Change room status?"}
      description={action?.description ?? ""} confirmLabel={action?.label ?? "Confirm"} onConfirm={confirm}
      pending={pending} returnFocusRef={error ? errorSummary : trigger} />
    <p role="status" className="sr-only">{pending ? "Changing your room status. Please wait." : ""}</p>
  </div>;
}
