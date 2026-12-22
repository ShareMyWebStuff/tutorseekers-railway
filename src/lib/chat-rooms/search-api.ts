import type { TrustedMessagingActor } from "../messaging/actor";
import type { createRoomSearchRepository } from "./search-repository";
import { mapError,projectMessage } from "./message-api";
import { assertManagementRequestOrigin, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";
import { validateRoomFields, validateRoomUuid } from "./validation";
import { expiredContextCode, RoomSearchContextExpiredError, RoomSearchInputError, RoomSearchTargetError } from "./search-types";
import { validateRoomSearch } from "./search-validation";

type Service = { actor:TrustedMessagingActor; repository:ReturnType<typeof createRoomSearchRepository> };
export function createRoomSearchApi(deps: { getService(headers:Headers):Promise<Service>; trustedOrigins():readonly string[]; observe?(operation:"room-search"|"room-search-context",status:number,durationMs:number):void }) {
  const json = (body:unknown,status=200,extra:Record<string,string>={}) => Response.json(body,{status,headers:{...managementResponseHeaders,...extra}});
  const execute = async (request:Request, roomId:string, window:boolean) => {
    try {
      if(request.method!=="POST") return json({ok:false,error:{code:"FORBIDDEN",message:"Use an authorised search request."}},405,{Allow:"POST"});
      assertManagementRequestOrigin(request,"POST",deps.trustedOrigins());managementSearchParameters(request,[]);
      request.signal.throwIfAborted(); const service=await deps.getService(request.headers);
      const rate=await service.repository.rateLimit(service.actor);
      if(!rate.allowed) return json({ok:false,error:{code:"RATE_LIMITED",message:"Please wait before searching again. Your search has been kept."}},429,{"Retry-After":String(Math.max(1,Math.ceil(rate.retryAfter)))});
      const context=request.headers.get("X-Chat-Context");
      if(!context || context.length>4096) return json({ok:false,error:{code:"CONFLICT",message:"Reopen this conversation before searching."}},409);
      const body=await readManagementJson(request), id=validateRoomUuid(roomId);
      if(window) {
        const value=validateRoomFields(body,["messageId","cursor","saved"]);
        if(value.saved!==undefined&&value.saved!==true)throw new RoomSearchInputError();
        if(value.cursor!==undefined && (typeof value.cursor!=="string" || value.cursor.length>4096)) throw new RoomSearchInputError();
        const result=await service.repository.context(service.actor,{roomId:id,context,messageId:validateRoomUuid(value.messageId),...(value.saved?{saved:true}:{}),...(value.cursor===undefined?{}:{cursor:value.cursor as string}),signal:request.signal});
        if(result.items.length>51)throw new Error("Invalid context projection");
        return json({ok:true,result:{targetId:result.targetId,items:result.items.map(projectMessage),olderCursor:result.olderCursor,newerCursor:result.newerCursor}});
      }
      const criteria=validateRoomSearch(body),result=await service.repository.search(service.actor,{roomId:id,context,criteria,signal:request.signal});
      if(result.items.length>criteria.limit)throw new Error("Invalid search projection");
      return json({ok:true,result:{items:result.items.map(({id,preview,displayName,createdAt,isOwnMessage})=>({id,preview,displayName,createdAt,isOwnMessage})),cursor:result.cursor}});
    } catch(error) {
      if(error instanceof RoomSearchInputError) return json({ok:false,error:{code:error.searchCode,message:error.message}},400);
      if(window&&error instanceof RoomSearchContextExpiredError)return json({ok:false,error:{code:expiredContextCode,message:error.message}},409);
      if(error instanceof RoomSearchTargetError) return json({ok:false,error:{code:"MESSAGE_UNAVAILABLE",message:error.message}},404);
      const safe=mapError(error,false); return json({ok:false,error:{code:safe.code,message:safe.message}},safe.status);
    }
  };
  const observed=async(r:Request,id:string,window:boolean)=>{
    const began=performance.now(),response=await execute(r,id,window);
    try{deps.observe?.(window?"room-search-context":"room-search",response.status,performance.now()-began);}catch{/* Observability cannot change an authorised response. */}
    return response;
  };
  return Object.freeze({ search:(r:Request,id:string)=>observed(r,id,false),context:(r:Request,id:string)=>observed(r,id,true) });
}
