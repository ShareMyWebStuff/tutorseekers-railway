import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {untilTutor} from "./chat-tutor-browser-fixture";
import {isRoomNotificationEvent,type RoomNotificationEvent} from "../../shared/realtime/room-notification-events";
import {createRoomModerationRepository} from "../../src/lib/chat-rooms/moderation-repository";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {replyEnvironment} from "../chat-reply-test-helpers";

test("native group mentions, authenticated delivery, retries and authority loss",{timeout:240000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_MENTIONS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id;
  await f.pool.query(`UPDATE "user" SET name=CASE WHEN id=$1 THEN 'Fictional Hazel' ELSE 'Fictional River' END WHERE id=ANY($2::text[])`,
    [f.members.guardian.userId,[f.members.guardian.userId,f.members.tutor.userId]]);
  await f.pool.query(`UPDATE "user" SET name='Fictional Jordan' WHERE id=$1`,[f.members.revokedTutor.userId]);
  await f.sendModerationMessage(roomId,"Temporary visitor","reported");
  const parent=(await f.sendModerationMessage(roomId,"Reply here","owner")).message;
  await f.sendModerationMessage(roomId,"Visible author","guardian");
  const guardian=await f.signInPersona("guardian"),student=await f.signInPersona("student"),page=student.page;
  await page.bringToFront();await f.openChat(page,roomId);
  const editor=page.locator("#room-message"),option=page.getByRole("option",{name:"Fictional Hazel",exact:true});
  const messages="/api/chat-rooms/"+roomId+"/messages";
  const ready=()=>untilTutor(()=>page.getByRole("button",{name:"Search messages",exact:true}).isEnabled(),"No current room subscription");
  const mentionReady=()=>page.getByText("Type @ to mention a recent participant",{exact:true}).waitFor();
  await ready();await mentionReady();
  await t.test("literal @, keyboard, repeated pointer selections, narrow widths and explicit removal",async()=>{
    await editor.fill("student@example.com");assert.equal(await option.count(),0);
    await editor.fill("@");await option.waitFor();await editor.press("ArrowDown");await editor.press("ArrowUp");await editor.press("Escape");
    assert.equal(await option.count(),0);
    for(const width of [320,390]){
      await page.setViewportSize({width,height:850});await editor.fill("Question @Haz");await option.waitFor();
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await f.screenshot(page,"mention-picker-"+width);
      await editor.press("Enter");await page.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).waitFor();
      assert.equal(await editor.inputValue(),"Question @Participant ");
      await editor.press("End");await editor.pressSequentially("@Haz");await option.click();
      await page.getByRole("button",{name:/Remove mention 2 of Fictional Hazel/}).click();
      await page.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).click();
      assert.equal((await editor.inputValue()).includes("@Participant"),false);
    }
    await page.setViewportSize({width:1280,height:940});await editor.fill("");
  });
  await t.test("touch selection, multiline and replacement keep the correct participant",async()=>{
    await page.setViewportSize({width:390,height:860});
    const cdp=await student.context.newCDPSession(page);
    try{
      await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:true});
      await editor.fill("Example @Haz");await option.waitFor();
      const box=await option.boundingBox();assert(box);
      await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:box.x+12,y:box.y+12}]});
      await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await page.getByRole("button",{name:/Remove mention 1/}).waitFor();
      await editor.press("End");await editor.press("Shift+Enter");assert((await editor.inputValue()).endsWith("\n"));
      await editor.fill("");
    }finally{await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:false});await cdp.detach();}
    await page.setViewportSize({width:1280,height:940});
  });
  await t.test("a delayed suggestion cannot replace a newer search",async()=>{
    const path="**/mentions/suggestions";
    let release!:()=>void,started!:()=>void;
    const gate=new Promise<void>(done=>{release=done;}),waiting=new Promise<void>(done=>{started=done;});
    await page.route(path,async route=>{
      if(route.request().postDataJSON().query!=="Haz")return route.continue();
      const response=await route.fetch();started();await gate;
      await route.fulfill({response}).catch(()=>undefined);
    });
    try{
      await editor.fill("@Haz");await waiting;await editor.fill("@Riv");
      await page.getByRole("option",{name:"Fictional River"}).waitFor();release();
      await editor.press("ArrowDown");assert.equal(await option.count(),0);
      await editor.press("Escape");await editor.fill("");
    }finally{release();await page.unroute(path);}
  });
  await t.test("reply with selection survives lost acknowledgement and is committed once",async()=>{
    await page.locator('article[data-message-id="'+parent.id+'"]').getByRole("button",{name:"Message actions"}).click();
    await page.getByRole("menuitem",{name:"Reply",exact:true}).click();
    await editor.fill("Learning @Haz");await option.click();await editor.press("End");await editor.pressSequentially("thanks");
    await editor.press("Home");await editor.pressSequentially("A ");
    await page.getByRole("button",{name:/Remove mention 1/}).waitFor();
    let dropped=false;
    await page.route("**"+messages,async route=>{
      if(dropped||route.request().method()!=="POST")return route.continue();
      dropped=true;const response=await route.fetch();assert.equal(response.status(),200);await route.abort();
    });
    await editor.press("Enter");
    await page.getByRole("button",{name:"Retry message",exact:true}).click();
    await untilTutor(async()=>await editor.inputValue()==="","Retry did not acknowledge the original attempt.");
    await page.unroute("**"+messages);
    const rows=await f.pool.query(`SELECT id,"replyToMessageId",cardinality("mentionRecipients") AS recipients FROM chat_room_message WHERE "roomId"=$1 AND body=$2`,[roomId,"A Learning @Participant thanks"]);
    assert.equal(rows.rowCount,1);assert.equal(rows.rows[0].replyToMessageId,parent.id);assert.equal(rows.rows[0].recipients,1);
    await guardian.page.bringToFront();await f.openChat(guardian.page,roomId);
    await guardian.page.locator('article[data-message-id="'+rows.rows[0].id+'"] mark').getByText("@You",{exact:true}).waitFor();
    await f.screenshot(guardian.page,"mention-highlight");
  });
  await t.test("mentions-only, one private notification for repeated selections and replay",async()=>{
    const target=guardian.page;
    await target.getByRole("button",{name:"Room notifications",exact:true}).click();
    await target.getByLabel("Notification setting for this room").selectOption("mentions");
    await target.getByRole("button",{name:"Save room notification preference"}).click();
    await target.getByText(/Only direct mentions notify/).waitFor();
    await page.bringToFront();await ready();await mentionReady();await editor.fill("@Haz");await option.waitFor();
    const token=await f.chatContext(page,roomId);
    const suggested=await f.request(student.context,"POST","/api/chat-rooms/"+roomId+"/mentions/suggestions",{query:"Haz"},token);
    assert.equal(suggested.status(),200);
    const [{reference}]=(await suggested.json()).items;
    const second=await guardian.context.newPage();
    await second.bringToFront();await f.notificationNavigate(second,"/dashboard");
    const events:RoomNotificationEvent[]=[];
    target.on("websocket",socket=>socket.on("framereceived",frame=>{
      if(typeof frame.payload!=="string"||!frame.payload.startsWith('42["chat:notification",'))return;
      const value=JSON.parse(frame.payload.slice(2))[1];assert(isRoomNotificationEvent(value));events.push(value);
    }));
    await target.bringToFront();await f.notificationNavigate(target,"/dashboard");
    const cards=target.locator('article[data-group-notification="'+roomId+'"]');
    const input={body:"@Participant @Participant",clientMessageId:randomUUID(),mentions:[{start:0,end:12,reference},{start:13,end:25,reference}]};
    const submit=()=>f.request(student.context,"POST",messages,input,token);
    const suppressed=(await f.sendModerationMessage(roomId,"Ordinary while mentions only","owner")).message.id;
    const sent=await submit();assert.equal(sent.status(),200);
    const saved=(await sent.json()).result.message;
    await cards.getByText("Someone mentioned you in a chat room.",{exact:true}).first().waitFor();
    assert.equal((await (await submit()).json()).result.idempotent,true);
    assert.equal(await cards.count(),1);
    await f.screenshot(target,"mention-notification");
    assert.equal(await second.locator("article[data-group-notification]").count(),0);
    assert.equal(events.filter(e=>e.messageId===saved.id&&e.kind==="mention").length,1);
    assert(!events.some(e=>e.messageId===suppressed));
    const change=async(path:string,patch:Record<string,unknown>)=>{
      const current=(await (await f.request(guardian.context,"GET",path)).json()).preferences;
      const result=await f.request(guardian.context,"PATCH",path,{revision:current.revision,...patch},current.context);
      assert.equal(result.status(),200);
    };
    const roomPath="/api/chat-rooms/"+roomId+"/notifications",globalPath="/api/chat-rooms/notifications/preferences";
    await change(roomPath,{mode:"muted"});await cards.waitFor({state:"detached"});
    const muted=await f.request(student.context,"POST",messages,{...input,clientMessageId:randomUUID()},token);
    assert.equal(muted.status(),200);
    await change(globalPath,{enabled:false,sound:false,content:"generic"});
    await change(roomPath,{mode:"enabled"});
    const disabled=await f.request(student.context,"POST",messages,{...input,clientMessageId:randomUUID()},token);
    assert.equal(disabled.status(),200);
    await change(globalPath,{enabled:true,sound:false,content:"generic"});
    const ordinary=(await f.sendModerationMessage(roomId,"Ordinary after enabling","owner")).message.id;
    await untilTutor(()=>events.some(e=>e.messageId===ordinary&&e.version===1),"No ordinary notification after re-enabling");
    assert.deepEqual(events.filter(e=>e.roomId===roomId).map(e=>e.messageId),[saved.id,ordinary]);
    await second.close();
  });
  await t.test("removal of a quoted original leaves an independent selection intact",async()=>{
    await page.bringToFront();await ready();await mentionReady();await editor.fill("Another draft @Haz");await option.click();
    await page.locator('article[data-message-id="'+parent.id+'"]').getByRole("button",{name:"Message actions"}).click();
    await page.getByRole("menuitem",{name:"Reply",exact:true}).click();
    await page.getByRole("button",{name:"Cancel reply"}).waitFor();
    await f.reportMessage(page,roomId,parent.id);
    const moderation=createRoomModerationRepository(f.pool,{enabled:true,secret:"fictional-mention-moderation-browser-secret"});
    const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[parent.id])).rows[0].id;
    const admin=f.members.admin.actor,current=await moderation.getCase(admin,{caseId});
    await moderation.act(admin,{caseId,input:{action:"remove",revision:current.case.revision,clientActionId:randomUUID(),reason:"Fictional mention and quote withdrawal."}});
    await page.getByText(/Original message unavailable. Choose another/).waitFor();
    await page.getByRole("button",{name:"Cancel reply"}).click();
    await page.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).click();
    await editor.fill("");
  });
  await t.test("a departing recipient retires a selection before sending",async()=>{
    await page.bringToFront();await ready();
    await mentionReady();
    await editor.fill("Keep my text @Jor");
    await page.getByRole("option",{name:"Fictional Jordan"}).click();
    const member=await f.moderationMember(roomId,"reported");
    await f.repository.leaveRoom(f.members.revokedTutor.actor,{roomId,expectedVersion:member.version,expectedGeneration:member.membershipGeneration});
    const clear=page.getByRole("button",{name:"Clear unavailable mentions"});
    await clear.waitFor();assert(await page.getByRole("button",{name:"Send message",exact:true}).isDisabled());
    assert.equal(await editor.inputValue(),"Keep my text @Participant ");
    await clear.click();await editor.fill("");
  });
  await t.test("disconnect conceals selected names and recovery requires explicit correction",async()=>{
    await page.bringToFront();await ready();await mentionReady();await editor.fill("Draft @Haz");await option.click();
    await page.getByRole("button",{name:/Remove mention 1/}).waitFor();
    await f.stopRealtime();
    const clear=page.getByRole("button",{name:"Clear unavailable mentions"});
    await clear.waitFor();assert.equal(await page.getByRole("button",{name:/Remove mention 1/}).count(),0);
    await f.startRealtime();await ready();assert(await clear.isVisible());await clear.click();
    assert.equal(await editor.inputValue(),"Draft @Participant ");
  });
  await t.test("a bilateral block conceals the protected selection",async()=>{
    await mentionReady();await editor.fill("Draft @Haz");await option.click();
    const blocks=createMessagingRepository(f.pool);
    await blocks.blockUser(f.members.guardian.actor,f.members.student.userId);
    try{
      const clear=page.getByRole("button",{name:"Clear unavailable mentions"});await clear.waitFor();
      assert.equal(await page.getByRole("button",{name:/Remove mention 1/}).count(),0);
      await clear.click();await mentionReady();await editor.fill("@Haz");await page.getByText(/No recent matches/).waitFor();
    }finally{await blocks.unblockUser(f.members.guardian.actor,f.members.student.userId);}
    await ready();
  });
  await t.test("429 survives dismissal and same-owner reopening",async()=>{
    // The previous test deliberately left the exact query in the editor.
    // Start this test from a freshly authorised, empty composer so the first
    // edit creates an input event and a request. Keep both attempts in it.
    await page.reload();await ready();await mentionReady();
    assert.equal(await editor.inputValue(),"");
    const path="**/mentions/suggestions";let count=0;
    await page.route(path,route=>{count++;return route.fulfill({status:429,headers:{"Retry-After":"60"},json:{ok:false}});});
    try{
      await editor.fill("@Haz");await page.getByText("Please wait before searching again.").waitFor();
      await editor.press("Escape");await editor.fill("@Riv");await page.getByText("Please wait before searching again.").waitFor();
      assert.equal(count,1);await editor.press("Escape");
    }finally{await page.unroute(path);}
  });
  await t.test("logout and account replacement discard protected draft state",async()=>{
    await page.reload();await ready();await mentionReady();await editor.fill("Private draft @Haz");await option.click();
    await page.getByRole("button",{name:"Sign Out",exact:true}).click();
    await page.waitForURL(url=>url.pathname==="/account");
    await f.authenticate(page,"guardian");await f.openChat(page,roomId);
    assert.equal(await editor.inputValue(),"");
    assert.equal(await page.getByRole("button",{name:/Remove mention/}).count(),0);
    assert(!await page.evaluate(()=>[...Object.values(localStorage),...Object.values(sessionStorage)].some(text=>text.includes("Private draft"))));
  });
});
