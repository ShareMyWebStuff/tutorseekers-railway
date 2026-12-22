import {savedPageSize,type BookmarkCommand,type BookmarkState,type SavedCriteria,type SavedPage} from "../../../shared/chat-bookmarks";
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
function parsePage(data:unknown):SavedPage|undefined{
  if(!object(data)||data.ok!==true||!Array.isArray(data.items)||data.items.length>savedPageSize||
    !(data.expiresAt===null||typeof data.expiresAt==="string"&&Number.isFinite(Date.parse(data.expiresAt)))||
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
  return {items:data.items,rooms:data.rooms,cursor:data.cursor,cleanup:data.cleanup,expiresAt:data.expiresAt};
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
    success:c=>c.saved?"Message saved.":"Removed from saved.",
  });
  return {...requests,setWindow:view.bind(requests.windowChanged)};
}
export function createSavedController(scope:string,request:typeof fetch=fetch){
  let criteria:SavedCriteria={query:""};
  const requests=pinRequests<SavedPage,{messageId?:string;revision:string}>({
    empty:{items:[],rooms:[],cursor:null,cleanup:"",expiresAt:null},scope:"chat-bookmarks:"+scope,bookmarks:true,
    send:(signal,command)=>post(request,command?"bookmarks/remove":"bookmarks/search",scope,command??criteria,signal),
    parse:parsePage,
    accepts:(list,c)=>!!c.revision&&(c.messageId?list.items.some(item=>item.id===c.messageId&&item.revision===c.revision):list.cleanup===c.revision),
    success:c=>c.messageId?"Removed from saved.":"Unavailable bookmarks cleared.",
  });
  return {...requests,search(next:SavedCriteria){criteria={...next};requests.retire();}};
}
