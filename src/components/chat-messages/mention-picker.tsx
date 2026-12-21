"use client";
import {useLayoutEffect,useRef,useState,type RefObject,type KeyboardEvent} from "react";
import {mentionLimitError,validRecipientLimit,safeMentionLabel,validReference,type MentionOption} from "../../../shared/chat-room-mentions";
import type {RoomChatController,RoomChatState} from "./controller";
import {mentionQuery,type EditRange} from "./mention-edit";
import {roomRetryAfterMs} from "./retry-after";

type Search=NonNullable<ReturnType<typeof mentionQuery>> & {body:string;epoch:number;roomId:string;context:string};
const messages={
  debouncing:"Finding recent participants...",
  loading:"Loading recent participants...",
  results:"Use arrow keys and Enter to select.",
  empty:"No recent matches. Ambiguous names are omitted.",
  failed:"Suggestions unavailable. Try again.",
  limited:"Please wait before searching again.",
};
type Phase=keyof typeof messages;
type Panel={search:Search;items:MentionOption[];phase:Phase;index:number};
export function useMentionPicker(controller:RoomChatController,state:RoomChatState,roomId:string,context:string,
  editor:RefObject<HTMLTextAreaElement|null>,ready:boolean){
  const [panel,setPanel]=useState<Panel|null>(null);
  const request=useRef<AbortController|null>(null),cooldown=useRef(0);
  const edits=useRef(new WeakMap<Event,EditRange>());
  const limitError=mentionLimitError(state.mentions,state.room?.mentionRecipientLimit);
  const allowed=ready&&state.quotesReady&&state.room?.mentionsEnabled&&validRecipientLimit(state.room.mentionRecipientLimit)&&state.room.canSend&&!state.mentionsInvalidated;
  const search=panel?.search;
  const currentSearch=!!allowed&&search?.roomId===roomId&&search.context===context&&search.body===state.draft&&search.epoch===state.mentionEpoch;
  const active=currentSearch?panel:null;
  if(panel&&!currentSearch)setPanel(null);
  const close=()=>{request.current?.abort();setPanel(null);};
  // An old query must never become active again on a matching draft or reconnect.
  useLayoutEffect(()=>{
    if(!search)return;
    if(!currentSearch)return;
    const abort=new AbortController();request.current=abort;
    const update=(phase:Phase,items:MentionOption[]=[])=>{
      if(!abort.signal.aborted)setPanel(current=>current?.search===search?{search,items,phase,index:0}:current);
    };
    const timer=setTimeout(async()=>{
      if(cooldown.current>Date.now()){update("limited");return;}
      try{
        update("loading");
        const response=await fetch("/api/chat-rooms/"+roomId+"/mentions/suggestions",{
          method:"POST",cache:"no-store",credentials:"same-origin",headers:{"Content-Type":"application/json","X-Chat-Context":context},
          body:JSON.stringify({query:search.query,limit:10}),signal:AbortSignal.any([abort.signal,AbortSignal.timeout(10000)])
        });
        if(abort.signal.aborted)return;
        if(response.status===429){
          cooldown.current=Math.max(cooldown.current,Date.now()+roomRetryAfterMs(response.headers.get("Retry-After")));
          update("limited");return;
        }
        if(!response.ok)throw Error();
        const result=await response.json();
        if(result.ok!==true||!Array.isArray(result.items)||result.items.length>10||
           !result.items.every((m:MentionOption)=>safeMentionLabel(m?.label)&&validReference(m?.reference)&&Object.keys(m).length===2))throw Error();
        update(result.items.length?"results":"empty",result.items);
      }catch{update("failed");}
    },250);
    return ()=>{clearTimeout(timer);abort.abort();};
  },[search,currentSearch,roomId,context]);
  const lookup=(element:HTMLTextAreaElement)=>{
    const body=element.value,match=mentionQuery(body,element.selectionStart);
    if(!allowed||!match||element.selectionStart!==element.selectionEnd||
      controller.getSnapshot().mentions.some(m=>match.start>=m.start&&match.start<m.end)){close();return;}
    setPanel({search:{...match,body,roomId,context,epoch:state.mentionEpoch},items:[],index:0,phase:"debouncing"});
  };
  const pick=(item:MentionOption)=>{
    const current=controller.getSnapshot();
    if(!active||current.draft!==active.search.body||current.mentionEpoch!==active.search.epoch)return;
    const caret=controller.selectMention(active.search,item);
    close();
    if(caret!==undefined)requestAnimationFrame(()=>{editor.current?.focus({preventScroll:true});editor.current?.setSelectionRange(caret,caret);});
  };
  function key(event:KeyboardEvent<HTMLTextAreaElement>){
    if(event.shiftKey)return false;
    if(event.key==="Enter" && event.repeat)return true;
    if(!active)return false;
    if(event.key==="Escape"){close();return true;}
    if(event.key==="Enter"){
      if(active.phase==="results")pick(active.items[active.index]);
      return true;
    }
    if(["ArrowUp","ArrowDown"].includes(event.key)&&active.items.length){
      const index=(active.index+(event.key==="ArrowDown"?1:-1)+active.items.length)%active.items.length;
      setPanel({...active,index});
      document.getElementById("mention-"+index)?.scrollIntoView({block:"nearest"});
      return true;
    }
    if(["ArrowLeft","ArrowRight","Home","End","Tab"].includes(event.key))close();
    return false;
  }
  useLayoutEffect(()=>{
    const element=editor.current;
    if(!element || !state.room?.canSend || !state.mentions.length)return;
    let pending:{event:InputEvent;before:string;range:EditRange}|undefined;
    let expiry:ReturnType<typeof setTimeout>|undefined;
    const clear=()=>{clearTimeout(expiry);pending=undefined;};
    const capture=(event:InputEvent)=>{
      clear();
      pending={event,before:element.value,range:{start:element.selectionStart,end:element.selectionEnd,inputType:event.inputType}};
      // A cancelled edit may never dispatch input. Do not carry it into another task.
      expiry=setTimeout(clear,0);
    };
    const pair=(event:Event)=>{
      const previous=pending;
      clear();
      if(!previous || previous.event.defaultPrevented || !(event instanceof InputEvent) ||
        event.inputType!==previous.event.inputType || event.isComposing!==previous.event.isComposing ||
        previous.before!==controller.getSnapshot().draft)return;
      // React suppresses onChange for a paste over identical text.
      if(element.value===previous.before && previous.range.start!==previous.range.end){
        controller.setDraft(element.value,previous.range);
      }else edits.current.set(event,previous.range);
    };
    element.addEventListener("beforeinput",capture);
    element.addEventListener("input",pair);
    return ()=>{
      clear();
      element.removeEventListener("beforeinput",capture);
      element.removeEventListener("input",pair);
    };
  },[controller,editor,state.room?.canSend,state.mentions.length,ready]);
  const range=(event?:Event)=>event?edits.current.get(event):undefined;
  const attributes={
    "aria-autocomplete":"list" as const,"aria-haspopup":"listbox" as const,
    "aria-controls":active?"mention-options":undefined,
    "aria-activedescendant":active?.items.length?"mention-"+active.index:undefined,
    onClick:close,onBlur:close,
  };
  const content=<>
    {limitError&&<div role="alert" className="text-sm">{limitError} Remove a selection to continue.</div>}
    {state.mentionsInvalidated&&<div role="alert" className="text-sm">Selected mentions unavailable. Review the text before sending.
      <button type="button" className="min-h-11 underline" onClick={controller.clearInvalidMentions}>Clear unavailable mentions</button></div>}
    {state.mentions.length>0&&<div aria-live="polite" className="flex max-h-24 flex-wrap gap-1 overflow-auto">
      {state.mentions.map((item,i)=><button key={item.start} type="button" className="min-h-11 max-w-full rounded-xl bg-secondary px-2 text-sm [overflow-wrap:anywhere]"
        onClick={()=>{close();controller.removeMention(i);editor.current?.focus();}} aria-label={"Remove mention "+(i+1)+" of "+item.label}>{i+1}. @{item.label} {"\u00d7"}</button>)}
    </div>}
    {active&&<div className="absolute inset-x-0 bottom-full z-20 max-h-[min(14rem,40dvh)] overflow-y-auto rounded-xl border bg-background p-1 shadow-lg">
      <p role="status" className="px-2 py-1 text-xs">{messages[active.phase]}</p>
      <div id="mention-options" role="listbox" aria-label="Mention a recent participant">
        {active.items.map((item,i)=><div key={i} id={"mention-"+i} role="option" aria-selected={active.index===i}
          className="min-h-11 cursor-pointer rounded-lg p-2 text-sm [overflow-wrap:anywhere] aria-selected:bg-secondary aria-selected:font-bold aria-selected:ring-2 aria-selected:ring-beacon-gold"
          onPointerDown={event=>event.preventDefault()} onClick={()=>pick(item)}>{item.label}</div>)}
      </div>
    </div>}
  </>;
  return {attributes,content,key,close,lookup,range,allowed,limitError};
}
