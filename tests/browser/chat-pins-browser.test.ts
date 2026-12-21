import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {untilTutor} from "./chat-tutor-browser-fixture";
import {createRoomModerationRepository} from "../../src/lib/chat-rooms/moderation-repository";
import {getMessagingActorIdentity} from "../../src/lib/messaging/actor";
import {replyEnvironment} from "../chat-reply-test-helpers";

test("authorised pinned messages in real web and restricted realtime services",{timeout:240000},async t=>{
  replyEnvironment(t,{CHAT_ROOM_PINS_ENABLED:"true",CHAT_ROOM_MAX_PINNED_MESSAGES:"2",CHAT_MESSAGE_MENTIONS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id,path="/api/chat-rooms/"+roomId+"/pins";
  await f.pool.query(`UPDATE "user" SET name='Fictional Hazel' WHERE id=$1`,[f.members.guardian.userId]);
  const old=(await f.sendModerationMessage(roomId,"Fictional examination reminder","owner")).message.id;
  const latest=(await f.sendModerationMessage(roomId,"Lesson resources\nhttps://example.test/\u{1F4DA}"+"x".repeat(220),"guardian")).message.id;
  const third=(await f.sendModerationMessage(roomId,"Extra lesson","student")).message.id;
  const readToLatest=async(persona:"owner"|"student"|"guardian")=>{
    const member=await f.moderationMember(roomId,persona);
    await f.repository.advanceRead(f.members[persona==="owner"?"tutor":persona].actor,{roomId,expectedGeneration:member.membershipGeneration,sequence:(await f.messages(roomId)).at(-1)!.messageSequence});
  };
  await readToLatest("owner");
  const owner=await f.signInPersona("owner"),page=owner.page;
  const menu=async(id:string,action:string)=>{
    const trigger=page.locator('article[data-message-id="'+id+'"]').getByRole("button",{name:"Message actions"});
    await trigger.press("Enter");
    const item=page.getByRole("menuitem",{name:action,exact:true});
    await item.focus();await item.press("Enter");
  };
  const section=page.getByRole("region",{name:"Pinned messages",exact:true});
  const count=(n:number)=>page.getByRole("button",{name:"Pinned messages ("+n+")",exact:true});
  const loaded=page.waitForResponse(response=>new URL(response.url()).pathname===path);
  await f.openChat(page,roomId);
  const initial=await loaded;assert.equal(initial.status(),200);assert((await initial.json()).pins.revision);
  assert.equal(await page.locator('article[data-message-id="'+old+'"]').count(),1);
  const peers=await Promise.all([f.members.guardian,f.members.student].map(async member=>{
    const socket=await f.connectPeer(getMessagingActorIdentity(member.actor)),input=await f.subscribe(socket,roomId),events:unknown[]=[],notifications:unknown[]=[];
    socket.on("chat:room:pins-changed",value=>events.push(value));
    socket.on("chat:notification",value=>notifications.push(value));
    socket.on("chat:unread-changed",value=>notifications.push(value));
    return {socket,input,events,notifications};
  }));
  await t.test("keyboard, both unpin paths, capacity feedback and authorised hints",async()=>{
    await page.locator('article[data-message-id="'+old+'"]').getByRole("button",{name:"Message actions"}).waitFor();
    await menu(old,"Pin message");await count(1).waitFor();
    await page.getByText("Pinned message",{exact:true}).waitFor();
    for(const p of peers){
      await untilTutor(()=>p.events.length>0,"Missing authorised pin hint");
      assert.deepEqual(p.events,[{version:1,...p.input}]);assert.deepEqual(p.notifications,[]);
      p.socket.disconnect();
    }
    await menu(latest,"Pin message");await count(2).waitFor();
    await menu(third,"Pin message");
    await page.getByText("This room already has 2 pinned messages. Unpin a message before pinning another.",{exact:true}).waitFor();
    assert.equal(await count(2).getAttribute("aria-expanded"),"false");
    await count(2).press("Enter");
    assert.equal(await count(2).getAttribute("aria-expanded"),"true");
    await section.getByRole("button",{name:"Unpin",exact:true}).first().click();
    await count(1).waitFor();await count(1).click();
    await menu(old,"Unpin message");await section.waitFor({state:"detached"});
    await menu(old,"Pin message");await count(1).waitFor();
    await menu(latest,"Pin message");await count(2).waitFor();
    assert(f.wire.pinHints>=2);assert(f.wire.cookieFree && f.wire.minimalEvents);
  });
  if(t.signal.aborted || !await count(2).isVisible())throw new Error("Owner setup failed");
  const token=await f.chatContext(page,roomId);
  const change=async(messageId:string,pinned:boolean)=>{
    const list=await f.request(owner.context,"GET",path,undefined,token);
    assert.equal(list.status(),200);
    const response=await f.request(owner.context,"POST",path,{messageId,pinned,revision:(await list.json()).pins.revision},token);
    assert.equal(response.status(),200);assert.equal((await response.json()).changed,true);
  };
  await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Context '||n FROM generate_series(1,55) n`,[roomId,f.members.student.identityId]);
  const recent=(await f.sendModerationMessage(roomId,"Recent resource","guardian")).message.id;
  await readToLatest("student");
  const student=await f.signInPersona("student"),reader=student.page;
  await f.openChat(reader,roomId);
  const disclosure=reader.getByRole("button",{name:"Pinned messages (2)",exact:true});
  const panel=reader.getByRole("region",{name:"Pinned messages",exact:true});
  const article=(id:string)=>reader.locator('article[data-message-id="'+id+'"]');
  await t.test("student controls, live updates, loaded and paginated navigation, reply, draft and mention preservation",async()=>{
    await disclosure.waitFor();
    if(await reader.getByRole("button",{name:"Jump to latest"}).isVisible())await reader.getByRole("button",{name:"Jump to latest"}).click();
    await article(recent).waitFor();
    assert.equal(await article(old).count(),0);
    await article(recent).getByRole("button",{name:"Message actions"}).click();
    assert.equal(await reader.getByRole("menuitem",{name:/Pin message|Unpin message/}).count(),0);
    await reader.getByRole("menuitem",{name:"Reply",exact:true}).click();
    const editor=reader.locator("#room-message");
    await editor.fill("Draft @Haz");await reader.getByRole("option",{name:"Fictional Hazel",exact:true}).click();
    await disclosure.click();
    assert.equal(await panel.getByRole("button",{name:"Unpin"}).count(),0);
    for(const width of [320,375,768,1280,1920]){
      await reader.setViewportSize({width,height:800});
      assert(await reader.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth));
      const bounds=await editor.evaluate(node=>({bottom:node.getBoundingClientRect().bottom,screen:innerHeight,top:node.getBoundingClientRect().top,
        composer:node.closest("form")!.parentElement!.getBoundingClientRect().bottom}));
      assert(bounds.bottom<=bounds.screen && bounds.bottom<=bounds.composer,JSON.stringify({width,...bounds}));
    }
    await reader.setViewportSize({width:1280,height:900});
    const navigate=async(id:string,preview:string)=>{
      await panel.getByRole("listitem").filter({hasText:preview}).getByRole("button",{name:"View original message"}).click();
      await untilTutor(()=>article(id).evaluateAll(nodes=>nodes.some(node=>node===document.activeElement)),"Original did not receive focus");
      await reader.getByRole("button",{name:"Return to latest messages"}).click();
      await article(recent).waitFor();
      assert.equal(await editor.inputValue(),"Draft @Participant ");
      await reader.getByRole("button",{name:"Cancel reply"}).waitFor();
      await reader.getByRole("button",{name:/Remove mention 1 of Fictional Hazel/}).waitFor();
    };
    await navigate(old,"examination reminder");
    await change(latest,false);await reader.getByRole("button",{name:"Pinned messages (1)"}).waitFor();
    await change(recent,true);await disclosure.click();await navigate(recent,"Recent resource");
  });
  await t.test("protected case withdraws prominence live without revealing the reason or disturbing the composer", async () => {
    await disclosure.waitFor();
    const socket = await f.connectPeer(getMessagingActorIdentity(f.members.student.actor));
    const input = await f.subscribe(socket, roomId), hints: unknown[] = [], sideEffects: unknown[] = [];
    socket.on("chat:room:pins-changed", value => hints.push(value));
    socket.on("chat:notification", value => sideEffects.push(value));
    socket.on("chat:unread-changed", value => sideEffects.push(value));
    const secret = "Fictional confidential investigation";
    const response = reader.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === "GET");
    await f.reportMessage(page, roomId, recent, "child_safeguarding", secret);
    const pins = await (await response).json();
    assert.deepEqual(pins.pins.items.map((item: { id: string }) => item.id), [old]);
    await reader.getByRole("button", { name: "Pinned messages (1)" }).waitFor();
    await untilTutor(() => hints.length > 0, "Missing authorised withdrawal");
    assert.deepEqual(hints, [{ version: 1, ...input }]);
    assert.deepEqual(sideEffects, []);
    socket.disconnect();
    await article(recent).getByText("Recent resource", { exact: true }).waitFor();
    assert.equal(await article(recent).getByText("Pinned message", { exact: true }).count(), 0);
    assert.equal(await panel.getByText("Recent resource", { exact: true }).count(), 0);
    assert(!JSON.stringify(pins).includes(secret));
    assert(!(await reader.locator("body").innerText()).includes(secret));
    assert.equal(await reader.locator("#room-message").inputValue(), "Draft @Participant ");
    await reader.getByRole("button", { name: "Cancel reply" }).waitFor();
    await reader.getByRole("button", { name: /Remove mention 1 of Fictional Hazel/ }).waitFor();
    await change(third,true);
    await disclosure.waitFor();
  });
  await t.test("moderation withdrawal, missed event during server restart and account and room switches",async()=>{
    assert(await disclosure.isVisible());
    await f.reportMessage(reader,roomId,old);
    const moderation=createRoomModerationRepository(f.pool,{enabled:true,secret:"fictional-pins-moderation-browser-secret"});
    const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[old])).rows[0].id;
    const admin=f.members.admin.actor,current=await moderation.getCase(admin,{caseId});
    await moderation.act(admin,{caseId,input:{action:"remove",revision:current.case.revision,clientActionId:randomUUID(),reason:"Fictional pin withdrawal."}});
    await reader.getByRole("button",{name:"Pinned messages (1)"}).waitFor();
    await f.stopRealtime();await panel.waitFor({state:"detached"});
    await change(latest,true);
    await f.startRealtime();await disclosure.waitFor();await disclosure.click();
    await panel.getByText(/Lesson resources/).waitFor();
    assert.equal(await panel.getByText(/examination reminder/).count(),0);
    assert.equal(await panel.getByText(/Recent resource/).count(),0);
    await article(recent).getByText("Recent resource", { exact: true }).waitFor();
    await f.openChat(reader,f.moderationRooms.authority.id);assert.equal(await panel.count(),0);
    await reader.getByRole("button",{name:"Sign Out",exact:true}).click();
    await reader.waitForURL(url=>url.pathname==="/account");
    await readToLatest("guardian");
    await f.authenticate(reader,"guardian");
    await f.refreshModerationIdentity(student.context);
    try{await f.openChat(reader,roomId);}catch(error){await f.diagnose("pin-switch");throw error;}
    await disclosure.waitFor();assert.equal(await reader.locator("#room-message").inputValue(),"");
    assert(!await reader.evaluate(()=>[...Object.values(localStorage),...Object.values(sessionStorage)].some(text=>text.includes("Lesson resources"))));
  });
});

test("platform management reviews ordinary pins without moderation, membership or message side effects", { timeout: 180000 }, async t => {
  replyEnvironment(t, { CHAT_ROOM_PINS_ENABLED: "true", CHAT_ROOM_MODERATION_ENABLED: "false" });
  const f = await moderationBrowserFixture(t);
  const { admin, student } = f.members;
  const room = await f.repository.createPlatformRoom(admin.actor, { name: "Platform workshop", status: "active", visibility: "public" });
  const roomId = room.id, path = "/admin/chat-rooms/" + roomId;
  await f.repository.joinRoom(student.actor, { roomId });
  const text = "Ordinary workshop announcement";
  await f.sendModerationMessage(roomId, text, "student");
  const socket = await f.connectPeer(getMessagingActorIdentity(student.actor));
  const input = await f.subscribe(socket, roomId), events: unknown[] = [], notifications: unknown[] = [];
  socket.on("chat:room:pins-changed", value => events.push(value));
  socket.on("chat:notification", value => notifications.push(value));
  socket.on("chat:unread-changed", value => notifications.push(value));
  const { page } = await f.signInPersona("admin");
  await f.navigate(page, "/admin/chat-rooms/" + f.moderationRooms.ordinary.id);
  await page.getByRole("heading", { name: "Room status" }).waitFor();
  const panel = page.getByRole("region", { name: "Pinned messages", exact: true });
  assert.equal(await panel.count(), 0);
  await f.navigate(page, path);
  const review = panel.getByRole("button", { name: "Review messages to manage pins" });
  await review.waitFor();
  assert.equal(await page.getByText(text).count(), 0);
  for (const pinned of [true, false]) {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api" + path + "/pins" && r.request().method() === "POST");
    await review.click();
    const inspected = await response;
    assert.equal(inspected.status(), 200);
    assert.match(inspected.headers()["cache-control"], /no-store/);
    await panel.getByText(text).waitFor();
    await panel.getByRole("button", { name: pinned ? "Pin message" : "Unpin message", exact: true }).press("Enter");
    await panel.getByText(pinned ? "Message pinned." : "Message unpinned.", { exact: true }).waitFor();
    assert.equal(await panel.getByText(text).count(), 0);
    await untilTutor(() => events.length === (pinned ? 1 : 2), "Missing platform pin hint");
    assert.deepEqual(events.at(-1), { version: 1, ...input });
  }
  assert.deepEqual(notifications, []);
  assert.equal((await f.pool.query('SELECT 1 FROM chat_room_moderation_case WHERE "roomId"=$1', [roomId])).rowCount, 0);
  assert.equal((await f.pool.query('SELECT 1 FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [roomId, admin.identityId])).rowCount, 0);
  await review.click();
  await panel.getByText(text).waitFor();
  await page.route("**/pins", route => route.fulfill({ status: 403 }));
  await panel.getByRole("button", { name: "Pin message", exact: true }).click();
  await panel.getByText("Pinned messages are unavailable.").waitFor();
  assert.equal(await panel.getByText(text).count(), 0);
  socket.disconnect();
});
