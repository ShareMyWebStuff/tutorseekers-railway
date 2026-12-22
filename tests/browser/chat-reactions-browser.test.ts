import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {untilTutor} from "./chat-tutor-browser-fixture";
import {getMessagingActorIdentity} from "../../src/lib/messaging/actor";
import {createRoomModerationRepository} from "../../src/lib/chat-rooms/moderation-repository";
import {replyEnvironment} from "../chat-reply-test-helpers";
import {reactions,type ReactionCode} from "../../shared/chat-room-reactions";

test("reactions on real authenticated history and the restricted socket",{timeout:240000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_REACTIONS_ENABLED:"true",CHAT_MESSAGE_MAX_REACTIONS_PER_USER:"3",
    CHAT_MESSAGE_REACTION_LIMIT_PER_MINUTE:"60",CHAT_ROOM_PINS_ENABLED:"true",CHAT_MESSAGE_MENTIONS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id;
  const path="/api/chat-rooms/"+roomId+"/reactions";
  await f.pool.query(`UPDATE "user" SET name='Fictional Hazel' WHERE id=$1`,[f.members.guardian.userId]);
  const old=(await f.sendModerationMessage(roomId,"Earlier exercise","owner")).message.id;
  const owner=await f.signInPersona("owner");
  await f.openChat(owner.page,roomId);
  const token=await f.chatContext(owner.page,roomId);
  const post=(url:string,body:unknown)=>f.request(owner.context,"POST",url,body,token);
  const pins="/api/chat-rooms/"+roomId+"/pins";
  const revision=(await (await f.request(owner.context,"GET",pins,undefined,token)).json()).pins.revision;
  assert.equal((await post(pins,{revision,messageId:old,pinned:true})).status(),200);
  await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Context '||n FROM generate_series(1,55) n`,[roomId,f.members.student.identityId]);
  const recent=(await f.sendModerationMessage(roomId,"Revision guide\nhttps://example.test/"+"a".repeat(220),"guardian")).message.id;
  const empty=(await f.sendModerationMessage(roomId,"Unanswered exercise","guardian")).message.id;
  const second=(await f.sendModerationMessage(roomId,"📚","owner")).message.id;
  const member=await f.moderationMember(roomId,"student");
  await f.repository.advanceRead(f.members.student.actor,{roomId,expectedGeneration:member.membershipGeneration,sequence:(await f.messages(roomId)).at(-1)!.messageSequence});
  const change=async(messageId:string,code:ReactionCode,selected=true)=>{
    const response=await post(path,{ids:[messageId]});
    assert.equal(response.status(),200);
    const revision=(await response.json()).items[0].revision;
    const write=await post(path+"/change",{messageId,code,selected,revision});
    assert.equal(write.status(),200);assert((await write.json()).changed);
  };
  const student=await f.signInPersona("student"),page=student.page;
  let reads=0,writes=0;
  page.on("request",request=>{
    const url=new URL(request.url()).pathname;
    if(url===path)reads++;
    if(url===path+"/change")writes++;
  });
  const article=(id=recent)=>page.locator('article[data-message-id="'+id+'"]');
  const picker=(id=recent)=>article(id).getByRole("button",{name:"Choose a reaction"});
  const option=(label:string)=>page.getByRole("menuitemcheckbox",{name:label,exact:true});
  const badge=(label:string,count=1,selected=true,id=recent)=>article(id).getByRole("button",{
    name:label+", "+count+(count===1?" reaction":" reactions")+(selected?", selected":""),exact:true});
  const choose=async(label:string)=>{
    await picker().click();await option(label).click();
  };
  await f.openChat(page,roomId);
  if(await page.getByRole("button",{name:"Jump to latest"}).isVisible())await page.getByRole("button",{name:"Jump to latest"}).click();
  await picker().waitFor();
  assert(reads>0&&reads<5);
  const peer=await f.connectPeer(getMessagingActorIdentity(f.members.guardian.actor));
  const input=await f.subscribe(peer,roomId),hints:unknown[]=[],alerts:unknown[]=[];
  const resets:unknown[]=[];
  peer.on("chat:room:reactions-reset",v=>resets.push(v));
  peer.on("chat:room:reactions-changed",v=>hints.push(v));
  peer.on("chat:notification",v=>alerts.push(v));
  peer.on("chat:unread-changed",v=>alerts.push(v));
  await picker(empty).click();await option("Understood").waitFor();
  const staleOption=await option("Understood").elementHandle();
  assert(staleOption);
  const beforeProtection=writes;
  const selection=await post(path,{ids:[empty]});
  const target=(await selection.json()).items[0];
  assert.deepEqual(target.reactions,[]);assert(target.canAdd);
  const observer=await f.pool.connect(),signals:string[]=[];
  try{
    await observer.query("LISTEN tutorseekers_realtime");
    observer.on("notification",({payload})=>{
      if(payload?.includes(empty)&&payload.includes("reaction"))signals.push(JSON.parse(payload).type);
    });
    await f.reportMessage(owner.page,roomId,empty,"child_safeguarding","Fictional confidential review");
    assert.equal((await f.pool.query('SELECT protected FROM chat_room_moderation_case WHERE "messageId"=$1',[empty])).rows[0].protected,true);
    assert.equal((await f.pool.query('SELECT FROM chat_room_message_reaction WHERE "messageId"=$1',[empty])).rowCount,0);
    await picker(empty).waitFor({state:"detached"});
    await option("Understood").waitFor({state:"detached"});
    await staleOption.evaluate(node=>(node as HTMLElement).click());
    assert.equal(writes,beforeProtection);
    await untilTutor(()=>resets.length>0,"Eligibility reset did not reach a current peer");
    assert.deepEqual(resets,[{version:1,...input}]);
    assert.deepEqual(signals,["chat.room.reaction_eligibility_changed"]);
    await article(empty).getByText("Unanswered exercise").waitFor();
    assert(!(await page.locator("body").innerText()).includes("Fictional confidential review"));
    assert.equal((await post(path+"/change",{messageId:empty,selected:true,code:"love",revision:target.revision})).status(),404);
    assert.equal((await f.pool.query('SELECT FROM chat_room_message_reaction WHERE "messageId"=$1',[empty])).rowCount,0);
  }finally{
    t.diagnostic("Zero-reaction protection signals "+JSON.stringify(signals));
    await observer.query("UNLISTEN *");observer.release(true);
  }
  await picker().press("Enter");await option("Understood").waitFor();
  await page.keyboard.press("Escape");
  await untilTutor(()=>picker().evaluate(el=>el===document.activeElement),"Picker focus was lost");
  await picker().press("Enter");await option("Understood").focus();
  await page.keyboard.press("ArrowRight");await page.keyboard.press("Space");
  await badge("Love this").waitFor();
  assert.equal(writes,1);
  await untilTutor(()=>hints.length>0,"Missing authorised reaction invalidation");
  assert.deepEqual(hints,[{version:1,...input}]);assert.deepEqual(alerts,[]);
  assert.equal((await (await post(path,{ids:[recent]})).json()).items[0].reactions[0].selected,false);
  await badge("Love this").click();await badge("Love this").waitFor({state:"detached"});
  for(const r of reactions.slice(0,3)){await choose(r.label);await badge(r.label).waitFor();}
  await choose("Helpful");await page.getByText(/You can choose up to 3 reactions/).waitFor();
  assert.equal(await badge("Helpful").count(),0);
  for(const r of reactions.slice(0,3)){await badge(r.label).click();await badge(r.label).waitFor({state:"detached"});}
  for(const r of reactions.slice(3)){await choose(r.label);await badge(r.label).waitFor();}
  for(const r of reactions.slice(0,3))await change(recent,r.code);
  await badge("Well done",1,false).waitFor();
  assert.equal(await article().locator("[aria-pressed]").count(),6);
  peer.disconnect();
  // Exercise long localized counter widths in the actual six-badge layout.
  const counts=article().locator("[aria-pressed]");
  const original=await counts.evaluateAll(nodes=>nodes.map(node=>{
    const text=Array.from(node.childNodes).find(c=>c.nodeType===Node.TEXT_NODE)!;
    const previous=text.textContent;text.textContent="999999";return previous;
  }));
  for(const width of [320,375,768,1280,1920]){
    await page.setViewportSize({width,height:800});
    await picker().click();
    await option("Thinking").waitFor();
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert(await article().evaluate(node=>node.scrollWidth<=node.clientWidth));
    assert(await option("Thinking").evaluate(node=>{
      const b=node.getBoundingClientRect();return b.left>=0&&b.right<=innerWidth&&b.top>=0&&b.bottom<=innerHeight;
    }));
    await page.keyboard.press("Escape");
  }
  await counts.evaluateAll((nodes,values)=>nodes.forEach((node,i)=>{
    Array.from(node.childNodes).find(c=>c.nodeType===Node.TEXT_NODE)!.textContent=values[i];
  }),original);
  await page.setViewportSize({width:1280,height:900});
  await f.stopRealtime();await picker().waitFor({state:"detached"});
  await change(recent,"understood",false);await change(recent,"helpful");
  await f.startRealtime();await badge("Helpful",2).waitFor();
  await article().getByRole("button",{name:"Message actions"}).click();
  await page.getByRole("menuitem",{name:"Reply",exact:true}).click();
  const editor=page.locator("#room-message");
  await editor.fill("Draft @Haz");await page.getByRole("option",{name:"Fictional Hazel",exact:true}).click();
  const retry=page.getByRole("button",{name:"Retry loading reactions"});
  const history=page.getByRole("region",{name:"Room message history"});
  const readerPosition=await history.evaluate(node=>{node.scrollTop=200;return node.scrollTop;});
  assert(readerPosition>0);
  const firstRead=reads,firstWrite=writes;
  const holds=Array.from({length:3},()=>{
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    return {release,gate,ids:[] as string[]};
  });
  let intercepted=0,cancellations=0;
  page.on("requestfailed",request=>{
    if(new URL(request.url()).pathname===path)cancellations++;
  });
  // Hold two consecutive, real projections. Keep the second held until
  // the first result is visible, so a replacement read cannot pass the test.
  await page.route("**/reactions",async route=>{
    const hold=holds[intercepted++];
    const response=await route.fetch();
    assert.equal(response.status(),200);
    hold.ids=(await response.json()).items.map((entry:{id:string})=>entry.id);
    await hold.gate;
    await route.fulfill({response});
  },{times:3});
  const incoming:string[]=[];
  try{
    await change(second,"celebrate");
    for(const [index,hold] of holds.slice(0,2).entries()){
      await untilTutor(()=>hold.ids.includes(second),"Missing held reaction response");
      if(index)assert(hold.ids.includes(incoming[index-1]));
      const next=(await f.sendModerationMessage(roomId,"Live exercise "+index,"owner")).message.id;
      incoming.push(next);
      await article(next).waitFor({state:"attached"});
      assert(!hold.ids.includes(next));
      assert.equal(await picker(next).count(),0);
      assert.equal(reads,firstRead+index+1);
      hold.release();
      if(index)await picker(incoming[index-1]).waitFor();
      else await badge("Well done",1,false,second).waitFor();
      assert.equal(await retry.count(),0);
    }
    await untilTutor(()=>holds[2].ids.includes(incoming[1]),"Missing latest window in the trailing read");
    assert.equal(await picker(incoming[1]).count(),0);
    holds[2].release();
    await picker(incoming[1]).waitFor();
    assert.equal(reads,firstRead+3);
    assert.equal(cancellations,0);
    await badge("Helpful",2).waitFor();
    assert(Math.abs(await history.evaluate(node=>node.scrollTop)-readerPosition)<=1);
    await page.getByText("2 unread messages",{exact:true}).waitFor();
  }finally{for(const hold of holds)hold.release();}

  // The write has committed but its acknowledgement is still in transit.
  let acknowledge!:()=>void,committed=false;
  const acknowledgement=new Promise<void>(resolve=>{acknowledge=resolve;});
  await page.route("**/reactions/change",async route=>{
    const response=await route.fetch();
    assert.equal(response.status(),200);
    committed=true;
    await acknowledgement;
    await route.fulfill({response});
  },{times:1});
  try{
    await badge("Well done",1,false,second).click();
    await untilTutor(()=>committed,"Missing reaction acknowledgement");
    const next=(await f.sendModerationMessage(roomId,"Live exercise during selection","owner")).message.id;
    await article(next).waitFor({state:"attached"});
    assert(await badge("Well done",1,false,second).isDisabled());
    acknowledge();
    await badge("Well done",2,true,second).waitFor();
    await picker(next).waitFor();
    assert.equal(writes,firstWrite+1);
    assert.equal(await retry.count(),0);
    assert.equal(await editor.inputValue(),"Draft @Participant ");
    await page.getByRole("button",{name:"Cancel reply"}).waitFor();
    await page.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).waitFor();
    t.diagnostic("Two live extensions, three batch reads, zero cancellations and one confirmed selection");
  }finally{acknowledge();}
  // Hold a fully authorised live response across a pinned jump. A real
  // browser may cancel the route when the controller aborts its fetch.
  let captured!:()=>void,release!:()=>void,finished!:()=>void;
  const pending=new Promise<void>(resolve=>{captured=resolve;});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const delivered=new Promise<void>(resolve=>{finished=resolve;});
  await page.route("**/reactions",async route=>{
    const response=await route.fetch();
    assert.equal(response.status(),200);
    assert((await response.json()).items.some((entry:{id:string})=>entry.id===recent));
    captured();await gate;
    try{await route.fulfill({response});}finally{finished();}
  },{times:1});
  try{
    await change(second,"love");
    await pending;
    await page.getByRole("button",{name:"Pinned messages (1)",exact:true}).click();
    await page.getByRole("button",{name:"View original message"}).click();
    await article(old).waitFor();
    await picker(old).waitFor();
  }finally{release();}
  await delivered;
  assert.equal(await retry.count(),0);
  assert.equal(await picker().count(),0);
  assert.equal(await editor.inputValue(),"Draft @Participant ");
  await page.getByRole("button",{name:"Cancel reply"}).waitFor();
  await picker(old).click();await option("Helpful").click();
  await badge("Helpful",1,true,old).waitFor();
  await page.getByRole("button",{name:"Return to latest messages"}).click();
  await picker().waitFor();
  await page.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).waitFor();
  await page.route("**/reactions/change",route=>route.abort(),{times:1});
  await badge("Helpful",2).click();
  await page.getByText(/Could not confirm the reaction/).waitFor();
  await badge("Helpful",2).waitFor();
  await page.route("**/reactions/change",route=>route.fulfill({status:429,headers:{"Retry-After":"1"}}),{times:1});
  const total=writes;
  await badge("Helpful",2).click();await page.getByText(/Please wait before trying reactions/).waitFor();
  assert(await badge("Helpful",2).isDisabled());assert.equal(writes,total+1);
  await page.getByText(/Please wait before trying reactions/).waitFor({state:"detached"});
  assert.equal(writes,total+1);
  // The read deadline survives the withdrawal. Observe the first recovery
  // request in the browser and check that no other read slipped through.
  let deadline=0;
  await page.route("**/reactions",route=>{
    deadline=Date.now()+3000;
    return route.fulfill({status:429,headers:{"Retry-After":"3"}});
  },{times:1});
  await change(second,"love",false);
  await page.getByText(/Please wait before trying reactions/).waitFor();
  const throttled=reads;
  const recovery=page.waitForRequest(request=>new URL(request.url()).pathname===path).then(()=>Date.now());
  await f.reportMessage(owner.page,roomId,recent,"child_safeguarding","Confidential example");
  await picker().waitFor({state:"detached"});
  assert.equal(reads,throttled);
  assert(await recovery>=deadline);
  await picker(second).waitFor();
  assert.equal(reads,throttled+1);
  assert.equal(await picker().count(),0);
  assert.equal(await article().locator("[aria-pressed]").count(),0);
  assert(!(await page.locator("body").innerText()).includes("Confidential example"));
  await change(second,"thinking");
  await badge("Thinking",1,false,second).waitFor();
  await f.reportMessage(page,roomId,second);
  const moderation=createRoomModerationRepository(f.pool,{enabled:true,secret:"fictional-reactions-moderation-browser-secret"});
  const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[second])).rows[0].id;
  const admin=f.members.admin.actor,current=await moderation.getCase(admin,{caseId});
  await moderation.act(admin,{caseId,input:{action:"remove",revision:current.case.revision,clientActionId:randomUUID(),reason:"Fictional withdrawal."}});
  await article(second).getByText("This message has been removed by a moderator.").waitFor();
  assert.equal(await article(second).locator("[data-room-reactions]").count(),0);
  assert.equal(await editor.inputValue(),"Draft @Participant ");
  await page.getByRole("button",{name:"Cancel reply"}).waitFor();
  await page.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).waitFor();
  await page.getByRole("button",{name:"Sign Out",exact:true}).click();
  await page.waitForURL(url=>url.pathname==="/account");
  await f.authenticate(page,"guardian");await f.refreshModerationIdentity(student.context);
  await f.openChat(page,roomId);
  assert.equal(await page.locator("#room-message").inputValue(),"");
  assert(f.wire.cookieFree&&f.wire.minimalEvents);
  t.diagnostic("Observed "+reads+" batch requests and "+writes+" mutation attempts across navigation, recovery and account change");
});
