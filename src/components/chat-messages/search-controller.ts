import type { RoomSearchCriteria, RoomSearchPage, RoomSearchResult, RoomSearchWindow } from "../../lib/chat-rooms/search-types";
import { validateRoomSearch } from "../../lib/chat-rooms/search-validation";
import { RoomChatRequestError, type RoomChatClock } from "./controller";
import type {RoomMessageVisibility} from "../../lib/chat-rooms/message-types";
export type SearchTransport = {
  search(criteria:RoomSearchCriteria & {cursor?:string},signal:AbortSignal):Promise<RoomSearchPage>;
  context(messageId:string,cursor:string|undefined,signal:AbortSignal,saved?:boolean):Promise<RoomSearchWindow>;
  revalidate?(ids:readonly string[],targetId:string,signal:AbortSignal):Promise<RoomMessageVisibility>;
};
export type SearchState = Readonly<{
  open:boolean; query:string; fromDate:string; toDate:string; mineOnly:boolean;
  items:readonly RoomSearchResult[]; cursor:string|null; submitted:RoomSearchCriteria|null;
  status:"initial"|"searching"|"results"|"empty"|"error"|"stale"|"limited"; notice:string;
  cooldownUntil:number; limited:boolean; window:RoomSearchWindow|null; historical:boolean; readPaused:boolean; contextBusy:boolean; selectedId:string|null; navigationRevision:number; unavailableId:string|null; closeFocus:"trigger"|"selection";
}>;
const initial:SearchState={open:false,query:"",fromDate:"",toDate:"",mineOnly:false,items:[],cursor:null,submitted:null,status:"initial",notice:"",cooldownUntil:0,limited:false,window:null,historical:false,readPaused:false,contextBusy:false,selectedId:null,navigationRevision:0,unavailableId:null,closeFocus:"trigger"};
const defaultClock:RoomChatClock={now:()=>Date.now(),setTimeout:(callback,delay)=>globalThis.setTimeout(callback,delay),clearTimeout:timer=>globalThis.clearTimeout(timer)};
export function createRoomSearchController(transport:SearchTransport,denied:()=>void=()=>undefined,time:RoomChatClock|(()=>number)=defaultClock) {
  const clock=typeof time==="function"?{...defaultClock,now:time}:time;
  type Operation={kind:"search"|"context"|"refresh"|"repeat";epoch:number;abort:AbortController};
  let state:SearchState=initial, ready=false, epoch=0, intent=0, active:Operation|null=null, stopped=false;
  let timer:ReturnType<typeof setTimeout>|null=null,timerEpoch=0;
  let refreshPending=false, searchPending=false, savedPending=false;
  let savedPosition:{id:string;cursor?:string}|null=null;
  // Background work borrows the request slot. It never owns a user's
  // navigation intent. Each kind of outstanding work takes just one bit.
  const drain=()=>{
    if(active||!ready||stopped||cooling())return;
    if(savedPending&&savedPosition){
      void controller.view(savedPosition.id,savedPosition.cursor,false,true,true);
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
  const expireCooldown=()=>{clearTimer();update({limited:false,cooldownUntil:0,...(state.status==="limited"?{status:settledStatus(),notice:"You can search again. Nothing has been submitted automatically."}:{})});};
  const scheduleCooldown=()=>{
    clearTimer();if(stopped||!state.limited)return;const owner=timerEpoch,deadline=state.cooldownUntil;
    timer=clock.setTimeout(()=>{if(stopped||owner!==timerEpoch)return;timer=null;if(clock.now()<deadline)scheduleCooldown();else expireCooldown();},Math.max(0,deadline-clock.now()));
  };
  const cooling=()=>{if(state.limited&&clock.now()>=state.cooldownUntil)expireCooldown();return state.limited;};
  // Retirement, rather than an obsolete finally block, releases operation state.
  // Accepted conversation windows are never owned by a pending replacement.
  const cancel=(newIntent=true)=>{const old=active;epoch++;if(newIntent)intent++;
    refreshPending=searchPending=savedPending=false;active=null;old?.abort.abort();if(old)update({contextBusy:false,...(state.status==="searching"?{status:settledStatus()}:{}),notice:""});};
  const failure=(error:unknown)=>{
    if(error instanceof RoomChatRequestError) {
      if(error.status===401 || error.status===403 || error.status===404 && error.code!=="MESSAGE_UNAVAILABLE") { cancel();clearTimer();ready=false;update({...initial});denyAccess();return; }
      if(error.status===429) {update({status:"limited",notice:"Please wait before searching again. Choose Search when you are ready; nothing retries automatically.",limited:true,cooldownUntil:Math.max(state.cooldownUntil,clock.now()+Math.max(1000,Math.min(300000,Number.isFinite(error.retryAfterMs)?error.retryAfterMs:5000)))});scheduleCooldown();return;}
      if(error.status===400){update({items:[],cursor:null,status:"error",notice:error.code==="NO_SEARCH_TERMS"?"Enter words or numbers to search for.":"Use 2–100 characters, at most 10 searchable terms and valid UTC dates in order."});return;}
      if(error.status===409) {update({items:[],cursor:null,window:null,selectedId:null,status:"stale",notice:"Search access changed. Submit your search again to check current messages."});return;}
      if(error.code==="MESSAGE_UNAVAILABLE") {update({items:[],cursor:null,window:null,selectedId:null,status:"stale",notice:"This message is no longer available. Submit your search again for current results."});return;}
    }
    update({items:[],cursor:null,window:null,selectedId:null,status:"error",notice:"Search is temporarily unavailable. Your criteria have been kept; try again."});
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
    subscribe(listener:()=>void){listeners.add(listener);return()=>listeners.delete(listener);},getSnapshot:()=>state,getServerSnapshot:()=>initial,
    navigationEpoch:()=>intent,
    setDenied(listener:()=>void){denyAccess=listener;},
    setReady(value:boolean){ready=value;if(!value)controller.invalidate();},
    open(){if(ready){update({open:true,readPaused:true,closeFocus:"trigger"});}},
    close(selected=false){if(!selected)cancel();else searchPending=false;update({open:false,items:[],cursor:null,status:"initial",notice:"",contextBusy:false,closeFocus:selected?"selection":"trigger"});},
    edit(patch:Partial<Pick<SearchState,"query"|"fromDate"|"toDate"|"mineOnly">>){if(ready)update(patch);},
    clear(){cancel();update({...initial,open:state.open,cooldownUntil:state.cooldownUntil,limited:state.limited,readPaused:state.readPaused,historical:state.historical,window:state.window,selectedId:state.selectedId,navigationRevision:state.navigationRevision});},
    invalidate(){cancel(false);update({items:[],cursor:null,window:null,selectedId:null,contextBusy:false,status:state.submitted?"stale":"initial",notice:state.submitted?"Check current access, then submit your search again.":""});},
    deny(){savedPosition=null;cancel();clearTimer();ready=false;update({...initial});},
    retireMentions(){
      // Historical context has its own requests and can outlive the live window.
      if (active?.kind === "context" || active?.kind === "refresh" || state.window?.items.some(m=>m.mentions?.length)) {
        controller.invalidate();
      }
    },
    contentChanged(){
      if(!ready||stopped)return;
      if(state.submitted){
        searchPending=state.open&&active?.kind!=="context"&&!cooling();
        update({items:[],cursor:null,...(state.limited?{}:{status:"stale" as const,notice:"Message content changed. Check the latest results."})});
      }
      if(state.window||active?.kind==="context")refreshPending=true;
      drain();
    },
    recoverSaved(target:string,reset=false){
      if(!ready||stopped||!state.historical)return;
      if(savedPosition?.id!==target)return;
      if(!reset&&(active||state.window))return;
      if(state.open&&state.submitted)update({items:[],cursor:null,status:"stale",notice:"Check current access, then submit your search again."});
      // A bookmark reset withdraws the old snapshot synchronously. The
      // outstanding response cannot publish. Only its successor may do so.
      savedPending=true;
      refreshPending=false;
      update({window:null,selectedId:null,readPaused:true,contextBusy:!cooling()});
      drain();
    },
    moderated(messageId:string){cancel(false);const affected=state.window?.items.some(i=>i.id===messageId),quotes=state.window?.items.some(i=>i.replyTo?.status==="available"&&i.replyTo.id===messageId);
      const window=affected&&!quotes?null:quotes&&state.window?{...state.window,items:state.window.items.filter(i=>i.id!==messageId).map(i=>i.replyTo?.status==="available"&&i.replyTo.id===messageId?{...i,replyTo:{status:"unavailable" as const}}:i)}:state.window;
      const safeWindow=window?.items.some(m=>m.mentions)?{...window,items:window.items.map(m=>m.mentions?{...m,mentions:undefined}:m)}:window;
      update({items:state.items.filter(i=>i.id!==messageId),cursor:null,window:safeWindow,selectedId:affected?null:state.selectedId,contextBusy:false,status:"stale",notice:"Message visibility changed. Submit again for current results."});},
    async refreshWindow(){
      if(!ready||stopped||!state.window||!transport.revalidate||cooling()){refreshPending=false;return;}
      if(active){refreshPending=true;return;}refreshPending=false;const window=state.window;
      await request("refresh",{},signal=>transport.revalidate!(window.items.map(m=>m.id),window.targetId,signal),result=>{
        if(state.window!==window)return;
        if(!result.updatedMessages){update({window:null,selectedId:null,notice:"This historical context is no longer available. Check current access."});return;}
        const allowed=new Set(result.allowedIds),fresh=new Map(result.updatedMessages.filter(m=>!m.removed&&allowed.has(m.id)).map(m=>[m.id,m]));
        update({window:{...window,items:window.items.flatMap(m=>fresh.has(m.id)?[fresh.get(m.id)!]:[])},...(result.replyTarget?.status!=="available"?{selectedId:null}:{})});
      });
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
    prepareSaved(target?:string){savedPosition=target?{id:target}:null;cancel();update({readPaused:true,historical:true,window:null,selectedId:null});},
    async view(messageId:string,cursor?:string,quoted=false,saved=false,recovery=false){
      if(!ready || stopped || cooling())return false;
      savedPosition=saved?{id:messageId,cursor}:null;
      const revision=state.navigationRevision+(!recovery||!state.navigationRevision?1:0);
      return request("context",{contextBusy:true,readPaused:true,unavailableId:null,notice:"Checking message access…"},signal=>transport.context(messageId,cursor,signal,saved),window=>update({window,historical:true,selectedId:messageId,navigationRevision:revision,notice:"Historical message selected. Return to latest messages to resume live reading."}),error=>{
        if(quoted&&error instanceof RoomChatRequestError&&error.code==="MESSAGE_UNAVAILABLE"){
          update({unavailableId:messageId,status:"stale",notice:"Original message unavailable.",window:state.window?{...state.window,items:state.window.items.filter(m=>m.id!==messageId).map(m=>m.replyTo?.status==="available"&&m.replyTo.id===messageId?{...m,replyTo:{status:"unavailable" as const}}:m)}:null,...(state.selectedId===messageId?{selectedId:null}:{})});
        }else failure(error);
      });
    },
    resumeReading(){if(!state.open&&!state.historical)update({readPaused:false});},
    cancelNavigation(){savedPosition=null;cancel();return intent;},
    latest(owner?:number){if(stopped||owner!==undefined&&owner!==intent)return false;savedPosition=null;cancel();update({open:false,items:[],cursor:null,status:"initial",notice:"",historical:false,readPaused:false,window:null,selectedId:null,contextBusy:false});return true;},
    dispose(){savedPosition=null;cancel();clearTimer();stopped=true;ready=false;state=initial;listeners.clear();},
  };
  return controller;
}
export type RoomSearchController=ReturnType<typeof createRoomSearchController>;
