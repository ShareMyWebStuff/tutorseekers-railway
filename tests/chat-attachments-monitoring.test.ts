import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {monitorSettings} from "../src/lib/chat-rooms/attachments/config";
import {attachmentStatus,exitCode,queueHealth} from "../src/lib/chat-rooms/attachments/monitor";
import {signatures} from "../src/lib/chat-rooms/attachments/scanner";
import type {Queue} from "../src/lib/chat-rooms/attachments/queue";
import {operations} from "../src/lib/chat-rooms/attachments/operations";

const empty:Queue={outstanding:0,reserved:0,uploading:0,ready:0,queued:0,eligible:0,scanning:0,
  oldestSeconds:null,warning:0,critical:0,retrying:0,repeated:0,exhausted:0,expiredLeases:0,staleLeases:0,
  approachingExpiry:0,overdue:0,expiredUnapproved:0,expired:0,reclaimable:0,cleanupDue:0,cleanupLate:0};
const deps={
  database:async()=>empty,
  scanner:async()=>({ageMs:1000,reason:null}),
  storage:async()=>{},
};
function configure(t:TestContext,changes:Record<string,string>={}){
  const config={CHAT_ATTACHMENTS_ENABLED:"true",CHAT_ATTACHMENT_DELIVERY_ENABLED:"true",...changes};
  for(const [key,value] of Object.entries(config)){
    const before=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(before===undefined)delete process.env[key];else process.env[key]=before;});
  }
}

test("JSON snapshot has no invented heartbeat and health requires every applicable dependency",async t=>{
  configure(t);
  const r=await attachmentStatus(deps);
  assert.equal(r.status,"healthy");
  assert.equal(r.worker.activity,"unknown");
  assert.equal(r.queue.counts?.oldestSeconds,null);
  assert.equal(r.scanner.ready,true);
  assert.equal(JSON.parse(JSON.stringify(r)).schemaVersion,1);
  assert(Number.isFinite(Date.parse(r.timestamp)));
  const active=await attachmentStatus({...deps,database:async()=>({...empty,outstanding:1,scanning:1})});
  assert.equal(active.worker.activity,"lease_observed");
  assert.equal(active.status,"healthy");
  assert.deepEqual((["healthy","disabled","degraded","unhealthy","unknown"] as const).map(exitCode),[0,0,2,1,1]);
});

test("warning, critical, cleanup, recovery grace and service retry signals",()=>{
  const evaluate=(patch:Partial<Queue>)=>queueHealth({...empty,...patch},monitorSettings(),true);
  assert.equal(evaluate({retrying:1,expiredLeases:1,cleanupDue:9}).status,"healthy");
  for(const state of [{warning:1},{approachingExpiry:1},{repeated:1},{staleLeases:1},{cleanupDue:10},{cleanupLate:1}])
    assert.equal(evaluate(state).status,"degraded");
  for(const state of [{critical:1},{overdue:1},{exhausted:1}])
    assert.equal(evaluate(state).status,"unhealthy");
});

test("flags select dependencies and rollback leaves queued jobs visible",async t=>{
  configure(t);
  for(const [upload,delivery] of [[false,true],[false,false],[true,false],[true,true]]){
    process.env.CHAT_ATTACHMENTS_ENABLED=String(upload);
    process.env.CHAT_ATTACHMENT_DELIVERY_ENABLED=String(delivery);
    const calls:string[]=[];
    const r=await attachmentStatus({...deps,storage:async name=>{calls.push(name);},
      scanner:async()=>{calls.push("scanner");return deps.scanner();}});
    assert.deepEqual(r.capabilities,{uploads:upload&&delivery,delivery});
    assert.deepEqual(calls.sort(),!delivery?[]:upload?["published","quarantine","scanner"]:["published"]);
    assert.equal(r.status,delivery?"healthy":"disabled");
    const pending=await attachmentStatus({...deps,database:async()=>({...empty,outstanding:1,queued:1,eligible:1})});
    assert.equal(pending.quarantine.status,"healthy");
    assert.equal(pending.status,upload&&delivery?"healthy":"degraded");
    assert.equal(pending.worker.activity,"unknown");
  }
});

test("invalid thresholds and flags fail closed before probing",async t=>{
  configure(t);
  for(const [key,value] of Object.entries({QUEUE_WARN_SECONDS:"300",QUEUE_CRITICAL_SECONDS:"119",
    EXPIRY_WARN_PERCENT:"100",SIGNATURE_WARN_HOURS:"72",LEASE_GRACE_SECONDS:"-1",CLEANUP_WARN_COUNT:"1.5",
    PROBE_TIMEOUT_MS:"0",STATUS_TIMEOUT_MS:"2000",MONITOR_INTERVAL_SECONDS:"NaN",DELIVERY_ENABLED:"yes"})){
    const variable="CHAT_ATTACHMENT_"+key,old=process.env[variable];
    try{
      process.env[variable]=value;
      const r=await attachmentStatus(deps);
      assert.equal(r.status,"unknown");
      assert.equal(r.capabilities,null);
      assert.deepEqual(r.reasons,["invalid_configuration"]);
    }finally{if(old===undefined)delete process.env[variable];else process.env[variable]=old;}
  }
});

test("worker and status share exact signature boundaries and reject malformed replies",async t=>{
  configure(t);
  const raw="ClamAV 1.4.1/123/Tue Jan  2 01:00:00 2001",base=Date.UTC(2001,0,2,1);
  const hour=3600000;
  for(const [ms,state] of [[48*hour-1,"healthy"],[48*hour,"degraded"],[72*hour,"degraded"],
    [72*hour+1,"unhealthy"],[-hour-1,"unhealthy"]] as const){
    const r=await attachmentStatus({...deps,scanner:async()=>signatures(raw,base+ms)});
    assert.equal(r.status,state);
    assert.equal(r.scanner.ready,state!=="unhealthy");
  }
  const bad=await attachmentStatus({...deps,scanner:async()=>signatures(raw+"/private")});
  assert.equal(bad.scanner.available,true);
  assert.equal(bad.scanner.ready,false);
  assert(bad.reasons.includes("scanner.invalid_response"));
  assert.equal(bad.scanner.signatureAgeSeconds,null);
});

test("partial failures and recovery produce bounded transition logs without exception data",async t=>{
  configure(t);
  const lines:string[]=[];
  const log=operations(line=>lines.push(line));
  const fail=async()=>{throw Object.assign(Error("SECRET_FILENAME"),{cause:{token:"SECRET_TOKEN"}});};
  const outage=await attachmentStatus({...deps,database:fail,scanner:fail,
    storage:async name=>{if(name==="published")await fail();}});
  assert.equal(outage.status,"unhealthy");
  assert.equal(outage.queue.counts,null);
  assert.equal(outage.scanner.available,false);
  assert.equal(outage.published.status,"unhealthy");
  assert.equal(outage.quarantine.status,"healthy");
  log.report(outage,123);
  const count=lines.length;
  for(let i=0;i<100;++i)log.report(outage,i);
  assert.equal(lines.length,count);
  log.report(await attachmentStatus(deps),234);
  for(const component of ["database","scanner","published","queue"]){
    const states=lines.map(line=>JSON.parse(line)).filter(e=>e.component===component);
    assert.equal(states.length,2);
    assert.equal(states[1].status,"healthy");
  }
  for(const n of [0,1]){log.event("processing","unhealthy","retry_exhausted",{exhausted:n});}
  assert.equal(lines.filter(line=>line.includes("retry_exhausted")).length,1);
  assert.doesNotMatch(JSON.stringify({outage,lines}),/SECRET/);
});

test("per-probe and overall cancellation keep successful checks and abort physical work",async t=>{
  configure(t,{CHAT_ATTACHMENT_PROBE_TIMEOUT_MS:"200",CHAT_ATTACHMENT_STATUS_TIMEOUT_MS:"200"});
  const aborted:string[]=[];
  const hang=(key:string,signal:AbortSignal)=>new Promise<never>(()=>{
    signal.addEventListener("abort",()=>aborted.push(key),{once:true});
  });
  const result=await attachmentStatus({...deps,scanner:signal=>hang("scanner",signal),
    storage:async(name,signal)=>{if(name==="quarantine")await hang(name,signal);}});
  assert.deepEqual(aborted.sort(),["quarantine","scanner"]);
  assert.equal(result.published.status,"healthy");
  assert.equal(result.scanner.ready,false);
  assert(result.reasons.includes("scanner.timeout"));
  assert(result.reasons.includes("quarantine.timeout"));
});
