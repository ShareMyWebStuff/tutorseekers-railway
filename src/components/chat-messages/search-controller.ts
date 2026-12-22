import type { RoomSearchCriteria, RoomSearchPage, RoomSearchResult, RoomSearchWindow } from "../../lib/chat-rooms/search-types";
import { withoutAttachments } from "./edit-projection";
import {expiredContextCode} from "../../lib/chat-rooms/search-types";
import { validateRoomSearch } from "../../lib/chat-rooms/search-validation";
import { RoomChatRequestError, type RoomChatClock } from "./controller";
import type {RoomChatMessage,RoomMessageVisibility} from "../../lib/chat-rooms/message-types";
export type SearchTransport = {
  search(criteria:RoomSearchCriteria & {cursor?:string},signal:AbortSignal):Promise<RoomSearchPage>;
  context(messageId:string,cursor:string|undefined,signal:AbortSignal,saved?:boolean):Promise<RoomSearchWindow>;
  revalidate?(ids:readonly string[],targetId:string,signal:AbortSignal):Promise<RoomMessageVisibility>;
};
export type ContextAccess="idle"|"checking"|"verified"|"temporary"|"limited"|"withdrawn";
export type SearchState = Readonly<{
  contextAccess:ContextAccess; contextRefreshed:boolean; detachedEdit:RoomChatMessage|null;
  open:boolean; query:string; fromDate:string; toDate:string; mineOnly:boolean;
  items:readonly RoomSearchResult[]; cursor:string|null; submitted:RoomSearchCriteria|null;
  status:"initial"|"searching"|"results"|"empty"|"error"|"stale"|"limited"; notice:string;
  cooldownUntil:number; limited:boolean; window:RoomSearchWindow|null; historical:boolean; readPaused:boolean; contextBusy:boolean; selectedId:string|null; navigationRevision:number; unavailableId:string|null; closeFocus:"trigger"|"selection";
}>;
const initial:SearchState={contextAccess:"idle",contextRefreshed:false,detachedEdit:null,open:false,query:"",fromDate:"",toDate:"",mineOnly:false,items:[],cursor:null,submitted:null,status:"initial",notice:"",cooldownUntil:0,limited:false,window:null,historical:false,readPaused:false,contextBusy:false,selectedId:null,navigationRevision:0,unavailableId:null,closeFocus:"trigger"};
const defaultClock:RoomChatClock={now:()=>Date.now(),setTimeout:(callback,delay)=>globalThis.setTimeout(callback,delay),clearTimeout:timer=>globalThis.clearTimeout(timer)};
export function createRoomSearchController(transport:SearchTransport,denied:()=>void=()=>undefined,time:RoomChatClock|(()=>number)=defaultClock) {
  const clock=typeof time==="function"?{...defaultClock,now:time}:time;
  type Operation={kind:"search"|"context"|"refresh"|"repeat";epoch:number;abort:AbortController};
  let state:SearchState=initial, ready=false, epoch=0, intent=0, active:Operation|null=null, stopped=false;
  let timer:ReturnType<typeof setTimeout>|null=null,timerEpoch=0;
  let withdrawalEpoch = 0;
  const concealFiles = (window: RoomSearchWindow) => ({
    ...window, items: window.items.map(withoutAttachments),
  });
  let refreshPending=false, searchPending=false, savedPending=false;
  type Position={id:string;cursor?:string;saved:boolean;quoted:boolean;expired:boolean};
  let position:Position|null=null,editorId:string|null=null;
  const retryable=()=>state.contextAccess==="temporary"||state.contextAccess==="limited";
  // Background work borrows the request slot. It never owns a user's
  // navigation intent. Each kind of outstanding work takes just one bit.
  const drain=()=>{
    if(active||!ready||stopped||cooling())return;
    if(savedPending&&position?.saved){
      void controller.retryContext();
    }else if(refreshPending&&state.window){
      void controller.refreshWindow();
    }else if(searchPending&&state.open&&state.submitted){
      searchPending=false;
      void controller.submit(false,true);
    }
  };
  let denyAccess=denied;
  const listeners=new Set<()=>void>();
  const update=(patch:Partial<SearchState>)=>{state={...state,...patch};for(const listener of listeners)listener();};
  const settledStatus=()=>state.items.length?"results" as const:state.submitted?"empty" as const:"initial" as const;
  const clearTimer=()=>{timerEpoch++;if(timer!==null)clock.clearTimeout(timer);timer=null;};
  const expireCooldown=()=>{clearTimer();update({limited:false,cooldownUntil:0,...(state.contextAccess==="limited"?{contextAccess:"temporary" as const}:{}),...(state.status==="limited"?{status:settledStatus(),notice:"You can search again. Nothing has been submitted automatically."}:{})});};
  const scheduleCooldown=()=>{
    clearTimer();if(stopped||!state.limited)return;const owner=timerEpoch,deadline=state.cooldownUntil;
    timer=clock.setTimeout(()=>{if(stopped||owner!==timerEpoch)return;timer=null;if(clock.now()<deadline)scheduleCooldown();else expireCooldown();},Math.max(0,deadline-clock.now()));
  };
  const cooling=()=>{if(state.limited&&clock.now()>=state.cooldownUntil)expireCooldown();return state.limited;};
  // Retirement, rather than an obsolete finally block, releases operation state.
  // Accepted conversation windows are never owned by a pending replacement.
  const cancel=(newIntent=true)=>{const old=active;epoch++;if(newIntent)intent++;
    refreshPending=searchPending=savedPending=false;active=null;old?.abort.abort();if(old)update({contextBusy:false,
      ...(state.contextAccess==="checking"?{contextAccess:state.window?"verified" as const:"temporary" as const}:{}),
      ...(state.status==="searching"?{status:settledStatus()}:{}),notice:""});};
  const failure=(error:unknown)=>{
    if(error instanceof RoomChatRequestError) {
      if(error.status===401 || error.status===403 || error.status===404 && error.code!=="MESSAGE_UNAVAILABLE") { controller.deny();denyAccess();return; }
      if(error.status===429) {update({status:"limited",notice:"Please wait before searching again. Choose Search when you are ready; nothing retries automatically.",limited:true,cooldownUntil:Math.max(state.cooldownUntil,clock.now()+Math.max(1000,Math.min(300000,Number.isFinite(error.retryAfterMs)?error.retryAfterMs:5000)))});scheduleCooldown();return;}
      if(error.status===400){update({items:[],cursor:null,status:"error",notice:error.code==="NO_SEARCH_TERMS"?"Enter words or numbers to search for.":"Use 2–100 characters, at most 10 searchable terms and valid UTC dates in order."});return;}
      if(error.status===409) {update({items:[],cursor:null,window:null,selectedId:null,status:"stale",notice:"Search access changed. Submit your search again to check current messages."});return;}
      if(error.code==="MESSAGE_UNAVAILABLE") {update({items:[],cursor:null,window:null,selectedId:null,status:"stale",notice:"This message is no longer available. Submit your search again for current results."});return;}
    }
    update({items:[],cursor:null,window:null,selectedId:null,status:"error",notice:"Search is temporarily unavailable. Your criteria have been kept; try again."});
  };
  const contextFailure=(error:unknown)=>{
    // Never drain a queued reset into an automatic retry of a failed read.
    savedPending=refreshPending=searchPending=false;
    const status=error instanceof RoomChatRequestError?error.status:503;
    const access=status===429?"limited":status>=500||status===408?"temporary":"withdrawn";
    update({contextAccess:access,detachedEdit:null,contextBusy:false,contextRefreshed:false,
      window:null,selectedId:null});
    failure(error);
  };
  const request=async <T>(kind:Operation["kind"],begin:Partial<SearchState>,operation:(signal:AbortSignal)=>Promise<T>,accept:(value:T)=>void,onFailure=failure)=>{
    if(kind==="refresh"||kind==="repeat"){
      if(active)return false;
      epoch++;
    }else cancel();
    if(!ready || stopped)return false;const owner:Operation={kind,epoch,abort:new AbortController()};active=owner;update(begin);
    const current=()=>active===owner&&owner.epoch===epoch&&ready&&!owner.abort.signal.aborted&&!stopped;
    try{
      const value=await operation(owner.abort.signal);
      const searching=kind==="search"||kind==="repeat";
      if(current()&&!savedPending&&!(searching&&searchPending)){
        accept(value);
        return true;
      }
    }
    catch(error){if(current())onFailure(error);}
    finally{
      if(active===owner){
        active=null;
        update({contextBusy:savedPending&&!state.limited});
        if(refreshPending||searchPending||savedPending)queueMicrotask(drain);
      }
    }
    return false;
  };
  const controller={
    trackEditor(id:string|null){
      editorId=id;
      if(state.detachedEdit&&state.detachedEdit.id!==id)update({detachedEdit:null});
    },
    subscribe(listener:()=>void){listeners.add(listener);return()=>listeners.delete(listener);},getSnapshot:()=>state,getServerSnapshot:()=>initial,
    navigationEpoch:()=>intent,
    setDenied(listener:()=>void){denyAccess=listener;},
    setReady(value:boolean){ready=value;if(!value)controller.invalidate();},
    open(){if(ready){update({open:true,readPaused:true,closeFocus:"trigger"});}},
    close(selected=false){if(!selected)cancel();else searchPending=false;update({open:false,items:[],cursor:null,status:"initial",notice:"",contextBusy:false,closeFocus:selected?"selection":"trigger"});},
    edit(patch:Partial<Pick<SearchState,"query"|"fromDate"|"toDate"|"mineOnly">>){if(ready)update(patch);},
    clear(){cancel();update({...initial,contextAccess:state.contextAccess,detachedEdit:state.detachedEdit,open:state.open,cooldownUntil:state.cooldownUntil,limited:state.limited,readPaused:state.readPaused,historical:state.historical,window:state.window,selectedId:state.selectedId,navigationRevision:state.navigationRevision});},
    invalidate(){cancel(false);editorId=null;update({contextAccess:"withdrawn",detachedEdit:null,contextRefreshed:false,items:[],cursor:null,window:null,selectedId:null,contextBusy:false,status:state.submitted?"stale":"initial",notice:state.submitted?"Check current access, then submit your search again.":""});},
    deny(){position=null;editorId=null;cancel();clearTimer();ready=false;update({...initial});},
    retireMentions(){
      // Historical context has its own requests and can outlive the live window.
      if (active?.kind === "context" || active?.kind === "refresh" || state.window?.items.some(m=>m.mentions?.length)) {
        controller.invalidate();
      }
    },
    contentChanged(reset = false) {
      if(!ready||stopped)return;
      if (reset) {
        withdrawalEpoch++;
        // Search snippets may contain filenames. Retire their pending response
        // even if the dialog closes or navigation changes during the reset.
        if (active?.kind === "search" || active?.kind === "repeat") cancel(false);
        update({
          items: [], cursor: null,
          window: state.window && concealFiles(state.window),
          detachedEdit: state.detachedEdit && withoutAttachments(state.detachedEdit),
        });
      }
      if(state.submitted){
        searchPending=state.open&&active?.kind!=="context"&&!cooling();
        update({items:[],cursor:null,...(state.limited?{}:{status:"stale" as const,notice:"Message content changed. Check the latest results."})});
      }
      if(state.window||active?.kind==="context")refreshPending=true;
      drain();
    },
    recoverSaved(target:string,reset=false){
      if(!ready||stopped||!state.historical)return;
      if(!position?.saved||position.id!==target)return;
      if(reset&&retryable())return;
      if(!reset&&(active||state.window))return;
      if(state.open&&state.submitted)update({items:[],cursor:null,status:"stale",notice:"Check current access, then submit your search again."});
      // A bookmark reset withdraws the old snapshot synchronously. The
      // outstanding response cannot publish. Only its successor may do so.
      const limited=cooling();
      savedPending=!limited;
      refreshPending=false;
      update({window:null,selectedId:null,readPaused:true,contextBusy:!limited,detachedEdit:null,
        contextAccess:limited?"limited":"checking",contextRefreshed:false});
      drain();
    },
    moderated(messageId:string){cancel(false);
      if(messageId===editorId||messageId===position?.id)update({contextAccess:"withdrawn",detachedEdit:null});
      const affected=state.window?.items.some(i=>i.id===messageId),quotes=state.window?.items.some(i=>i.replyTo?.status==="available"&&i.replyTo.id===messageId);
      const window=affected&&!quotes?null:quotes&&state.window?{...state.window,items:state.window.items.filter(i=>i.id!==messageId).map(i=>i.replyTo?.status==="available"&&i.replyTo.id===messageId?{...i,replyTo:{status:"unavailable" as const}}:i)}:state.window;
      const safeWindow=window?.items.some(m=>m.mentions)?{...window,items:window.items.map(m=>m.mentions?{...m,mentions:undefined}:m)}:window;
      update({items:state.items.filter(i=>i.id!==messageId),cursor:null,window:safeWindow,selectedId:affected?null:state.selectedId,contextBusy:false,status:"stale",notice:"Message visibility changed. Submit again for current results."});},
    async refreshWindow(){
      if(!ready||stopped||!state.window||!transport.revalidate||cooling()){refreshPending=false;return;}
      if(active){refreshPending=true;return;}refreshPending=false;const window=state.window;
      const ids=window.items.map(m=>m.id);
      if(editorId&&state.detachedEdit?.id===editorId&&!ids.includes(editorId))ids.push(editorId);
      await request("refresh",{},signal=>transport.revalidate!(ids,window.targetId,signal),result=>{
        if(state.window!==window)return;
        if(!result.updatedMessages){update({contextAccess:"withdrawn",detachedEdit:null,window:null,selectedId:null,notice:"This historical context is no longer available. Check current access."});return;}
        const allowed=new Set(result.allowedIds),fresh=new Map(result.updatedMessages.filter(m=>!m.removed&&allowed.has(m.id)).map(m=>[m.id,m]));
        update({contextAccess:"verified",detachedEdit:editorId&&state.detachedEdit?fresh.get(editorId)??null:null,
          window:{...window,items:window.items.flatMap(m=>fresh.has(m.id)?[fresh.get(m.id)!]:[])},...(result.replyTarget?.status!=="available"?{selectedId:null}:{})});
      },contextFailure);
    },
    async submit(more=false,repeat=false){
      if(!ready || stopped || cooling())return;
      let criteria:RoomSearchCriteria;
      try{criteria=(more||repeat)&&state.submitted?state.submitted:validateRoomSearch({query:state.query,...(state.fromDate?{fromDate:state.fromDate}:{}),...(state.toDate?{toDate:state.toDate}:{}),mineOnly:state.mineOnly});}
      catch(error){cancel();update({status:"error",notice:error instanceof Error?error.message:"Check your search criteria."});return;}
      if(more&&(!state.cursor || state.items.length>=100))return;
      const cursor=more?state.cursor:null, previous=more?state.items:[];
      await request(repeat?"repeat":"search",{status:"searching",notice:more?"Loading more results…":"Searching…",submitted:criteria,...(more?{}:{items:[],cursor:null})},signal=>transport.search({...criteria,...(cursor?{cursor}:{})},signal),page=>{
        const items=[...new Map([...previous,...page.items].map(i=>[i.id,i])).values()].slice(0,100);
        update({items,cursor:items.length>=100?null:page.cursor,status:items.length?"results":"empty",notice:items.length?`${items.length} search results${items.length>=100?". Refine your search to find more.":"."}`:"No matching messages."});
      });
    },
    prepareSaved(target?:string){position=target?{id:target,saved:true,quoted:false,expired:false}:null;cancel();update({readPaused:true,historical:true,window:null,selectedId:null});},
    retryContext():Promise<boolean>{
      if(!position||active||!ready||stopped||cooling())return Promise.resolve(false);
      return controller.view(position.id,position.cursor,position.quoted,position.saved,true);
    },
    async view(messageId:string,cursor?:string,quoted=false,saved=false,recovery=false):Promise<boolean>{
      if(!ready || stopped || cooling())return false;
      if(!recovery)editorId=null;
      const owner:Position={id:messageId,cursor,quoted,saved,expired:recovery&&!!position?.expired};
      position=owner;
      const started = withdrawalEpoch;
      const read=async(signal:AbortSignal)=>{
        let window:RoomSearchWindow;
        try{
          window=await transport.context(messageId,cursor,signal,saved);
        }catch(error){
          if(signal.aborted||position!==owner||!cursor||!(error instanceof RoomChatRequestError)
            ||error.status!==409||error.code!==expiredContextCode)throw error;
          // Retire before awaiting anything else. Even a failed or superseded
          // replacement cannot put this cursor back into the retry position.
          delete owner.cursor;
          owner.expired=true;
          savedPending=refreshPending=false;
          update({window:null,selectedId:null,detachedEdit:null,historical:true,readPaused:true});
          signal.throwIfAborted();
          window=await transport.context(messageId,undefined,signal,saved);
        }
        signal.throwIfAborted();
        let detachedEdit:RoomChatMessage|null=null;
        const id=editorId;
        if(!savedPending&&id&&id!==messageId&&!window.items.some(m=>m.id===id)){
          // A cursor-free window may not contain the draft's message. The
          // saved target cannot confer authority for that separate message.
          if(!transport.revalidate)throw new RoomChatRequestError(503);
          const check=await transport.revalidate([id],id,signal);
          // An allowed ID without its projection is an incomplete read.
          if(!check.updatedMessages||check.allowedIds.includes(id)&&!check.updatedMessages.some(m=>m.id===id))
            throw new RoomChatRequestError(503);
          if(editorId===id&&check.room.canSend&&check.allowedIds.includes(id))
            detachedEdit=check.updatedMessages.find(m=>m.id===id&&!m.removed)??null;
        }
        return {window,detachedEdit};
      };
      return request("context",{contextBusy:true,contextAccess:"checking",contextRefreshed:false,readPaused:true,
        unavailableId:null,notice:"Checking message access…"},read,({window,detachedEdit})=>{
        // Preserve navigation intent, but require fresh authority for files.
        if (started !== withdrawalEpoch) {
          window = concealFiles(window);
          if (detachedEdit) detachedEdit = withoutAttachments(detachedEdit);
          refreshPending = true;
        }
        const refreshed=owner.expired;
        owner.expired=false;
        update({window,historical:true,selectedId:messageId,contextAccess:"verified",contextRefreshed:refreshed,
          detachedEdit:editorId===detachedEdit?.id?detachedEdit:null,
          navigationRevision:state.navigationRevision+(!recovery||refreshed||!state.navigationRevision?1:0),
          notice:refreshed?"Your message context has been refreshed because the previous view expired.":
            "Historical message selected. Return to latest messages to resume live reading."});
      },error=>{
        if(quoted&&error instanceof RoomChatRequestError&&error.code==="MESSAGE_UNAVAILABLE"){
          update({contextAccess:"withdrawn",detachedEdit:null,unavailableId:messageId,status:"stale",notice:"Original message unavailable.",window:state.window?{...state.window,items:state.window.items.filter(m=>m.id!==messageId).map(m=>m.replyTo?.status==="available"&&m.replyTo.id===messageId?{...m,replyTo:{status:"unavailable" as const}}:m)}:null,...(state.selectedId===messageId?{selectedId:null}:{})});
        }else contextFailure(error);
      });
    },
    resumeReading(){if(!state.open&&!state.historical)update({readPaused:false});},
    cancelNavigation(){position=null;editorId=null;cancel();return intent;},
    latest(owner?:number){if(stopped||owner!==undefined&&owner!==intent)return false;position=null;editorId=null;cancel();update({open:false,items:[],cursor:null,status:"initial",notice:"",contextAccess:"idle",detachedEdit:null,contextRefreshed:false,historical:false,readPaused:false,window:null,selectedId:null,contextBusy:false});return true;},
    dispose(){position=null;editorId=null;cancel();clearTimer();stopped=true;ready=false;state=initial;listeners.clear();},
  };
  return controller;
}
export type RoomSearchController=ReturnType<typeof createRoomSearchController>;
