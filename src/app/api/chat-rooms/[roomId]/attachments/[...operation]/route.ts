import {getAuthDatabasePool} from "@/lib/auth";
import {getChatRoomService} from "@/lib/chat-rooms/service";
import {ChatRoomError} from "@/lib/chat-rooms/types";
import {assertManagementRequestOrigin,managementResponseHeaders,readManagementJson,ManagementRequestError} from "@/lib/chat-rooms/management-http";
import {attachmentRepository,FileLimit} from "@/lib/chat-rooms/attachments/repository";
import {deliver,upload,transfer} from "@/lib/chat-rooms/attachments/http";
import {InvalidFile,s3Storage} from "@/lib/chat-rooms/attachments/storage";
import {delivery,uploading} from "@/lib/chat-rooms/attachments/config";
import {validateRoomFields,validateRoomUuid} from "@/lib/chat-rooms/validation";
import {createRoomModerationRepository} from "@/lib/chat-rooms/moderation-repository";

type Scope={params:Promise<{roomId:string;operation:string[]}>};
const json=(result:unknown,status=200,headers:Record<string,string>={})=>
  Response.json(result,{status,headers:{...managementResponseHeaders,...headers}});
const missing=()=>json({ok:false},404);
async function handle(request:Request,{params}:Scope){
  try{
    const {roomId,operation}=await params;
    const [key,action]=operation;
    const context=request.headers.get("X-Chat-Context")??"";
    const origin=new URL(process.env.BETTER_AUTH_URL!).origin;
    const method=request.method;
    if(new URL(request.url).search||operation.length>2||context.length>4096||!delivery())return missing();
    if(method==="PUT"){
      if(request.headers.get("origin")!==origin||request.headers.get("sec-fetch-site")==="cross-site"
        ||request.headers.get("content-type")!=="application/octet-stream"||request.headers.has("content-encoding"))return missing();
    }else assertManagementRequestOrigin(request,method==="GET"?"GET":"POST",[origin]);
    const {actor}=await getChatRoomService(request.headers);
    const pool=getAuthDatabasePool();
    const service=attachmentRepository(pool,actor,roomId,context);
    if(method==="POST"&&action==="evidence"){
      const body=validateRoomFields(await readManagementJson(request),["caseId","revision","reason"]);
      const repo=createRoomModerationRepository(pool,{secret:process.env.BETTER_AUTH_SECRET??""});
      if(typeof body.revision!=="string"||typeof body.reason!=="string")return missing();
      const rate=await repo.rateLimit(actor,true);
      if(!rate.allowed)throw new FileLimit(Math.max(1,Math.ceil(rate.retryAfter)));
      const evidence={caseId:validateRoomUuid(body.caseId),revision:body.revision,reason:body.reason,
        roomId:validateRoomUuid(roomId),id:validateRoomUuid(key)};
      return await transfer(async()=>deliver(request,s3Storage(),"download",charge=>repo.attachmentEvidence(actor,evidence,charge)));
    }
    if(!context)return missing();
    if(method==="GET"&&action==="staged"){
      return await transfer(async()=>deliver(request,s3Storage(),"thumb",charge=>service.stagedPreview(key,charge)));
    }
    if(method==="GET"&&(action==="download"||action==="thumb"||action==="preview")){
      return await transfer(async()=>deliver(request,s3Storage(),action,charge=>service.resolve(key,action!=="download",charge)));
    }
    if(method==="POST"&&action==="cancel"){await service.cancel(key);return json({ok:true});}
    if(!uploading())return missing();
    if(method==="POST"&&key==="initiate"&&!action){
      const body=await readManagementJson(request);
      return json({ok:true,...await service.initiate(body)});
    }
    if(method==="POST"&&key==="status"&&!action){
      const body=validateRoomFields(await readManagementJson(request),["ids"]);
      return json({ok:true,items:await service.status(body.ids)});
    }
    if(method==="PUT"&&action==="content"){
      const result=await transfer(()=>upload(service,s3Storage(),key,request));
      return json({ok:true,...result});
    }
    return missing();
  }catch(error){
    if(error instanceof FileLimit)return json({ok:false},429,{"Retry-After":String(error.seconds)});
    if(error instanceof ManagementRequestError)return json({ok:false},error.status);
    if(error instanceof InvalidFile||error instanceof ChatRoomError&&error.code==="INVALID_INPUT")
      return request.method==="GET"?missing():json({ok:false},400);
    if(error instanceof ChatRoomError&&error.code!=="UNAVAILABLE")return missing();
    return json({ok:false},503);
  }
}
export const POST=handle;
export const PUT=handle;
export const GET=handle;
export const HEAD=missing;
