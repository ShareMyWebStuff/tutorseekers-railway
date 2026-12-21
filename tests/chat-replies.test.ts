import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {createRoomChatController,RoomChatRequestError,type ChatTransport,type ChatAttempt} from "../src/components/chat-messages/controller";
import {createRoomSearchController,type SearchTransport} from "../src/components/chat-messages/search-controller";
import {createRoomChatTransport,isRoomChatMessage} from "../src/components/chat-messages/transport";
import {RoomMessageHistory} from "../src/components/chat-messages/message-history";
import {roomReplyPreview,isRoomReplyQuote,type RoomReplyQuote} from "../shared/chat-room-replies";
import {roomRepliesEnabled} from "../src/lib/chat-rooms/reply-policy";
import type {RoomChatMessage,RoomChatRoom,RoomMessagePage,RoomMessageVisibility} from "../src/lib/chat-rooms/message-types";
import type {RoomSearchWindow} from "../src/lib/chat-rooms/search-types";
const room:RoomChatRoom={id:randomUUID(),name:"Fictional room",description:null,subject:null,educationLevel:null,rules:null,visibility:"public",audience:"adults",status:"active",postingMode:"all_members",expiresAt:null,activeMembers:3,maxMembers:30,canSend:true,canLeave:true,canManage:false,readOnlyMessage:null,repliesEnabled:true};
const message=(body="Original",own=false):RoomChatMessage=>({id:randomUUID(),body,createdAt:"2026-12-21T10:00:00.000Z",displayName:"Fictional participant",isOwnMessage:own,moderationRevision:"0"});
const original=message(),other=message("Other original"),quote=(m=original):Extract<RoomReplyQuote,{status:"available"}>=>({status:"available",id:m.id,displayName:m.displayName,preview:roomReplyPreview(m.body),moderationRevision:m.moderationRevision??"0"}),child={...message("Authored answer"),replyTo:quote()};
const page=(items:readonly RoomChatMessage[]=[original,other,child]):RoomMessagePage=>({items,room,visibilityKey:"same",direction:"initial",olderCursor:null,newerCursor:"after",rangeBeforeCursor:"before",rangeAfterCursor:"after",hasMoreNewer:false});
const deferred=<T>()=>{let resolve!:(v:T)=>void,reject!:(e:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
function fixture(t:{after:(fn:()=>void)=>void},items:readonly RoomChatMessage[]=[original,other,child]){
 let send:ChatTransport["send"]=async()=>({message:{...message("Answer",true),replyTo:quote()},idempotent:false}),authority:ChatTransport["authority"]=async(ids,_signal,id)=>({allowedIds:ids,room,visibilityKey:"same",...(id?{replyTarget:quote(id===other.id?other:original)}:{})});
 const attempts:ChatAttempt[]=[],c=createRoomChatController({context:"opaque",departure:null,room,page:page(items)},{read:async()=>({...page([]),direction:"newer"}),authority:(...args)=>authority(...args),send:(attempt,signal)=>{attempts.push(attempt);return send(attempt,signal);}},randomUUID);
 t.after(()=>c.stop());return{c,attempts,send:(v:typeof send)=>{send=v;},authority:(v:typeof authority)=>{authority=v;}};
}
test("quote previews compact Unicode whitespace and limit code points without HTML interpretation",()=>{
 const body="  <script>fictional</script>\n\t"+"\u{1f600} algebra ".repeat(100),preview=roomReplyPreview(body);
 assert.equal([...preview].length,160);assert(!/[\r\n\t]/.test(preview));assert(preview.startsWith("<script>"));assert(isRoomReplyQuote({...quote(),preview}));
 for(const value of[{status:"unavailable",id:original.id},{...quote(),email:"secret"},{...quote(),preview:"a".repeat(161)},{...quote(),displayName:"a".repeat(101)},{...quote(),moderationRevision:"9223372036854775808"},{...quote(),id:"bad"}])assert(!isRoomReplyQuote(value));
 assert(isRoomReplyQuote({status:"unavailable"}));assert(!isRoomChatMessage({...child,removed:true}));
});
test("reply creation flag defaults off, validates strictly and does not control stored quote parsing",()=>{
 const prior=process.env.CHAT_MESSAGE_REPLIES_ENABLED;try{delete process.env.CHAT_MESSAGE_REPLIES_ENABLED;assert(!roomRepliesEnabled());process.env.CHAT_MESSAGE_REPLIES_ENABLED="true";assert(roomRepliesEnabled());process.env.CHAT_MESSAGE_REPLIES_ENABLED="false";assert(!roomRepliesEnabled());process.env.CHAT_MESSAGE_REPLIES_ENABLED="yes";assert.throws(roomRepliesEnabled);assert(isRoomChatMessage(child));}finally{if(prior===undefined)delete process.env.CHAT_MESSAGE_REPLIES_ENABLED;else process.env.CHAT_MESSAGE_REPLIES_ENABLED=prior;}
});
test("quoted text is escaped and unavailable quotes contain no interactive target",()=>{
 const html=renderToStaticMarkup(createElement(RoomMessageHistory,{clock:null,messages:[{...child,replyTo:{...quote(),preview:"<script>alert(1)</script>"}}],viewOriginal:()=>undefined}));assert(html.includes("&lt;script&gt;"));assert(!html.includes("<script>"));
 const hidden=renderToStaticMarkup(createElement(RoomMessageHistory,{clock:null,messages:[{...child,replyTo:{status:"unavailable"}}],viewOriginal:()=>undefined}));assert(hidden.includes("Original message unavailable"));assert(!hidden.includes(original.id));
});
test("select, switch and cancel preserve a draft; replies to own messages and replies select their authored bodies",async t=>{
 const f=fixture(t);await f.c.verify();f.c.setDraft("Keep this draft");for(const m of[original,{...other,isOwnMessage:true},child]){assert(f.c.selectReply(m));assert.equal(f.c.getSnapshot().replyTarget?.id,m.id);assert.equal(f.c.getSnapshot().replyTarget?.preview,m.body);assert.equal(f.c.getSnapshot().draft,"Keep this draft");}f.c.cancelReply();assert.equal(f.c.getSnapshot().replyTarget,null);assert.equal(f.c.getSnapshot().draft,"Keep this draft");
});
test("unknown retry retains its exact target while same-body newer selection and draft survive",async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Same text");f.send(async()=>{throw new TypeError("lost");});await f.c.send();const first=f.attempts[0];assert.equal(first.replyToMessageId,original.id);assert(!("preview"in first));
 f.c.selectReply(other);const held=deferred<Awaited<ReturnType<ChatTransport["send"]>>>();f.send(()=>held.promise);const retry=f.c.retry(first.id);held.resolve({message:child,idempotent:true});await retry;assert.deepEqual(f.attempts[1],first);assert.equal(f.c.getSnapshot().draft,"Same text");assert.equal(f.c.getSnapshot().replyTarget?.id,other.id);
 f.send(async()=>({message:{...child,id:randomUUID()},idempotent:false}));await f.c.send();assert.notEqual(f.attempts[2].id,first.id);assert.equal(f.attempts[2].replyToMessageId,other.id);
});
test("selection changes during an in-flight acknowledgement preserve even identical newer draft text",async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Same text");const held=deferred<Awaited<ReturnType<ChatTransport["send"]>>>();f.send(()=>held.promise);const work=f.c.send();f.c.selectReply(other);held.resolve({message:child,idempotent:false});await work;assert.equal(f.c.getSnapshot().draft,"Same text");assert.equal(f.c.getSnapshot().replyTarget?.id,other.id);
});
test("accepted reply clears only its matching selection and draft",async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Answer");await f.c.send();assert.equal(f.c.getSnapshot().draft,"");assert.equal(f.c.getSnapshot().replyTarget,null);
});
test("content rejection retains a valid selection; missing target requires explicit cancellation with no ordinary fallback",async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Answer");f.send(async()=>{throw new RoomChatRequestError(400,"CONTENT_CONTACT");});await f.c.send();assert.equal(f.c.getSnapshot().replyTarget?.id,original.id);
 f.send(async()=>{throw new RoomChatRequestError(400,"REPLY_TARGET_UNAVAILABLE");});await f.c.send();assert(f.c.getSnapshot().replyInvalidated);assert.equal(f.c.getSnapshot().replyTarget,null);await f.c.send();assert.equal(f.attempts.length,2);assert.equal(f.c.getSnapshot().draft,"Answer");f.c.cancelReply();f.send(async()=>({message:message("Answer",true),idempotent:false}));await f.c.send();assert(!f.attempts[2].replyToMessageId);
});
test("old target rejection cannot clear a newer selection",async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Answer");const held=deferred<Awaited<ReturnType<ChatTransport["send"]>>>();f.send(()=>held.promise);const work=f.c.send();f.c.selectReply(other);held.reject(new RoomChatRequestError(400,"REPLY_TARGET_UNAVAILABLE"));await work;assert.equal(f.c.getSnapshot().replyTarget?.id,other.id);assert(!f.c.getSnapshot().replyInvalidated);
});
for(const removed of[true,false])test(`parent moderation outside the retained page hides quotes and selection (removed=${removed})`,async t=>{
 const f=fixture(t,[child]);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Kept");f.c.moderated({messageId:original.id,revision:"1",removed});assert.deepEqual(f.c.getSnapshot().messages[0].replyTo,{status:"unavailable"});assert.equal(f.c.getSnapshot().messages[0].body,child.body);assert.equal(f.c.getSnapshot().replyTarget,null);assert(f.c.getSnapshot().replyInvalidated);assert.equal(f.c.getSnapshot().draft,"Kept");
});
test("a late acknowledgement cannot restore a quote removed after submission",async t=>{
 const f=fixture(t,[child]);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Answer");const held=deferred<Awaited<ReturnType<ChatTransport["send"]>>>();f.send(()=>held.promise);const work=f.c.send();f.c.moderated({messageId:original.id,revision:"1",removed:true});held.resolve({message:{...child,id:randomUUID()},idempotent:false});await work;assert(f.c.getSnapshot().ownMessages.every(m=>m.replyTo?.status!=="available"));assert(f.c.getSnapshot().replyInvalidated);
});
test("selected original outside retained history is checked by the existing bounded authority request",async t=>{
 const f=fixture(t,[child]);await f.c.verify();f.c.selectReply(original);let requested:string|undefined;f.authority(async(ids,_s,id)=>{requested=id;assert.deepEqual(ids,[child.id]);return{allowedIds:ids,room,visibilityKey:"same",updatedMessages:[child],replyTarget:{status:"unavailable"}};});await f.c.verify();assert.equal(requested,original.id);assert(f.c.getSnapshot().replyInvalidated);assert.equal(f.c.getSnapshot().messages[0].body,child.body);
});
test("late selection authority cannot replace a newer original",async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);const held=deferred<RoomMessageVisibility>();f.authority(()=>held.promise);const work=f.c.reconcileLive();assert(f.c.selectReply(other));held.resolve({allowedIds:[original.id,other.id,child.id],room,visibilityKey:"same",replyTarget:{status:"unavailable"}});await work;assert.equal(f.c.getSnapshot().replyTarget?.id,other.id);
});
for(const action of["conceal","temporary","deny"]as const)test(`${action} conceals reply preview and cannot keep unchecked quoted text`,async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Kept");f.c[action]();assert.equal(f.c.getSnapshot().replyTarget,null);assert(f.c.getSnapshot().messages.every(m=>m.replyTo?.status!=="available"));if(action!=="deny")assert.equal(f.c.getSnapshot().draft,"Kept");
});
test("flag-off or read-only authority offers no reply selection",async t=>{
 const f=fixture(t);f.authority(async ids=>({allowedIds:ids,room:{...room,repliesEnabled:false},visibilityKey:"same"}));await f.c.verify();assert(!f.c.selectReply(original));f.authority(async ids=>({allowedIds:ids,room:{...room,canSend:false},visibilityKey:"same"}));await f.c.verify();assert(!f.c.selectReply(original));
});
const window:RoomSearchWindow={targetId:child.id,items:[child],olderCursor:"older",newerCursor:"newer"};
function searchFixture(t:{after:(fn:()=>void)=>void},extra:Partial<SearchTransport>={}){const c=createRoomSearchController({search:async()=>({items:[],cursor:null}),context:async()=>window,...extra});t.after(()=>c.dispose());c.setReady(true);return c;}
test("quote-only invalidation preserves historical children, cursors and accepted navigation revision",async t=>{
 const c=searchFixture(t);await c.view(child.id);const revision=c.getSnapshot().navigationRevision;c.moderated(original.id);assert.equal(c.getSnapshot().window?.items[0].body,child.body);assert.deepEqual(c.getSnapshot().window?.items[0].replyTo,{status:"unavailable"});assert.equal(c.getSnapshot().window?.olderCursor,"older");assert.equal(c.getSnapshot().navigationRevision,revision);c.clear();assert.equal(c.getSnapshot().navigationRevision,revision);
});
test("a loaded historical original can be withdrawn without withdrawing its authorised quoted child",async t=>{
 const c=searchFixture(t,{context:async()=>({...window,targetId:original.id,items:[original,child]})});await c.view(original.id);c.moderated(original.id);assert.deepEqual(c.getSnapshot().window?.items.map(m=>m.id),[child.id]);assert.equal(c.getSnapshot().selectedId,null);assert.equal(c.getSnapshot().window?.items[0].body,child.body);assert.deepEqual(c.getSnapshot().window?.items[0].replyTo,{status:"unavailable"});
});
test("restored historical quotes require fresh projection without consuming context navigation or moving focus",async t=>{
 let contexts=0,checks=0;const c=searchFixture(t,{context:async()=>{contexts++;return window;},revalidate:async(ids,target)=>{checks++;assert.deepEqual(ids,[child.id]);assert.equal(target,child.id);return{allowedIds:ids,room,visibilityKey:"same",updatedMessages:[child],replyTarget:quote(child)};}});await c.view(child.id);c.moderated(original.id);const revision=c.getSnapshot().navigationRevision;await c.refreshWindow();assert.equal(c.getSnapshot().window?.items[0].replyTo?.status,"available");assert.equal(contexts,1);assert.equal(checks,1);assert.equal(c.getSnapshot().navigationRevision,revision);assert(c.getSnapshot().readPaused);
});
test("historical restoration is coalesced and an obsolete response cannot restore after authority loss",async t=>{
 const held=deferred<RoomMessageVisibility>();let checks=0;const c=searchFixture(t,{revalidate:()=>{checks++;return held.promise;}});await c.view(child.id);const work=c.refreshWindow();for(let i=0;i<30;i++)void c.refreshWindow();assert.equal(checks,1);c.setReady(false);held.resolve({allowedIds:[child.id],room,visibilityKey:"same",updatedMessages:[child],replyTarget:quote(child)});await work;await Promise.resolve();assert.equal(checks,1);assert.equal(c.getSnapshot().window,null);
});
test("quoted navigation uses the same cancellation and cooldown as search-result navigation",async t=>{
 let calls=0;const held=deferred<RoomSearchWindow>();const c=searchFixture(t,{context:async()=>{calls++;if(calls===1)return held.promise;throw new RoomChatRequestError(429,"RATE_LIMITED",30000);}});const old=c.view(original.id);c.cancelNavigation();held.resolve({...window,targetId:original.id});assert.equal(await old,false);assert.equal(c.getSnapshot().window,null);assert.equal(await c.view(other.id),false);assert(c.getSnapshot().limited);await c.view(child.id);assert.equal(calls,2);
});
test("a retired quote completion cannot own the error or selection state of a newer navigation",async t=>{
 const held=deferred<RoomSearchWindow>();let calls=0;const c=searchFixture(t,{context:async()=>++calls===1?held.promise:Promise.reject(new RoomChatRequestError(404,"MESSAGE_UNAVAILABLE"))});
 const old=c.view(original.id,undefined,true),owner=c.navigationEpoch();await c.view(other.id,undefined,true);assert.notEqual(c.navigationEpoch(),owner);assert.equal(c.getSnapshot().unavailableId,other.id);held.resolve({...window,targetId:original.id});assert.equal(await old,false);assert.notEqual(c.navigationEpoch(),owner);assert.equal(c.getSnapshot().unavailableId,other.id);
});
test("transport sends only authored body and reply ID, and rejects hidden or mismatched target metadata",async t=>{
 const prior=globalThis.fetch;t.after(()=>{globalThis.fetch=prior;});const bodies:unknown[]=[];globalThis.fetch=async(_url,init)=>{bodies.push(JSON.parse(String(init?.body)));return Response.json({ok:true,result:{message:child,idempotent:false}});};
 const transport=createRoomChatTransport(room.id,"opaque"),signal=new AbortController().signal,attempt={id:randomUUID(),body:"Answer",replyToMessageId:original.id};await transport.send(attempt,signal);assert.deepEqual(bodies[0],{clientMessageId:attempt.id,body:attempt.body,replyToMessageId:original.id});
 for(const replyTarget of[{status:"unavailable",id:original.id},quote(other),{...quote(),privateId:"secret"}]){globalThis.fetch=async()=>Response.json({ok:true,result:{allowedIds:[],room,visibilityKey:"same",replyTarget}});await assert.rejects(transport.authority([],signal,original.id),e=>e instanceof RoomChatRequestError&&e.status===503);}
});
test("target-specific navigation denial preserves other authorised historical children and hides the affected quote",async t=>{
 let fail=false;const c=searchFixture(t,{context:async()=>{if(fail)throw new RoomChatRequestError(404,"MESSAGE_UNAVAILABLE");return window;}});await c.view(child.id);fail=true;assert.equal(await c.view(original.id,undefined,true),false);assert.equal(c.getSnapshot().unavailableId,original.id);assert.equal(c.getSnapshot().window?.items[0].body,child.body);assert.deepEqual(c.getSnapshot().window?.items[0].replyTo,{status:"unavailable"});assert.equal(c.getSnapshot().selectedId,child.id);
});
test("unavailable-original fencing preserves authorised live children and newer draft while retiring only its selection",async t=>{
 const f=fixture(t);await f.c.verify();f.c.selectReply(original);f.c.setDraft("Keep my answer");f.c.originalUnavailable(original.id);assert(!f.c.getSnapshot().messages.some(m=>m.id===original.id));assert.equal(f.c.getSnapshot().messages.find(m=>m.id===child.id)?.body,child.body);assert.deepEqual(f.c.getSnapshot().messages.find(m=>m.id===child.id)?.replyTo,{status:"unavailable"});assert(f.c.getSnapshot().replyInvalidated);assert.equal(f.c.getSnapshot().draft,"Keep my answer");
});
test("repeated restore hints occupy one follow-up authority operation and release all work",async t=>{
 const held=deferred<RoomMessageVisibility>();let calls=0;const value:RoomMessageVisibility={allowedIds:[child.id],room,visibilityKey:"same",updatedMessages:[child],replyTarget:quote(child)};
 const c=searchFixture(t,{revalidate:()=>++calls===1?held.promise:Promise.resolve(value)});await c.view(child.id);const first=c.refreshWindow();for(let i=0;i<100;i++)void c.refreshWindow();held.resolve(value);await first;for(let i=0;i<10;i++)await Promise.resolve();assert.equal(calls,2);assert.equal(c.getSnapshot().contextBusy,false);assert.equal(c.getSnapshot().window?.items[0].replyTo?.status,"available");
});

type SendResult = Awaited<ReturnType<ChatTransport["send"]>>;
const lost: ChatTransport["send"] = async () => { throw new TypeError("lost response"); };
const acknowledged = (idempotent = true): ChatTransport["send"] => async attempt => ({
  idempotent, message: {...message(attempt.body,true), ...(attempt.replyToMessageId ? {replyTo:quote(attempt.replyToMessageId === other.id ? other : original)} : {})},
});
const invalidate = (f:ReturnType<typeof fixture>) => {
  assert(f.c.selectReply(original));
  f.c.moderated({messageId:original.id,revision:"1",removed:true});
  assert(f.c.getSnapshot().replyInvalidated);
};

for (const outcome of ["replay","accepted","rejected","lost","dismiss"] as const) {
  for (const newer of ["New","Old"]) test(`R43 ${outcome} of ordinary attempt cannot unlock invalidated ${newer} draft`, async t => {
    const f = fixture(t);
    await f.c.verify();
    f.c.setDraft("Old"); f.send(lost); await f.c.send();
    const first = f.attempts[0];
    assert.deepEqual(first,{id:first.id,body:"Old"});
    assert.deepEqual(f.c.getSnapshot().failed,[first]);
    invalidate(f);
    f.c.setDraft("Editing"); f.c.setDraft(newer);
    if (outcome === "dismiss") f.c.dismissFailed(first.id);
    else {
      f.send(outcome === "lost" ? lost : outcome === "rejected" ? async () => { throw new RoomChatRequestError(400,"INVALID_INPUT"); } : acknowledged(outcome === "replay"));
      await f.c.retry(first.id);
    }
    await f.c.verify();
    assert.equal(f.c.getSnapshot().draft,newer);
    assert.equal(f.c.getSnapshot().replyTarget,null);
    assert(f.c.getSnapshot().replyInvalidated);
    assert.deepEqual(f.c.getSnapshot().failed,["lost","rejected"].includes(outcome) ? [first] : []);
    await f.c.send();
    assert.deepEqual(f.attempts,outcome === "dismiss" ? [first] : [first,first]);
    if (outcome === "lost" || outcome === "rejected") f.c.dismissFailed(first.id);
    assert(f.c.getSnapshot().replyInvalidated);
    if (newer === "New") f.c.cancelReply(); else assert(f.c.selectReply(other));
    const count = f.attempts.length;
    f.send(acknowledged(false)); await f.c.send();
    assert.equal(f.attempts.length,count + 1);
    const next = f.attempts[count];
    assert.notEqual(next.id,first.id);
    assert.deepEqual(next,{id:next.id, body:newer, ...(newer === "New" ? {} : {replyToMessageId:other.id})});
  });
}
test("R43 arriving ordinary ACK after moderation cannot release the invalidated selection",async t=>{
  const f=fixture(t), held=deferred<SendResult>();
  await f.c.verify(); f.c.setDraft("Old"); f.send(()=>held.promise);
  const work=f.c.send(); invalidate(f); f.c.setDraft("New");
  held.resolve({message:message("Old",true),idempotent:false}); await work;
  await f.c.send();
  assert.equal(f.attempts.length,1); assert(f.c.getSnapshot().replyInvalidated); assert.equal(f.c.getSnapshot().draft,"New");
});

for (const change of ["reselect","other","switch back","ordinary","edit back","ordinary to reply"] as const) {
  for (const newer of ["Old","New"]) test(`R44 retry after ${change} preserves ${newer} composer and allocates a distinct next UUID`,async t=>{
    const f=fixture(t);
    await f.c.verify();
    const prior = change === "ordinary to reply" ? undefined : original;
    if (prior) f.c.selectReply(prior);
    f.c.setDraft("Old"); f.send(lost); await f.c.send();
    const first=f.attempts[0];
    assert.deepEqual(first,{id:first.id,body:"Old",...(prior ? {replyToMessageId:prior.id} : {})});
    const target = change === "ordinary" ? undefined : change === "other" ? other : original;
    if (change === "reselect" || change === "ordinary") f.c.cancelReply();
    if (change === "switch back") f.c.selectReply(other);
    if (change === "edit back") f.c.setDraft("Temporary edit");
    else if (target) assert(f.c.selectReply(target));
    f.c.setDraft(newer);
    f.send(acknowledged());
    await f.c.retry(first.id);
    assert.deepEqual(f.attempts,[first,first]); assert.deepEqual(f.c.getSnapshot().failed,[]);
    assert.equal(f.c.getSnapshot().draft,newer); assert.equal(f.c.getSnapshot().replyTarget?.id,target?.id);
    assert(!f.c.getSnapshot().replyInvalidated);
    f.send(acknowledged(false)); await f.c.send();
    assert.equal(f.attempts.length,3);
    const next=f.attempts[2];
    assert.notEqual(next.id,first.id);
    assert.deepEqual(next,{id:next.id,body:newer,...(target?{replyToMessageId:target.id}:{})});
    assert.equal(f.c.getSnapshot().draft,""); assert.equal(f.c.getSnapshot().replyTarget,null);
  });
}
for (const error of [null,"REPLY_TARGET_UNAVAILABLE","REPLIES_DISABLED","INVALID_INPUT"]) {
  test(`R44 delayed ${error ?? "ACK"} cannot own a reselected original even with identical text`,async t=>{
    const f=fixture(t), held=deferred<SendResult>();
    await f.c.verify(); f.c.selectReply(original); f.c.setDraft("Old"); f.send(()=>held.promise);
    const work=f.c.send(); f.c.cancelReply(); f.c.selectReply(original); f.c.setDraft("New"); f.c.setDraft("Old");
    if (error) held.reject(new RoomChatRequestError(400,error)); else held.resolve({message:child,idempotent:false});
    await work;
    assert.equal(f.c.getSnapshot().draft,"Old"); assert.equal(f.c.getSnapshot().replyTarget?.id,original.id);
    assert(!f.c.getSnapshot().replyInvalidated); assert.equal(f.attempts.length,1);
  });
}
test("R44 ambiguous identical text requires explicit resolution, preserving independent failed attempts",async t=>{
  const f=fixture(t); await f.c.verify(); f.send(lost); f.c.setDraft("One"); await f.c.send();
  f.c.selectReply(original); f.c.setDraft("Two"); await f.c.send();
  const [first,second]=f.attempts;
  f.c.cancelReply(); f.c.selectReply(original); await f.c.send();
  assert.match(f.c.getSnapshot().error,/retry message.*dismiss reminder/i);
  assert.deepEqual(f.attempts,[first,second]);
  f.c.dismissFailed(first.id); assert.deepEqual(f.c.getSnapshot().failed,[second]);
  f.send(acknowledged()); await f.c.retry(second.id);
  assert.deepEqual(f.attempts,[first,second,second]); assert.equal(f.c.getSnapshot().draft,"Two");
  assert.equal(f.c.getSnapshot().replyTarget?.id,original.id);
});
for (const explicit of [true,false]) test(`R44 unchanged composer reuses exact attempt and clears on replay (explicit=${explicit})`,async t=>{
  const f=fixture(t); await f.c.verify(); f.c.selectReply(original); f.c.setDraft("Old"); f.send(lost); await f.c.send();
  const first=f.attempts[0]; f.send(acknowledged());
  if(explicit)await f.c.retry(first.id);else await f.c.send();
  assert.deepEqual(f.attempts,[first,first]); assert.equal(f.c.getSnapshot().draft,"");
  assert.equal(f.c.getSnapshot().replyTarget,null); assert.deepEqual(f.c.getSnapshot().failed,[]);
});
for (const reply of [true,false]) test(`R44 rejected text cannot silently inherit another target (reply=${reply})`,async t=>{
  const f=fixture(t), held=deferred<SendResult>(); await f.c.verify();
  if(reply) f.c.selectReply(original);
  f.c.setDraft("Rejected"); f.send(()=>held.promise); const work=f.c.send();
  f.c.setDraft("New"); f.c.selectReply(other); held.reject(new RoomChatRequestError(400,"INVALID_INPUT")); await work;
  f.c.setDraft(""); const id=f.attempts[0].id;
  assert(!f.c.restoreRejected(id)); assert.equal(f.c.getSnapshot().replyTarget?.id,other.id);
  assert.equal(f.c.getSnapshot().draft,""); f.c.cancelReply(); assert(f.c.restoreRejected(id));
  assert.equal(f.c.getSnapshot().draft,"Rejected"); assert.equal(f.c.getSnapshot().replyInvalidated,reply);
  if(reply)await f.c.send();
  assert.equal(f.attempts.length,1);
});

test("R45 offline live and provisional quotes stay hidden across HTTP refreshes and ordinary sends",async t=>{
  const f=fixture(t);
  await f.c.verify(); f.c.selectReply(original); f.c.setDraft("Provisional");
  f.send(acknowledged(false)); await f.c.send();
  const own=f.c.getSnapshot().ownMessages[0];
  assert.equal(own.replyTo?.status,"available");
  f.c.selectReply(original); f.c.setDraft("Protected draft");
  const before=f.c.getSnapshot();
  f.c.subscriptionChanged(false);
  const masked=()=>{
    const s=f.c.getSnapshot();
    assert.equal(s.access,"ready"); assert.equal(s.newerCursor,before.newerCursor);
    assert.deepEqual(s.messages.find(m=>m.id===child.id)?.replyTo,{status:"unavailable"});
    assert.deepEqual(s.ownMessages.find(m=>m.id===own.id)?.replyTo,{status:"unavailable"});
    assert.equal(s.replyTarget,null);
  };
  masked();
  assert(!f.c.selectReply(other)); assert(f.c.getSnapshot().replyInvalidated);
  f.authority(async ids=>({allowedIds:ids,room,visibilityKey:"same",updatedMessages:[own,child]}));
  await f.c.refresh(); masked(); await f.c.send();
  assert.equal(f.attempts.length,1); assert.equal(f.c.getSnapshot().draft,"Protected draft");
  f.c.cancelReply(); f.c.setDraft("Ordinary offline submission"); await f.c.send();
  masked(); assert.equal(f.attempts.length,2); assert.equal(f.attempts[1].replyToMessageId,undefined);
  f.c.subscriptionChanged(true); masked(); assert(!f.c.selectReply(original));
  await f.c.verify();
  assert.deepEqual(f.c.getSnapshot().ownMessages[0].replyTo,quote());
  assert.deepEqual(f.c.getSnapshot().messages.find(m=>m.id===child.id)?.replyTo,quote());
  assert.equal(f.c.getSnapshot().replyTarget,null); assert(!f.c.getSnapshot().replyInvalidated);
});

for(const outcome of ["removed","blocked by viewer","blocked by author","restored","unchanged"] as const) {
  test(`R45 delayed history cannot recover quotes across subscription replacement (${outcome})`,async t=>{
    const f=fixture(t,[child]), held=deferred<RoomMessageVisibility>();
    await f.c.verify(); f.c.selectReply(original); f.c.setDraft("Keep this");
    let calls=0;
    const visible=outcome==="restored" || outcome==="unchanged";
    const fresh=visible ? {...child,replyTo:{...quote(),moderationRevision:outcome==="restored"?"2":"0"}} : {...child,replyTo:{status:"unavailable" as const}};
    f.authority(async ids=>++calls===1?held.promise:{allowedIds:ids,room,visibilityKey:"same",updatedMessages:[fresh]});
    const work=f.c.reconcileLive(true);
    for(let i=0;i<50;i++){ f.c.subscriptionChanged(false); f.c.subscriptionChanged(true); }
    held.resolve({allowedIds:[child.id],room,visibilityKey:"same",updatedMessages:[child],replyTarget:quote()});
    await work;
    assert.equal(calls,1); assert.deepEqual(f.c.getSnapshot().messages[0].replyTo,{status:"unavailable"});
    assert(!f.c.getSnapshot().quotesReady);
    await f.c.verify(true);
    const s=f.c.getSnapshot();
    assert.equal(calls,2); assert.deepEqual(s.messages,[fresh]);
    assert(s.replyInvalidated); assert.equal(s.replyTarget,null); assert.equal(s.draft,"Keep this");
    await f.c.send(); assert.deepEqual(f.attempts,[]);
  });
}
for(const [status,code] of [[401,"AUTHENTICATION_REQUIRED"],[404,"NOT_AVAILABLE"],[409,"CONFLICT"]] as const) {
  test(`R45 reconnection after session or admission loss clears protected state (${code})`,async t=>{
    const f=fixture(t);
    await f.c.verify(); f.c.selectReply(original); f.c.setDraft("Sensitive draft");
    f.send(lost); await f.c.send(); f.c.subscriptionChanged(false);
    f.authority(async()=>{throw new RoomChatRequestError(status,code);});
    f.c.subscriptionChanged(true); await f.c.verify();
    const s=f.c.getSnapshot();
    assert.equal(s.access,"denied"); assert.equal(s.draft,""); assert.equal(s.replyTarget,null);
    assert.deepEqual([...s.messages,...s.ownMessages,...s.failed,...s.rejected],[]);
    f.c.subscriptionChanged(true); await f.c.retry(f.attempts[0].id); assert.equal(f.attempts.length,1);
  });
}
for(const established of [true,false]) test(`R45 disconnect discards protected context and aborts navigation (established=${established})`,async t=>{
  let calls=0, signal:AbortSignal|undefined;
  const held=deferred<RoomSearchWindow>();
  const c=searchFixture(t,{context:async(_id,_cursor,s)=>{
    signal=s;
    if(established && ++calls===1) return window;
    return held.promise;
  }});
  if(established){await c.view(child.id);assert.equal(c.getSnapshot().window?.items[0].replyTo?.status,"available");}
  const navigation=c.view(original.id,undefined,true);
  c.setReady(false); assert(signal?.aborted); assert.equal(c.getSnapshot().window,null);
  c.setReady(true); held.resolve({...window,targetId:original.id});
  assert.equal(await navigation,false);
  assert.equal(c.getSnapshot().window,null); assert(c.getSnapshot().readPaused);
  assert.equal(c.getSnapshot().selectedId,null); assert.equal(c.getSnapshot().contextBusy,false);
});

test("R45 late ACK after fresh reconciliation cannot replace a newly unavailable quote or unlock the editor",async t=>{
  const f=fixture(t,[child]), held=deferred<SendResult>();
  await f.c.verify(); f.c.selectReply(original); f.c.setDraft("Keep"); f.send(()=>held.promise);
  const work=f.c.send(); f.c.subscriptionChanged(false); f.c.subscriptionChanged(true);
  f.authority(async ids=>({allowedIds:ids,room,visibilityKey:"same",updatedMessages:[{...child,replyTo:{status:"unavailable"}}]}));
  await f.c.verify();
  held.resolve({message:child,idempotent:true}); await work;
  assert.deepEqual(f.c.getSnapshot().messages[0].replyTo,{status:"unavailable"});
  assert.deepEqual(f.c.getSnapshot().failed,[]); assert(f.c.getSnapshot().replyInvalidated);
  assert.equal(f.c.getSnapshot().draft,"Keep");
});

test("R45 initial HTTP load waits for a subscribed projection and duplicate connection signals preserve a fresh selection", async t=>{
  let checks = 0;
  const c = createRoomChatController({context:"opaque",departure:null,awaitSubscription:true},{
    read:async()=>page(),
    authority:async ids=>({allowedIds:ids,room,visibilityKey:"same"}),
    reconcile:async query=>{
      checks++;
      return {allowedIds:query.ids,updatedMessages:[child],page:page(),reset:false};
    },
    send:async()=>{throw Error("unexpected send");},
  });
  t.after(()=>c.stop());
  await c.verify();
  assert.equal(c.getSnapshot().access,"ready");
  assert.deepEqual(c.getSnapshot().messages.at(-1)?.replyTo,{status:"unavailable"});
  assert(!c.selectReply(original));
  c.subscriptionChanged(true);
  assert(!c.getSnapshot().quotesReady);
  await c.verify();
  assert.deepEqual(c.getSnapshot().messages.at(-1)?.replyTo,quote());
  assert(c.selectReply(original));
  c.subscriptionChanged(true);
  assert.deepEqual(c.getSnapshot().replyTarget,quote());
  assert(!c.getSnapshot().replyInvalidated);
  assert.equal(checks,2);
});
