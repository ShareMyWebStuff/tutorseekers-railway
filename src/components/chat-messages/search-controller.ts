import type { RoomSearchCriteria, RoomSearchPage, RoomSearchResult, RoomSearchWindow } from "../../lib/chat-rooms/search-types";
import { validateRoomSearch } from "../../lib/chat-rooms/search-validation";
import { RoomChatRequestError } from "./controller";
export type SearchTransport = {
  search(criteria:RoomSearchCriteria & {cursor?:string},signal:AbortSignal):Promise<RoomSearchPage>;
  context(messageId:string,cursor:string|undefined,signal:AbortSignal):Promise<RoomSearchWindow>;
};
export type SearchState = Readonly<{
  open:boolean; query:string; fromDate:string; toDate:string; mineOnly:boolean;
  items:readonly RoomSearchResult[]; cursor:string|null; submitted:RoomSearchCriteria|null;
  status:"initial"|"searching"|"results"|"empty"|"error"|"stale"|"limited"; notice:string;
  cooldownUntil:number; window:RoomSearchWindow|null; historical:boolean; readPaused:boolean; contextBusy:boolean; selectedId:string|null; closeFocus:"trigger"|"selection";
}>;
const initial:SearchState={open:false,query:"",fromDate:"",toDate:"",mineOnly:false,items:[],cursor:null,submitted:null,status:"initial",notice:"",cooldownUntil:0,window:null,historical:false,readPaused:false,contextBusy:false,selectedId:null,closeFocus:"trigger"};
export function createRoomSearchController(transport:SearchTransport,denied:()=>void=()=>undefined,now=()=>Date.now()) {
  let state:SearchState=initial, ready=false, epoch=0, active:AbortController|null=null, stopped=false;
  let denyAccess=denied;
  const listeners=new Set<()=>void>();
  const update=(patch:Partial<SearchState>)=>{state={...state,...patch};for(const listener of listeners)listener();};
  const cancel=()=>{epoch++;active?.abort();active=null;};
  const failure=(error:unknown)=>{
    if(error instanceof RoomChatRequestError) {
      if(error.status===401 || error.status===403 || error.status===404 && error.code!=="MESSAGE_UNAVAILABLE") { cancel();ready=false;update({...initial});denyAccess();return; }
      if(error.status===429) {update({status:"limited",notice:"Please wait before searching again. Choose Search when you are ready; nothing retries automatically.",cooldownUntil:now()+Math.max(1000,error.retryAfterMs)});return;}
      if(error.status===400){update({items:[],cursor:null,window:null,status:"error",notice:error.code==="NO_SEARCH_TERMS"?"Enter words or numbers to search for.":"Use 2–100 characters, at most 10 searchable terms and valid UTC dates in order."});return;}
      if(error.status===409) {update({items:[],cursor:null,window:null,status:"stale",notice:"Search access changed. Submit your search again to check current messages."});return;}
      if(error.code==="MESSAGE_UNAVAILABLE") {update({items:[],cursor:null,window:null,status:"stale",notice:"This message is no longer available. Submit your search again for current results."});return;}
    }
    update({items:[],cursor:null,window:null,status:"error",notice:"Search is temporarily unavailable. Your criteria have been kept; try again."});
  };
  const request=async <T>(operation:(signal:AbortSignal)=>Promise<T>,accept:(value:T)=>void)=>{
    cancel();if(!ready || stopped)return;const owner=epoch,abort=new AbortController();active=abort;
    try{const value=await operation(abort.signal);if(owner===epoch&&ready&&!abort.signal.aborted&&!stopped)accept(value);}
    catch(error){if(owner===epoch&&ready&&!abort.signal.aborted&&!stopped)failure(error);}
    finally{if(owner===epoch){active=null;update({contextBusy:false});}}
  };
  const controller={
    subscribe(listener:()=>void){listeners.add(listener);return()=>listeners.delete(listener);},getSnapshot:()=>state,getServerSnapshot:()=>initial,
    setDenied(listener:()=>void){denyAccess=listener;},
    setReady(value:boolean){ready=value;if(!value)controller.invalidate();},
    open(){if(ready){update({open:true,readPaused:true,closeFocus:"trigger"});}},
    close(selected=false){cancel();update({open:false,items:[],cursor:null,status:"initial",contextBusy:false,closeFocus:selected?"selection":"trigger"});},
    edit(patch:Partial<Pick<SearchState,"query"|"fromDate"|"toDate"|"mineOnly">>){if(ready)update(patch);},
    clear(){cancel();update({...initial,open:state.open,readPaused:state.readPaused,historical:state.historical,window:state.window,selectedId:state.selectedId});},
    invalidate(){cancel();update({items:[],cursor:null,window:null,contextBusy:false,status:state.submitted?"stale":"initial",notice:state.submitted?"Check current access, then submit your search again.":""});},
    deny(){cancel();ready=false;update({...initial});},
    moderated(messageId:string){cancel();update({items:state.items.filter(i=>i.id!==messageId),cursor:null,window:state.window?.items.some(i=>i.id===messageId)?null:state.window,contextBusy:false,status:"stale",notice:"Message visibility changed. Submit again for current results."});},
    async submit(more=false){
      if(!ready || now()<state.cooldownUntil)return;
      let criteria:RoomSearchCriteria;
      try{criteria=more&&state.submitted?state.submitted:validateRoomSearch({query:state.query,...(state.fromDate?{fromDate:state.fromDate}:{}),...(state.toDate?{toDate:state.toDate}:{}),mineOnly:state.mineOnly});}
      catch(error){cancel();update({status:"error",notice:error instanceof Error?error.message:"Check your search criteria."});return;}
      if(more&&(!state.cursor || state.items.length>=100))return;
      const cursor=more?state.cursor:null, previous=more?state.items:[];
      update({status:"searching",notice:more?"Loading more results…":"Searching…",submitted:criteria,...(more?{}:{items:[],cursor:null})});
      await request(signal=>transport.search({...criteria,...(cursor?{cursor}:{})},signal),page=>{
        const items=[...new Map([...previous,...page.items].map(i=>[i.id,i])).values()].slice(0,100);
        update({items,cursor:items.length>=100?null:page.cursor,status:items.length?"results":"empty",notice:items.length?`${items.length} search results${items.length>=100?". Refine your search to find more.":"."}`:"No matching messages."});
      });
    },
    async view(messageId:string,cursor?:string){
      if(!ready || now()<state.cooldownUntil)return;
      update({contextBusy:true,selectedId:messageId,historical:true,readPaused:true,notice:"Checking message access…",window:null});
      await request(signal=>transport.context(messageId,cursor,signal),window=>update({window,notice:"Historical message selected. Return to latest messages to resume live reading."}));
    },
    resumeReading(){if(!state.open&&!state.historical)update({readPaused:false});},
    latest(){cancel();update({historical:false,readPaused:false,window:null,selectedId:null,contextBusy:false});},
    dispose(){cancel();stopped=true;ready=false;state=initial;listeners.clear();},
  };
  return controller;
}
export type RoomSearchController=ReturnType<typeof createRoomSearchController>;
