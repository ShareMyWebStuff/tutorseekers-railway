import {test} from "node:test";
import {createRoomSearchController} from "../src/components/chat-messages/search-controller";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {editSelections,insertMention,mentionQuery} from "../src/components/chat-messages/mention-edit";
import {validMentions,mentionMarker,sameMentions} from "../shared/chat-room-mentions";
import {isRoomNotificationEvent,type RoomNotificationEvent} from "../shared/realtime/room-notification-events";
import {createGroupNotificationPresentation} from "../src/lib/chat-rooms/client/notification-presentation";
import {createRoomChatController,RoomChatRequestError,type ChatAttempt} from "../src/components/chat-messages/controller";
import type {RoomChatRoom,RoomMessagePage} from "../src/lib/chat-rooms/message-types";

const reference="a".repeat(43)+"."+"b".repeat(50),option={reference,label:"Alex"};
const span={start:0,end:12,reference};
test("mention boundaries guard literal syntax",()=>{
  for(const value of ["a@b","@media","@Override","@decorator","hello@email.test","1@2","x@"])assert.equal(mentionQuery(value,value.length),null);
  for(const value of ["@","\n@al","\u{1f603} @e\u0301","(@"])assert.equal(mentionQuery(value,value.length)?.start,value.indexOf("@"));
});
test("edits use UTF-16 textarea selections, including replacing identical occurrences",()=>{
  const first=insertMention("@",[],{start:0,end:1},option);
  const both=insertMention(first.draft+"@",first.mentions,{start:13,end:14},{...option,reference:"c"+reference.slice(1)});
  const shifted=editSelections(both.draft,"\u{1f600}"+both.draft,both.mentions,{start:0,end:0});
  assert.deepEqual(shifted.map(m=>m.start),[2,15]);
  assert.equal(editSelections(both.draft,both.draft,both.mentions,{start:0,end:12})[0].reference,both.mentions[1].reference);
  assert.equal(editSelections(first.draft,first.draft+" text",first.mentions,{start:13,end:13}).length,1);
  assert.deepEqual(editSelections(first.draft,"@ParXticipant ",first.mentions,{start:4,end:4}),[]);
  assert.deepEqual(editSelections(first.draft," ",first.mentions,{start:0,end:12}),[]);
  assert.deepEqual(editSelections(first.draft,first.draft,first.mentions),[]);
  assert.equal(both.caret,26);
});
test("wire allowlist rejects forged, duplicate, overlapping, malformed and excessive spans",()=>{
  for(const items of [[span,span],[{...span,label:"forged"}],[{...span,start:-1}],[{...span,end:13}],[{...span,reference:randomUUID()}],[null],{},null])
    assert(!validMentions(mentionMarker,items,false));
  assert(!validMentions("\u{1f600}"+mentionMarker,[{...span,start:1,end:13}],false));
  const long=Array.from({length:21},(_,i)=>({...span,start:i*12,end:i*12+12}));
  assert.equal(validMentions(mentionMarker.repeat(21),long,false),false);
  assert(validMentions(mentionMarker.repeat(20),long.slice(0,20),false));
  assert(sameMentions([span],[{...span,reference:reference+"c"}]));
  assert(!sameMentions([span],[{...span,reference:"c"+reference.slice(1)}]));
});
test("versioned private event, mixed aggregation, one sound and exact withdrawal",t=>{
  let sounds=0;
  const presenter=createGroupNotificationPresentation({sound:()=>{sounds++;}});
  t.after(()=>presenter.dispose());
  const issuedAt=Date.now();
  const ordinary:RoomNotificationEvent={version:1,roomId:randomUUID(),messageId:randomUUID(),roomName:null,issuedAt,expiresAt:issuedAt+6000,authorityExpiresAt:issuedAt+30000,sequence:"1",sound:true};
  const mention={...ordinary,messageId:randomUUID(),sequence:"2",version:2 as const,kind:"mention" as const};
  assert(isRoomNotificationEvent(mention));assert(isRoomNotificationEvent(ordinary));
  for(const patch of [{body:"protected"},{kind:"ordinary"},{version:1},{targets:[]}])assert(!isRoomNotificationEvent({...mention,...patch}));
  presenter.receive(ordinary);presenter.receive(mention);presenter.receive(mention);
  assert.equal(presenter.getSnapshot()[0].count,2);assert.equal(sounds,1);
  assert.match(presenter.getSnapshot()[0].announcement,/mentioned you/);
  presenter.withdraw(mention.roomId,mention.messageId);
  assert.equal(presenter.getSnapshot()[0].count,1);assert.doesNotMatch(presenter.getSnapshot()[0].announcement,/mentioned/);
});
const room:RoomChatRoom={id:randomUUID(),name:"Room",description:null,subject:null,educationLevel:null,rules:null,visibility:"public",audience:"adults",status:"active",postingMode:"all_members",expiresAt:null,activeMembers:3,maxMembers:30,canSend:true,canLeave:true,canManage:false,readOnlyMessage:null,repliesEnabled:true,mentionsEnabled:true};
const original={id:randomUUID(),body:mentionMarker,isOwnMessage:false,createdAt:new Date().toISOString(),displayName:"Other",mentions:[{start:0,end:12,label:"Alex",isCurrentUser:false}]};
const page:RoomMessagePage={items:[original],room,visibilityKey:"same",direction:"initial",olderCursor:null,newerCursor:"after",rangeBeforeCursor:"before",rangeAfterCursor:"after",hasMoreNewer:false};
for (const signal of ["membership", "moderation"]) {
  test("creation off fences the first held mention after "+signal, async t=>{
    let release!:()=>void;
    const held=new Promise<void>(done=>{release=done;});
    const disabled={...room,mentionsEnabled:false};
    const controller=createRoomChatController({context:"opaque",departure:null},{
      read:async()=>{await held;return {...page,room:disabled};},
      authority:async ids=>({allowedIds:ids,room:disabled,visibilityKey:"same",updatedMessages:[original]}),
      send:async()=>{throw Error("unexpected send");}
    });
    t.after(()=>controller.stop());
    const pending=controller.verify();
    if(signal==="membership")assert(controller.retireMentions());
    else controller.moderated({messageId:randomUUID(),revision:"1",removed:true});
    release();
    await pending;
    assert.equal(controller.getSnapshot().messages[0].body,mentionMarker);
    assert.equal(controller.getSnapshot().messages[0].mentions,undefined);
    await controller.verify();
    assert.equal(controller.getSnapshot().messages[0].mentions?.[0].label,"Alex");
    assert(controller.retireMentions());
    assert.equal(controller.getSnapshot().messages[0].mentions,undefined);
    assert.equal(controller.retireMentions(),false);
  });
}

test("a reset fences both pending and displayed historical mentions independently of the live window",async t=>{
  let release!:()=>void;
  const held=new Promise<void>(done=>{release=done;});
  const search=createRoomSearchController({
    search:async()=>({items:[],cursor:null}),
    context:async()=>{await held;return {targetId:original.id,items:[original],olderCursor:null,newerCursor:null};}
  });
  t.after(()=>search.dispose());
  search.setReady(true);
  const pending=search.view(original.id);
  search.retireMentions();
  release();
  assert.equal(await pending,false);
  assert.equal(search.getSnapshot().window,null);
  assert(await search.view(original.id));
  assert.equal(search.getSnapshot().window?.items[0].mentions?.[0].label,"Alex");
  search.retireMentions();
  assert.equal(search.getSnapshot().window,null);
});

for(const scenario of ["different recipient","same recipient","invalidation","uncertain retry","unavailable"]){
  test("mention submission ownership - "+scenario,async t=>{
    let finish!:()=>void;
    const pending=new Promise<void>(done=>{finish=done;});
    const attempts:ChatAttempt[]=[];
    const controller=createRoomChatController({context:"opaque",departure:null,room,page},{
      read:async()=>({...page,items:[],direction:"newer"}),
      authority:async ids=>({allowedIds:ids,room,visibilityKey:"same"}),
      send:async attempt=>{
        attempts.push(attempt);await pending;
        if(scenario==="uncertain retry"&&attempts.length===1)throw new Error();
        if(scenario==="unavailable")throw new RoomChatRequestError(400,"MENTION_UNAVAILABLE");
        return {message:{...original,id:randomUUID(),isOwnMessage:true},idempotent:attempts.length>1};
      }
    },randomUUID);
    t.after(()=>controller.stop());await controller.verify();
    controller.setDraft("@");controller.selectMention({start:0,end:1},option);
    controller.selectReply(original);controller.cancelReply();
    assert.equal(controller.getSnapshot().mentions.length,1);
    const send=controller.send();
    if(scenario.endsWith("recipient")){
      controller.removeMention(0);controller.setDraft("@");
      controller.selectMention({start:0,end:1},{...option,reference:scenario.startsWith("same")?reference:"d"+reference.slice(1)});
    }
    if(scenario==="invalidation")controller.subscriptionChanged(false);
    finish();await send;
    assert.equal(attempts.length,1);assert.deepEqual(attempts[0].mentions,[span]);
    if(scenario==="uncertain retry"){
      await controller.retry(attempts[0].id);
      assert.deepEqual(attempts[1],attempts[0]);assert.equal(controller.getSnapshot().draft,"");
    }else if(scenario.endsWith("recipient")){
      assert.equal(controller.getSnapshot().mentions.length,1);assert.equal(controller.getSnapshot().draft,mentionMarker+" ");
    }else{
      assert(controller.getSnapshot().mentionsInvalidated);
      await controller.send();assert.equal(attempts.length,1);
      assert.equal(controller.getSnapshot().mentions.length,0);
    }
  });
}
