"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { RoomConfirmDialog } from "@/components/chat-rooms/confirm-dialog";
import { useRoomManagementPresentationReady } from "@/components/chat-rooms/session-boundary";
import { publishLocalAuthInvalidation, subscribeLocalAuthInvalidation } from "@/components/realtime/auth-invalidation";
import { useDirectorySessionActions } from "./membership-context";

type WorkflowAction = "request" | "cancel-request" | "approve-request" | "decline-request" | "invite" | "revoke-invitation" | "accept-invitation" | "decline-invitation";
const expectedStatus: Record<WorkflowAction, string> = { request: "pending", "cancel-request": "cancelled", "approve-request": "approved", "decline-request": "declined", invite: "pending", "revoke-invitation": "revoked", "accept-invitation": "accepted", "decline-invitation": "declined" };
const Feedback = createContext<(message: string) => void>(() => undefined);

export function WorkflowFeedbackProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState("");
  return <Feedback.Provider value={setMessage}>{message && <p role="status" className="rounded-xl border border-emerald-800/20 bg-emerald-50 p-4 text-sm text-emerald-950">{message}</p>}{children}</Feedback.Provider>;
}

function workflowError(status: number, code: unknown): string {
  if (code === "CAPACITY_EXCEEDED") return "This room is currently full. The pending request or invitation has not been approved.";
  if (code === "COOLDOWN") return "Please wait before sending another request or invitation.";
  if (status === 409) return "This request or invitation has changed or has already been processed. Refresh to see its current status.";
  if (status === 429) return "There have been too many requests. Please wait before trying again.";
  return "We couldn't confirm this action. You can safely retry the same action, or refresh to check its current status.";
}

export function WorkflowActionButton({ roomId, token, action, label, confirmLabel, successMessage, manager = false, primary = false, destructive = false, confirmation }: {
  roomId: string; token: string; action: WorkflowAction; label: string; successMessage: string;
  manager?: boolean; primary?: boolean; destructive?: boolean; confirmLabel?: string; confirmation?: { title: string; description: string };
}) {
  const router = useRouter();
  const member = useDirectorySessionActions();
  const managementReady = useRoomManagementPresentationReady();
  const announceManagement = useContext(Feedback);
  const ready = manager ? managementReady : member.ready;
  const live = useRef(ready);
  const suspended = useRef(false);
  const pendingRequest = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [originalToken] = useState(token);
  const [pending, setPending] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const canAct = () => live.current && !suspended.current && (manager || member.canAct());

  useLayoutEffect(() => {
    live.current = ready;
    if (ready) suspended.current = false;
    else { suspended.current = true; pendingRequest.current?.abort(); }
  }, [ready]);
  useEffect(() => {
    const unsubscribe = subscribeLocalAuthInvalidation(signal => {
      if (signal === "suspend") { suspended.current = true; live.current = false; pendingRequest.current?.abort(); }
    });
    return () => { live.current = false; pendingRequest.current?.abort(); unsubscribe(); };
  }, []);

  const submit = async () => {
    if (submitting.current || completed || !canAct()) return;
    submitting.current = true; setPending(true); setError("");
    const controller = new AbortController(); pendingRequest.current = controller;
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(`/api/chat-rooms/${roomId}/admissions/${action}`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: originalToken }),
      });
      if ([401, 403, 404].includes(response.status)) {
        if (canAct()) { publishLocalAuthInvalidation("suspend"); window.location.reload(); }
        return;
      }
      const result: unknown = await response.json();
      if (controller.signal.aborted || !canAct()) return;
      const value = result && typeof result === "object" ? result as { ok?: unknown; result?: { status?: unknown; idempotent?: unknown }; error?: { code?: unknown } } : null;
      if (response.status !== 200 || value?.ok !== true || value.result?.status !== expectedStatus[action] || typeof value.result.idempotent !== "boolean") {
        setError(workflowError(response.status, value?.error?.code));
        return;
      }
      if (!canAct()) return;
      setCompleted(true); setOpen(false);
      if (manager) announceManagement(successMessage); else member.announce(successMessage);
      router.refresh();
    } catch {
      if (canAct()) setError("We couldn't confirm this action. You can safely retry the same action.");
    } finally {
      clearTimeout(timer); submitting.current = false;
      if (pendingRequest.current === controller) pendingRequest.current = null;
      setPending(false);
    }
  };

  return <div className="min-w-0 space-y-2">
    <Button ref={trigger} type="button" variant={destructive ? "destructive" : primary ? "default" : "outline"} className="min-h-11 max-w-full whitespace-normal" disabled={!ready || pending || completed} aria-busy={pending}
      onClick={() => { if (canAct()) { if (confirmation) setOpen(true); else void submit(); } }}>{pending ? "Saving…" : completed ? "Done" : label}</Button>
    {confirmation && ready && <RoomConfirmDialog open={open} onOpenChange={setOpen} title={confirmation.title} description={confirmation.description} confirmLabel={confirmLabel ?? label} onConfirm={() => { if (canAct()) void submit(); }} pending={pending} destructive={destructive} returnFocusRef={trigger}>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </RoomConfirmDialog>}
    {error && (!confirmation || !open) && <p role="alert" className="max-w-lg text-sm text-destructive">{error}</p>}
  </div>;
}
