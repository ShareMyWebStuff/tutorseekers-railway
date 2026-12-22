import {test} from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {createServer} from "node:net";
import {once} from "node:events";
import {isolatedServices} from "../attachment-services";
import {replyFixture,replySecret} from "../chat-reply-test-helpers";
import {attachmentRepository} from "../../src/lib/chat-rooms/attachments/repository";
import type {Report} from "../../src/lib/chat-rooms/attachments/monitor";

test("silent operational CLI checks isolated PostgreSQL, private buckets, scanner, rollback and timeout",async t=>{
  isolatedServices().store.close();
  const f=await replyFixture(t);
  const npm=process.env.npm_execpath;
  assert(npm);
  async function status(code:number,settings:Record<string,string>={}){
    const env={...process.env,CHAT_ATTACHMENT_MONITOR_DATABASE_URL:f.connectionString,
      CHAT_ATTACHMENT_SIGNATURE_WARN_HOURS:"71",...settings};
    const result=await new Promise<{code:unknown;stdout:string}>(resolve=>
      execFile(process.execPath,[npm!,"run","--silent","chat:attachments:status"],{env,timeout:20000,windowsHide:true},
        (error,stdout)=>resolve({code:error?.code??0,stdout})));
    assert.equal(result.code,code);
    assert.equal(result.stdout.trim().split("\n").length,1);
    let report:Report;
    try{report=JSON.parse(result.stdout);}catch{throw Error("Expected one JSON document");}
    return report;
  }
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
  await files.begin(id);
  await files.complete(id,"a".repeat(64));
  const paused=await status(2,{CHAT_ATTACHMENTS_ENABLED:"false",CHAT_ATTACHMENT_DELIVERY_ENABLED:"false"});
  assert.equal(paused.status,"degraded");
  assert.equal(paused.queue.counts?.eligible,1);
  assert.equal(paused.scanner.status,"disabled");
  assert.equal(paused.quarantine.status,"healthy");
  assert(paused.reasons.includes("queue.processing_paused"));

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
});
