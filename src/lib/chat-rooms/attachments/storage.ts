import {S3Client,ListObjectsV2Command,GetObjectCommand,HeadObjectCommand,PutObjectCommand,DeleteObjectCommand,HeadBucketCommand} from "@aws-sdk/client-s3";
import {createHash} from "node:crypto";
import {createReadStream,createWriteStream} from "node:fs";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable,Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import {storageSettings} from "./config";
import type {Artifact,Artifacts} from "./data";

export type Part="source"|keyof Artifacts;
export interface ObjectStore {
  put(id:string,part:Part,data:Buffer|Readable,size:number,signal:AbortSignal):Promise<void>;
  get(id:string,part:Part,signal:AbortSignal):Promise<Readable>;
  size(id:string,part:Part,signal:AbortSignal):Promise<number|null>;
  remove(id:string,part:Part,signal:AbortSignal):Promise<void>;
  ready(signal:AbortSignal):Promise<void>;
}
export type Bucket="quarantine"|"published";
export function s3Storage(config=storageSettings()):ObjectStore & {
  probe(bucket:Bucket,signal:AbortSignal):Promise<void>;close():void;
}{
  const {options,quarantine,published}=config;
  const client=new S3Client({...options,requestChecksumCalculation:"WHEN_REQUIRED",maxAttempts:1});
  const ref=(id:string,part:Part)=>({Bucket:part==="source"?quarantine:published,Key:"chat/v1/"+id+"/"+part});
  async function probe(bucket:Bucket,abortSignal:AbortSignal){
    await client.send(new HeadBucketCommand({Bucket:config[bucket]}),{abortSignal});
  }
  return {
    probe,close:()=>client.destroy(),
    async ready(abortSignal){
      await probe("quarantine",abortSignal);
      await probe("published",abortSignal);
    },
    async put(id,part,Body,ContentLength,abortSignal){
      await client.send(new PutObjectCommand({...ref(id,part),Body,ContentLength,IfNoneMatch:"*",ContentType:"application/octet-stream"}),{abortSignal});
    },
    async get(id,part,abortSignal){
      const value=await client.send(new GetObjectCommand(ref(id,part)),{abortSignal});
      if(!(value.Body instanceof Readable))throw Error("Missing stream");
      return value.Body;
    },
    async size(id,part,abortSignal){
      try{return (await client.send(new HeadObjectCommand(ref(id,part)),{abortSignal})).ContentLength??null;}
      catch(error){if(error instanceof Error&&error.name==="NotFound")return null;throw error;}
    },
    async remove(id,part,abortSignal){
      await client.send(new DeleteObjectCommand(ref(id,part)),{abortSignal});
    },
  };
}
export class InvalidFile extends Error {}
export const digest=(data:Buffer)=>createHash("sha256").update(data).digest("hex");

// Verify before releasing even a prefix. The temporary file bounds web memory
// and is private to this request. Closing the response also removes the file.
export async function spool(source:Readable,expected:number,signal:AbortSignal,hash?:string){
  if(expected<1||expected>10485760||!Number.isSafeInteger(expected))throw new InvalidFile();
  const dir=await mkdtemp(join(tmpdir(),"room-file-")),file=join(dir,"content");
  const release=()=>rm(dir,{recursive:true,force:true,maxRetries:3});
  const checksum=createHash("sha256");
  let count=0;
  try{
    await pipeline(source,new Transform({transform(chunk:Buffer,_enc,done){
      count+=chunk.length;
      if(count>expected)return done(new InvalidFile());
      checksum.update(chunk);done(null,chunk);
    }}),createWriteStream(file,{flags:"wx",mode:0o600}),{signal});
    const actual=checksum.digest("hex");
    if(count!==expected||hash&&hash!==actual)throw new InvalidFile();
    return {hash:actual,read:()=>createReadStream(file,{signal}),release};
  }catch(error){await release();throw error;}
}

// Only the resource-limited processing child materialises bounded file bytes.
export async function readVerified(source:Readable,proof:Artifact){
  const chunks:Buffer[]=[];
  let n=0;
  for await(const chunk of source){
    n+=chunk.length;
    if(n>proof.bytes||n>10485760)throw new InvalidFile();
    chunks.push(chunk);
  }
  const value=Buffer.concat(chunks);
  if(n!==proof.bytes||digest(value)!==proof.hash)throw new InvalidFile();
  return value;
}

// Read-only reconciliation needs a separate list-capable credential. Never
// delete an unrecognised object, even when its database row appears absent.
export async function reconcileObjects(db:Pick<import("pg").Pool,"query">,abortSignal:AbortSignal,config=storageSettings()){
  const client=new S3Client({...config.options,maxAttempts:1});
  const report={objects:0,unrecognised:0,missingRow:0,afterCleanup:0};
  try{
    for(const Bucket of [config.quarantine,config.published]){
      let continuation:string|undefined;
      do{
        const page=await client.send(new ListObjectsV2Command({Bucket,Prefix:"chat/v1/",MaxKeys:250,ContinuationToken:continuation}),{abortSignal});
        const ids:string[]=[];
        for(const item of page.Contents??[]){
          report.objects++;
          const match=/^chat\/v1\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/(source|download|thumb|preview)$/.exec(item.Key??"");
          if(!match||(match[2]==="source")!==(Bucket===config.quarantine))report.unrecognised++;
          else ids.push(match[1]);
        }
        if(ids.length){
          const rows=await db.query<{id:string;cleaned:Date|null}>("SELECT id,cleaned FROM chat_room_attachment WHERE id=ANY($1::uuid[])",[ids]);
          const known=new Map(rows.rows.map(row=>[row.id,row.cleaned]));
          for(const id of ids){
            if(!known.has(id))report.missingRow++;
            else if(known.get(id))report.afterCleanup++;
          }
        }
        continuation=page.NextContinuationToken;
        if(page.IsTruncated&&!continuation)throw Error("Incomplete inventory");
      }while(continuation);
    }
    return report;
  }finally{client.destroy();}
}
