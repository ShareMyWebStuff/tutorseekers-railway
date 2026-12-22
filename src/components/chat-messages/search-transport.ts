import {expiredContextCode} from "../../lib/chat-rooms/search-types";
import {createEditProjection} from "./edit-projection";
import type { RoomSearchPage, RoomSearchResult, RoomSearchWindow } from "../../lib/chat-rooms/search-types";
import type { SearchTransport } from "./search-controller";
import { RoomChatRequestError } from "./controller";
import { isRoomChatMessage,createRoomChatTransport } from "./transport";
import { roomRetryAfterMs } from "./retry-after";
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const cursor=(v:unknown)=>v===null||typeof v==="string"&&/^v1\.[A-Za-z0-9_-]{40,3000}$/.test(v);
const id=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
const result=(v:unknown):v is RoomSearchResult=>object(v)&&id(v.id)&&typeof v.preview==="string"&&[...v.preview].length<=240&&typeof v.displayName==="string"&&[...v.displayName].length<=100&&typeof v.isOwnMessage==="boolean"&&typeof v.createdAt==="string"&&Number.isFinite(Date.parse(v.createdAt));
const unique=(items:readonly {id:string}[])=>new Set(items.map(i=>i.id)).size===items.length;
export function createRoomSearchTransport(roomId:string,context:string,edits=createEditProjection()):SearchTransport {
  const request=async(path:string,body:unknown,signal:AbortSignal)=>{
    const response=await fetch(`/api/chat-rooms/${roomId}/messages/${path}`,{method:"POST",credentials:"same-origin",cache:"no-store",signal:AbortSignal.any([signal,AbortSignal.timeout(12000)]),headers:{"Content-Type":"application/json","X-Chat-Context":context},body:JSON.stringify(body)});
    // Even an intermediary without a JSON body may impose a cooldown.
    if(response.status===429)throw new RoomChatRequestError(429,"RATE_LIMITED",roomRetryAfterMs(response.headers.get("Retry-After")));
    if(response.status===401||response.status===403)throw new RoomChatRequestError(response.status);
    let value:unknown;try{value=await response.json();}catch{throw new RoomChatRequestError([400,404,409].includes(response.status)?response.status:503);}
    if(!response.ok){
      const codes:Record<number,readonly string[]>={400:["INVALID_SEARCH","NO_SEARCH_TERMS","INVALID_INPUT"],401:["AUTHENTICATION_REQUIRED"],403:["FORBIDDEN"],404:["MESSAGE_UNAVAILABLE","NOT_AVAILABLE"],409:path==="search-context"?["CONFLICT",expiredContextCode]:["CONFLICT"],413:["PAYLOAD_TOO_LARGE"],429:["RATE_LIMITED"],503:["UNAVAILABLE"]};
      if(object(value)&&value.ok===false&&object(value.error)&&typeof value.error.code==="string"&&codes[response.status]?.includes(value.error.code))throw new RoomChatRequestError(response.status,value.error.code,roomRetryAfterMs(response.headers.get("Retry-After")));
      throw new RoomChatRequestError([400,404,409].includes(response.status)?response.status:503);
    }
    if(!object(value)||value.ok!==true||!object(value.result))throw new RoomChatRequestError(503);return value.result;
  };
  return {
    revalidate:(ids,targetId,signal)=>createRoomChatTransport(roomId,context,edits).authority(ids,signal,targetId),
    async search(criteria,signal){const v=await request("search",criteria,signal);if(!Array.isArray(v.items)||v.items.length>criteria.limit||!v.items.every(result)||!unique(v.items)||!cursor(v.cursor))throw new RoomChatRequestError(503);return v as RoomSearchPage;},
    async context(messageId,position,signal,saved){const observe=edits.begin();const v=await request("search-context",{messageId,...(saved?{saved:true}:{}),...(position?{cursor:position}:{})},signal);if(v.targetId!==messageId||!Array.isArray(v.items)||v.items.length>51||!v.items.every(isRoomChatMessage)||!position&&!v.items.some(m=>m.id===messageId)||v.items.some(m=>m.removed)||!unique(v.items)||!cursor(v.olderCursor)||!cursor(v.newerCursor))throw new RoomChatRequestError(503);if(signal.aborted)throw new RoomChatRequestError(503);v.items.forEach(observe);return v as RoomSearchWindow;},
  };
}
