"use client";

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Check, Search, X } from "lucide-react";
import type { MessagingCapabilities, MessagingRecipient } from "../../../shared/messaging";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, safeErrorMessage } from "../../lib/messaging/client/errors";
import { useRequestScope } from "../../hooks/messaging/use-request-scope";
import { fieldClass, MemberAvatar, Progress } from "./common";

export function RecipientCombobox({ api, recipient, onSelect, inputRef, studentUserId, guardianUserId, disabled, error, onError, onCapabilities }: {
  api: MessagingClient; recipient: MessagingRecipient | null; onSelect(recipient: MessagingRecipient | null): void; inputRef: RefObject<HTMLInputElement | null>;
  studentUserId?: string; guardianUserId?: string; disabled?: boolean; error?: string; onError(error: unknown): void; onCapabilities(capabilities: MessagingCapabilities): boolean;
}) {
  const id = useId();
  const listId = `${id}-options`;
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<readonly MessagingRecipient[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(-1);
  const [failure, setFailure] = useState<string | null>(null);
  const { request, cancel } = useRequestScope();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { if (open && active >= 0) document.getElementById(`${id}-option-${active}`)?.scrollIntoView?.({ block: "nearest" }); }, [active, id, open]);
  useEffect(() => {
    if (recipient || disabled || [...query.trim()].length < 2) return;
    timer.current = setTimeout(() => {
      void request("recipients", (signal) => api.recipients({ search: query.trim(), studentUserId, guardianUserId, signal })).then((response) => { if (!onCapabilities(response.capabilities)) return; setItems(response.items); setCursor(response.nextCursor); setLoading(false); setOpen(true); })
        .catch((reason: unknown) => { if (!isAbort(reason)) { onError(reason); setFailure(safeErrorMessage(reason)); setLoading(false); } });
    }, 300);
    return () => { clearTimeout(timer.current); cancel("recipients"); };
  }, [api, cancel, disabled, guardianUserId, onError, onCapabilities, query, recipient, request, studentUserId]);
  const choose = (item: MessagingRecipient) => { cancel("recipients"); onSelect(item); setQuery(""); setOpen(false); setLoading(false); setActive(-1); inputRef.current?.focus(); };
  const more = async () => {
    if (!cursor || loading) return;
    setLoading(true);
    try { const response = await request("recipients", (signal) => api.recipients({ search: query.trim(), studentUserId, guardianUserId, cursor, signal })); if (!onCapabilities(response.capabilities)) return; setItems(response.items); setCursor(response.nextCursor); setActive(-1); }
    catch (reason) { if (!isAbort(reason)) { onError(reason); setFailure(safeErrorMessage(reason)); } }
    finally { setLoading(false); }
  };
  return <div className="relative"><label htmlFor={`${id}-input`} className="mb-1.5 block text-sm font-medium">To</label><div className="relative"><Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" /><input ref={inputRef} id={`${id}-input`} role="combobox" aria-autocomplete="list" aria-controls={listId} aria-expanded={open && !recipient} aria-activedescendant={open && active >= 0 && items[active] ? `${id}-option-${active}` : undefined} aria-invalid={!!error} aria-describedby={`${id}-help${error ? ` ${id}-error` : ""}`} autoComplete="off" disabled={disabled} placeholder="Search for a tutor" value={recipient?.name ?? query} className={`${fieldClass} pl-9 pr-11`} onFocus={() => { if (items.length && !recipient) setOpen(true); }} onChange={(event) => { cancel("recipients"); if (recipient) onSelect(null); setQuery(event.target.value); setItems([]); setCursor(null); setFailure(null); setActive(-1); setLoading([...event.target.value.trim()].length >= 2); setOpen(true); }} onKeyDown={(event) => {
      if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); clearTimeout(timer.current); cancel("recipients"); setOpen(false); setLoading(false); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); setActive((value) => items.length ? event.key === "ArrowDown" ? (value + 1) % items.length : value < 0 ? items.length - 1 : (value - 1 + items.length) % items.length : -1); }
      if (event.key === "Enter" && open && items[active]) { event.preventDefault(); choose(items[active]); }
    }} />{(recipient || query) && <button type="button" aria-label="Clear recipient" disabled={disabled} onClick={() => { cancel("recipients"); onSelect(null); setQuery(""); setOpen(false); setLoading(false); inputRef.current?.focus(); }} className="absolute right-0 top-0 flex size-11 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"><X aria-hidden="true" className="size-4" /></button>}</div>
    <p id={`${id}-help`} className="mt-1.5 text-xs text-muted-foreground">Choose an eligible tutor. Enter at least 2 characters.</p>{error && <p id={`${id}-error`} className="mt-1 text-sm text-destructive">{error}</p>}
    {open && !recipient && !disabled && [...query.trim()].length >= 2 && <div className="absolute inset-x-0 top-[4.5rem] z-10 max-h-60 overflow-y-auto rounded-lg border border-border bg-white p-1.5 shadow-lg"><ul id={listId} role="listbox" aria-label="Eligible tutors">{items.map((item, index) => <li key={item.userId} id={`${id}-option-${index}`} role="option" aria-selected={active === index} onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(index)} onClick={() => choose(item)} className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 ${active === index ? "bg-ink-navy/7" : "hover:bg-muted"}`}><MemberAvatar name={item.name} small /><span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{item.name}</span><span className="text-xs text-muted-foreground">Tutor</span></span>{active === index && <Check aria-hidden="true" className="size-4" />}</li>)}</ul>{loading ? <p className="p-3 text-sm" role="status"><Progress>Searching tutors…</Progress></p> : failure ? <p role="alert" className="p-3 text-sm text-destructive">{failure}</p> : items.length === 0 ? <p className="p-3 text-sm text-muted-foreground" role="status">No eligible tutors found.</p> : <span className="sr-only" role="status">{items.length} eligible tutors found.</span>}{cursor && <button type="button" onClick={() => void more()} disabled={loading} className="min-h-10 w-full rounded-md px-3 text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring">More tutors</button>}</div>}
  </div>;
}
