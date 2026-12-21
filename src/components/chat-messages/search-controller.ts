import type { RoomSearchCriteria, RoomSearchPage, RoomSearchResult, RoomSearchWindow } from "../../lib/chat-rooms/search-types";
import { validateRoomSearch } from "../../lib/chat-rooms/search-validation";
import { RoomChatRequestError, type RoomChatClock } from "./controller";
export type SearchTransport = {
  search(criteria:RoomSearchCriteria & {cursor?:string},signal:AbortSignal):Promise<RoomSearchPage>;
  context(messageId:string,cursor:string|undefined,signal:AbortSignal):Promise<RoomSearchWindow>;
};
export type SearchState = Readonly<{
  open:boolean; query:string; fromDate:string; toDate:string; mineOnly:boolean;
  items:readonly RoomSearchResult[]; cursor:string|null; submitted:RoomSearchCriteria|null;
  status:"initial"|"searching"|"results"|"empty"|"error"|"stale"|"limited"; notice:string;
  cooldownUntil:number; limited:boolean; window:RoomSearchWindow|null; historical:boolean; readPaused:boolean; contextBusy:boolean; selectedId:string|null; closeFocus:"trigger"|"selection";
}>;
const initial:SearchState={open:false,query:"",fromDate:"",toDate:"",mineOnly:false,items:[],cursor:null,submitted:null,status:"initial",notice:"",cooldownUntil:0,limited:false,window:null,historical:false,readPaused:false,contextBusy:false,selectedId:null,closeFocus:"trigger"};
const defaultClock:RoomChatClock={now:()=>Date.now(),setTimeout:(callback,delay)=>globalThis.setTimeout(callback,delay),clearTimeout:timer=>globalThis.clearTimeout(timer)};
export function createRoomSearchController(transport:SearchTransport,denied:()=>void=()=>undefined,time:RoomChatClock|(()=>number)=defaultClock) {
  const clock=typeof time==="function"?{...defaultClock,now:time}:time;
  type Operation={kind:"search"|"context";epoch:number;abort:AbortController};
  let state:SearchState=initial, ready=false, epoch=0, intent=0, active:Operation|null=null, stopped=false;
  let timer:ReturnType<typeof setTimeout>|null=null,timerEpoch=0;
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
  const cancel=(newIntent=true)=>{const old=active;epoch++;if(newIntent)intent++;active=null;old?.abort.abort();if(old)update({contextBusy:false,...(state.status==="searching"?{status:settledStatus()}:{}),notice:""});};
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
  const request=async <T>(kind:Operation["kind"],begin:Partial<SearchState>,operation:(signal:AbortSignal)=>Promise<T>,accept:(value:T)=>void)=>{
    cancel();if(!ready || stopped)return false;const owner:Operation={kind,epoch,abort:new AbortController()};active=owner;update(begin);
    const current=()=>active===owner&&owner.epoch===epoch&&ready&&!owner.abort.signal.aborted&&!stopped;
    try{const value=await operation(owner.abort.signal);if(current()){accept(value);return true;}}
    catch(error){if(current())failure(error);}
    finally{if(active===owner){active=null;update({contextBusy:false});}}
    return false;
  };
  const controller={
    subscribe(listener:()=>void){listeners.add(listener);return()=>listeners.delete(listener);},getSnapshot:()=>state,getServerSnapshot:()=>initial,
    setDenied(listener:()=>void){denyAccess=listener;},
    setReady(value:boolean){ready=value;if(!value)controller.invalidate();},
    open(){if(ready){update({open:true,readPaused:true,closeFocus:"trigger"});}},
    close(selected=false){cancel();update({open:false,items:[],cursor:null,status:"initial",notice:"",contextBusy:false,closeFocus:selected?"selection":"trigger"});},
    edit(patch:Partial<Pick<SearchState,"query"|"fromDate"|"toDate"|"mineOnly">>){if(ready)update(patch);},
    clear(){cancel();update({...initial,open:state.open,cooldownUntil:state.cooldownUntil,limited:state.limited,readPaused:state.readPaused,historical:state.historical,window:state.window,selectedId:state.selectedId});},
    invalidate(){cancel(false);update({items:[],cursor:null,window:null,selectedId:null,contextBusy:false,status:state.submitted?"stale":"initial",notice:state.submitted?"Check current access, then submit your search again.":""});},
    deny(){cancel();clearTimer();ready=false;update({...initial});},
    moderated(messageId:string){cancel(false);const affected=state.window?.items.some(i=>i.id===messageId);update({items:state.items.filter(i=>i.id!==messageId),cursor:null,window:affected?null:state.window,selectedId:affected?null:state.selectedId,contextBusy:false,status:"stale",notice:"Message visibility changed. Submit again for current results."});},
    async submit(more=false){
      if(!ready || stopped || cooling())return;
      let criteria:RoomSearchCriteria;
      try{criteria=more&&state.submitted?state.submitted:validateRoomSearch({query:state.query,...(state.fromDate?{fromDate:state.fromDate}:{}),...(state.toDate?{toDate:state.toDate}:{}),mineOnly:state.mineOnly});}
      catch(error){cancel();update({status:"error",notice:error instanceof Error?error.message:"Check your search criteria."});return;}
      if(more&&(!state.cursor || state.items.length>=100))return;
      const cursor=more?state.cursor:null, previous=more?state.items:[];
      await request("search",{status:"searching",notice:more?"Loading more results…":"Searching…",submitted:criteria,...(more?{}:{items:[],cursor:null})},signal=>transport.search({...criteria,...(cursor?{cursor}:{})},signal),page=>{
        const items=[...new Map([...previous,...page.items].map(i=>[i.id,i])).values()].slice(0,100);
        update({items,cursor:items.length>=100?null:page.cursor,status:items.length?"results":"empty",notice:items.length?`${items.length} search results${items.length>=100?". Refine your search to find more.":"."}`:"No matching messages."});
      });
    },
    async view(messageId:string,cursor?:string){
      if(!ready || stopped || cooling())return false;
      return request("context",{contextBusy:true,readPaused:true,notice:"Checking message access…"},signal=>transport.context(messageId,cursor,signal),window=>update({window,historical:true,selectedId:messageId,notice:"Historical message selected. Return to latest messages to resume live reading."}));
    },
    resumeReading(){if(!state.open&&!state.historical)update({readPaused:false});},
    cancelNavigation(){cancel();return intent;},
    latest(owner?:number){if(stopped||owner!==undefined&&owner!==intent)return false;cancel();update({open:false,items:[],cursor:null,status:"initial",notice:"",historical:false,readPaused:false,window:null,selectedId:null,contextBusy:false});return true;},
    dispose(){cancel();clearTimer();stopped=true;ready=false;state=initial;listeners.clear();},
  };
  return controller;
}
export type RoomSearchController=ReturnType<typeof createRoomSearchController>;
