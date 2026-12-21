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
  replyEnvironment(t,{CHAT_MESSAGE_MENTIONS_ENABLED:"true",CHAT_MESSAGE_MAX_MENTIONS:"2"});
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
  const submissions: {body:string;mentions?:{start:number;end:number;reference:string}[]}[]=[];
  page.on("request",request=>{
    if(request.method()==="POST" && new URL(request.url()).pathname===messages)submissions.push(request.postDataJSON());
  });
  await t.test("R47 Enter during debounce and a held request never sends, then Enter selects once",async()=>{
    const path="**/mentions/suggestions";
    let release!:()=>void,started!:()=>void;
    const gate=new Promise<void>(done=>{release=done;}),waiting=new Promise<void>(done=>{started=done;});
    let reference="";
    await page.route(path,async route=>{
      started();
      const response=await route.fetch();
      reference=(await response.json()).items[0].reference;
      await gate;
      await route.fulfill({response}).catch(()=>undefined);
    });
    try{
      await editor.fill("Can you help @Haz");
      assert(await page.getByText("Finding recent participants...",{exact:true}).isVisible());
      await editor.press("Enter");
      assert.equal(await editor.inputValue(),"Can you help @Haz");
      assert.equal(await page.getByRole("listbox",{name:"Mention a recent participant"}).count(),1);
      await waiting;
      for(let n=0;n<3;n++)await editor.press("Enter");
      assert.equal(await editor.inputValue(),"Can you help @Haz");
      release();await option.waitFor();
      assert.equal(submissions.length,0);
      assert.equal(await editor.getAttribute("aria-activedescendant"),"mention-0");
      await editor.press("Enter");
      await page.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).waitFor();
      assert.equal(await editor.inputValue(),"Can you help @Participant ");
      assert.equal(submissions.length,0);
      await editor.press("End");await editor.pressSequentially("Hello");
      await editor.press("ArrowLeft");await editor.press("ArrowLeft");await editor.press("Backspace");
      await editor.press("Home");await editor.pressSequentially("aa");await editor.press("ArrowLeft");await editor.press("Delete");
      await editor.press("Enter");
      await untilTutor(async()=>await editor.inputValue()==="","Edited mention did not send.");
      assert.equal(submissions.length,1);
      assert.equal(submissions[0].body,"aCan you help @Participant Helo");
      assert.deepEqual(submissions[0].mentions,[{start:14,end:26,reference}]);
    }finally{release();await page.unroute(path);}
  });
  await t.test("R47 empty and failed lookups consume Enter, Escape keeps reply and Shift+Enter adds a line",async()=>{
    const path="**/mentions/suggestions",count=submissions.length;
    await page.locator('article[data-message-id="'+parent.id+'"]').getByRole("button",{name:"Message actions"}).click();
    await page.getByRole("menuitem",{name:"Reply",exact:true}).click();
    const cancel=page.getByRole("button",{name:"Cancel reply"});
    await editor.fill("Draft @Nobody");await page.getByText(/No recent matches/).waitFor();
    await editor.press("Enter");await editor.press("Escape");assert(await cancel.isVisible());
    await page.route(path,route=>route.fulfill({status:503,json:{ok:false}}));
    try{
      await editor.fill("Draft @Haz");await page.getByText("Suggestions unavailable. Try again.").waitFor();
      await editor.press("Enter");assert.equal(await editor.inputValue(),"Draft @Haz");
      await editor.press("Shift+Enter");assert.equal(await editor.inputValue(),"Draft @Haz\n");
      assert.equal(submissions.length,count);
    }finally{await page.unroute(path);}
    await cancel.click();
    await editor.fill("Plain text @Nobody");await page.getByText(/No recent matches/).waitFor();
    await editor.press("Escape");await editor.press("Enter");
    await untilTutor(async()=>await editor.inputValue()==="","Enter after dismissal did not send.");
    assert.equal(submissions.length,count+1);assert.equal(submissions[count].body,"Plain text @Nobody");
    assert.equal(submissions[count].mentions,undefined);
  });
  await t.test("R48 third recipient is refused without losing the first two",async()=>{
    const count=submissions.length;
    await editor.fill("@Haz");await option.waitFor();await editor.press("Enter");
    await editor.press("End");await editor.pressSequentially("@Riv");
    await page.getByRole("option",{name:"Fictional River"}).waitFor();await editor.press("Enter");
    await editor.press("End");await editor.pressSequentially("@Jor");
    await page.getByRole("option",{name:"Fictional Jordan"}).waitFor();
    const before=await editor.inputValue();
    await editor.press("Enter");assert.equal(await editor.inputValue(),before);
    await page.getByText(/up to 2 different people/).waitFor();
    assert.equal(await page.getByRole("button",{name:/Remove mention/}).count(),2);
    assert.equal(submissions.length,count);
    await editor.fill("");
  });
  await t.test("R46 cancelled beforeinput cannot attribute a later ambiguous deletion to the wrong person",async()=>{
    const count=submissions.length;
    await editor.fill("@Haz");await option.waitFor();await editor.press("Enter");
    await editor.press("End");await editor.pressSequentially("@Riv");
    await page.getByRole("option",{name:"Fictional River"}).waitFor();await editor.press("Enter");
    await editor.evaluate(element=>{
      if(!(element instanceof HTMLTextAreaElement))throw Error("Expected a textarea");
      element.setSelectionRange(0,13);
      element.addEventListener("beforeinput",event=>event.preventDefault(),{once:true});
      element.dispatchEvent(new InputEvent("beforeinput",{bubbles:true,cancelable:true,inputType:"deleteContentForward"}));
      // An unrelated mobile edit arrives without its own beforeinput.
      const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")?.set;
      if(!setter)throw Error("Missing textarea setter");
      setter.call(element,element.value.slice(13));
      element.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"deleteContentForward"}));
    });
    await page.getByRole("button",{name:"Clear unavailable mentions"}).waitFor();
    assert.equal(await editor.inputValue(),"@Participant ");
    assert(await page.getByRole("button",{name:"Send message",exact:true}).isDisabled());
    await editor.press("Enter");assert.equal(submissions.length,count);
    await editor.fill("");
    assert.equal(await page.getByRole("button",{name:"Clear unavailable mentions"}).count(),0);
  });
  await t.test("R47 composing Enter leaves suggestions alone and deliberate Send still works",async()=>{
    const count=submissions.length;
    await editor.fill("Explicit send @Haz");await option.waitFor();
    await editor.dispatchEvent("keydown",{key:"Enter",isComposing:true});
    assert.equal(await editor.inputValue(),"Explicit send @Haz");assert(await option.isVisible());
    assert.equal(submissions.length,count);
    await page.getByRole("button",{name:"Send message",exact:true}).click();
    await untilTutor(async()=>await editor.inputValue()==="","Explicit submission did not complete.");
    assert.equal(submissions.length,count+1);
    assert.equal(submissions[count].body,"Explicit send @Haz");
    assert.equal(submissions[count].mentions,undefined);
  });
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
      const before=submissions.length;
      await editor.press("Enter");assert.equal(await editor.inputValue(),"@Haz");
      await editor.press("Escape");await editor.fill("@Riv");await page.getByText("Please wait before searching again.").waitFor();
      assert.equal(count,1);assert.equal(submissions.length,before);await editor.press("Escape");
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
