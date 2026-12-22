import type {Pool} from "pg";
import sharp from "sharp";
import type {Artifacts,Attachment} from "./data";
import {inspectFile} from "./inspect";
import {digest,InvalidFile,readVerified,type ObjectStore} from "./storage";
import type {Scanner} from "./scanner";
import {uploading} from "./config";

export type Job=Pick<Attachment,"id"|"kind"|"bytes"|"checksum">&{lease:string;attempts:number};
export async function processFile(job:Job,store:ObjectStore,scanner:Scanner,signal:AbortSignal):Promise<Artifacts>{
  await scanner.ready(signal);
  const source=await readVerified(await store.get(job.id,"source",signal),{hash:job.checksum,bytes:job.bytes});
  await scanner.scan(source,signal);
  const results=await inspectFile(source,job.kind);
  const proofs:Partial<Artifacts>={};
  for(const part of ["download","thumb","preview"] as const){
    const value=results[part];
    if(!value)continue;
    if(value!==source)await scanner.scan(value,signal);
    const details=results.thumb?await sharp(value).metadata():undefined;
    const proof={hash:digest(value),bytes:value.length,...(details?{width:details.width,height:details.height}:{})};
    if(await store.size(job.id,part,signal)===null)await store.put(job.id,part,value,value.length,signal);
    // An interrupted previous lease may already have written this part.
    // Never overwrite it or trust an object based on its length or ETag.
    await readVerified(await store.get(job.id,part,signal),proof);
    proofs[part]=proof;
  }
  if(!proofs.download)throw new InvalidFile();
  return {...proofs,download:proofs.download};
}

export async function workOnce(db:Pick<Pool,"query">,processJob:(job:Job)=>Promise<Artifacts>,onExhausted?:()=>void){
  if(!uploading())return "paused";
  const job=(await db.query<Job>(`WITH next AS (
    SELECT id FROM chat_room_attachment WHERE status IN ('queued','scanning') AND attempts<3
    AND due<=clock_timestamp() AND expires>clock_timestamp() ORDER BY due,id LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE chat_room_attachment a SET status='scanning',lease=gen_random_uuid(),attempts=attempts+1,
      due=clock_timestamp()+interval '4 minutes' FROM next WHERE a.id=next.id
    RETURNING a.id,a.kind,a.bytes,a.checksum,a.lease,a.attempts`)).rows[0];
  if(!job)return "idle";
  try{
    const proof=await processJob(job);
    if(!uploading())throw Error("Paused");
    const completed=await db.query(`UPDATE chat_room_attachment SET status='ready',artifacts=$3,
        approved=clock_timestamp(),reason=NULL WHERE id=$1 AND lease=$2 AND status='scanning'
        AND due>clock_timestamp() AND expires>clock_timestamp()`,[job.id,job.lease,proof]);
    return completed.rowCount?"approved":"retired";
  }catch(error){
    const unsafe=error instanceof InvalidFile;
    const status=unsafe||job.attempts>=3?"rejected":"queued";
    const failed=await db.query(`UPDATE chat_room_attachment SET status=$3,reason=$4,
      "processingFailure"=CASE WHEN $4='service' AND attempts=3 THEN 'retry_exhausted' END,
      due=clock_timestamp()+interval '30 seconds'*attempts WHERE id=$1 AND lease=$2 AND status='scanning'
      AND due>clock_timestamp() AND expires>clock_timestamp()`,
      [job.id,job.lease,status,unsafe?"invalid":"service"]);
    if(failed.rowCount&&!unsafe&&status==="rejected")onExhausted?.();
    return unsafe?"rejected":"processing_failure";
  }
}

export async function cleanup(db:Pick<Pool,"query">,store:ObjectStore,dryRun=false,
  onRetired?:(counts:{overdue:number;exhausted:number})=>void){
  const now="statement_timestamp()";
  const eligible=`"messageId" IS NULL AND cleaned IS NULL AND
    (expires<=${now} OR status IN ('expired','rejected') OR (status='scanning' AND due<=${now} AND attempts=3))`;
  if(dryRun)return (await db.query(`SELECT status,count(*)::int AS count,sum(bytes)::text AS bytes,
    count(*) FILTER(WHERE ${eligible})::int AS reclaimable FROM chat_room_attachment GROUP BY status`)).rows;
  // Lock against publication, make the row terminal, then release all DB
  // locks before deletion. A grace period outlasts interrupted PUTs and leases.
  // Classify against the same snapshot as eligibility. A final abandoned
  // lease takes precedence if both deadlines have elapsed.
  const retired=await db.query<{overdue:boolean;exhausted:boolean}>(`WITH stale AS (
      SELECT id,status IN ('queued','scanning') AND expires<=statement_timestamp() AS overdue,
        status='scanning' AND due<=statement_timestamp() AND attempts=3 AS exhausted
      FROM chat_room_attachment WHERE ${eligible}
      AND status NOT IN ('expired','rejected') ORDER BY expires LIMIT 50 FOR UPDATE SKIP LOCKED)
    UPDATE chat_room_attachment a SET status='expired',
      "processingFailure"=CASE WHEN stale.exhausted THEN 'final_lease_expired'
        WHEN stale.overdue THEN 'processing_deadline_exceeded' END
    FROM stale WHERE a.id=stale.id
    RETURNING stale.overdue,stale.exhausted`);
  onRetired?.({overdue:retired.rows.filter(row=>row.overdue).length,
    exhausted:retired.rows.filter(row=>row.exhausted).length});
  const expired=await db.query<{id:string;lease:string}>(`WITH next AS (
      SELECT id FROM chat_room_attachment WHERE status IN ('expired','rejected') AND cleaned IS NULL
      AND "messageId" IS NULL AND greatest(expires,due)<clock_timestamp()-interval '5 minutes'
      ORDER BY expires LIMIT 10 FOR UPDATE SKIP LOCKED)
    UPDATE chat_room_attachment a SET lease=gen_random_uuid(),due=clock_timestamp()+interval '5 minutes'
    FROM next WHERE a.id=next.id RETURNING a.id,a.lease`);
  let removed=0;
  for(const {id,lease} of expired.rows){
    if(!(await db.query(`SELECT id FROM chat_room_attachment WHERE id=$1 AND lease=$2
      AND "messageId" IS NULL AND status IN ('expired','rejected')`,[id,lease])).rowCount)continue;
    const signal=AbortSignal.timeout(15000);
    for(const part of ["source","download","thumb","preview"] as const)await store.remove(id,part,signal);
    await db.query(`UPDATE chat_room_attachment SET cleaned=clock_timestamp()
      WHERE id=$1 AND lease=$2 AND "messageId" IS NULL AND status IN ('expired','rejected')`,[id,lease]);
    removed++;
  }
  return {removed};
}
