import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {untilTutor} from "./chat-tutor-browser-fixture";
import {replyEnvironment,replySecret} from "../chat-reply-test-helpers";
import {getMessagingActorIdentity} from "../../src/lib/messaging/actor";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {createRoomMessageRepository} from "../../src/lib/chat-rooms/message-repository";

test("keyboard editing, draft and reply isolation, live viewers, conflict review, history, mobile and withdrawal",{timeout:240000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",
    CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id;
  const parent=(await f.sendModerationMessage(roomId,"Question on circles","student")).message.id;
  const original="Lesson starts at ten",replacement="Lesson starts at eleven\n📚 Geometry";
  const id=(await f.sendModerationMessage(roomId,original,"guardian")).message.id;
  const authorSession=await f.connectPeer(getMessagingActorIdentity(f.members.guardian.actor));
  const blocked=await f.connectPeer(getMessagingActorIdentity(f.members.revokedTutor.actor));
  await createMessagingRepository(f.pool).blockUser(f.members.guardian.actor,f.members.revokedTutor.userId);
  const received:unknown[]=[],leaks:unknown[]=[];
  authorSession.on("chat:content-changed",v=>received.push(v));
  blocked.on("chat:content-changed",v=>leaks.push(v));
  const peer=await f.signInPersona("student"),author=await f.signInPersona("guardian"),page=author.page;
  const article=(who:typeof page,message=id)=>who.locator('article[data-message-id="'+message+'"]');
  const menu=async(who:typeof page,message:string,name:string)=>{
    await article(who,message).getByRole("button",{name:"Message actions"}).press("Enter");
    await who.getByRole("menuitem",{name,exact:true}).press("Enter");
  };
  await f.openChat(peer.page,roomId);
  await menu(peer.page,id,"Save message");
  await article(peer.page).getByText("Saved",{exact:true}).waitFor();
  await f.openChat(page,roomId);
  const composer=page.getByRole("textbox",{name:"Message",exact:true});
  const edit=()=>menu(page,id,"Edit message"),dialog=page.getByRole("dialog",{name:"Edit message"});
  const input=dialog.getByRole("textbox",{name:"Message text"}),history=page.getByRole("dialog",{name:"Edit history"});
  await composer.fill("My unsent question");
  await menu(page,parent,"Reply");
  const preview=page.getByRole("region",{name:"Reply preview"});
  await preview.waitFor();
  await edit();assert.equal(await input.inputValue(),original);
  await input.fill("Abandoned");await input.press("Escape");await dialog.waitFor({state:"hidden"});
  await untilTutor(()=>article(page).getByRole("button",{name:"Message actions"}).evaluate(el=>el===document.activeElement),"Focus did not return to message actions.");
  assert.equal(await composer.inputValue(),"My unsent question");assert(await preview.isVisible());
  await page.setViewportSize({width:320,height:640});
  await edit();
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await input.fill("  ");await input.press("Control+Enter");await dialog.getByText(/Enter a message of/).waitFor();
  await input.fill(replacement);await input.press("Control+Enter");
  await dialog.waitFor({state:"hidden"});
  for(const viewer of [page,peer.page]){
    await article(viewer).getByText(/Lesson starts at eleven/).waitFor();
    await article(viewer).getByText(/Edited/).waitFor();
    assert(!(await article(viewer).innerText()).includes(original));
  }
  assert.equal(await composer.inputValue(),"My unsent question");assert(await preview.isVisible());
  await untilTutor(()=>received.length>0,"No author session hint");
  assert.deepEqual(received[0],{version:1,reset:false});
  assert.deepEqual(leaks,[]);
  await menu(page,id,"View edit history");
  await history.getByText(original,{exact:true}).waitFor();
  await history.getByText(/Revision 1 · Current/).waitFor();
  assert(await history.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await history.getByRole("button",{name:"Close"}).press("Enter");
  await f.navigate(peer.page,"/chat-rooms/saved");
  await peer.page.locator("main li").filter({hasText:"Lesson starts at eleven"}).waitFor();
  await page.bringToFront();await edit();await input.fill("Local version");
  // Another real authenticated author session races this still-open editor.
  const web=createRoomMessageRepository(f.pool,{secret:replySecret}),actor=f.members.guardian.actor;
  const scope={roomId,context:(await web.openShell(actor,{roomId})).context};
  const message=(await web.read(actor,scope)).items.find(m=>m.id===id)!;
  await web.edit(actor,{...scope,messageId:id,clientEditId:randomUUID(),revision:message.editToken!,body:"Remote correction"});
  await dialog.getByText("Remote correction",{exact:true}).waitFor();
  assert.equal(await input.inputValue(),"Local version");
  const save=dialog.getByRole("button",{name:"Save changes"});
  assert(await save.isDisabled());
  await dialog.getByRole("button",{name:"Keep my draft and review"}).press("Enter");
  await save.press("Enter");
  await article(page).getByText("Local version",{exact:true}).waitFor();
  await peer.page.locator("main li").filter({hasText:"Local version"}).waitFor();
  await menu(page,id,"View edit history");
  await history.getByText("Remote correction",{exact:true}).waitFor();
  const result=await f.request(peer.context,"POST",`/api/chat-rooms/${roomId}/messages/${id}/reports`,
    {messageRevision:3,category:"child_safeguarding",information:"Fictional evidence",clientReportId:randomUUID()},await f.chatContext(peer.page,roomId));
  assert.equal(result.status(),200);
  await history.waitFor({state:"hidden"});
  await untilTutor(async()=>!(await page.getByText(original,{exact:true}).count()),"Withdrawn history remained visible.");
  assert.equal(await composer.inputValue(),"My unsent question");
  assert.deepEqual(leaks,[]);
});

test("the editor honours real rate feedback and the original one-minute deadline",{timeout:180000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"1",
    CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"1"});
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id;
  const {page}=await f.signInPersona("guardian");
  const id=(await f.sendModerationMessage(roomId,"Time limited","guardian")).message.id;
  await f.openChat(page,roomId);
  const article=page.locator('article[data-message-id="'+id+'"]');
  const change=async(text:string)=>{
    await article.getByRole("button",{name:"Message actions"}).click();
    await page.getByRole("menuitem",{name:"Edit message"}).click();
    await page.getByRole("textbox",{name:"Message text"}).fill(text);
    await page.getByRole("button",{name:"Save changes"}).click();
  };
  await change("First correction");
  await article.getByText("First correction",{exact:true}).waitFor();
  await change("Another correction");
  const modal=page.getByRole("dialog",{name:"Edit message"});
  await modal.getByText(/seconds before saving again/).waitFor();
  assert.equal(await modal.getByRole("textbox").inputValue(),"Another correction");
  await modal.getByText("The time to edit this message has ended.").waitFor({timeout:65000});
  assert(await modal.getByRole("button",{name:"Save changes"}).isDisabled());
  assert.equal((await f.pool.query('SELECT FROM chat_room_message_revision WHERE "messageId"=$1',[id])).rowCount,1);
});

test("generic safeguarding in two rooms conceals and revalidates only the active draft",{timeout:200000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",
    CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),a=f.moderationRooms.ordinary.id,b=f.moderationRooms.safeguarding.id;
  const send=async(room:string,text:string)=>(await f.sendModerationMessage(room,text,"guardian")).message.id;
  const id=await send(a,"Geometry class"),other=await send(a,"Other lesson"),foreign=await send(b,"Another room");
  const peer=await f.signInPersona("student");
  await f.openChat(peer.page,b);await f.openChat(peer.page,a);
  const {page}=await f.signInPersona("guardian");
  await f.openChat(page,a);
  const composer=page.getByRole("textbox",{name:"Message",exact:true});
  await composer.fill("Separate composer");
  const actions=page.locator('article[data-message-id="'+id+'"]').getByRole("button",{name:"Message actions"});
  await actions.click();await page.getByRole("menuitem",{name:"Edit message"}).click();
  const input=page.getByRole("textbox",{name:"Message text"}),draft="An unsaved local correction";
  await input.fill(draft);
  let mutations=0;
  page.on("request",request=>{if(request.url().endsWith("/edit"))mutations++;});
  const web=createRoomMessageRepository(f.pool,{secret:replySecret});
  const edit=async(roomId:string,messageId:string,body:string,actor=f.members.student.actor)=>{
    const context=(await web.openShell(actor,{roomId})).context;
    const m=(await web.read(actor,{roomId,context})).items.find(m=>m.id===messageId)!;
    await web.edit(actor,{roomId,context,messageId,clientEditId:randomUUID(),revision:m.editToken!,body});
  };
  for(const room of [b,a]){
    const unrelated=await f.sendModerationMessage(room,"Practice question","student");
    const confirmed=page.waitForResponse(r=>r.ok()&&r.url().endsWith("/messages/reconcile"));
    await edit(room,unrelated.message.id,"Corrected practice question");
    await confirmed;
    assert.equal(await input.inputValue(),draft);
  }
  for(const [room,target] of [[b,foreign],[a,other],[a,id]]){
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    await page.route("**/messages/reconcile",async route=>{
      const response=await route.fetch();await gate;await route.fulfill({response});
    });
    try{
      if(target===id){
        const result=await f.request(peer.context,"POST","/api/chat-rooms/"+a+"/messages/"+id+"/reports",
          {messageRevision:1,category:"child_safeguarding",information:"Fictional evidence",clientReportId:randomUUID()},await f.chatContext(peer.page,a));
        assert.equal(result.status(),200);
      }else await f.reportMessage(peer.page,room,target,"child_safeguarding");
      await page.getByRole("status").filter({hasText:"Checking editing access"}).waitFor();
      if(target===other)await edit(a,id,"Concurrent correction",f.members.guardian.actor);
      assert.equal(await page.locator("#edit-feedback").count(),0);
      assert.equal(await page.getByRole("button",{name:"Save changes"}).count(),0);
      assert.equal(await page.locator("textarea").evaluateAll(nodes=>nodes.some(n=>n instanceof HTMLTextAreaElement&&n.value==="An unsaved local correction")),false);
    }finally{release();}
    await page.unrouteAll({behavior:"wait"});
    await page.getByText("Checking editing access…",{exact:true}).waitFor({state:"detached"});
    // The accessible modal hides background controls from the accessibility tree.
    assert.equal(await page.locator("#room-message").inputValue(),"Separate composer");
    if(target===id){
      assert.equal(await input.count(),0);
      await actions.click();assert.equal(await page.getByRole("menuitem",{name:"Edit message"}).count(),0);
    }else{
      await input.waitFor();assert.equal(await input.inputValue(),draft);
      if(target===other){
        await page.getByRole("dialog").getByText("Concurrent correction",{exact:true}).waitFor();
        assert(await page.getByRole("button",{name:"Save changes"}).isDisabled());
      }
    }
  }
  assert.equal(mutations,0);
});

test("an authenticated edit reconciles a delayed saved context without losing navigation",{timeout:180000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",
    CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id;
  const id=(await f.sendModerationMessage(roomId,"Lesson one","guardian")).message.id;
  const {page}=await f.signInPersona("student");
  await f.openChat(page,roomId);
  const row=page.locator('article[data-message-id="'+id+'"]');
  await row.getByRole("button",{name:"Message actions"}).click();
  await page.getByRole("menuitem",{name:"Save message"}).click();await row.getByText("Saved",{exact:true}).waitFor();
  await f.navigate(page,"/chat-rooms/saved");
  await page.locator("main li").filter({hasText:"Lesson one"}).waitFor();
  let held=false,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const calls:unknown[]=[];
  await page.route("**/messages/search-context",async route=>{
    calls.push(route.request().postDataJSON());
    const response=await route.fetch();
    if(calls.length===1){held=true;await gate;}
    await route.fulfill({response});
  });
  try{
    await f.navigate(page,"/chat-rooms/"+roomId+"/chat#saved="+id);
    await untilTutor(()=>held,"Saved context never started");
    const web=createRoomMessageRepository(f.pool,{secret:replySecret}),actor=f.members.guardian.actor;
    const scope={roomId,context:(await web.openShell(actor,{roomId})).context};
    const message=(await web.read(actor,scope)).items.find(m=>m.id===id)!;
    const updated=page.waitForResponse(async r=>r.url().endsWith("/messages/reconcile")&&r.ok()&&
      (await r.text()).includes("Lesson two"));
    await web.edit(actor,{...scope,messageId:id,clientEditId:randomUUID(),revision:message.editToken!,body:"Lesson two"});
    await updated;
  }finally{release();}
  await row.getByText("Lesson two",{exact:true}).waitFor();
  await page.getByText(/Historical messages\. Return/).waitFor();
  assert.deepEqual(calls,[{messageId:id,saved:true}]);
  assert(!await page.getByText(/selected message is unavailable/).count());
});

test("device clock changes do not grant edits after server expiry",{timeout:150000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",
    CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20"});
  const f=await moderationBrowserFixture(t),room=f.moderationRooms.ordinary.id;
  const id=(await f.sendModerationMessage(room,"Timetable","guardian")).message.id;
  const {page}=await f.signInPersona("guardian");
  await f.openChat(page,room);
  const actions=page.locator('article[data-message-id="'+id+'"]').getByRole("button",{name:"Message actions"});
  const item=page.getByRole("menuitem",{name:"Edit message"});
  await page.evaluate(()=>{const start=Date.now();Date.now=()=>start+86400000;});
  await actions.click();await item.click();
  const input=page.getByRole("textbox",{name:"Message text"});
  await input.fill("New timetable");
  await page.evaluate(()=>{const start=Date.now();Date.now=()=>start-172800000;});
  let posts=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route("**/messages/"+id+"/edit",async route=>{
    posts++;await gate;
    await route.fulfill({status:409,json:{ok:false,error:{code:"EDIT_WINDOW_EXPIRED"}}});
  });
  try{
    await input.press("Control+Enter");await untilTutor(()=>posts===1,"No edit request");
    assert(await page.getByRole("button",{name:"Save changes"}).isDisabled());
  }finally{release();}
  await page.getByRole("alert").filter({hasText:"The time to edit this message has ended."}).waitFor();
  await page.evaluate(()=>{const start=Date.now();Date.now=()=>start+86400000;});
  await actions.click();await page.getByRole("menu").waitFor();
  assert.equal(await item.count(),0);assert.equal(posts,1);
});

for(const scenario of ["limited","unavailable","expired","withdrawn","cancel",401,403,429] as const)
test("concealed saved edit recovery "+scenario,{timeout:180000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",
    CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true"});
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id,other=f.moderationRooms.safeguarding.id;
  const unrelated=(await f.sendModerationMessage(other,"Another lesson","guardian")).message.id;
  const original=(await f.sendModerationMessage(roomId,"My earlier message","guardian")).message.id;
  const authorityStatus=typeof scenario==="number"?scenario:null;
  const combined=scenario==="expired"||authorityStatus!==null;
  if(combined)await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Course topic '||n FROM generate_series(1,30)n`,[roomId,f.members.student.identityId]);
  const target=combined?(await f.sendModerationMessage(roomId,"My saved lesson","guardian")).message.id:original;
  const peer=await f.signInPersona("student");
  await f.openChat(peer.page,other);await f.openChat(peer.page,roomId);
  const {page}=await f.signInPersona("guardian");
  await f.openChat(page,roomId);
  const row=(id:string)=>page.locator('article[data-message-id="'+id+'"]');
  const actions=(id:string)=>row(id).getByRole("button",{name:"Message actions"});
  await actions(target).click();await page.getByRole("menuitem",{name:"Save message"}).click();
  await row(target).getByText("Saved",{exact:true}).waitFor();
  await f.navigate(page,"/chat-rooms/saved");
  const link=page.locator("main li").getByRole("link",{name:/View original/});
  const href=await link.getAttribute("href");assert(href);
  await f.navigate(page,href);
  await page.getByText(/Historical messages\. Return/).waitFor();
  if(combined){
    await page.getByRole("button",{name:"Earlier context messages"}).click();
    await row(original).waitFor();
    assert.equal(await row(target).count(),0);
  }
  const composer=page.locator("#room-message");
  await composer.fill("Unsent composer question");
  await actions(original).click();await page.getByRole("menuitem",{name:"Edit message"}).click();
  const input=page.getByRole("textbox",{name:"Message text"});
  const draft="Unsent Δ draft 📐\n  line two  ";
  await input.fill(draft);
  const progress=async()=>(await f.pool.query('SELECT "lastReadSequence" FROM chat_room_member WHERE "identityId"=$1 AND "roomId"=$2',
    [f.members.guardian.identityId,roomId])).rows[0].lastReadSequence;
  const before=await progress();
  let mutations=0,verifiedExpiry=false,authorityReads=0;
  if(authorityStatus)await page.route("**/messages/authority",async route=>{
    const body=route.request().postDataJSON();
    if(body.replyTargetId===original&&body.ids.length===1&&body.ids[0]===original&&++authorityReads===1){
      await route.fulfill({status:authorityStatus,headers:authorityStatus===429?{"Retry-After":"2"}:{},body:""});
      return;
    }
    await route.continue();
  });
  const requests:{messageId:string;saved:boolean;cursor?:string}[]=[];
  page.on("request",r=>{if(r.url().endsWith("/edit"))mutations++;});
  await page.route("**/messages/search-context",async route=>{
    const body=route.request().postDataJSON();requests.push(body);
    if(combined&&requests.length===1){
      assert(body.cursor);
      const cursor=await f.expireContextCursor(page,roomId,body.cursor);
      const response=await route.fetch({postData:{...body,cursor}});
      assert.equal(response.status(),409);
      assert.equal((await response.json()).error.code,"SEARCH_CONTEXT_CURSOR_EXPIRED");
      verifiedExpiry=true;
      await route.fulfill({response});return;
    }
    if(!authorityStatus&&requests.length===(combined?2:1)){
      const limited=scenario==="limited";
      await route.fulfill({status:limited?429:503,headers:limited?{"Retry-After":"2"}:{},
        json:{ok:false,error:{code:limited?"RATE_LIMITED":"UNAVAILABLE"}}});return;
    }
    await route.continue();
  });
  await f.reportMessage(peer.page,other,unrelated,"child_safeguarding");
  const retry=page.getByRole("button",{name:"Check editing access"});
  if(authorityStatus===401||authorityStatus===403){
    await page.getByRole("heading",{name:"Room chat unavailable"}).waitFor();
    assert(verifiedExpiry);
    assert.equal(authorityReads,1);assert.equal(requests.length,2);
    assert.deepEqual(requests[1],{messageId:target,saved:true});
    assert.equal(await retry.count(),0);assert.equal(await input.count(),0);
    assert.equal(await page.getByRole("button",{name:"Check message access"}).count(),0);
    assert.equal(await row(original).count(),0);assert.equal(await row(target).count(),0);
    assert(!(await page.locator("body").textContent())?.includes("Unsent Δ"));
    assert(!(await page.locator("body").ariaSnapshot()).includes("Unsent Δ"));
    assert.equal(mutations,0);assert.equal(await progress(),before);
    return;
  }
  await retry.waitFor();
  if(scenario==="limited"||authorityStatus===429){
    assert(await retry.isDisabled());await page.getByText(/Please wait before checking editing access/).waitFor();
    assert.equal(await input.count(),0);
    assert(!(await page.locator("body").textContent())?.includes("Unsent Δ"));
    assert(!(await page.locator("body").ariaSnapshot()).includes("Unsent Δ"));
    await untilTutor(async()=>await retry.isEnabled(),"Editing access cooldown failed to release");
    if(authorityStatus===429)assert.equal(authorityReads,1);
  }
  await page.getByText(/Your draft has been kept temporarily/).waitFor();
  assert.equal(await input.count(),0);
  assert.equal(await page.getByRole("dialog",{name:"Edit message"}).count(),0);
  assert.equal(await page.locator("textarea").evaluateAll(nodes=>nodes.some(n=>n instanceof HTMLTextAreaElement&&n.value.includes("Unsent Δ"))),false);
  assert(!(await page.locator("body").textContent())?.includes("Unsent Δ"));
  assert(!(await page.locator("body").ariaSnapshot()).includes("Unsent Δ"));
  assert.equal(requests.length,combined?2:1);
  if(combined){
    assert(verifiedExpiry);
    const web=createRoomMessageRepository(f.pool,{secret:replySecret}),actor=f.members.guardian.actor;
    const scope={roomId,context:(await web.openShell(actor,{roomId})).context};
    const message=(await web.read(actor,scope)).items.find(m=>m.id===original)!;
    await web.edit(actor,{...scope,messageId:original,clientEditId:randomUUID(),revision:message.editToken!,body:"Other device revision"});
  }
  if(scenario==="withdrawn")await f.reportMessage(peer.page,roomId,original,"child_safeguarding");
  if(scenario==="cancel")await page.getByRole("button",{name:"Cancel edit"}).click();
  await page.getByRole("button",{name:scenario==="expired"||scenario==="cancel"?"Check message access":"Check editing access"}).press("Enter");
  if(scenario==="cancel"){
    await row(original).waitFor();
    assert.equal(await input.count(),0);
    assert.equal(await retry.count(),0);
  }else if(scenario==="withdrawn"){
    await page.getByText(/The selected message is unavailable/).waitFor();
    assert.equal(await input.count(),0);assert.equal(await retry.count(),0);
    assert.equal(await page.getByRole("button",{name:"Cancel edit"}).count(),0);
  }else{
    await input.waitFor();
    assert.equal(await input.inputValue(),draft);
    await untilTutor(()=>input.evaluate(node=>document.activeElement===node),"Restored editor did not receive focus");
    if(combined){
      await page.getByRole("dialog").getByText("Other device revision",{exact:true}).waitFor();
      assert(await page.getByRole("button",{name:"Save changes"}).isDisabled());
      assert.equal(await row(original).count(),0);
    }
    await input.press("Escape");
    if(combined)await page.getByText(/previous view expired/).waitFor();
  }
  assert.equal(await composer.inputValue(),"Unsent composer question");
  assert.equal(await progress(),before);
  if(authorityStatus===429)assert.equal(authorityReads,2);
  assert.equal(mutations,0);assert.equal(requests.length,combined?3:2);
  for(const request of requests.slice(combined?1:0))assert.deepEqual(request,{messageId:target,saved:true});
});
