"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Dialog, DropdownMenu } from "radix-ui";
import { Bookmark, Ellipsis, Flag,Reply,Pin,PinOff } from "lucide-react";
import type { RoomChatMessage } from "../../lib/chat-rooms/message-types";
import { roomReportCategories, roomReportCategoryLabels, type RoomReportCategory } from "../../../shared/chat-room-moderation";
import { createModerationApi } from "../../lib/chat-rooms/client/moderation-api";
import { MessagingClientError, isAbort } from "../../lib/messaging/client/errors";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import {EditDialog,type EditControls} from "../chat-messages/edit-dialog";
import { Button } from "../ui/button";

export function MessageReportAction({ roomId, roomName, context, message, ready, reporting, userId, sessionId,reply,pin,bookmark,editing }: { editing?:EditControls;roomId: string; roomName: string; context: string; message: RoomChatMessage; ready: boolean; userId?: string; sessionId?: string; reporting(messageId: string, active: boolean): void;reply?:()=>void;bookmark?:{saved:boolean;busy:boolean;toggle():void};pin?:{pinned:boolean;busy:boolean;toggle():void} }) {
  if (!userId || !sessionId || message.isOwnMessage&&!reply&&!pin&&!bookmark&&!editing || message.removed) return null;
  return <ReportOwner editing={editing} key={JSON.stringify([roomId, message.id, userId, sessionId,editing?.reset])} roomId={roomId} roomName={roomName} context={context} message={message} ready={ready} reporting={reporting} userId={userId} sessionId={sessionId} reply={reply} pin={pin} bookmark={bookmark} />;
}
function ReportOwner({ roomId, roomName, context, message, ready, reporting, userId, sessionId,reply,pin,bookmark,editing }: { editing?:EditControls;roomId: string; roomName: string; context: string; message: RoomChatMessage; ready: boolean; reporting(messageId: string, active: boolean): void; userId: string; sessionId: string;reply?:()=>void;bookmark?:{saved:boolean;busy:boolean;toggle():void};pin?:{pinned:boolean;busy:boolean;toggle():void} }) {
  const api = useMemo(() => createModerationApi({ userId, sessionId }), [userId, sessionId]);
  const [menu, setMenu] = useState(false), [open, setOpen] = useState(false), [category, setCategory] = useState<RoomReportCategory>("harassment"), [information, setInformation] = useState("");
  const [pending, setPending] = useState(false), [error, setError] = useState(""), [completed, setCompleted] = useState<"new" | "duplicate" | null>(null), [blocked, setBlocked] = useState(false);
  const request = useRef<AbortController | null>(null), active = useRef(false), enabled = useRef(ready), attempt = useRef<{ payload: string; id: string } | null>(null), trigger = useRef<HTMLButtonElement>(null), menuOpen = useRef(false);
  const denied = useRef(false), displayed=useRef(0);
  const selectedReply=useRef(false),openingEdit=useRef(false);
  const [mode,setMode]=useState<"edit"|"history"|null>(null);
  const [deadline,setDeadline]=useState(false);
  useEffect(()=>{
    if(!menu||!message.editUntil)return;
    const timer=setTimeout(()=>setDeadline(true),Math.max(0,Date.parse(message.editUntil)-Date.now()));
    return ()=>clearTimeout(timer);
  },[menu,message.editUntil]);
  const openEdit=(next:"edit"|"history")=>{openingEdit.current=true;setMode(next);};
  const editable=editing?.canSend&&message.editToken&&!deadline;
  useLayoutEffect(() => { enabled.current = ready && !blocked && !message.removed; if (!enabled.current) request.current?.abort(); }, [ready, blocked, message.removed]);
  useLayoutEffect(() => { reporting(message.id, menu || open || !!mode); return () => reporting(message.id, false); }, [menu, open, mode, reporting, message.id]);
  useEffect(() => {
    active.current = true;
    const unsubscribe = subscribeLocalAuthInvalidation(action => { if (action === "suspend") { enabled.current = false; request.current?.abort(); setBlocked(true); } else if (!denied.current) setBlocked(false); });
    return () => { active.current = false; request.current?.abort(); request.current = null; attempt.current = null; unsubscribe(); };
  }, []);
  const changeOpen = (value: boolean) => { if (!pending) { setOpen(value); if (!value) setError(""); } };
  const submit = async () => {
    if (!enabled.current || request.current || completed) return;
    if(displayed.current!==(message.editRevision??0)){setError("This message changed. Cancel and reopen the report to review the latest version.");return;}
    const info = information.trim();
    if ([...info].length > 2000 || /\u0000|\p{Cs}/u.test(info)) { setError("Additional information must contain at most 2,000 valid characters."); return; }
    if (category === "other" && !info) { setError("Add some information when selecting Other."); return; }
    const payload = JSON.stringify([category, info, displayed.current]); if (!attempt.current || attempt.current.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
    const abort = new AbortController(); request.current = abort; setPending(true); setError("");
    try {
      const result = await api.report(roomId, message.id, context, { ...(displayed.current?{messageRevision:displayed.current}:{}),category, information: info, clientReportId: attempt.current.id }, abort.signal);
      if (!active.current || !enabled.current || abort.signal.aborted || request.current !== abort) return;
      setCompleted(result.idempotent ? "duplicate" : "new"); setInformation(""); attempt.current = null;
    } catch (failure) {
      if (!active.current || !enabled.current || isAbort(failure)) return;
      if (failure instanceof MessagingClientError && [401, 403, 404].includes(failure.status)) {
        denied.current = true; enabled.current = false; attempt.current = null; menuOpen.current = false;
        setBlocked(true); setInformation(""); setCategory("harassment"); setError(""); setOpen(false); setMenu(false);
      }
      else setError(failure instanceof MessagingClientError && failure.status === 409
        ? "Room access or this report has changed. Check the current message version. Your details are kept here. Reopen the conversation to check current access before trying again."
        : failure instanceof MessagingClientError && failure.status === 429 ? "You have reached the report limit. Your details are kept. Wait before trying again." : "We couldn’t confirm your report. Your details are kept here. Retry to check the same report safely.");
    } finally { if (request.current === abort) { request.current = null; if (active.current) setPending(false); } }
  };
  const presentation = ready && !blocked && !message.removed;
  const pauseTrigger = () => { reporting(message.id, true); queueMicrotask(() => { if (active.current && !menuOpen.current && !open) reporting(message.id, false); }); };
  return <>
    <DropdownMenu.Root open={menu && presentation} onOpenChange={value => { menuOpen.current = value; setMenu(value); if (value) reporting(message.id, true); }}>
      <DropdownMenu.Trigger asChild><Button ref={trigger} type="button" variant="ghost" size="icon" aria-label="Message actions" data-room-pin-action={pin||bookmark?true:undefined} data-message-report-action={message.isOwnMessage?undefined:true} className="size-11 shrink-0" disabled={!presentation} onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()} onPointerDownCapture={pauseTrigger} onKeyDownCapture={event => { if (["Enter", " ", "ArrowDown"].includes(event.key)) pauseTrigger(); }}><Ellipsis aria-hidden="true" className="size-4" /></Button></DropdownMenu.Trigger>
      <DropdownMenu.Portal><DropdownMenu.Content className="z-50 min-w-44 rounded-lg border border-border bg-background p-1 shadow-lg" align="end" onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()} onCloseAutoFocus={e=>{if(openingEdit.current){openingEdit.current=false;e.preventDefault();}if(selectedReply.current){selectedReply.current=false;e.preventDefault();if(enabled.current)reply?.();}}}>
        {editable&&<DropdownMenu.Item className="flex min-h-11 cursor-pointer items-center rounded px-3 text-sm outline-none focus:bg-secondary" onSelect={()=>openEdit("edit")}>Edit message</DropdownMenu.Item>}
        {editing&&message.canViewEdits&&<DropdownMenu.Item className="flex min-h-11 cursor-pointer items-center rounded px-3 text-sm outline-none focus:bg-secondary" onSelect={()=>openEdit("history")}>View edit history</DropdownMenu.Item>}
        {bookmark&&<DropdownMenu.Item disabled={bookmark.busy} data-room-pin-action
          className="flex min-h-11 cursor-pointer items-center gap-2 rounded px-3 py-2 text-sm outline-none focus:bg-secondary data-[disabled]:opacity-50" onSelect={bookmark.toggle}>
          <Bookmark aria-hidden="true" className={bookmark.saved?"size-4 fill-beacon-gold":"size-4"}/>{bookmark.saved?"Remove from saved":"Save message"}
        </DropdownMenu.Item>}
        {pin&&<DropdownMenu.Item disabled={pin.busy} className="flex min-h-11 cursor-pointer items-center gap-2 rounded px-3 py-2 text-sm outline-none focus:bg-secondary" onSelect={pin.toggle}>
          {pin.pinned?<><PinOff aria-hidden="true" className="size-4"/>Unpin message</>:<><Pin aria-hidden="true" className="size-4"/>Pin message</>}
        </DropdownMenu.Item>}
        {reply&&<DropdownMenu.Item className="flex min-h-11 cursor-pointer items-center gap-2 rounded px-3 py-2 text-sm outline-none focus:bg-secondary" onSelect={()=>{selectedReply.current=true;}}><Reply aria-hidden="true" className="size-4" />Reply</DropdownMenu.Item>}
        {!message.isOwnMessage&&<DropdownMenu.Item className="flex min-h-11 cursor-pointer items-center gap-2 rounded px-3 py-2 text-sm outline-none focus:bg-secondary data-[disabled]:opacity-50" disabled={completed !== null} onSelect={() => { if (enabled.current) { displayed.current=message.editRevision??0; setOpen(true); setError(""); reporting(message.id, true); } }}><Flag aria-hidden="true" className="size-4" />{completed ? "Report received" : "Report message"}</DropdownMenu.Item>}
      </DropdownMenu.Content></DropdownMenu.Portal>
    </DropdownMenu.Root>
    {mode&&presentation&&editing&&(mode==="history"?message.canViewEdits:editing.canSend)&&
      <EditDialog key={mode==="history"?message.editRevision:mode} mode={mode} controls={editing} roomId={roomId} message={message} context={context} close={()=>setMode(null)} trigger={trigger}/>}
    <Dialog.Root open={open && presentation} onOpenChange={changeOpen}>
      <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-ink-navy/45" /><Dialog.Content className="fixed bottom-0 left-0 z-50 max-h-[95dvh] w-full space-y-4 overflow-y-auto rounded-t-2xl border border-border bg-background p-5 outline-none sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-[calc(100%-2rem)] sm:max-w-xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-7" onEscapeKeyDown={event => { if (pending) event.preventDefault(); }} onCloseAutoFocus={event => { if (!enabled.current || trigger.current?.closest("[hidden],[inert]")) event.preventDefault(); else { event.preventDefault(); trigger.current?.focus({ preventScroll: true }); } }}>
        <Dialog.Title className="text-xl font-semibold">Report message</Dialog.Title>
        <Dialog.Description className="text-sm text-muted-foreground">Reports are private and are not shared with the person reported. Submitting does not block anyone or mark messages as read.</Dialog.Description>
        {completed ? <><p role="status" className="rounded-lg border border-emerald-900/20 bg-emerald-50 p-3 text-sm">Your report has been received.{completed === "duplicate" ? " An active report already exists; its original details are unchanged." : " Authorised investigators can review it."}</p><Button type="button" className="min-h-11" onClick={() => changeOpen(false)}>Close report</Button></> : <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
          <div className="space-y-2 rounded-lg border border-border bg-secondary/40 p-3"><p className="break-words text-sm font-semibold [overflow-wrap:anywhere]">{roomName}</p><blockquote className="max-h-32 overflow-y-auto break-words text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{[...message.body].slice(0, 500).join("")}{[...message.body].length > 500 ? "…" : ""}</blockquote><time dateTime={message.createdAt} className="text-xs text-muted-foreground">{new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(message.createdAt))}</time></div>
          <label className="block space-y-1 text-sm font-medium"><span>Report category</span><select aria-label="Report category" value={category} disabled={pending} onChange={event => setCategory(event.target.value as RoomReportCategory)} className="min-h-11 w-full rounded-lg border border-input bg-background px-3">{roomReportCategories.map(value => <option key={value} value={value}>{roomReportCategoryLabels[value]}</option>)}</select></label>
          <label className="block space-y-1 text-sm font-medium"><span>Additional information</span><textarea value={information} onChange={event => setInformation(event.target.value)} disabled={pending} rows={4} maxLength={4000} aria-required={category === "other"} aria-describedby="report-information-help" className="w-full resize-y rounded-lg border border-input bg-background p-3 text-base" /></label>
          <p id="report-information-help" className="text-xs text-muted-foreground">Optional unless Other is selected. Maximum 2,000 characters. {[...information].length.toLocaleString("en-GB")}/2,000</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => changeOpen(false)}>Cancel report</Button><Button type="submit" className="min-h-11" disabled={pending} aria-busy={pending}>{pending ? "Submitting report…" : "Submit report"}</Button></div>
        </form>}
        <p className="text-xs text-muted-foreground">Reports may not be reviewed immediately. If someone is in immediate danger, contact the emergency services now.</p>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </>;
}
