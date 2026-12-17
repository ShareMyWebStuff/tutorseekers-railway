"use client";

import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { AlertDialog } from "radix-ui";
import { Button } from "@/components/ui/button";
import { useRoomManagementPresentationReady } from "./session-boundary";

export function RoomConfirmDialog({ open, onOpenChange, title, description, children, confirmLabel, onConfirm, pending = false, destructive = false, returnFocusRef }: {
  open: boolean; onOpenChange(open: boolean): void; title: string; description: string; children?: ReactNode;
  confirmLabel: string; onConfirm(): void; pending?: boolean; destructive?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const presentationReady = useRoomManagementPresentationReady();
  const currentPresentation = useRef(presentationReady);
  useLayoutEffect(() => { currentPresentation.current = presentationReady; }, [presentationReady]);
  return <AlertDialog.Root open={open && presentationReady} onOpenChange={onOpenChange}>
    <AlertDialog.Portal>
      <AlertDialog.Overlay className="fixed inset-0 z-50 bg-ink-navy/45" />
      <AlertDialog.Content
        onEscapeKeyDown={event => { event.preventDefault(); if (!pending) onOpenChange(false); }}
        onCloseAutoFocus={event => {
          const target = returnFocusRef?.current;
          if (!currentPresentation.current || target?.closest("[hidden],[inert]")) {
            event.preventDefault();
            return;
          }
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }}
        className="fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 space-y-5 overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-xl outline-none sm:p-7"
      >
        <div className="space-y-2">
          <AlertDialog.Title className="break-words text-xl font-semibold">{title}</AlertDialog.Title>
          <AlertDialog.Description className="text-sm leading-relaxed text-muted-foreground">{description}</AlertDialog.Description>
        </div>
        {children}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <AlertDialog.Cancel asChild><Button variant="outline" className="min-h-11" disabled={pending}>Cancel</Button></AlertDialog.Cancel>
          <Button type="button" variant={destructive ? "destructive" : "default"} className="min-h-11" onClick={() => { if (currentPresentation.current) onConfirm(); }} disabled={pending}>{pending ? "Saving…" : confirmLabel}</Button>
        </div>
      </AlertDialog.Content>
    </AlertDialog.Portal>
  </AlertDialog.Root>;
}
