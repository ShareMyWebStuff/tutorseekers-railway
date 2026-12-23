import {qualifyFiles} from "../../benchmarks/performance/group-files";
import {test} from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {createServer} from "node:net";
import {once} from "node:events";
import {isolatedServices} from "../attachment-services";
import {replyFixture,replySecret} from "../chat-reply-test-helpers";
import {attachmentRepository} from "../../src/lib/chat-rooms/attachments/repository";
import {clamScanner} from "../../src/lib/chat-rooms/attachments/scanner";
import {digest} from "../../src/lib/chat-rooms/attachments/storage";
import {processFile,workOnce} from "../../src/lib/chat-rooms/attachments/worker";
import type {Report} from "../../src/lib/chat-rooms/attachments/monitor";

function statusCommand(connectionString:string,privateValues:string[]=[]){
  const npm=process.env.npm_execpath;
  assert(npm);
  return async function status(code:number,settings:Record<string,string>={}){
    const env={...process.env,CHAT_ATTACHMENT_MONITOR_DATABASE_URL:connectionString,
      CHAT_ATTACHMENT_SIGNATURE_WARN_HOURS:"71",...settings};
    const result=await new Promise<{code:unknown;stdout:string}>(resolve=>
      execFile(process.execPath,[npm!,"run","--silent","chat:attachments:status"],{env,timeout:20000,windowsHide:true},
        (error,stdout)=>resolve({code:error?.code??0,stdout})));
    assert.equal(result.code,code);
    assert.equal(result.stdout.trim().split("\n").length,1);
    for(const value of [connectionString,...privateValues])assert(!result.stdout.includes(value),"Private data in status output");
    let report:Report;
    try{report=JSON.parse(result.stdout);}catch{throw Error("Expected one JSON document");}
    return report;
  };
}

test("silent operational CLI checks isolated PostgreSQL, private buckets, scanner, rollback and timeout",async t=>{
  const {store,scanner}=isolatedServices();
  const f=await replyFixture(t);
  const status=statusCommand(f.connectionString);
  const healthy=await status(0);
  assert.equal(healthy.status,"healthy");
  assert.equal(healthy.database.status,"healthy");
  assert.equal(healthy.quarantine.status,"healthy");
  assert.equal(healthy.published.status,"healthy");
  assert.equal(healthy.scanner.ready,true);
  assert.notEqual(healthy.scanner.signatureAgeSeconds,null);
  assert.equal(healthy.queue.counts?.outstanding,0);
  const roomId=(await f.make()).id;
  const {context}=await f.web.openShell(f.v,{roomId});
  const files=attachmentRepository(f.pool,f.v,roomId,context,replySecret);
  const {id}=await files.initiate({requestId:randomUUID(),name:"Test.txt",type:"text/plain",bytes:1});
  t.after(async()=>{
    try{
      for(const part of ["source","download"] as const)await store.remove(id,part,AbortSignal.timeout(5000));
    }finally{store.close();}
  });
  const sample=Buffer.from("a");
  await files.begin(id);
  await store.put(id,"source",sample,sample.length,AbortSignal.timeout(5000));
  await files.complete(id,digest(sample));
  const paused=await status(2,{CHAT_ATTACHMENTS_ENABLED:"false",CHAT_ATTACHMENT_DELIVERY_ENABLED:"false"});
  assert.equal(paused.status,"degraded");
  assert.equal(paused.queue.counts?.eligible,1);
  assert.equal(paused.scanner.status,"disabled");
  assert.equal(paused.quarantine.status,"healthy");
  assert(paused.reasons.includes("queue.processing_paused"));

  const peer=await f.web.openShell(f.p,{roomId});
  const confirmText=async(body:string)=>{
    const {message}=await f.send(f.v,roomId,body);
    const page=await f.web.read(f.p,{roomId,context:peer.context});
    assert.equal(page.items.find(item=>item.id===message.id)?.body,body);
    assert(!JSON.stringify(page).includes("Test.txt"));
  };
  await confirmText("Fictional lesson introduction");
  const silent=createServer(socket=>socket.resume());
  silent.listen(0,"127.0.0.1");
  await once(silent,"listening");
  t.after(()=>{silent.close();});
  const address=silent.address();
  assert(address&&typeof address==="object");
  const outage=await status(1,{CHAT_ATTACHMENT_SCANNER_PORT:String(address.port),CHAT_ATTACHMENT_PROBE_TIMEOUT_MS:"1000"});
  assert.equal(outage.status,"unhealthy");
  assert(outage.reasons.includes("scanner.timeout"));
  assert.equal(outage.queue.counts?.eligible,1);
  assert.equal(outage.published.status,"healthy");
  // Set the first retry deadline during the real scanning -> queued
  // transition. A second queued -> queued write is deliberately forbidden.
  await f.pool.query(`CREATE FUNCTION fixture_retry_due() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.due=clock_timestamp(); RETURN NEW; END $$;
    CREATE TRIGGER fixture_retry_due BEFORE UPDATE ON chat_room_attachment FOR EACH ROW
      WHEN (OLD.status='scanning' AND NEW.status='queued' AND OLD.attempts=1)
      EXECUTE FUNCTION fixture_retry_due()`);
  const stalled=clamScanner({host:"127.0.0.1",port:address.port,timeout:1000});
  assert.equal(await workOnce(f.pool,job=>processFile(job,store,stalled,AbortSignal.timeout(5000))),"processing_failure");
  assert.equal(await store.size(id,"download",AbortSignal.timeout(5000)),null);
  await confirmText("Fictional text while the scanner is unavailable");
  assert.equal((await files.status([id]))[0].status,"queued");
  await assert.rejects(files.resolve(id,false));
  const restored=await status(0);
  assert.equal(restored.status,"healthy");
  assert(restored.scanner.ready);
  // A healthy probe is not a clean scan of the queued object.
  assert.equal((await files.status([id]))[0].status,"queued");
  await assert.rejects(files.resolve(id,false));
  assert.equal(await workOnce(f.pool,job=>processFile(job,store,scanner,AbortSignal.timeout(30000))),"approved");
  assert.equal((await files.status([id]))[0].status,"ready");
  await assert.rejects(files.resolve(id,false));
  await confirmText("Fictional lesson after service recovery");
  if(process.env.CHAT_GROUP_QUALIFICATION==="1")await qualifyFiles(t,f,store,scanner,stalled);
});

test("CHAT-R69 independent CLI survives worker restart and real deletion, then recovers",async t=>{
  const {store}=isolatedServices();
  t.after(()=>store.close());
  const f=await replyFixture(t);
  const roomId=(await f.make()).id,id=randomUUID(),role="monitor_"+f.schema.slice(-32);
  const clock="clock_"+f.schema.slice(-32);
  const off={CHAT_ATTACHMENTS_ENABLED:"false",CHAT_ATTACHMENT_DELIVERY_ENABLED:"false"};
  const url=new URL(f.connectionString);
  function command(schema:string){
    url.searchParams.set("options",`-c search_path=${schema} -c role=${role} -c default_transaction_read_only=on`);
    return statusCommand(url.href,[id,roomId,"Private.txt","chat/v1/",f.connectionString,process.env.CHAT_STORAGE_SECRET_ACCESS_KEY!]);
  }
  const status=command(f.schema);
  const runCleanup=async()=>{
    // Each call starts a fresh worker process. It has no previous worker state.
    const code=await new Promise(resolve=>execFile(process.execPath,
      [process.env.npm_execpath!,"run","--silent","chat:attachments:worker","--","cleanup"],
      {env:{...process.env,...off,CHAT_ATTACHMENT_WORKER_DATABASE_URL:f.connectionString},timeout:20000,windowsHide:true},
      error=>resolve(error?.code??0)));
    assert.equal(code,0);
  };
  await f.pool.query("CREATE ROLE "+role+" NOLOGIN");
  try{
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO ${role};
      GRANT SELECT(status,due,expires,received,attempts,reason,approved,cleaned,"messageId",
        "processingFailure","failureRecordedAt","failureOccurredAt") ON chat_room_attachment TO ${role}`);
    assert.equal((await status(0,off)).status,"disabled");
    await f.pool.query(`INSERT INTO chat_room_attachment
      (id,"roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,created,expires)
      SELECT $1,"roomId","identityId","joinedAt",repeat('b',64),gen_random_uuid(),'Private.txt','txt',1,
        now()-interval '2 hours',now()-interval '1 hour'
      FROM chat_room_member WHERE "roomId"=$2 AND "identityId"=$3`,[id,roomId,f.viewer.identityId]);
    await f.pool.query("UPDATE chat_room_attachment SET status='uploading' WHERE id=$1",[id]);
    await store.put(id,"source",Buffer.from("a"),1,AbortSignal.timeout(5000));
    await f.pool.query("UPDATE chat_room_attachment SET status='queued',checksum=repeat('a',64) WHERE id=$1",[id]);
    await f.pool.query(`UPDATE chat_room_attachment SET status='scanning',attempts=3,
      lease=gen_random_uuid(),due=now()-interval '1 minute' WHERE id=$1`,[id]);
    const before=await status(1,off);
    assert(before.reasons.includes("queue.retry_exhausted"));
    assert(before.reasons.includes("queue.processing_paused"));
    assert.equal(before.queue.counts?.recentProcessingFailures,0);
    await runCleanup();
    const retired=await status(1,off);
    assert.equal(retired.status,"unhealthy");
    assert.equal(retired.queue.counts?.expired,1);
    assert.equal(retired.queue.counts?.recentFinalLeaseExpiries,1);
    assert(retired.reasons.includes("queue.final_lease_expired"));
    assert.equal(await store.size(id,"source",AbortSignal.timeout(5000)),1);
    // Advance only the deletion lease in this disposable fixture.
    await f.pool.query(`UPDATE chat_room_attachment SET due=now()-interval '10 minutes' WHERE id=$1 AND status='expired'`,[id]);
    const cleanupStarted=performance.now();
    await runCleanup();
    t.diagnostic("group-perf cleanupProcess="+(performance.now()-cleanupStarted).toFixed(2));
    assert.equal(await store.size(id,"source",AbortSignal.timeout(5000)),null);
    const cleaned=await status(1,off);
    assert.equal(cleaned.status,"unhealthy");
    assert.deepEqual(cleaned.reasons,["queue.final_lease_expired"]);
    assert.equal(cleaned.queue.counts?.outstanding,0);
    assert.equal(cleaned.queue.counts?.recentProcessingFailures,1);
    assert.equal(cleaned.queue.counts?.lastProcessingFailureAt,retired.queue.counts?.lastProcessingFailureAt);
    for(const component of [cleaned.quarantine,cleaned.published,cleaned.scanner])assert.equal(component.status,"disabled");
    assert.equal((await status(1)).queue.counts?.recentFinalLeaseExpiries,1);
    // Advance the apparent age by 901s for a fresh CLI connection, without
    // changing the production query, trigger, server clock or stored record.
    await f.pool.query(`CREATE SCHEMA ${clock};
      CREATE VIEW ${clock}.chat_room_attachment AS SELECT status,due,expires,received,attempts,reason,
        approved,cleaned,"messageId","processingFailure","failureOccurredAt",
        "failureRecordedAt"-interval '901 seconds' AS "failureRecordedAt" FROM "${f.schema}".chat_room_attachment;
      GRANT USAGE ON SCHEMA ${clock} TO ${role};
      GRANT SELECT ON ${clock}.chat_room_attachment TO ${role}`);
    const later=command(clock);
    const recovered=await later(0,off);
    assert.equal(recovered.status,"disabled");
    assert.equal(recovered.queue.counts?.recentProcessingFailures,0);
    assert.equal(recovered.queue.counts?.lastProcessingFailureAt,null);
    assert.equal((await later(0)).status,"healthy");
    assert.equal((await later(1,{...off,CHAT_ATTACHMENT_FAILURE_WINDOW_SECONDS:"1800"})).queue.counts?.recentProcessingFailures,1);
  }finally{
    await f.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}; DROP SCHEMA IF EXISTS ${clock} CASCADE`);
  }
});
