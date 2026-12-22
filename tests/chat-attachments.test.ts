import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:net";
import {clamScanner} from "../src/lib/chat-rooms/attachments/scanner";
import {Readable} from "node:stream";
import {zipSync,strToU8} from "fflate";
import sharp from "sharp";
import {PDFDocument} from "@cantoo/pdf-lib";
import {inspectFile} from "../src/lib/chat-rooms/attachments/inspect";
import {metadata} from "../src/lib/chat-rooms/attachments/config";
import {InvalidFile,digest,spool} from "../src/lib/chat-rooms/attachments/storage";
import {processFile} from "../src/lib/chat-rooms/attachments/worker";
import {memoryStore,clean} from "./chat-attachment-helpers";

for(const kind of ["jpg","png","webp"] as const)test("single frame, stripped and bounded "+kind,async()=>{
  const bytes=await sharp({create:{width:1400,height:700,channels:3,background:"red"}})
    .withExif({IFD0:{Make:"Educational fixture"}}).toFormat(kind==="jpg"?"jpeg":kind).toBuffer();
  const result=await inspectFile(bytes,kind);
  assert((await sharp(bytes).metadata()).exif);
  for(const [part,width] of [["download",1400],["thumb",320],["preview",1280]] as const){
    const info=await sharp(result[part]!).metadata();
    assert.equal(info.exif,undefined);assert.equal(info.width,width);assert.equal(info.height,width/2);
  }
  await assert.rejects(inspectFile(bytes,kind==="png"?"jpg":"png"),InvalidFile);
});

test("reject excessive image dimensions, incomplete or active content",async()=>{
  const huge=await sharp({create:{width:10001,height:10,channels:3,background:"red"}}).png().toBuffer();
  await assert.rejects(inspectFile(huge,"png"));
  for(const text of ["","<html>","<svg onload='x'/>","#!/bin/sh","function test() {}","\u0000"]){
    await assert.rejects(inspectFile(Buffer.from(text),"txt"));
  }
  await assert.rejects(inspectFile(Buffer.from([255]),"txt"));
  await assert.rejects(inspectFile(Buffer.from("invalid"),"jpg"));
  assert.equal((await inspectFile(Buffer.from("Quadratic Δ"),"txt")).download.toString(),"Quadratic Δ");
});

test("filename, MIME and byte policy",()=>{
  for(const name of ["../a.pdf","abc\u202ex.pdf","C:\\x.pdf","ab\n.pdf","x.js","x.exe","x.docm","x.zip","x.svg","x".repeat(125)+".pdf"])
    assert.throws(()=>metadata(name,"application/pdf",1));
  assert.throws(()=>metadata("test.jpg","image/png",10));
  assert.throws(()=>metadata("test.png","image/png",0));
  assert.throws(()=>metadata("test.png","image/png",10485761));
  assert.equal(metadata("E\u0301tude.PDF","application/pdf",5).name,"Étude.pdf");
  assert.equal(metadata("abc@example.com.pdf","application/pdf",5).name,"Attachment.pdf");
});

test("PDF parser checks objects including JavaScript and file attachments",async()=>{
  const doc=await PDFDocument.create();doc.addPage();
  await inspectFile(Buffer.from(await doc.save()),"pdf");
  doc.addJavaScript("fixture","void 0");
  await assert.rejects(inspectFile(Buffer.from(await doc.save()),"pdf"),InvalidFile);
  const another=await PDFDocument.create();another.addPage();
  await another.attach(Buffer.from("test"),"question.txt");
  await assert.rejects(inspectFile(Buffer.from(await another.save()),"pdf"),InvalidFile);
  await assert.rejects(inspectFile(Buffer.from("%PDF-1.4\n%%EOF"),"pdf"));
});

for(const [kind,path,element,type] of [
  ["docx","word/document.xml","document","wordprocessingml.document"],
  ["xlsx","xl/workbook.xml","workbook","spreadsheetml.sheet"],
  ["pptx","ppt/presentation.xml","presentation","presentationml.presentation"],
] as const)test("bounded static Office package "+kind,async()=>{
  const domain="http://schemas.openxmlformats.org/";
  const entries={
    "[Content_Types].xml":strToU8(`<Types xmlns="${domain}package/2006/content-types"><Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}.main+xml"/></Types>`),
    "_rels/.rels":strToU8(`<Relationships xmlns="${domain}package/2006/relationships"><Relationship Type="${domain}officeDocument/2006/relationships/officeDocument" Id="rId1" Target="${path}"/></Relationships>`),
    [path]:strToU8(`<${element} xmlns="${domain}${type.split(".")[0]}/2006/main"/>`),
  };
  await inspectFile(Buffer.from(zipSync(entries)),kind);
  const malformed:Record<string,Uint8Array>[]=[{"word/vbaProject.bin":strToU8("test")},{"bad.xml":strToU8("<!DOCTYPE html><html/>")},
    {"e.xml":strToU8('<Relationship TargetMode="External" Target="https://example.invalid"/>')},
    {"deep.xml":strToU8("<a>".repeat(90)+"</a>".repeat(90))},{"big.xml":new Uint8Array(4194305)}];
  for(const extra of malformed)
    await assert.rejects(inspectFile(Buffer.from(zipSync({...entries,...extra})),kind),InvalidFile);
  await assert.rejects(inspectFile(Buffer.from(zipSync(entries)),kind==="docx"?"pptx":"docx"));
});

test("bounded stream counts actual bytes and verifies full checksum",async()=>{
  const signal=new AbortController().signal;
  for(const length of [1,5])await assert.rejects(spool(Readable.from([Buffer.from("ab"),Buffer.from("cd")]),length,signal),InvalidFile);
  await assert.rejects(spool(Readable.from([Buffer.from("abc")]),3,signal,"incorrect"),InvalidFile);
  const file=await spool(Readable.from([Buffer.from("abc")]),3,signal);
  assert.equal(file.hash,digest(Buffer.from("abc")));await file.release();
});

test("scanner outages, rejection and substitution cannot produce proof",async()=>{
  const {store,objects}=memoryStore(),source=Buffer.from("questions");
  const job={id:"id",bytes:source.length,kind:"txt" as const,checksum:digest(source),attempts:1,lease:"first"};
  objects.set("idsource",source);
  const signal=new AbortController().signal;
  for(const error of [Error("scanner unavailable"),new InvalidFile(),Error("size limit"),Error("timeout")]){
    await assert.rejects(processFile(job,store,{...clean,async scan(){throw error;}},signal));
    assert.equal(objects.size,1);
  }
  await assert.rejects(processFile({...job,checksum:"bad"},store,clean,signal));
  const proof=await processFile(job,store,clean,signal);
  assert.equal(proof.download.hash,job.checksum);
  assert.deepEqual(await processFile(job,store,clean,signal),proof);
  objects.set("iddownload",Buffer.from("different"));
  await assert.rejects(processFile(job,store,clean,signal));
});

test("scanner protocol rejects stale signatures, ambiguous replies, size limits, disconnects and timeouts",async t=>{
  let reply:string|null="ClamAV 1/1/Tue Jan  2 01:00:00 2001\0";
  const server=createServer(socket=>{
    socket.on("error",()=>undefined);
    socket.once("data",chunk=>{
      if(chunk.toString("ascii").startsWith("zPING"))socket.end("PONG\0");
      else if(reply!==null)socket.end(reply);
    });
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const address=server.address();assert(address&&typeof address==="object");
  const scanner=clamScanner({host:"127.0.0.1",port:address.port,timeout:1000});
  const signal=AbortSignal.timeout(10000);
  await assert.rejects(scanner.ready(signal),/stale/);
  for(reply of ["stream: OK\0extra\0","INSTREAM size limit exceeded. ERROR\0","stream: OK","",null]){
    await assert.rejects(scanner.scan(Buffer.from("text"),signal));
  }
});

test("missing quarantine source or failing published object write cannot create a proof",async()=>{
  const {store,objects}=memoryStore(),bytes=Buffer.from("Mathematics"),signal=AbortSignal.timeout(5000);
  const job={id:"missing",kind:"txt" as const,bytes:bytes.length,checksum:digest(bytes),lease:"lease",attempts:1};
  await assert.rejects(processFile(job,store,clean,signal));
  objects.set("missingsource",bytes);
  await assert.rejects(processFile(job,{...store,put:async()=>{throw Error("Storage unavailable");}},clean,signal));
  assert.equal(objects.size,1);
});
