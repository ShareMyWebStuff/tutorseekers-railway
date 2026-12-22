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
