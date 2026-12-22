import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {Readable} from "node:stream";
import sharp from "sharp";
import {eicarSample,isolatedServices} from "../attachment-services";
import {digest,reconcileObjects,InvalidFile,readVerified,spool} from "../../src/lib/chat-rooms/attachments/storage";
import {isolate} from "../../src/lib/chat-rooms/attachments/isolate";
import {processFile} from "../../src/lib/chat-rooms/attachments/worker";

test("real local clamd rejects the standard EICAR test string and accepts clean text",async()=>{
  const {scanner}=isolatedServices(),signal=AbortSignal.timeout(90000);
  await scanner.ready(signal);
  await scanner.scan(Buffer.from("A clean geometry worksheet."),signal);
  const sample=eicarSample();
  assert.equal(sample.length,68);
  await assert.rejects(scanner.scan(sample,signal),InvalidFile);
});

test("private S3 streaming, conditional creation, exact re-read, scanned image derivatives and retry",async t=>{
  const {store,scanner,storage}=isolatedServices();
  const signal=AbortSignal.timeout(120000),id=randomUUID();
  await store.ready(signal);
  t.after(async()=>{
    for(const part of ["source","thumb","preview","download"] as const){
      const cleanup=AbortSignal.timeout(5000);
      await store.remove(id,part,cleanup);
      await store.remove(id,part,cleanup);
      assert.equal(await store.size(id,part,cleanup),null);
    }
  });
  const image=await sharp({create:{width:640,height:480,channels:3,background:"#f7c843"}}).withMetadata().png().toBuffer();
  const staged=await spool(Readable.from([image]),image.length,signal);
  try{
    await store.put(id,"source",staged.read(),image.length,signal);
    assert.equal(await store.size(id,"source",signal),image.length);
    await assert.rejects(store.put(id,"source",Buffer.from("replacement"),11,signal));
    const job={id,checksum:digest(image),kind:"png" as const,bytes:image.length,lease:randomUUID(),attempts:1};
    const proof=await processFile(job,store,scanner,signal);
    const inventory=await reconcileObjects({query:async()=>({rows:[]})} as unknown as Pick<import("pg").Pool,"query">,signal);
    assert(inventory.missingRow>=4);
    assert.equal(proof.thumb?.width,320);
    assert.deepEqual(await isolate(job),proof);
    const output=await readVerified(await store.get(id,"download",signal),proof.download);
    assert.equal((await sharp(output).metadata()).exif,undefined);
    for(const [bucket,part] of [[storage.quarantine,"source"],[storage.published,"download"]]){
      const response=await fetch(storage.options.endpoint+"/"+bucket+"/chat/v1/"+id+"/"+part,{redirect:"error",signal});
      assert.equal(response.status,403);
      await response.body?.cancel();
    }
  }finally{await staged.release();}
});


test("concurrent uploads to private quarantine with real processing and bounded streams",async t=>{
  const {store}=isolatedServices(),signal=AbortSignal.timeout(120000);
  const ids=[randomUUID(),randomUUID()],bytes=1048576;
  t.after(async()=>{
    for(const id of ids)for(const part of ["source","download"] as const)
      await store.remove(id,part,AbortSignal.timeout(10000));
  });
  const start=performance.now(),rss=process.memoryUsage.rss();
  let peak=rss;
  const sampler=setInterval(()=>{peak=Math.max(peak,process.memoryUsage.rss());},10);
  try{
    const jobs=await Promise.allSettled(ids.map(async id=>{
      const chunks=function*(){for(let i=0;i<16;i++)yield Buffer.alloc(65536,65+i);};
      const file=await spool(Readable.from(chunks()),bytes,signal);
      try{await store.put(id,"source",file.read(),bytes,signal);}
      finally{await file.release();}
      const result=await isolate({id,checksum:file.hash,kind:"txt",bytes,lease:randomUUID(),attempts:1});
      assert.equal(result.download.hash,file.hash);
    }));
    for(const result of jobs)if(result.status==="rejected")throw result.reason;
    t.diagnostic("Two 1 MiB files in "+Math.round(performance.now()-start)+" ms, parent sampled RSS delta "+(peak-rss)+" bytes");
  }finally{clearInterval(sampler);}
});

test("missing and corrupt quarantine objects cannot produce published bytes", async t => {
  const { store, scanner } = isolatedServices();
  const signal = AbortSignal.timeout(30000), id = randomUUID();
  const original = Buffer.from("Geometry"), corrupt = Buffer.from("Geometrx");
  const job = { id, kind: "txt" as const, checksum: digest(original), bytes: original.length, attempts: 1, lease: randomUUID() };
  t.after(async () => {
    for (const part of ["source", "download"] as const) await store.remove(id, part, AbortSignal.timeout(5000));
  });
  assert.equal(await store.size(id, "source", signal), null);
  await assert.rejects(processFile(job, store, scanner, signal), { name: "NoSuchKey" });
  await store.put(id, "source", corrupt, corrupt.length, signal);
  await assert.rejects(processFile(job, store, scanner, signal), InvalidFile);
  assert.equal(await store.size(id, "download", signal), null);
});
