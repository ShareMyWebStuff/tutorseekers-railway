"use client";

import {useEffect,useLayoutEffect,useRef,useState,type RefObject} from "react";
import {Dialog} from "radix-ui";
import {validEditHistory,type EditVersion} from "../../../shared/chat-room-edits";
import type {RoomChatMessage} from "../../lib/chat-rooms/message-types";
import {Button} from "../ui/button";
import {editDeadline} from "./edit-projection";
import {useEditExpired} from "./use-edit-expiry";
import {roomRetryAfterMs} from "./retry-after";

type Trigger=RefObject<HTMLButtonElement|null>;
export type EditControls={canSend:boolean;open(mode:"edit"|"history",trigger:Trigger):void};
export type EditSelection={owner:string;original:RoomChatMessage;mode:"edit"|"history";trigger:Trigger};
type Props={roomId:string;context:string;message:RoomChatMessage;mode:"edit"|"history";checking:boolean;limitedAccess:boolean;temporaryAccess:boolean;retry?:()=>void;refresh():void;onExpired():void;
  close():void;trigger:RefObject<HTMLButtonElement|null>};

export function EditDialog({roomId,context,message,mode,checking,limitedAccess,temporaryAccess,retry:retryAuthority,refresh,onExpired,close,trigger}:Props){
  const history=mode==="history",endpoint=`/api/chat-rooms/${roomId}/messages/${message.id}/${mode}`;
  const [draft,setDraft]=useState(message.body),[expected,setExpected]=useState(message.editToken);
  const [busy,setBusy]=useState(history),[error,setError]=useState(""),[denied,setDenied]=useState(false);
  const [items,setItems]=useState<EditVersion[]>([]),[conflict,setConflict]=useState(false);
  const [limited,setLimited]=useState(false);
  const deadline=editDeadline(message);
  const expired=useEditExpired(deadline,!history);
  // The original monotonic deadline keeps running during a concealed check.
  // Drop the operation without exposing its textarea, even for one paint.
  useLayoutEffect(()=>{if(checking&&expired)onExpired();},[checking,expired,onExpired]);
  const posting=useRef(false);
  const controller=useRef<AbortController|null>(null),attempt=useRef<{body:string;revision:string;clientEditId:string}|null>(null);
  const area=useRef<HTMLTextAreaElement>(null),retry=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const latest=useRef(refresh);
  useLayoutEffect(()=>{latest.current=refresh;});
  const historyRevision=history?message.editRevision:undefined;
  const changed=conflict||expected!==message.editToken;
  useLayoutEffect(()=>{
    if(checking)return;
    const request=new AbortController();controller.current=request;
    if(history){
      void post(endpoint,context,{},request.signal).then(async response=>{
        const data=await response.json();
        if(request.signal.aborted)return;
        if([401,403,404,409].includes(response.status)){setDenied(true);latest.current();return;}
        if(response.status===429){setError("History requests are limited. Please wait before reopening.");return;}
        if(!response.ok||!data.ok||!validEditHistory(data.items)||data.items.length-1<(historyRevision??0))throw Error();
        setItems(data.items);
      }).catch(()=>{if(!request.signal.aborted)setError("History is temporarily unavailable. Close and try again.");})
        .finally(()=>{if(!request.signal.aborted)setBusy(false);});
    }
    return ()=>{posting.current=false;request.abort();};
  },[context,endpoint,history,historyRevision,checking]);
  useEffect(()=>()=>clearTimeout(retry.current),[]);
  // An interrupted mutation stays retryable only by explicit user action,
  // with its original operation ID. A late response owns no UI state.
  const [paused,setPaused]=useState(checking);
  if(paused!==checking){
    setPaused(checking);
    if(checking)setBusy(false);
  }
  const save=async()=>{
    const signal=controller.current?.signal;
    if(checking||posting.current||deadline<=performance.now()||!signal||signal.aborted||busy||changed||!expected||expired||limited||denied)return;
    if(!draft.trim()||[...draft].length>10000){setError("Enter a message of 1 to 10,000 characters.");return;}
    if(attempt.current?.body!==draft||attempt.current.revision!==expected)
      attempt.current={body:draft,revision:expected,clientEditId:crypto.randomUUID()};
    posting.current=true;
    setBusy(true);setError("");
    try{
      const response=await post(endpoint,context,attempt.current,signal),data=await response.json();
      if(signal.aborted)return;
      if(response.ok&&data.ok===true){close();refresh();return;}
      if(data.error?.code==="EDIT_WINDOW_EXPIRED"){attempt.current=null;onExpired();refresh();return;}
      if(data.error?.code==="EDIT_CONFLICT"){setConflict(true);refresh();return;}
      if(response.status===429){
        const wait=Math.max(1000,roomRetryAfterMs(response.headers.get("Retry-After"))||5000);
        setLimited(true);retry.current=setTimeout(()=>{setLimited(false);setError("");},wait);
        setError(`Please wait ${Math.ceil(wait/1000)} seconds before saving again.`);return;
      }
      if([401,403,404].includes(response.status)||data.error?.code==="CONFLICT"){setDenied(true);setDraft("");attempt.current=null;refresh();return;}
      if(response.status===400||response.status===409||response.status===413){
        setError(data.error?.code==="MENTION_UNAVAILABLE"?"Remove the @Participant markers before saving.":data.error?.message||"Check your message and try again.");return;
      }
      throw Error();
    }catch{if(!signal.aborted)setError("We couldn’t confirm the edit. Retry to check the same change safely.");}
    finally{if(!signal.aborted){posting.current=false;setBusy(false);}}
  };
  if(checking)return <div className="flex items-center gap-2">
    <p role="status">{limitedAccess?"Your draft is temporarily hidden. Please wait before checking editing access again.":
      temporaryAccess?"We couldn’t verify your editing access. Your draft has been kept temporarily. Check your access to continue.":
      "Checking editing access…"}</p>
    {retryAuthority&&<Button type="button" disabled={limitedAccess} variant="outline" onClick={retryAuthority}>Check editing access</Button>}
    <Button type="button" variant="outline" onClick={close}>Cancel edit</Button>
  </div>;
  return <Dialog.Root open onOpenChange={open=>{if(!open)close();}}>
    <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-ink-navy/45"/>
      <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-y-auto rounded-xl border bg-background p-4 text-ink-navy shadow-lg sm:p-6"
        onCloseAutoFocus={e=>{e.preventDefault();trigger.current?.focus({preventScroll:true});}}
        onOpenAutoFocus={e=>{if(area.current){e.preventDefault();area.current.focus({preventScroll:true});}}}>
        <Dialog.Title className="text-lg font-semibold">{history?"Edit history":"Edit message"}</Dialog.Title>
        <Dialog.Description className="text-sm text-muted-foreground">{history?"Your previous versions are private. Authorised investigators can review them.":"Earlier versions are kept for safety. Your conversation draft is unchanged."}</Dialog.Description>
        {denied?<p role="alert">This message is no longer available.</p>:history?
          <ol className="space-y-3">{items.map((item,i)=><li key={item.revision} className="space-y-1 border-t pt-3">
            <h3 className="text-sm font-semibold">{i?"Revision "+i:"Original"}{i===items.length-1?" · Current":""}</h3>
            <time className="text-xs" dateTime={item.acceptedAt}>{new Date(item.acceptedAt).toLocaleString()}</time>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{item.body}</p>
          </li>)}</ol>:<>
          {changed&&<div className="space-y-2 rounded-lg bg-secondary p-3 text-sm">
            <p role="alert">The message changed. Review the current version before saving your draft.</p>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message.body}</p>
            {message.editToken&&message.editToken!==expected&&<Button type="button" variant="outline" className="min-h-11 whitespace-normal" onClick={()=>{setExpected(message.editToken);setConflict(false);setError("");area.current?.focus();}}>Keep my draft and review</Button>}
          </div>}
          <label className="block space-y-2 text-sm font-medium">Message text
            <textarea ref={area} value={draft} disabled={busy} rows={5} aria-invalid={!!error} aria-describedby="edit-help edit-feedback"
              className="w-full resize-y rounded-lg border border-input bg-background p-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2"
              onChange={e=>{setDraft(e.target.value);if(!limited)setError("");}}
              onKeyDown={e=>{if(e.key==="Enter"&&(e.metaKey||e.ctrlKey)&&!e.nativeEvent.isComposing){e.preventDefault();void save();}}}/>
          </label>
          <p id="edit-help" className="text-xs text-muted-foreground">Use Enter for a new line. Ctrl or Cmd + Enter saves changes.
            {!!message.mentions?.length&&" Keep all @Participant markers in order or remove them all. Edits never notify recipients."}</p>
          {expired&&<p role="alert">The time to edit this message has ended.</p>}
        </>}
        <p role="status" className="text-sm">{busy?(history?"Loading history…":"Saving changes…"):""}</p>
        <p id="edit-feedback" role="alert" className="text-sm text-destructive">{error}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={close}>{history||denied?"Close":"Cancel"}</Button>
          {!history&&!denied&&<Button type="button" className="min-h-11" disabled={busy||expired||changed||limited||!expected} onClick={()=>void save()}>Save changes</Button>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

function post(url:string,context:string,body:unknown,signal:AbortSignal){
  return fetch(url,{method:"POST",cache:"no-store",credentials:"same-origin",headers:{"Content-Type":"application/json","X-Chat-Context":context},
    signal:AbortSignal.any([signal,AbortSignal.timeout(12000)]),body:JSON.stringify(body)});
}
