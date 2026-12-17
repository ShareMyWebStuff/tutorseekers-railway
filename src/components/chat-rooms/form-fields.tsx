"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { linkClass } from "./presentation";
import type { RoomFormField, RoomMutationError } from "./form-utils";

export const roomFieldLabels: Record<RoomFormField, string> = {
  name: "Room name", description: "Description", subject: "Subject", educationLevel: "Education level",
  visibility: "Visibility", audience: "Audience", postingMode: "Posting permissions", maxMembers: "Maximum members",
  rules: "Room rules", expiresAt: "Expiry date and time (UTC)",
};

export function RoomFormField({ field, hint, error, required, children }: {
  field: RoomFormField; hint: ReactNode; error?: string; required?: boolean; children: ReactNode;
}) {
  return <div className="min-w-0 space-y-2">
    <label htmlFor={field} className="text-sm font-semibold">{roomFieldLabels[field]}{required && <span className="font-normal"> (required)</span>}</label>
    {children}
    <p id={`${field}-hint`} className="text-xs leading-relaxed text-muted-foreground">{hint}</p>
    {error && <p id={`${field}-error`} className="text-sm font-medium text-destructive">{error}</p>}
  </div>;
}

export function RoomFormErrorSummary({ error, conflictMessage, reloadHref }: { error: RoomMutationError; conflictMessage: string; reloadHref?: string }) {
  const summary = useRef<HTMLDivElement>(null);
  useEffect(() => { summary.current?.focus(); }, [error]);
  return <div ref={summary} tabIndex={-1} role="alert" className="space-y-3 rounded-xl border border-destructive/40 bg-destructive/5 p-5 outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <h2 className="flex items-start gap-2 font-semibold"><CircleAlert className="mt-0.5 size-5 shrink-0" aria-hidden="true" />{error.code === "CONFLICT" ? "This room has changed since you opened it." : "The room could not be saved"}</h2>
    <p className="text-sm">{error.code === "CONFLICT" ? conflictMessage : error.message}</p>
    {error.fieldErrors && <ul className="list-disc space-y-1 pl-5 text-sm">{Object.entries(error.fieldErrors).map(([field, message]) => Object.hasOwn(roomFieldLabels, field) && <li key={field}><a className={linkClass} href={`#${field}`} onClick={event => { event.preventDefault(); document.getElementById(field)?.focus(); }}>{roomFieldLabels[field as RoomFormField]}: {message}</a></li>)}</ul>}
    {error.code === "CONFLICT" && reloadHref && <a href={reloadHref} className={`${linkClass} inline-block min-h-11 py-2 text-sm font-semibold`}>Reload latest settings (discards unsaved changes)</a>}
  </div>;
}
