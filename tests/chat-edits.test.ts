import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import {editSettings} from "../src/lib/chat-rooms/edits";
import {validEditHistory} from "../shared/chat-room-edits";
import {parseDatabaseRealtimeNotification} from "../shared/realtime/database-events";
import {isRoomChatMessage} from "../src/components/chat-messages/transport";
import {createRoomUnreadInvalidator} from "../realtime/src/notifications/room-unread";
import {waitForChatCondition} from "./chat-test-helpers";

test("editing requires all four explicit safe settings",()=>{
  const env={...process.env,CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20"};
  assert.deepEqual(editSettings(env),{minutes:15,maximum:5,rate:20});
  for(const [name,max] of [["WINDOW_MINUTES",60],["MAX_REVISIONS",20],["LIMIT_PER_MINUTE",120]] as const){
    const key="CHAT_MESSAGE_EDIT_"+name;
    for(const value of [undefined,"","0","1.1","+1"," 2","1e1","01",String(max+1)])assert.equal(editSettings({...env,[key]:value}),null);
    for(const value of ["1",String(max)])assert(editSettings({...env,[key]:value}));
  }
  assert.equal(editSettings({...env,CHAT_MESSAGE_EDITING_ENABLED:"TRUE"}),null);
});
test("participant decoders reject private report metadata, excessive versions and foreign edit tokens",()=>{
  const acceptedAt=new Date().toISOString(),entry={acceptedAt,revision:0,body:"Hello"};
  assert(validEditHistory([entry]));
  assert(!validEditHistory([{...entry,reported:true}]));
  assert(!validEditHistory(Array.from({length:22},(_,revision)=>({...entry,revision}))));
  const message={id:randomUUID(),body:"Hello",displayName:"Peer",isOwnMessage:false,createdAt:acceptedAt,editRevision:1};
  assert(isRoomChatMessage(message));
  for(const extra of [{removed:true},{editRevision:21},{canViewEdits:true},{editToken:"a".repeat(43),editUntil:acceptedAt}])assert(!isRoomChatMessage({...message,...extra}));
});
test("edit notification schema rejects content, actor or report information",()=>{
  const event={version:1,eventId:randomUUID(),occurredAt:new Date().toISOString(),type:"chat.room.message_edited",roomId:randomUUID(),messageId:randomUUID()};
  const parse=(input:unknown)=>parseDatabaseRealtimeNotification("tutorseekers_realtime",JSON.stringify(input)).ok;
  assert(parse(event));
  for(const key of ["actor","body","revision","reported","protected","history"])assert(!parse({...event,[key]:true}));
});
test("rapid repeated edit hints share bounded targeting and leave no timers",async()=>{
  const calls:string[][]=[],received:string[]=[];
  const batch=createRoomUnreadInvalidator({delayMs:1,connectedUsers:()=>["a","b","blocked"],
    recipients:async b=>{calls.push([...b.messages]);return ["a","b"].map(userId=>({userId,reset:false}));},
    emit:id=>received.push(id),onError:()=>assert.fail()});
  for(let i=0;i<10000;i++)batch.message(String(i%10));
  await waitForChatCondition(()=>received.length===2,"Missing coalesced delivery");
  await batch.stop();
  assert.deepEqual(received,["a","b"]);assert.equal(calls.length,1);assert.equal(calls[0].length,10);
  assert.equal(batch.diagnostics().pending,0);assert.equal(batch.diagnostics().timer,false);
});
