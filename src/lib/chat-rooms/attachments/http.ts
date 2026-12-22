import {Readable} from "node:stream";
import {formats,type Kind} from "../../../../shared/chat-attachments";
import {managementResponseHeaders} from "../management-http";
import {InvalidFile,spool,type ObjectStore} from "./storage";
import type {attachmentRepository} from "./repository";
import type {Artifact,Artifacts} from "./data";
import {delivery} from "./config";
import {ChatRoomError} from "../types";

type FileService=ReturnType<typeof attachmentRepository>;
export type DeliveryFile={id:string;name:string;kind:Kind;artifacts:Artifacts};
let transfers=0;
export async function transfer<T>(fn:()=>Promise<T>){
  if(transfers>=12)throw new ChatRoomError("UNAVAILABLE");
  transfers++;
  try{return await fn();}finally{transfers--;}
}
export async function upload(service:FileService,storage:ObjectStore,id:string,request:Request){
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(90000)]);
  const reservation=await service.begin(id);
  if(reservation.status!=="reserved")return {status:reservation.status};
  try{
    const length=request.headers.get("content-length");
    if(!request.body||length!==null&&Number(length)!==reservation.bytes)throw new InvalidFile();
    const file=await spool(Readable.fromWeb(request.body as Parameters<typeof Readable.fromWeb>[0]),reservation.bytes,signal);
    try{
      const source=file.read();
      try{await storage.put(id,"source",source,reservation.bytes,signal);}finally{source.destroy();}
      await service.complete(id,file.hash);
      return {status:"queued"};
    }finally{await file.release();}
  }catch(error){
    await service.cancel(id).catch(()=>undefined);
    throw error;
  }
}

export async function deliver(request:Request,store:ObjectStore,part:keyof Artifacts,
  authorise:(charge:boolean)=>Promise<DeliveryFile>){
  if(!delivery()||request.headers.has("range"))throw new ChatRoomError("NOT_AUTHORIZED");
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(60000)]);
  const file=await authorise(true),proof:Artifact|undefined=file.artifacts[part];
  if(!proof)throw new ChatRoomError("NOT_AUTHORIZED");
  const input=await store.get(file.id,part,signal);
  const staged=await spool(input,proof.bytes,signal,proof.hash);
  try{
    const current=await authorise(false);
    if(!delivery()||current.id!==file.id||current.artifacts[part]?.hash!==proof.hash)throw new InvalidFile();
    const headers={...managementResponseHeaders,"Content-Security-Policy":"default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy":"same-origin","Accept-Ranges":"none","Content-Length":String(proof.bytes),
      "Content-Type":part==="download"?formats[file.kind]:"image/webp",
      "Content-Disposition":part==="download"?"attachment; filename=\"Attachment."+file.kind+"\"; filename*=UTF-8''"+
        encodeURIComponent(file.name).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16)):"inline"};
    const stream=staged.read();
    // Keep the transfer slot until the response drains, aborts or times out.
    transfers++;
    stream.once("close",()=>{transfers--;void staged.release().catch(()=>undefined);});
    return new Response(Readable.toWeb(stream,{strategy:{highWaterMark:65536,size:chunk=>chunk.byteLength}}) as ReadableStream,{headers});
  }catch(error){await staged.release();throw error;}
}
