import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {untilTutor} from "./chat-tutor-browser-fixture";
import {getMessagingActorIdentity} from "../../src/lib/messaging/actor";
import {createRoomModerationRepository} from "../../src/lib/chat-rooms/moderation-repository";
import {createRoomMessageRepository} from "../../src/lib/chat-rooms/message-repository";
import {replyEnvironment,replySecret} from "../chat-reply-test-helpers";

test("private saved messages across two live rooms, history, recovery and withdrawal",{timeout:240000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_BOOKMARKS_ENABLED:"true",CHAT_MESSAGE_REACTIONS_ENABLED:"true",
    CHAT_ROOM_PINS_ENABLED:"true",CHAT_MESSAGE_MENTIONS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),room=f.moderationRooms.ordinary.id,other=f.moderationRooms.authority.id;
  await f.pool.query(`UPDATE "user" SET name='Fictional Hazel' WHERE id=$1`,[f.members.guardian.userId]);
  const old=(await f.sendModerationMessage(room,"Revision guide\n📚 https://example.test/"+"a".repeat(240),"guardian")).message.id;
  const next=(await f.sendModerationMessage(room,"Geometry exercise","guardian")).message.id;
  const protectedId=(await f.sendModerationMessage(other,"Practice notes","guardian")).message.id;
  const owner=await f.signInPersona("owner");
  await f.openChat(owner.page,room);
  const student=await f.signInPersona("student"),page=student.page;
  const article=(id:string)=>page.locator('article[data-message-id="'+id+'"]');
  const marker=(id:string)=>article(id).getByText("Saved",{exact:true});
  const menu=async(id:string,name:string)=>{
    await article(id).getByRole("button",{name:"Message actions"}).press("Enter");
    await page.getByRole("menuitem",{name,exact:true}).press("Enter");
  };
  const open=async(id:string)=>{
    const response=page.waitForResponse(r=>r.url().endsWith("/"+id+"/bookmarks")&&r.status()===200);
    await f.openChat(page,id);await response;
  };
  const save=async(id:string)=>{await menu(id,"Save message");await marker(id).waitFor();};
  const cards=page.locator("main li").filter({has:page.getByRole("link",{name:/View original message/})});
  const card=(text:string)=>cards.filter({hasText:text});
  const list=()=>f.navigate(page,"/chat-rooms/saved");
  const cursor=async()=>(await f.pool.query('SELECT "lastReadSequence" FROM chat_room_member WHERE "identityId"=$1 AND "roomId"=$2',[f.members.student.identityId,room])).rows[0].lastReadSequence;
  await open(other);await save(protectedId);
  await open(room);
  const revoked=randomUUID();
  await f.pool.query(`INSERT INTO session (id,"expiresAt",token,"updatedAt","userId")
    VALUES ($1,clock_timestamp()+interval '1 hour',$2,clock_timestamp(),$3)`,[revoked,randomUUID(),f.members.student.userId]);
  const stale=await f.connectPeer({userId:f.members.student.userId,sessionId:revoked});
  const peer=await f.connectPeer(getMessagingActorIdentity(f.members.student.actor));
  const author=await f.connectPeer(getMessagingActorIdentity(f.members.guardian.actor));
  await f.subscribe(author,room);
  const hints:unknown[]=[],leaks:unknown[]=[];
  peer.on("chat:bookmarks-changed",v=>hints.push(v));
  stale.on("chat:bookmarks-changed",v=>leaks.push(v));
  await f.pool.query("DELETE FROM session WHERE id=$1",[revoked]);
  author.on("chat:bookmarks-changed",v=>leaks.push(v));
  author.on("chat:notification",v=>leaks.push(v));
  author.on("chat:unread-changed",v=>leaks.push(v));
  const before=await f.privateFingerprint();
  await menu(old,"Reply");
  const editor=page.locator("#room-message");
  await editor.fill("Draft @Haz");await page.getByRole("option",{name:"Fictional Hazel",exact:true}).click();
  const draft=await editor.inputValue();
  await save(old);
  await untilTutor(()=>hints.length>0,"missing second session delivery");
  assert.deepEqual(hints,[{version:1,reset:false}]);
  assert.equal(await editor.inputValue(),draft);await page.getByRole("button",{name:"Cancel reply"}).waitFor();
  await menu(old,"Remove from saved");await marker(old).waitFor({state:"detached"});
  await untilTutor(()=>hints.length===2,"missing private removal");
  assert.deepEqual(leaks,[]);assert.equal(before,await f.privateFingerprint());
  await save(old);await save(next);
  assert.equal(await editor.inputValue(),draft);
  await page.getByRole("button",{name:"Cancel reply"}).click();await editor.fill("");
  await article(old).getByRole("button",{name:"Choose a reaction"}).click();
  await page.getByRole("menuitemcheckbox",{name:"Helpful",exact:true}).click();
  await article(old).getByRole("button",{name:/Helpful, 1/}).waitFor();
  const pins="/api/chat-rooms/"+room+"/pins",token=await f.chatContext(owner.page,room);
  const revision=(await (await f.request(owner.context,"GET",pins,undefined,token)).json()).pins.revision;
  assert.equal((await f.request(owner.context,"POST",pins,{revision,messageId:old,pinned:true},token)).status(),200);
  assert.equal(await owner.page.locator("article").getByText("Saved",{exact:true}).count(),0);
  await page.getByRole("link",{name:/Saved messages/}).waitFor();
  await list();await card("Practice notes").waitFor();assert.equal(await cards.count(),3);
  for(const width of [320,375,768,1280,1920]){
    await page.setViewportSize({width,height:860});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),String(width));
  }
  const field=page.getByRole("searchbox",{name:"Search saved messages"});
  await page.getByRole("combobox",{name:"Room",exact:true}).selectOption(other);
  await page.getByRole("button",{name:"Search",exact:true}).press("Enter");
  await card("Practice notes").waitFor();assert.equal(await cards.count(),1);
  await page.getByRole("button",{name:"Clear filters"}).click();
  await card("Revision guide").waitFor();
  let release!:()=>void,held=false;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route("**/bookmarks/search",async route=>{
    const response=await route.fetch();
    if(route.request().postDataJSON().query==="Geometry"){held=true;await gate;}
    await route.fulfill({response});
  });
  await field.fill("Geometry");await field.press("Enter");
  await untilTutor(()=>held,"delayed search");
  await field.fill("Revision");await field.press("Enter");await card("Revision guide").waitFor();
  release();await page.unrouteAll({behavior:"wait"});
  assert.equal(await cards.count(),1);
  let reads=0;
  await page.route("**/bookmarks/search",async route=>{
    if(++reads===1)await route.fulfill({status:429,headers:{"Retry-After":"2"},json:{ok:false}});
    else await route.continue();
  });
  await page.getByRole("button",{name:"Clear filters"}).click();
  const retry=page.getByRole("button",{name:"Retry",exact:true});
  await retry.waitFor();assert(await retry.isDisabled());assert.equal(reads,1);
  await card("Geometry").waitFor();assert.equal(reads,2);await page.unrouteAll();
  await card("Geometry").getByRole("button",{name:"Remove from saved"}).press("Enter");
  await untilTutor(()=>page.locator("h2:focus").isVisible(),"results focus after removal");
  assert.equal(await cards.count(),2);
  await open(room);await marker(old).waitFor();assert.equal(await marker(next).count(),0);
  await save(next);await list();await card("Geometry").waitFor();
  await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Late exercise '||n FROM generate_series(1,55) n`,[room,f.members.guardian.identityId]);
  const previous=await cursor();
  const href=await card("Revision guide").getByRole("link",{name:/View original/}).getAttribute("href");
  assert(href);
  const contexts:number[]=[];
  page.on("response",r=>{if(r.url().endsWith("/search-context"))contexts.push(r.status());});
  await f.navigate(page,href);
  await page.getByText(/Historical messages\. Return/).waitFor();
  assert.equal(contexts.at(-1),200);await marker(old).waitFor();
  await page.locator('article[data-message-id="'+old+'"]:focus').waitFor();
  assert.equal(await cursor(),previous);
  await list();await card("Revision guide").waitFor();
  await f.stopRealtime();await card("Revision guide").waitFor({state:"detached"});
  await f.startRealtime();await card("Revision guide").waitFor();
  await f.reportMessage(owner.page,room,next);
  const moderation=createRoomModerationRepository(f.pool,{enabled:true,secret:"fictional-bookmark-moderation-browser-secret"});
  const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[next])).rows[0].id;
  const admin=f.members.admin.actor,current=await moderation.getCase(admin,{caseId});
  await moderation.act(admin,{caseId,input:{action:"remove",revision:current.case.revision,clientActionId:randomUUID(),reason:"Fictional withdrawal."}});
  await card("Geometry").waitFor({state:"detached"});await card("Practice notes").waitFor();
  await f.openChat(owner.page,other);await page.bringToFront();await card("Practice notes").waitFor();
  await f.reportMessage(owner.page,other,protectedId,"child_safeguarding");
  await card("Practice notes").waitFor({state:"detached"});await card("Revision guide").waitFor();
  assert.equal(await cards.count(),1);
  const m=await f.moderationMember(room,"student");
  await f.repository.changeMembership(f.members.tutor.actor,{roomId:room,userId:f.members.student.userId,
    expectedGeneration:m.membershipGeneration,expectedVersion:m.version,membershipStatus:"removed"});
  await page.getByText("Your saved messages will appear here.").waitFor();
  assert.equal(await cards.count(),0);
  // A second page of real references includes a reply with a mention.
  await f.pool.query(`UPDATE chat_room SET name=repeat('S',95) WHERE id=$1`,[other]);
  await f.pool.query(`UPDATE "user" SET name=repeat('T',95) WHERE id=$1`,[f.members.tutor.userId]);
  await f.pool.query(`WITH inserted AS (
    INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Study example '||n FROM generate_series(1,25) n RETURNING id)
    INSERT INTO chat_room_message_bookmark("roomId","messageId","ownerIdentityId","admissionAt")
    SELECT $1,id,$3,rm."joinedAt" FROM inserted CROSS JOIN chat_room_member rm
      WHERE rm."roomId"=$1 AND rm."identityId"=$3`,[other,f.members.tutor.identityId,f.members.student.identityId]);
  const original=(await f.sendModerationMessage(other,"Parent example","guardian")).message.id;
  const repo=createRoomMessageRepository(f.pool,{secret:replySecret}),actor=f.members.student.actor;
  const {context}=await repo.openShell(actor,{roomId:other});
  const [{reference}]=await repo.suggest(actor,{roomId:other,context,query:"Hazel",limit:10});
  const reply=await repo.send(actor,{roomId:other,context,body:"@Participant Reply example",
    mentions:[{start:0,end:12,reference}],clientMessageId:randomUUID(),replyToMessageId:original});
  await f.pool.query(`INSERT INTO chat_room_message_bookmark("roomId","messageId","ownerIdentityId","admissionAt")
    SELECT $1,$2,$3,"joinedAt" FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$3`,[other,reply.message.id,f.members.student.identityId]);
  await page.setViewportSize({width:320,height:860});
  await list();await card("Reply example").waitFor();
  assert.equal(await cards.count(),25);
  assert(!(await card("Reply example").innerText()).includes(reference));
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.getByRole("button",{name:"Next page"}).press("Enter");
  await page.getByRole("heading",{name:"Page 2"}).waitFor();assert.equal(await cards.count(),1);
  await page.getByRole("button",{name:"Previous page"}).press("Enter");await card("Reply example").waitFor();

  const roomFilter=page.getByRole("combobox",{name:"Room",exact:true});
  await roomFilter.selectOption(other);await field.fill("example");await field.press("Enter");
  await untilTutor(()=>page.locator("h2:focus").isVisible(),"filtered results focus");
  const requests:Record<string,unknown>[]=[];
  await page.route("**/bookmarks/search",async route=>{
    const body=route.request().postDataJSON();requests.push(body);
    if(body.cursor)await route.fulfill({status:409,json:{ok:false,error:{code:"SAVED_CURSOR_EXPIRED"}}});
    else await route.continue();
  });
  await page.getByRole("button",{name:"Next page"}).press("Enter");
  const status=page.locator('main [role="status"]');
  await status.filter({hasText:"back on the first page"}).waitFor();
  assert.equal(requests.length,2);assert(requests[0].cursor);
  assert.deepEqual(requests[1],{query:"example",roomId:other});
  assert.equal(await field.inputValue(),"example");assert.equal(await roomFilter.inputValue(),other);
  await page.getByRole("heading",{name:"Page 1"}).waitFor();
  assert.equal(await page.getByRole("button",{name:"Previous page"}).count(),0);
  await page.unrouteAll({behavior:"wait"});

  // The browser has already submitted its removal when a second session
  // removes and re-saves the same original. Forward the old capability intact.
  const messageId=reply.message.id;
  let writes=0;
  await page.route("**/bookmarks/remove",async route=>{
    writes++;
    for(const saved of [false,true]){
      const [item]=(await repo.bookmarks(actor,{roomId:other,context,ids:[messageId]})).items;
      assert(await repo.setBookmark(actor,{roomId:other,context,messageId,revision:item.revision,saved}));
    }
    const response=await route.fetch();
    assert.equal(response.status(),200);assert.deepEqual(await response.json(),{ok:true,changed:false});
    await route.fulfill({response});
  });
  await card("Reply example").getByRole("button",{name:"Remove from saved"}).press("Enter");
  await status.filter({hasText:"still saved"}).waitFor();
  assert.equal(writes,1);assert.doesNotMatch(await status.innerText(),/Removed from saved/);
  await card("Reply example").waitFor();
  assert((await repo.bookmarks(actor,{roomId:other,context,ids:[messageId]})).items[0].saved);
  await page.unrouteAll({behavior:"wait"});

  // Exercise the real page with a database deadline already consumed in transit.
  let elapsedReads=0;
  await page.route("**/bookmarks/search",async route=>{
    elapsedReads++;
    const response=await route.fetch(),data=await response.json();
    assert.equal(response.status(),200);assert(data.serverNow);
    await route.fulfill({response,json:{...data,expiresAt:data.serverNow}});
  });
  await page.getByRole("button",{name:"Clear filters"}).press("Enter");
  await retry.waitFor();assert.equal(elapsedReads,2);assert.equal(await cards.count(),0);
  await page.unrouteAll({behavior:"wait"});
  await retry.press("Enter");await card("Reply example").waitFor();
});
