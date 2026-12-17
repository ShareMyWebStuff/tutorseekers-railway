"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { AdminRoomDetail } from "@/lib/chat-rooms/admin-types";
import type { RoomStatus } from "@/lib/chat-rooms/types";
import { AdminConfirmDialog } from "./confirm-dialog";
import { readAdminMutation, type AdminMutationError } from "./form-utils";
import { controlClass, linkClass, statusLabels } from "./presentation";
import { useChatAdminScope } from "./session-boundary";

type Operation = { label: string; status: RoomStatus; restore?: boolean; destructive?: boolean; description: string };

function operations(room: AdminRoomDetail): Operation[] {
  const actions: Operation[] = [];
  if (room.availableTransitions.includes("active") && room.status !== "suspended") {
    actions.push({ label: room.status === "draft" ? "Publish room" : room.status === "locked" ? "Unlock room" : "Restore room", status: "active", description: room.status === "draft" ? "The room will become active for eligible members. Its current visibility is preserved; private rooms remain private." : "The room will become active if current eligibility and expiry requirements are met. Existing memberships, history boundaries and independent restrictions will be preserved." });
  }
  if (room.status === "suspended") {
    const target = room.availableTransitions.find(status => ["draft", "active", "locked"].includes(status));
    if (target) actions.push({ label: "Restore room", status: target, restore: true, description: "Choose the destination status deliberately. The server will recheck eligibility and expiry. Existing ownership, memberships, history boundaries and independent member restrictions will be preserved." });
  }
  if (room.availableTransitions.includes("locked") && room.status !== "suspended") actions.push({ label: "Lock room", status: "locked", description: "Existing eligible members will still be able to read permitted messages. New messages and new memberships will be disabled." });
  if (room.availableTransitions.includes("archived")) actions.push({ label: "Archive room", status: "archived", description: "The room will be removed from normal discovery and closed to new messages and memberships. Existing history will be retained, subject to current access permissions." });
  if (room.availableTransitions.includes("suspended")) actions.push({ label: "Suspend room", status: "suspended", destructive: true, description: "Members will lose access to this room until an administrator restores it. The tutor owner cannot reverse an administrator suspension." });
  return actions;
}

export function LifecycleControls({ room }: { room: AdminRoomDetail }) {
  const router = useRouter();
  const scope = useChatAdminScope();
  const [operation, setOperation] = useState<Operation | null>(null);
  const [destination, setDestination] = useState<RoomStatus>("draft");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AdminMutationError | null>(null);
  const submitting = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  async function confirm() {
    if (!operation || submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/admin/chat-rooms/${encodeURIComponent(room.id)}/status`, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Chat-Administration-Scope": scope },
        body: JSON.stringify({ expectedVersion: room.version, status: operation.restore ? destination : operation.status, confirmed: true }),
      });
      const result = await readAdminMutation(response);
      if (result.error || !result.room) {
        setOperation(null);
        setError(result.error ?? { code: "UNAVAILABLE", message: "The room status could not be changed. Please try again." });
        return;
      }
      setOperation(null);
      router.replace(`/admin/chat-rooms/${encodeURIComponent(room.id)}?success=status`);
      router.refresh();
    } catch {
      setOperation(null);
      setError({ code: "UNAVAILABLE", message: "The room status could not be changed. Check your connection, then review the latest room status before trying again." });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <div className="space-y-4">
    {error && <div ref={errorRef} tabIndex={-1} role="alert" className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"><p className="font-semibold">{error.code === "CONFLICT" ? "This room has been updated by another administrator." : error.message}</p>{error.code === "CONFLICT" && <p>Review the latest settings before making further changes.</p>}<a href={`/admin/chat-rooms/${encodeURIComponent(room.id)}`} className={`${linkClass} inline-block min-h-11 py-2`}>Reload latest room details</a></div>}
    <div className="flex flex-wrap gap-3">{operations(room).map(action => <Button key={action.label} type="button" variant={action.destructive ? "destructive" : "outline"} className="min-h-11" disabled={pending} onClick={event => { triggerRef.current = event.currentTarget; setDestination(action.status); setOperation(action); }}>{action.label}</Button>)}</div>
    {!operations(room).length && <p className="text-sm text-muted-foreground">No lifecycle changes are available for this room in its current state.</p>}
    <AdminConfirmDialog open={operation !== null} onOpenChange={open => { if (!open && !pending) setOperation(null); }}
      title={operation ? `${operation.label === "Restore room" ? "Restore" : operation.label.replace(" room", "")} this room?` : "Change room status?"}
      description={operation?.description ?? ""} confirmLabel={operation?.label ?? "Confirm"} onConfirm={confirm} pending={pending} destructive={operation?.destructive} returnFocusRef={error ? errorRef : triggerRef}>
      {operation?.restore && <div className="space-y-2"><label htmlFor="restore-status" className="text-sm font-semibold">Restore as</label><select id="restore-status" value={destination} onChange={event => setDestination(event.target.value as RoomStatus)} className={controlClass} disabled={pending}>{room.availableTransitions.filter(status => ["draft", "active", "locked"].includes(status)).map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}</select><p className="text-xs text-muted-foreground">Restoring to Draft keeps the room unavailable to ordinary members.</p></div>}
    </AdminConfirmDialog>
    <p role="status" className="sr-only">{pending ? "Changing room status. Please wait." : ""}</p>
  </div>;
}
