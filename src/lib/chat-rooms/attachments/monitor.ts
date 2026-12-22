import {delivery,monitorSettings,uploading} from "./config";
import {readQueue,type Queue,type Settings} from "./queue";
import {clamScanner} from "./scanner";
import {s3Storage,type Bucket} from "./storage";

type State="healthy"|"degraded"|"unhealthy"|"disabled"|"unknown";
type Health={status:State; reasons:string[]};
const health=(status:State,...reasons:string[]):Health=>({status,reasons});
const disabled=health("disabled","not_required");
export const exitCode=(status:State)=>status==="healthy"||status==="disabled"?0:status==="degraded"?2:1;

export function queueHealth(q:Queue,s:Settings,uploads:boolean){
  const errors:string[]=[],warnings:string[]=[];
  if(q.critical)errors.push("queue_critical");
  else if(q.warning)warnings.push("queue_warning");
  if(q.overdue)errors.push("deadline_exceeded");
  if(q.exhausted||q.recentRetryExhaustions)errors.push("retry_exhausted");
  if(q.recentFinalLeaseExpiries)errors.push("final_lease_expired");
  if(q.recentProcessingDeadlineFailures)errors.push("processing_deadline_exceeded");
  if(q.repeated)warnings.push("repeated_retries");
  if(q.staleLeases)warnings.push("stale_lease");
  if(q.approachingExpiry)warnings.push("approaching_expiry");
  if(q.cleanupDue>=s.cleanup)warnings.push("cleanup_backlog");
  if(q.cleanupLate)warnings.push("cleanup_late");
  if(!uploads&&(q.queued||q.scanning||q.expiredLeases))warnings.push("processing_paused");
  return health(errors.length?"unhealthy":warnings.length?"degraded":"healthy",...errors,...warnings);
}

type Probes={
  database(s:Settings,signal:AbortSignal):Promise<Queue>;
  storage(bucket:Bucket,signal:AbortSignal):Promise<void>;
  scanner(signal:AbortSignal):ReturnType<ReturnType<typeof clamScanner>["probe"]>;
};
class ConfigurationError extends Error {}
const probes:Probes={
  database(s,signal){
    const url=process.env.CHAT_ATTACHMENT_MONITOR_DATABASE_URL??process.env.CHAT_ATTACHMENT_WORKER_DATABASE_URL;
    if(!url||!URL.canParse(url))throw new ConfigurationError();
    return readQueue(url,s,signal);
  },
  async storage(bucket,signal){
    let store;
    try{store=s3Storage();}catch{throw new ConfigurationError();}
    try{await store.probe(bucket,signal);}finally{store.close();}
  },
  scanner(signal){
    try{return clamScanner().probe(signal);}catch{throw new ConfigurationError();}
  },
};

// The caller gets a deadline even if a dependency ignores cancellation.
// Each physical adapter also releases its own connection on abort.
async function check<T>(owner:AbortSignal,ms:number,run:(signal:AbortSignal)=>Promise<T>){
  const controller=new AbortController(),signal=AbortSignal.any([owner,controller.signal]);
  const timer=setTimeout(()=>controller.abort(),ms);
  let cancel:()=>void;
  const cancelled=new Promise<never>((_,reject)=>{
    cancel=()=>reject(Error());
    signal.addEventListener("abort",cancel,{once:true});
  });
  try{
    signal.throwIfAborted();
    const value=await Promise.race([run(signal),cancelled]);
    return {health:health("healthy"),value};
  }catch(error){
    const reason=signal.aborted||error instanceof Error&&error.name==="TimeoutError"?"timeout":
      error instanceof ConfigurationError?"configuration":"unavailable";
    return {health:health("unhealthy",reason),value:undefined};
  }finally{
    clearTimeout(timer);
    signal.removeEventListener("abort",cancel!);
  }
}

function failure(reason:string){
  const unavailable=health("unknown",reason);
  return {schemaVersion:1,timestamp:new Date().toISOString(),...unavailable,capabilities:null,
    database:unavailable,queue:{...unavailable,counts:null},worker:{activity:"unknown",reason},
    quarantine:unavailable,published:unavailable,
    scanner:{...unavailable,available:null,ready:null,signatureAgeSeconds:null}};
}

export async function attachmentStatus(deps:Probes=probes){
  let s,uploads,deliver;
  try{s=monitorSettings();uploads=uploading();deliver=delivery();}
  catch{return failure("invalid_configuration");}
  const owner=new AbortController();
  const deadline=setTimeout(()=>owner.abort(),s.deadline);
  try{
    const probe=<T>(run:(signal:AbortSignal)=>Promise<T>)=>check(owner.signal,s.timeout,run);
    const bucket=async(name:Bucket)=>(await probe(signal=>deps.storage(name,signal))).health;
    const databaseCheck=probe(signal=>deps.database(s,signal));
    const scannerCheck=uploads?probe(deps.scanner):null;
    const approvedCheck=deliver?bucket("published"):null;
    const quarantineCheck=uploads?bucket("quarantine"):null;
    const {health:database,value:q}=await databaseCheck;
    const cleanup=!!q?.outstanding;
    const unused=q?disabled:health("unknown","cleanup_unknown");
    const [published,quarantine,result]=await Promise.all([
      approvedCheck??(cleanup?bucket("published"):unused),
      quarantineCheck??(cleanup?bucket("quarantine"):unused),
      scannerCheck,
    ]);
    const signature=result?.value;
    const scannerHealth=!result?disabled:!signature?result.health:
      signature.reason?health("unhealthy",signature.reason):
      signature.ageMs>=s.signatureHours*3600000?health("degraded","signatures_aging"):health("healthy");
    const scanner={...scannerHealth,
      available:signature?true:!result||result.health.reasons.includes("configuration")?null:false,
      ready:result?signature?.reason===null:null,
      signatureAgeSeconds:signature?.ageMs==null?null:Math.floor(signature.ageMs/1000)};
    const queue={...(q?queueHealth(q,s,uploads):health("unknown","queue_unavailable")),counts:q??null};
    const worker=q?.scanning?{activity:"lease_observed",reason:null}:
      {activity:"unknown",reason:q?"no_active_lease":"queue_unavailable"};
    const parts={database,queue,quarantine,published,scanner};
    const values=Object.values(parts);
    const status=values.some(v=>v.status==="unhealthy"||v.status==="unknown")?"unhealthy":
      values.some(v=>v.status==="degraded")?"degraded":!deliver?"disabled":"healthy";
    const reasons=Object.entries(parts).flatMap(([name,v])=>v.status==="disabled"?[]:
      v.reasons.map(reason=>name+"."+reason));
    return {schemaVersion:1,timestamp:new Date().toISOString(),...health(status,...reasons),
      capabilities:{uploads,delivery:deliver},worker,...parts};
  }catch{return failure("monitor_failed");}
  finally{clearTimeout(deadline);}
}
export type Report=Awaited<ReturnType<typeof attachmentStatus>>;
