"use client";

import type { ComponentProps, ReactNode } from "react";
import { Dialog as Primitive } from "radix-ui";
import { X } from "lucide-react";
import { cn } from "cn";

export const Dialog = Primitive.Root;
export const DialogTrigger = Primitive.Trigger;
export const DialogClose = Primitive.Close;
export function DialogContent({ children, className, ...props }: ComponentProps<typeof Primitive.Content>) {
  return <Primitive.Portal><Primitive.Overlay className="fixed inset-0 z-50 bg-ink-navy/40" /><Primitive.Content {...props} className={cn("fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[95dvh] w-full flex-col overflow-y-auto rounded-t-2xl border border-border bg-background p-5 shadow-xl outline-none sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-[calc(100%-3rem)] sm:max-w-[620px] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-7", className)}>
    {children}
  </Primitive.Content></Primitive.Portal>;
}
export function DialogTitle({ children }: { children: ReactNode }) { return <Primitive.Title className="pr-12 text-xl font-semibold tracking-tight">{children}</Primitive.Title>; }
export function DialogDescription({ children, className }: { children: ReactNode; className?: string }) { return <Primitive.Description className={cn("mt-1 text-sm leading-relaxed text-muted-foreground", className)}>{children}</Primitive.Description>; }
export function DialogDismiss({ disabled, onClick }: { disabled?: boolean; onClick(): void }) {
  return <button type="button" disabled={disabled} onClick={onClick} aria-label="Close new message" className="absolute right-3 top-3 flex size-11 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"><X className="size-5" aria-hidden="true" /></button>;
}
