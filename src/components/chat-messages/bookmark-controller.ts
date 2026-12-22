import {savedExpiry} from "./saved-expiry";
import {savedCursorExpired,savedPageSize,type BookmarkCommand,type BookmarkState,type SavedCriteria,type SavedPage} from "../../../shared/chat-bookmarks";
import {messageWindow} from "./message-window";
import {pinRequests} from "./pin-controller";

const token=(value:unknown):value is string=>typeof value==="string" && /^v1\.[A-Za-z0-9_-]{40,3000}$/.test(value);
const uuid=(value:unknown):value is string=>typeof value==="string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);
function parseBatch(data:unknown,ids:readonly string[]){
  if(!object(data)||data.ok!==true||!Array.isArray(data.items)||data.items.length>ids.length)return;
  const requested=new Set(ids);
  for(const item of data.items){
    if(!object(item)||Object.keys(item).length!==3||typeof item.id!=="string"||!requested.delete(item.id)||
      typeof item.saved!=="boolean"||!token(item.revision))return;
  }
  return {items:data.items as BookmarkState[]};
}
function timestamp(value:unknown):value is string {
  return typeof value==="string" && value.length===24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString()===value;
}
function parsePage(data:unknown):SavedPage|undefined{
  if(!object(data)||data.ok!==true||!Array.isArray(data.items)||data.items.length>savedPageSize||
    !timestamp(data.serverNow)||!(data.expiresAt===null||timestamp(data.expiresAt))||
    !Array.isArray(data.rooms)||data.rooms.length>1000||!token(data.cleanup)||!(data.cursor===null||token(data.cursor)))return;
  const rooms=new Set<string>(),ids=new Set<string>();
  for(const room of data.rooms){
    if(!object(room)||!uuid(room.id)||rooms.has(room.id)||typeof room.name!=="string"||Object.keys(room).length!==2)return;
    rooms.add(room.id);
  }
  for(const row of data.items){
    if(!object(row)||Object.keys(row).length!==9||!uuid(row.id)||ids.has(row.id)||!uuid(row.roomId)||!rooms.has(row.roomId)||
      typeof row.roomName!=="string"||typeof row.displayName!=="string"||typeof row.preview!=="string"||row.preview.length>720||
      typeof row.reply!=="boolean"||!token(row.revision)||typeof row.createdAt!=="string"||!Number.isFinite(Date.parse(row.createdAt))||
      typeof row.savedAt!=="string"||!Number.isFinite(Date.parse(row.savedAt)))return;
    ids.add(row.id);
  }
  return {items:data.items,rooms:data.rooms,cursor:data.cursor,cleanup:data.cleanup,serverNow:data.serverNow,expiresAt:data.expiresAt};
}
function post(request:typeof fetch,path:string,context:string,body:unknown,signal:AbortSignal){
  return request("/api/chat-rooms/"+path,{method:"POST",cache:"no-store",credentials:"same-origin",redirect:"error",signal,
    headers:{"Content-Type":"application/json","X-Chat-Context":context},body:JSON.stringify(body)});
}
export function createBookmarkController(roomId:string,context:string,scope:string,request:typeof fetch=fetch){
  const view=messageWindow<BookmarkState,BookmarkCommand>(200,parseBatch);
  const requests=pinRequests<{items:readonly BookmarkState[]},BookmarkCommand>({
    empty:{items:[]},scope:"chat-bookmarks:"+scope,bookmarks:true,...view.options,
    send:(signal,command,requested)=>post(request,roomId+"/bookmarks"+(command?"/change":""),context,command??{ids:requested!.ids},signal),
    accepts:(list,c)=>list.items.some(item=>item.id===c.messageId&&item.revision===c.revision&&item.saved!==c.saved),
    success(command,changed){
      if(changed)return command.saved?"Message saved.":"Removed from saved.";
      return list=>{
        const item=list.items.find(row=>row.id===command.messageId);
        if(!item||item.saved!==command.saved)return "Your saved messages have been refreshed.";
        return item.saved?"This message is already saved.":"This message is no longer saved.";
      };
    },
  });
  return {...requests,setWindow:view.bind(requests.windowChanged)};
}
type Collection=SavedPage & {pageNumber:number;filtered:boolean};
type Removal={messageId?:string;revision:string};
export function createSavedController(scope:string,request:typeof fetch=fetch,now=()=>performance.now()){
  let filters:Omit<SavedCriteria,"cursor">={query:""};
  // The active cursor is always the last entry. React owns only the
  // editable inputs, so a reset cannot leave a previous cursor behind.
  const pages:(string|undefined)[]=[undefined];
  const expiry=savedExpiry(now,()=>requests.retire());
  const requests=pinRequests<Collection,Removal>({
    empty:{items:[],rooms:[],cursor:null,cleanup:"",serverNow:"",expiresAt:null,pageNumber:1,filtered:false},
    scope:"chat-bookmarks:"+scope,bookmarks:true,
    send(signal,command){
      if(command)return post(request,"bookmarks/remove",scope,command,signal);
      expiry.begin();
      return post(request,"bookmarks/search",scope,{...filters,cursor:pages.at(-1)},signal);
    },
    savedPage:{
      now,cancel:expiry.cancel,
      observe:expiry.observe,
      recoverCursor(status,data){
        if(status!==409||!pages.at(-1)||!object(data)||data.ok!==false||
          !object(data.error)||data.error.code!==savedCursorExpired)return false;
        pages.length=1;
        return true;
      },
    },
    parse(data){
      const page=parsePage(data);
      return page&&{...page,pageNumber:pages.length,filtered:!!filters.query||!!filters.roomId};
    },
    accepts:(list,c)=>!!c.revision&&(c.messageId?list.items.some(item=>item.id===c.messageId&&item.revision===c.revision):list.cleanup===c.revision),
    success(command,changed){
      // Do not indicate whether a bulk cleanup found any hidden references.
      if(!command.messageId)return ()=>"Unavailable bookmark cleanup complete.";
      if(changed)return "Removed from saved.";
      return list=>list.items.some(item=>item.id===command.messageId)
        ?"This message is still saved.":"Your saved messages have been refreshed.";
    },
  });
  return {
    ...requests,
    checkExpiry:expiry.check,
    search({query,roomId}:Omit<SavedCriteria,"cursor">){
      filters={query,roomId};pages.length=1;
      expiry.reset();requests.retire();
    },
    next(){
      const {cursor,busy}=requests.getSnapshot();
      if(busy||!cursor||pages.length>=40)return;
      pages.push(cursor);requests.retire();
    },
    previous(){
      const {cleanup,busy}=requests.getSnapshot();
      if(busy||!cleanup||pages.length<=1)return;
      pages.pop();requests.retire();
    },
    retry(){expiry.reset();requests.retry();},
  };
}
