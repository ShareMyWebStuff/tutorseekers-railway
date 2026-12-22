import {Client} from "pg";
import type {monitorSettings} from "./config";

export type Settings=ReturnType<typeof monitorSettings>;
export type Queue={
  reserved:number; uploading:number; ready:number; outstanding:number;
  queued:number; eligible:number; scanning:number; oldestSeconds:number|null;
  retrying:number; repeated:number; exhausted:number; expiredLeases:number; staleLeases:number;
  approachingExpiry:number; overdue:number; expiredUnapproved:number; expired:number;
  recentProcessingFailures:number; recentRetryExhaustions:number; recentFinalLeaseExpiries:number;
  recentProcessingDeadlineFailures:number; lastProcessingFailureAt:Date|null; failureWindowSeconds:number;
  reclaimable:number; cleanupDue:number; cleanupLate:number; warning:number; critical:number;
};

// Keep this predicate identical to chat_attachment_expiry. All filters use one
// statement clock, even if a worker commits a claim during the aggregate.
export const queueSql=`
WITH live AS (
  SELECT status, attempts, due, expires, received, reason, approved, "failureRecordedAt", statement_timestamp() AS at,
         extract(epoch FROM statement_timestamp()-received) AS age,
         extract(epoch FROM expires-received) AS lifetime
  FROM chat_room_attachment WHERE "messageId" IS NULL AND cleaned IS NULL
), jobs AS (
  SELECT *, status IN ('queued','scanning') AS processing,
    status IN ('queued','scanning') AND attempts<3 AND due<=at AND expires>at AS eligible,
    status='scanning' AND due<=at AS abandoned,
    status IN ('expired','rejected') AS terminal
  FROM live
), current_queue AS (
SELECT count(*)::int AS outstanding,
  count(*) FILTER(WHERE status='reserved' AND expires>at)::int AS reserved,
  count(*) FILTER(WHERE status='uploading' AND expires>at)::int AS uploading,
  count(*) FILTER(WHERE status='ready' AND expires>at)::int AS ready,
  count(*) FILTER(WHERE status='queued' AND expires>at)::int AS queued,
  count(*) FILTER(WHERE eligible)::int AS eligible,
  count(*) FILTER(WHERE status='scanning' AND due>at AND expires>at)::int AS scanning,
  floor(max(age) FILTER(WHERE eligible))::int AS "oldestSeconds",
  count(*) FILTER(WHERE eligible AND age>=least($1::numeric,lifetime*0.4))::int AS warning,
  count(*) FILTER(WHERE eligible AND age>=least($2::numeric,lifetime*0.9))::int AS critical,
  count(*) FILTER(WHERE status='queued' AND attempts>0 AND due>at AND expires>at)::int AS retrying,
  count(*) FILTER(WHERE processing AND reason='service' AND attempts>=2 AND expires>at)::int AS repeated,
  count(*) FILTER(WHERE attempts=3 AND (abandoned OR (status='rejected' AND reason='service'
    AND ("failureRecordedAt" IS NULL OR "failureRecordedAt">at-$5::int*interval '1 second'))))::int AS exhausted,
  count(*) FILTER(WHERE abandoned)::int AS "expiredLeases",
  count(*) FILTER(WHERE abandoned AND due<=at-$3::int*interval '1 second')::int AS "staleLeases",
  count(*) FILTER(WHERE processing AND expires>at AND age*100>=lifetime*$4::numeric)::int AS "approachingExpiry",
  count(*) FILTER(WHERE processing AND expires<=at)::int AS overdue,
  count(*) FILTER(WHERE status='expired' AND received IS NOT NULL AND approved IS NULL
    AND expires<=at)::int AS "expiredUnapproved",
  count(*) FILTER(WHERE (terminal AND greatest(expires,due)<at-interval '6 minutes')
    OR (NOT terminal AND expires<at-interval '1 minute'))::int AS "cleanupLate",
  count(*) FILTER(WHERE status='expired' OR expires<=at)::int AS expired,
  count(*) FILTER(WHERE terminal OR expires<=at OR (abandoned AND attempts=3))::int AS reclaimable,
  count(*) FILTER(WHERE terminal AND greatest(expires,due)<at-interval '5 minutes')::int AS "cleanupDue"
FROM jobs
), recent AS (
  SELECT count(*)::int AS "recentProcessingFailures",
    count(*) FILTER(WHERE "processingFailure"='retry_exhausted')::int AS "recentRetryExhaustions",
    count(*) FILTER(WHERE "processingFailure"='final_lease_expired')::int AS "recentFinalLeaseExpiries",
    count(*) FILTER(WHERE "processingFailure"='processing_deadline_exceeded')::int AS "recentProcessingDeadlineFailures",
    max("failureOccurredAt") AS "lastProcessingFailureAt", $5::int AS "failureWindowSeconds"
  FROM chat_room_attachment
  WHERE "failureRecordedAt">statement_timestamp()-$5::int*interval '1 second'
)
SELECT * FROM current_queue CROSS JOIN recent`;

export const queueParams=(s:Settings)=>[s.warning,s.critical,s.grace,s.expiryPercent,s.failureWindow];

export async function readQueue(url:string,s:Settings,signal:AbortSignal){
  const connection=new URL(url);
  if(!["postgres:","postgresql:"].includes(connection.protocol)||!connection.hostname)throw Error();
  for(const key of ["statement_timeout","query_timeout","lock_timeout"])
    connection.searchParams.set(key,String(s.timeout));
  connection.searchParams.set("connect_timeout",String(Math.ceil(s.timeout/1000)));
  const client=new Client({connectionString:connection.href,connectionTimeoutMillis:s.timeout,
    application_name:"attachment-status"});
  client.on("error",()=>{}); // pg can also emit during disconnect. Never print driver diagnostics.
  const close=()=>client.end().catch(()=>{});
  signal.throwIfAborted();
  signal.addEventListener("abort",close,{once:true});
  try{
    await client.connect();
    signal.throwIfAborted();
    return (await client.query<Queue>(queueSql,queueParams(s))).rows[0];
  }finally{
    signal.removeEventListener("abort",close);
    await close();
  }
}
