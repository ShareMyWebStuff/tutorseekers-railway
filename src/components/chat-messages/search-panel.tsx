"use client";
import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { X } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import type { RoomSearchController } from "./search-controller";
import type { RoomSearchResult } from "../../lib/chat-rooms/search-types";
const desktop=()=>typeof window!=="undefined"&&!!window.matchMedia?.("(min-width: 1280px)").matches;
const subscribeDesktop=(listener:()=>void)=>{const q=window.matchMedia?.("(min-width: 1280px)");q?.addEventListener("change",listener);return()=>q?.removeEventListener("change",listener);};
/** Mark only literal word segments. Every fragment remains escaped React text. */
export function SearchPreview({text,query}:{text:string;query:string}) {
  const terms=new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]).slice(0,10));
  return <>{text.split(/([\p{L}\p{N}]+)/gu).map((part,index)=>terms.has(part.toLowerCase())?<mark key={index} className="rounded-sm bg-soft-honey text-ink-navy">{part}</mark>:part)}</>;
}
function Results({controller,view}:{controller:RoomSearchController;view(result:RoomSearchResult):void}) {
  const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getServerSnapshot),input=useRef<HTMLInputElement>(null);
  useEffect(()=>{input.current?.focus({preventScroll:true});},[]);
  const busy=state.status==="searching";
  return <div className="min-h-0 min-w-0 space-y-4 overflow-y-auto overscroll-contain">
    <form className="space-y-3" onSubmit={e=>{e.preventDefault();void controller.submit();}}>
      <div><label htmlFor="room-search-query" className="text-sm font-semibold">Keywords</label><input ref={input} id="room-search-query" type="search" value={state.query} maxLength={200} autoComplete="off" className="mt-1 min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base" onChange={e=>controller.edit({query:e.target.value})} aria-describedby="room-search-help" /></div>
      <p id="room-search-help" className="text-xs text-muted-foreground">Enter 2–100 characters and up to 10 terms. All keywords must match whole words; partial words are not searched.</p>
      <div className="grid min-w-0 grid-cols-1 gap-2 min-[375px]:grid-cols-2">{(["fromDate","toDate"] as const).map(key=><div key={key} className="min-w-0"><label htmlFor={`room-search-${key}`} className="text-xs font-medium">{key==="fromDate"?"From date (UTC)":"To date (UTC)"}</label><input id={`room-search-${key}`} type="date" value={state[key]} className="mt-1 min-h-11 w-full min-w-0 max-w-full rounded-lg border border-input bg-background px-2 text-sm" onChange={e=>controller.edit({[key]:e.target.value})} /></div>)}</div>
      <p className="text-xs text-muted-foreground">Date filters use UTC days, including the entire To date. Result times use your local timezone.</p>
      <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={state.mineOnly} onChange={e=>controller.edit({mineOnly:e.target.checked})} />My messages only</label>
      <div className="flex flex-wrap gap-2"><Button type="submit" className="min-h-11" disabled={busy||state.limited}>Search</Button><Button type="button" variant="outline" className="min-h-11" onClick={()=>{controller.clear();input.current?.focus();}}>Clear search</Button></div>
    </form>
    <p role="status" aria-live="polite" className="text-sm">{state.limited?"Please wait before searching or opening message context. Your search can be edited or cleared. Actions become available when the cooldown ends; nothing retries automatically.":state.notice||"Search messages available in your current room history."}</p>
    <ul aria-label="Message search results" aria-busy={busy} className="space-y-3">{state.items.map(item=><li key={item.id} className="min-w-0 rounded-xl border border-border p-3">
      <p className="break-words text-sm font-semibold [overflow-wrap:anywhere]">{item.displayName}{item.isOwnMessage?" · You":""}</p>
      <time dateTime={item.createdAt} className="text-xs text-muted-foreground">{new Intl.DateTimeFormat("en-GB",{dateStyle:"medium",timeStyle:"short"}).format(new Date(item.createdAt))}</time>
      <p className="mt-2 break-words text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"><SearchPreview text={item.preview} query={state.submitted?.query??""} /></p>
      <Button type="button" variant="ghost" className="mt-1 min-h-11 max-w-full whitespace-normal" disabled={state.contextBusy||state.limited} onClick={()=>view(item)}>View message in context</Button>
    </li>)}</ul>
    {state.cursor&&state.items.length<100?<Button type="button" variant="outline" className="min-h-11" disabled={busy||state.limited} onClick={()=>void controller.submit(true)}>Load more results</Button>:state.status==="results"&&<p className="text-xs text-muted-foreground">{state.items.length>=100?"Showing up to 100 results. Refine your search to find more.":"No additional results."}</p>}
  </div>;
}
export function RoomSearchPanel({controller,ready,trigger,view,focusSelection}:{controller:RoomSearchController;ready:boolean;trigger:RefObject<HTMLButtonElement|null>;view(result:RoomSearchResult):void;focusSelection():void}) {
  const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getServerSnapshot),wide=useSyncExternalStore(subscribeDesktop,desktop,()=>false);
  const close=()=>{controller.close();if(trigger.current?.isConnected)trigger.current.focus({preventScroll:true});};
  if(wide)return state.open&&ready?<aside aria-label="Search messages" className="flex min-h-0 w-[330px] shrink-0 flex-col gap-4 rounded-2xl border border-border bg-card p-4" onKeyDown={e=>{if(e.key==="Escape"){e.preventDefault();close();}}}>
    <div className="flex items-center justify-between gap-2"><h2 className="font-semibold">Search messages</h2><Button type="button" variant="ghost" aria-label="Close search" className="size-11 shrink-0 p-0" onClick={close}><X aria-hidden="true" className="size-4" /></Button></div><Results controller={controller} view={view} />
  </aside>:null;
  return <Dialog open={state.open&&ready} onOpenChange={open=>{if(!open)close();}}><DialogContent aria-label="Search messages" className="inset-y-0 left-auto right-0 ml-auto mr-0 h-[100dvh] max-h-[100dvh] w-[min(100vw,380px)] rounded-none sm:inset-y-0 sm:left-auto sm:right-0 sm:top-0 sm:w-[380px] sm:max-w-[380px] sm:translate-x-0 sm:translate-y-0 sm:rounded-none" onCloseAutoFocus={e=>{e.preventDefault();if(ready){if(state.closeFocus==="selection"&&state.selectedId)focusSelection();else trigger.current?.focus({preventScroll:true});}}}>
    <div className="flex items-center justify-between gap-2"><DialogTitle>Search messages</DialogTitle><Button type="button" variant="ghost" aria-label="Close search" className="size-11 shrink-0 p-0" onClick={close}><X aria-hidden="true" className="size-4" /></Button></div><DialogDescription>Search your currently permitted room messages.</DialogDescription><Results controller={controller} view={view} />
  </DialogContent></Dialog>;
}
