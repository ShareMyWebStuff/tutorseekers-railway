import {ChatRoomError} from "../types";
import {fileKind} from "../../../../shared/chat-attachments";

const invalid=():never=>{throw new ChatRoomError("UNAVAILABLE");};
const flag=(key:string,defaultValue=false)=>{
  const value=process.env[key];
  if(value===undefined)return defaultValue;
  return value==="true"?true:value==="false"?false:invalid();
};
function number(key:string,fallback:number,min:number,max:number){
  const value=process.env["CHAT_ATTACHMENT_"+key]??String(fallback);
  return /^[1-9][0-9]*$/.test(value)&&Number(value)>=min&&Number(value)<=max?Number(value):invalid();
}
export const delivery=()=>flag("CHAT_ATTACHMENT_DELIVERY_ENABLED",flag("CHAT_ATTACHMENTS_ENABLED"));
export const uploading=()=>flag("CHAT_ATTACHMENTS_ENABLED")&&delivery();
export const limits=()=>({
  maxBytes:number("MAX_BYTES",10485760,1,10485760),maxFiles:number("MAX_FILES",3,1,3),
  total:number("MAX_TOTAL_BYTES",26214400,1,26214400),
});
export const quota=()=>({...limits(),daily:number("DAILY_BYTES",104857600,1,1073741824),
  rate:number("UPLOADS_PER_MINUTE",10,1,60),ttl:number("PENDING_TTL_MINUTES",30,5,120)});
export const maxSignatureHours=72;
export function monitorSettings(){
  const warning=number("QUEUE_WARN_SECONDS",120,1,7200);
  const critical=number("QUEUE_CRITICAL_SECONDS",300,2,7200);
  const timeout=number("PROBE_TIMEOUT_MS",3000,100,10000);
  const deadline=number("STATUS_TIMEOUT_MS",10000,200,30000);
  if(warning>=critical||timeout>deadline)invalid();
  return {warning,critical,timeout,deadline,
    failureWindow:number("FAILURE_WINDOW_SECONDS",900,300,86400),
    signatureHours:number("SIGNATURE_WARN_HOURS",48,1,maxSignatureHours-1),
    expiryPercent:number("EXPIRY_WARN_PERCENT",80,1,99),
    grace:number("LEASE_GRACE_SECONDS",30,1,240),
    cleanup:number("CLEANUP_WARN_COUNT",10,1,10000),
    interval:number("MONITOR_INTERVAL_SECONDS",60,15,3600),
  };
}
export function scannerSettings(){
  const host=process.env.CHAT_ATTACHMENT_SCANNER_HOST??"";
  if(!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host))invalid();
  return {host,port:number("SCANNER_PORT",3310,1,65535),timeout:number("SCAN_TIMEOUT_SECONDS",60,1,60)*1000};
}
export function storageSettings(){
  const get=(name:string)=>process.env["CHAT_STORAGE_"+name]||invalid();
  const endpoint=new URL(get("ENDPOINT"));
  if((process.env.CHAT_STORAGE_PROVIDER??"s3")!=="s3"||endpoint.username||endpoint.password||endpoint.pathname!=="/"
    ||endpoint.search||endpoint.hash||!(endpoint.protocol==="https:"||
      endpoint.protocol==="http:"&&["127.0.0.1","localhost","minio"].includes(endpoint.hostname)))invalid();
  const quarantine=get("QUARANTINE_BUCKET"),published=get("PUBLISHED_BUCKET");
  if(quarantine===published||![quarantine,published].every(v=>/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v)))invalid();
  return {quarantine,published,options:{endpoint:endpoint.origin,region:process.env.CHAT_STORAGE_REGION||"auto",
    credentials:{accessKeyId:get("ACCESS_KEY_ID"),secretAccessKey:get("SECRET_ACCESS_KEY")},
    forcePathStyle:flag("CHAT_STORAGE_FORCE_PATH_STYLE")}};
}
export function metadata(name:unknown,type:unknown,size:unknown){
  if(typeof name!=="string"||typeof type!=="string"||typeof size!=="number"||!Number.isInteger(size)||size<1
    ||size>Math.min(limits().maxBytes,limits().total)||name.length>120||/[\\/\p{Cc}\p{Cf}:]/u.test(name)||name.includes(".."))
    throw new ChatRoomError("INVALID_INPUT");
  const kind=fileKind(name,type);
  if(!kind)throw new ChatRoomError("INVALID_INPUT");
  const stem=name.normalize("NFC").slice(0,name.normalize("NFC").lastIndexOf(".")).trim();
  // Arbitrary paths, URLs and double extensions never become display names.
  const clean=/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _()-]{0,79}$/u.test(stem)&&stem.length<=80?stem:"Attachment";
  return {name:clean+"."+kind,kind,bytes:size};
}
