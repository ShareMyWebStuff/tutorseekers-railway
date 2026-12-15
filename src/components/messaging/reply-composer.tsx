"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { Send } from "lucide-react";
import { Button } from "../ui/button";
import { characterCount } from "../../lib/messaging/client/formatting";
import { fieldClass, Progress } from "./common";

export function ReplyComposer({ body, onChange, onSend, sending, error, disabled, cooldown = false, pendingAccess = false }: { body: string; onChange(body: string): void; onSend(): Promise<void>; sending: boolean; error: string | null; disabled?: boolean; cooldown?: boolean; pendingAccess?: boolean }) {
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const restoreFocus = useRef(false);
  const [invalid, setInvalid] = useState(false);
  const count = characterCount(body);
  useLayoutEffect(() => { if (input.current && !pendingAccess) { input.current.style.height = "auto"; input.current.style.height = `${Math.min(160, Math.max(64, input.current.scrollHeight))}px`; } }, [body, pendingAccess]);
  useLayoutEffect(() => { if (!sending && !disabled && restoreFocus.current && input.current) { restoreFocus.current = false; input.current.focus({ preventScroll: true }); } }, [sending, disabled]);
  const submit = () => { if (pendingAccess || disabled || sending || cooldown) return; if (!body.trim() || count > 10_000) { setInvalid(true); input.current?.focus(); return; } setInvalid(false); restoreFocus.current = true; const focus = () => { if (input.current && !input.current.disabled) { restoreFocus.current = false; input.current.focus({ preventScroll: true }); } }; void onSend().then(focus, focus); };
  return <form aria-label="Reply" aria-busy={sending || pendingAccess} onSubmit={(event) => { event.preventDefault(); submit(); }} className="shrink-0 border-t border-border bg-white px-4 py-3 sm:px-6 sm:py-4">
    <label htmlFor={`${id}-reply`} className="mb-1.5 block text-xs font-medium">Write a reply</label><textarea ref={input} id={`${id}-reply`} value={body} placeholder="Write a reply…" rows={2} className={`${fieldClass} max-h-40 min-h-16 resize-none overflow-y-auto`} onChange={(event) => { onChange(event.target.value); if (invalid) setInvalid(false); }} readOnly={pendingAccess} disabled={disabled || sending} aria-invalid={invalid} aria-describedby={`${id}-hint${invalid || error ? ` ${id}-error` : ""}`} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && !composing.current) { event.preventDefault(); submit(); } }} />
    {pendingAccess && <p role="status" className="mt-2 text-sm text-muted-foreground">Checking draft access…</p>}
    {(invalid || error) && <p id={`${id}-error`} role="alert" className="mt-2 text-sm text-destructive">{invalid ? !body.trim() ? "Enter a reply before sending." : "Use no more than 10,000 characters." : error}</p>}
    <div className="mt-2.5 flex items-center justify-between gap-3"><p id={`${id}-hint`} className="text-[11px] leading-relaxed text-muted-foreground">Enter for a new line. Ctrl or ⌘ + Enter to send.</p><div className="flex shrink-0 items-center gap-3">{count > 9000 && <span className={`text-xs ${count > 10_000 ? "text-destructive" : "text-muted-foreground"}`}>{count.toLocaleString("en-GB")}/10,000</span>}<Button type="submit" disabled={disabled || sending || cooldown || pendingAccess} className="min-h-11 gap-2 px-4">{sending ? <Progress>Sending…</Progress> : <><Send aria-hidden="true" className="size-4" />Send reply</>}</Button></div></div>
  </form>;
}
