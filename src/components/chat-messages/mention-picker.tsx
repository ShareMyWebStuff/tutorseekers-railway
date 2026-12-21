"use client";
import {useLayoutEffect,useRef,useState,type RefObject,type KeyboardEvent} from "react";
import {safeMentionLabel,validReference,type MentionOption} from "../../../shared/chat-room-mentions";
import type {RoomChatController,RoomChatState} from "./controller";
import {mentionQuery,type EditRange} from "./mention-edit";
import {roomRetryAfterMs} from "./retry-after";

type Search=NonNullable<ReturnType<typeof mentionQuery>> & {body:string;epoch:number};
type Panel={search:Search;items:MentionOption[];status:string;index:number};
export function useMentionPicker(controller:RoomChatController,state:RoomChatState,roomId:string,context:string,
  editor:RefObject<HTMLTextAreaElement|null>,ready:boolean){
  const [panel,setPanel]=useState<Panel|null>(null);
  const request=useRef<AbortController|null>(null),cooldown=useRef(0),prior=useRef<EditRange|null>(null);
  const allowed=ready&&state.quotesReady&&state.room?.mentionsEnabled&&state.room.canSend&&!state.mentionsInvalidated;
  const search=panel?.search;
  const currentSearch=!!allowed&&search?.body===state.draft&&search.epoch===state.mentionEpoch;
  const active=currentSearch?panel:null;
  if(panel&&!currentSearch)setPanel(null);
  const close=()=>{request.current?.abort();setPanel(null);};
  // An old query must never become active again on a matching draft or reconnect.
  useLayoutEffect(()=>{
    if(!search)return;
    if(!currentSearch)return;
    const abort=new AbortController();request.current=abort;
    const update=(status:string,items:MentionOption[]=[])=>{
      if(!abort.signal.aborted)setPanel(current=>current?.search===search?{search,items,status,index:0}:current);
    };
    const timer=setTimeout(async()=>{
      if(cooldown.current>Date.now()){update("Please wait before searching again.");return;}
      try{
        const response=await fetch("/api/chat-rooms/"+roomId+"/mentions/suggestions",{
          method:"POST",cache:"no-store",credentials:"same-origin",headers:{"Content-Type":"application/json","X-Chat-Context":context},
          body:JSON.stringify({query:search.query,limit:10}),signal:AbortSignal.any([abort.signal,AbortSignal.timeout(10000)])
        });
        if(response.status===429){
          cooldown.current=Math.max(cooldown.current,Date.now()+roomRetryAfterMs(response.headers.get("Retry-After")));
          update("Please wait before searching again.");return;
        }
        if(!response.ok)throw Error();
        const result=await response.json();
        if(result.ok!==true||!Array.isArray(result.items)||result.items.length>10||
           !result.items.every((m:MentionOption)=>safeMentionLabel(m?.label)&&validReference(m?.reference)&&Object.keys(m).length===2))throw Error();
        update(result.items.length?"Use arrow keys and Enter to select.":"No recent matches. Ambiguous names are omitted.",result.items);
      }catch{update("Suggestions unavailable. Try again.");}
    },250);
    return ()=>{clearTimeout(timer);abort.abort();};
  },[search,currentSearch,roomId,context]);
  const lookup=(element:HTMLTextAreaElement)=>{
    const body=element.value,match=mentionQuery(body,element.selectionStart);
    if(!allowed||!match||element.selectionStart!==element.selectionEnd||
      controller.getSnapshot().mentions.some(m=>match.start>=m.start&&match.start<m.end)){close();return;}
    setPanel({search:{...match,body,epoch:state.mentionEpoch},items:[],index:0,status:"Finding recent participants..."});
  };
  const pick=(item:MentionOption)=>{
    const current=controller.getSnapshot();
    if(!active||current.draft!==active.search.body||current.mentionEpoch!==active.search.epoch)return;
    const caret=controller.selectMention(active.search,item);
    close();
    if(caret!==undefined)requestAnimationFrame(()=>{editor.current?.focus({preventScroll:true});editor.current?.setSelectionRange(caret,caret);});
  };
  function key(event:KeyboardEvent<HTMLTextAreaElement>){
    if(!active || event.shiftKey)return false;
    if(event.key==="Escape"){close();return true;}
    if(event.key==="Enter"&&active.items.length){pick(active.items[active.index]);return true;}
    if(["ArrowUp","ArrowDown"].includes(event.key)&&active.items.length){
      const index=(active.index+(event.key==="ArrowDown"?1:-1)+active.items.length)%active.items.length;
      setPanel({...active,index});
      document.getElementById("mention-"+index)?.scrollIntoView({block:"nearest"});
      return true;
    }
    if(["ArrowLeft","ArrowRight","Home","End","Enter","Tab"].includes(event.key))close();
    return false;
  }
  useLayoutEffect(()=>{
    const element=editor.current;
    if(!element||!allowed)return;
    const capture=(event:InputEvent)=>{
      prior.current=event.inputType.startsWith("history")?null:{start:element.selectionStart,end:element.selectionEnd};
    };
    element.addEventListener("beforeinput",capture);
    return ()=>element.removeEventListener("beforeinput",capture);
  },[allowed,editor]);
  const range=()=>{const value=prior.current;prior.current=null;return value??undefined;};
  const attributes={
    "aria-autocomplete":"list" as const,"aria-haspopup":"listbox" as const,
    "aria-controls":active?"mention-options":undefined,
    "aria-activedescendant":active?.items.length?"mention-"+active.index:undefined,
    onClick:close,onBlur:close,
  };
  const content=<>
    {state.mentionsInvalidated&&<div role="alert" className="text-sm">Selected mentions unavailable. Review the text before sending.
      <button type="button" className="min-h-11 underline" onClick={controller.clearInvalidMentions}>Clear unavailable mentions</button></div>}
    {state.mentions.length>0&&<div aria-live="polite" className="flex max-h-24 flex-wrap gap-1 overflow-auto">
      {state.mentions.map((item,i)=><button key={item.start} type="button" className="min-h-11 max-w-full rounded-xl bg-secondary px-2 text-sm [overflow-wrap:anywhere]"
        onClick={()=>{close();controller.removeMention(i);editor.current?.focus();}} aria-label={"Remove mention "+(i+1)+" of "+item.label}>{i+1}. @{item.label} {"\u00d7"}</button>)}
    </div>}
    {active&&<div className="absolute inset-x-0 bottom-full z-20 max-h-[min(14rem,40dvh)] overflow-y-auto rounded-xl border bg-background p-1 shadow-lg">
      <p role="status" className="px-2 py-1 text-xs">{active.status}</p>
      <div id="mention-options" role="listbox" aria-label="Mention a recent participant">
        {active.items.map((item,i)=><div key={i} id={"mention-"+i} role="option" aria-selected={active.index===i}
          className="min-h-11 cursor-pointer rounded-lg p-2 text-sm [overflow-wrap:anywhere] aria-selected:bg-secondary aria-selected:font-bold aria-selected:ring-2 aria-selected:ring-beacon-gold"
          onPointerDown={event=>event.preventDefault()} onClick={()=>pick(item)}>{item.label}</div>)}
      </div>
    </div>}
  </>;
  return {attributes,content,key,close,lookup,range,allowed};
}
