"use client";

import {useLayoutEffect,useRef,useState,useSyncExternalStore} from "react";
import {ArrowLeft,Bookmark,BookmarkMinus,ExternalLink,Search} from "lucide-react";
import {Button} from "../ui/button";
import {directoryHref} from "../chat-directory/presentation";
import {useDirectorySessionActions} from "../chat-directory/membership-context";
import {createSavedController} from "./bookmark-controller";
import {useBookmarkEvents} from "./use-bookmarks";
import {validateRoomSearch} from "../../lib/chat-rooms/search-validation";
import type {SavedCriteria} from "../../../shared/chat-bookmarks";

const date=new Intl.DateTimeFormat("en-GB",{dateStyle:"medium",timeStyle:"short"});
const field="min-h-11 w-full min-w-0 rounded-lg border border-border bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ink-navy";
function Timestamp({value}:{value:string}){return <time dateTime={value}>{date.format(new Date(value))}</time>;}

export function SavedMessages({scope}:{scope:string}){
  const [controller]=useState(()=>createSavedController(scope));
  const session=useDirectorySessionActions();
  const connected=useBookmarkEvents(controller,session.ready,scope,0,session.clearProtectedRoom);
  const page=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getServerSnapshot);
  const [query,setQuery]=useState(""),[roomId,setRoom]=useState(""),[error,setError]=useState("");
  const [criteria,setCriteria]=useState<SavedCriteria>({query:""});
  const [back,setBack]=useState<(string|undefined)[]>([]);
  const results=useRef<HTMLHeadingElement>(null),moveFocus=useRef(false);
  const loaded=connected&&!!page.cleanup;
  useLayoutEffect(()=>{
    if(!page.expiresAt)return;
    const deadline=Date.parse(page.expiresAt);
    let timer:ReturnType<typeof setTimeout>;
    function check(){
      const left=deadline-Date.now();
      if(left<=0)controller.retire();
      else timer=setTimeout(check,Math.min(left,2_147_483_647));
    }
    check();
    return ()=>clearTimeout(timer);
  },[controller,page.expiresAt]);
  useLayoutEffect(()=>{
    if(moveFocus.current&&loaded&&!page.busy){
      moveFocus.current=false;
      results.current?.focus();
    }
  },[loaded,page.busy,page.items]);
  const load=(next:SavedCriteria,previous:(string|undefined)[])=>{
    if(!session.canAct()||page.busy)return;
    setError("");setCriteria(next);setBack(previous);
    moveFocus.current=true;controller.search(next);
  };
  const search=()=>{
    try{
      const text=query.trim()?validateRoomSearch({query}).query:"";
      load({query:text,...(roomId?{roomId}:{})},[]);
    }catch{setError("Use 2–100 characters and up to 10 words, including letters or numbers.");}
  };
  const remove=(revision:string,messageId?:string)=>{
    if(!session.canAct()||page.sendBlocked||page.busy)return;
    moveFocus.current=true;
    void controller.submit({revision,messageId});
  };
  const filtered=!!criteria.query||!!criteria.roomId;
  const title=!loaded?"Saved messages":page.items.length?"Saved messages":filtered?"No matching saved messages":back.length?"No more saved messages":"Your saved messages will appear here.";
  return <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 text-ink-navy sm:px-6">
    <a className="inline-flex min-h-11 items-center gap-2 rounded text-sm font-medium underline underline-offset-4" href={directoryHref()}><ArrowLeft className="size-4" aria-hidden="true"/>Back to Chat Rooms</a>
    <header className="space-y-2">
      <h1 className="flex items-center gap-3 text-2xl font-semibold"><Bookmark aria-hidden="true" className="size-6 shrink-0 fill-beacon-gold"/>Saved messages</h1>
      <p className="text-sm text-muted-foreground">Only you can see this list. The most recently saved messages appear first.</p>
    </header>
    <form role="search" className="grid min-w-0 gap-3 sm:grid-cols-2" onSubmit={e=>{e.preventDefault();search();}}>
      <label className="min-w-0 space-y-1 text-sm font-medium">Search saved messages
        <input type="search" className={field} value={query} maxLength={200} autoComplete="off" onChange={e=>setQuery(e.target.value)}/>
      </label>
      <label className="min-w-0 space-y-1 text-sm font-medium">Room
        <select className={field} value={roomId} onChange={e=>setRoom(e.target.value)}>
          <option value="">All rooms</option>
          {roomId&&!page.rooms.some(room=>room.id===roomId)&&<option value={roomId}>Selected room</option>}
          {loaded&&page.rooms.map(room=><option key={room.id} value={room.id}>{room.name}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button className="min-h-11" disabled={!connected||page.busy||page.readBlocked}><Search aria-hidden="true"/>Search</Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={page.busy} onClick={()=>{setQuery("");setRoom("");load({query:""},[]);}}>Clear filters</Button>
      </div>
      {error&&<p role="alert" className="text-sm sm:col-span-2">{error}</p>}
    </form>
    <div role="status" className="text-sm">{page.feedback} {(page.sendBlocked||page.readBlocked)&&"Please wait before trying again."}</div>
    <h2 ref={results} tabIndex={-1} className="rounded text-lg font-semibold focus-visible:outline-2">{loaded&&page.items.length?"Page "+(back.length+1):title}</h2>
    {!connected?<p role="status">Waiting for a secure connection…</p>:page.failed?
      <div className="space-y-3"><p>Saved messages are temporarily unavailable.</p>
        <Button className="min-h-11" disabled={page.readBlocked} onClick={controller.retry}>Retry</Button></div>
      :!loaded?<p>Loading saved messages…</p>:<>
        {!page.items.length&&!filtered&&!back.length&&<p>Use the bookmark option on a message to keep useful information for later.</p>}
        <ul className="divide-y divide-border">
          {page.items.map(item=><li key={item.id} className="space-y-3 py-5 [overflow-wrap:anywhere]">
            <h3 className="text-lg font-semibold">{item.roomName}</h3>
            <p className="text-sm"><strong>{item.displayName}</strong> · <Timestamp value={item.createdAt}/>{item.reply?" · Reply":""}</p>
            <p className="whitespace-pre-wrap text-base leading-relaxed">{item.preview}</p>
            <p className="text-sm text-muted-foreground">Saved <Timestamp value={item.savedAt}/></p>
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline" className="min-h-11"><a href={`/chat-rooms/${item.roomId}/chat#saved=${item.id}`} target="_blank" rel="noopener">
                View original message<ExternalLink aria-hidden="true"/><span className="sr-only"> (opens in a new tab)</span>
              </a></Button>
              <Button variant="ghost" className="min-h-11" disabled={page.busy||page.sendBlocked} onClick={()=>remove(item.revision,item.id)}>
                <BookmarkMinus aria-hidden="true"/>Remove from saved
              </Button>
            </div>
          </li>)}
        </ul>
        <nav aria-label="Saved message pages" className="flex flex-wrap gap-3">
          {back.length>0&&<Button variant="outline" className="min-h-11" disabled={page.busy} onClick={()=>load({...criteria,cursor:back.at(-1)},back.slice(0,-1))}>Previous page</Button>}
          {page.cursor&&back.length<39&&<Button className="min-h-11" disabled={page.busy} onClick={()=>load({...criteria,cursor:page.cursor!},[...back,criteria.cursor])}>Next page</Button>}
        </nav>
        <details className="text-sm"><summary className="min-h-11 cursor-pointer font-medium">Manage unavailable bookmarks</summary>
          <p>This permanently removes bookmarks you cannot currently view, including temporarily restricted messages. It leaves the original messages unchanged.</p>
          <Button variant="outline" className="mt-3 min-h-11" disabled={page.busy||page.sendBlocked} onClick={()=>remove(page.cleanup)}>Remove unavailable bookmarks</Button>
        </details>
      </>}
  </main>;
}
