import { createCipheriv,createDecipheriv,createHmac,randomBytes } from "node:crypto";
import { getMessagingActorIdentity,type TrustedMessagingActor } from "../messaging/actor";
import { roomReadAccessSql,unblockedRoomIdentitySql } from "../../../shared/server/room-read-access-sql";
import { roomMessageNotRemovedSql } from "../../../shared/server/room-message-visibility-sql";
import { maximumMentionRecipients,safeMentionLabel,validMentions,mentionMarker,type MentionView } from "../../../shared/chat-room-mentions";
import {roomPresenceDisplayName} from "../../../shared/room-occupancy";
import type {ChatRoomTransaction} from "./transactions";
import {ChatRoomError} from "./types";

export function mentionSettings(){
  const read=(name:string,fallback:number,max:number)=>{
    const raw=process.env[name]??String(fallback);
    return /^[1-9]\d{0,2}$/.test(raw)&&Number(raw)<=max?Number(raw):0;
  };
  const maximum=read("CHAT_MESSAGE_MAX_MENTIONS",maximumMentionRecipients,maximumMentionRecipients),limit=read("CHAT_MENTION_SUGGESTION_LIMIT",10,10),
    searches=read("CHAT_MENTION_SEARCH_REQUEST_LIMIT",60,300),budget=read("CHAT_MENTION_RECIPIENT_LIMIT",30,300);
  return {recipientLimit:Math.min(maximum,budget),limit,searches,budget,enabled:process.env.CHAT_MESSAGE_MENTIONS_ENABLED==="true" && Math.min(maximum,limit,searches,budget)>0};
}
export class MentionBudgetError extends ChatRoomError {
  constructor(readonly retryAfter:number){super("MENTION_LIMIT");}
}
const unavailable=():never=>{throw new ChatRoomError("MENTION_UNAVAILABLE");};
type Candidate={id:string;userId:string;admission:string;generation:string;label:string};
type Claim=Candidate & {expires:number;senderAdmission:string;senderGeneration:string};
type Stored={at:number;id:string;admission:string};
export type DecodedMentions={claims:Claim[];spans:Stored[];plain:string};

// Bound work before filtering. Never look beyond the viewer's admitted
// history or expose a membership list, occupancy status or a total.
export const mentionCandidatesSql=`WITH recent AS MATERIALIZED (
 SELECT id,"senderIdentityId","messageSequence" FROM chat_room_message
 WHERE "roomId"=$1 AND "messageSequence">=$2::bigint ORDER BY "messageSequence" DESC LIMIT 256
), authors AS (
 SELECT recent."senderIdentityId" AS id,max(recent."messageSequence") AS latest
 FROM recent WHERE ${roomMessageNotRemovedSql("recent")} GROUP BY recent."senderIdentityId"
)
SELECT i.id,u.id AS "userId",left(btrim(u.name),100) AS label,m."membershipGeneration"::text AS generation,
 to_char(m."joinedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS admission
FROM authors a JOIN chat_room r ON r.id=$1
JOIN chat_room_member m ON m."roomId"=r.id AND m."identityId"=a.id
JOIN messaging_identity i ON i.id=a.id JOIN "user" u ON u.id=i."userId"
JOIN messaging_profile p ON p."userId"=u.id
LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
LEFT JOIN "user" owner ON owner.id=oi."userId" LEFT JOIN messaging_profile op ON op."userId"=owner.id
WHERE a.latest>=m."historyStartSequence" AND ${unblockedRoomIdentitySql("i.id","$3::uuid")}
 AND ${roomReadAccessSql({room:"r",member:"m",user:"u",profile:"p",owner:"owner",ownerProfile:"op",identity:'m."identityId"'})}
ORDER BY a.latest DESC`;
const normalize=(label:string)=>label.normalize("NFKC").toLowerCase().replace(/\s+/gu," ").trim();
export async function candidates(tx:ChatRoomTransaction){
  const rows=(await tx.client.query<Candidate>(mentionCandidatesSql,[tx.context.room!.id,tx.context.membership!.historyStartSequence,tx.actor.identityId])).rows;
  for(const row of rows)row.label=roomPresenceDisplayName(row.label);
  const seen=new Set<string>(),duplicates=new Set<string>();
  for(const row of rows)if(safeMentionLabel(row.label)){
    const key=normalize(row.label);
    if(seen.has(key))duplicates.add(key);
    seen.add(key);
  }
  return rows.filter(row=>row.label!=="Room member"&&safeMentionLabel(row.label)&&!duplicates.has(normalize(row.label)));
}

// The opaque equality tag is stable only within one account/session/room.
// It lets an uncertain attempt recognise a fresh selection of the same admission.
export function mentionCodec(secret:string,actor:TrustedMessagingActor,roomId:string){
  if(secret.length<32)throw new ChatRoomError("UNAVAILABLE");
  const derive=(purpose:string)=>createHmac("sha256",secret).update(JSON.stringify(["room-mention-v1",purpose,getMessagingActorIdentity(actor),roomId])).digest();
  const key=derive("seal"),tagKey=derive("compare");
  const tag=(c:Claim)=>createHmac("sha256",tagKey).update(JSON.stringify([c.senderAdmission,c.id,c.admission])).digest("base64url");
  function seal(c:Claim){
    const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",key,iv),id=tag(c);
    cipher.setAAD(Buffer.from(id));
    const data=Buffer.concat([cipher.update(JSON.stringify(c)),cipher.final()]);
    return id+"."+Buffer.concat([iv,cipher.getAuthTag(),data]).toString("base64url");
  }
  function open(reference:string):Claim{
    try{
      const [id,text]=reference.split("."),data=Buffer.from(text,"base64url");
      if(data.toString("base64url")!==text)return unavailable();
      const cipher=createDecipheriv("aes-256-gcm",key,data.subarray(0,12));
      cipher.setAAD(Buffer.from(id));cipher.setAuthTag(data.subarray(12,28));
      const claim:Claim=JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString());
      return tag(claim)===id?claim:unavailable();
    }catch{return unavailable();}
  }
  return {
    async suggest(tx:ChatRoomTransaction,query:string,limit:number){
      const settings=mentionSettings(),member=tx.context.membership!;
      if(!settings.enabled)return unavailable();
      return (await candidates(tx)).filter(row=>row.id!==tx.actor.identityId && normalize(row.label).includes(normalize(query)))
        .slice(0,Math.min(limit,settings.limit)).map(row=>({label:row.label,reference:seal({...row,senderAdmission:member.joinedAt,
          senderGeneration:member.membershipGeneration,expires:tx.context.now+600_000})}));
    },
    decode(body:string,input:unknown):DecodedMentions|undefined{
      if(!validMentions(body,input,false))throw new ChatRoomError("INVALID_INPUT");
      if(!input.length)return;
      const claims=input.map(m=>open(m.reference));
      const spans=input.map(({start},index)=>({at:[...body.slice(0,start)].length,id:claims[index].id,admission:claims[index].admission}));
      const plain=input.reduceRight((text,m)=>text.slice(0,m.start)+text.slice(m.end),body);
      return {claims,spans,plain};
    }
  };
}

export const mentionBudgetSql=`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now)
 SELECT cardinality("mentionRecipients") AS cost,
 ceil(extract(epoch FROM ("createdAt"+interval '60 seconds'-(SELECT now FROM moment))))::int AS wait
 FROM chat_room_message WHERE "senderIdentityId"=$1 AND cardinality("mentionRecipients")>0
 AND "createdAt">(SELECT now FROM moment)-interval '60 seconds' ORDER BY "createdAt" DESC LIMIT $2`;
export async function validateNewMentions(tx:ChatRoomTransaction,decoded:DecodedMentions,now:number){
  const settings=mentionSettings(),member=tx.context.membership!,cost=new Set(decoded.claims.map(c=>c.id)).size;
  if(!settings.enabled || cost>settings.recipientLimit)return unavailable();
  const current=new Map((await candidates(tx)).map(row=>[row.id,row]));
  for(const c of decoded.claims){
    const row=current.get(c.id);
    if(!row || c.id===tx.actor.identityId || c.senderAdmission!==member.joinedAt || c.senderGeneration!==member.membershipGeneration ||
       row.admission!==c.admission || row.generation!==c.generation || row.label!==c.label || row.userId!==c.userId || c.expires<=now)return unavailable();
  }
  // Caller holds the account-scoped content lock even with optional spam controls off.
  const rows=(await tx.client.query<{cost:number;wait:number}>(mentionBudgetSql,[tx.actor.identityId,settings.budget])).rows;
  let total=cost;
  for(const row of rows)if((total+=row.cost)>settings.budget)throw new MentionBudgetError(Math.max(1,row.wait));
}

export async function mentionViews(tx:ChatRoomTransaction,rows:readonly {id:string;spans:Stored[]}[],messages:readonly {id:string;body:string;removed?:boolean}[]){
  const result=new Map<string,MentionView[]>();
  if(!rows.some(row=>row.spans?.length))return result;
  const visible=new Map((await candidates(tx)).map(row=>[row.id,row]));
  const bodies=new Map(messages.filter(m=>!m.removed).map(m=>[m.id,m.body]));
  for(const row of rows){
    const body=bodies.get(row.id);
    if(!body || !row.spans.length)continue;
    const points=[...body];
    result.set(row.id,row.spans.map(({at,id,admission})=>{
      const person=visible.get(id),start=points.slice(0,at).join("").length;
      const own=id===tx.actor.identityId && tx.context.membership!.joinedAt===admission;
      return {start,end:start+mentionMarker.length,label:own?"You":person?.admission===admission?person.label:"Participant",isCurrentUser:own};
    }));
  }
  return result;
}
