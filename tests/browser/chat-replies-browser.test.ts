import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import type {Route} from "playwright-core";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {untilTutor} from "./chat-tutor-browser-fixture";
import {replyEnvironment} from "../chat-reply-test-helpers";
import {createRoomModerationRepository} from "../../src/lib/chat-rooms/moderation-repository";
import {createMessagingRepository} from "../../src/lib/messaging/repository";

test("authorised group replies preserve drafts, retry identity, context navigation and live quote confidentiality",{timeout:360000},async t=>{
 replyEnvironment(t);const f=await moderationBrowserFixture(t),room=f.moderationRooms.ordinary;const parents:Array<Awaited<ReturnType<typeof f.sendModerationMessage>>["message"]>=[];
 for(let i=0;i<125;i++)parents.push((await f.sendModerationMessage(room.id,`Fictional original learning ${i}${i===4?" hiddenoldneedle":i===124?" latestoriginalneedle":""}`,"owner")).message);
 const post=async(body:string,parent:string,persona:"tutor"|"student"="tutor")=>f.repository.persistMessage(f.members[persona].actor,{roomId:room.id,expectedGeneration:"0",body,clientMessageId:randomUUID(),replyToMessageId:parent});
 const seeded=(await post("An answer referring to older unloaded history",parents[4].id)).message;
 const student=await f.signInPersona("student"),page=student.page;await page.setViewportSize({width:1440,height:1000});await f.openChat(page,room.id);
 const history=page.getByRole("region",{name:"Room message history",exact:true}),editor=page.getByRole("textbox",{name:"Message",exact:true}),article=(id:string)=>history.locator(`article[data-message-id="${id}"]`),preview=()=>page.getByRole("region",{name:"Reply preview",exact:true});
 const latest=async()=>{
  await untilTutor(()=>page.getByRole('button',{name:'Search messages',exact:true}).isEnabled(),'The latest fixture view did not obtain authority.');
  const back=page.getByRole('button',{name:'Return to latest messages',exact:true}),resume=page.getByRole('button',{name:'Resume live reading',exact:true});
  if(await back.count())await back.click();else if(await resume.count())await resume.click();else{await history.evaluate(element=>{element.scrollTop=0;});const jump=page.getByRole('button',{name:'Jump to latest',exact:true});await jump.waitFor();await jump.click();}
  await untilTutor(async()=>await page.getByRole('button',{name:'Search messages',exact:true}).isEnabled()&&await history.locator('article[data-message-id]').count()<=51&&await article(parents[124].id).count()===1&&await article(seeded.id).isVisible(),'The authoritative latest-page replacement did not finish.');await history.evaluate(element=>{element.scrollTop=element.scrollHeight;});
 };await latest();
 const livePeer=await f.signInPersona('guardian');await f.openChat(livePeer.page,room.id);const peerJump=livePeer.page.getByRole('button',{name:'Jump to latest',exact:true});if(await peerJump.count())await peerJump.click();await livePeer.page.locator(`article[data-message-id="${seeded.id}"]`).waitFor();await livePeer.page.getByRole('region',{name:'Room message history',exact:true}).evaluate(n=>n.setAttribute('data-live-reply-peer','retained'));await page.bringToFront();
 const select=async(id:string,keyboard=false)=>{await untilTutor(()=>page.getByRole("button",{name:"Search messages",exact:true}).isEnabled(),"Reply actions did not obtain current source authority.");await article(id).getByRole("button",{name:"Message actions",exact:true}).click();const item=page.getByRole("menuitem",{name:"Reply",exact:true});if(keyboard){await item.focus();await item.press("Enter");}else await item.click();await page.getByRole("button",{name:"Cancel reply",exact:true}).waitFor();try{await untilTutor(()=>editor.evaluate(n=>n===document.activeElement),"Reply did not return focus to the composer.");}catch{await f.screenshot(page,"reply-focus-failure");throw Error("Reply focus failure: "+JSON.stringify(await page.evaluate(()=>({tag:document.activeElement?.tagName,id:document.activeElement?.id,label:document.activeElement?.getAttribute("aria-label"),role:document.activeElement?.getAttribute("role"),visible:document.visibilityState,focused:document.hasFocus(),preview:!!document.querySelector('[aria-label="Reply preview"]')}))));}};
 const cancel=()=>page.getByRole("button",{name:"Cancel reply",exact:true}).click();
 const draft="An unsent fictional answer.\nKeep the second line.";const privateBefore=await f.privateFingerprint();let contextRequests=0,searchRequests=0;page.on("request",r=>{const path=new URL(r.url()).pathname;if(path.endsWith('/messages/search-context'))contextRequests++;if(path.endsWith('/messages/search'))searchRequests++;});
 await t.test("peer selection, switching, cancellation and Escape preserve the exact draft and editor",async()=>{await editor.fill(draft);await editor.evaluate(n=>n.setAttribute('data-reply-editor','retained'));await select(parents[124].id,true);assert((await preview().innerText()).includes('latestoriginalneedle'));await select(seeded.id);assert((await preview().innerText()).includes(seeded.body));await editor.press('Escape');assert.equal(await page.getByRole('button',{name:'Cancel reply',exact:true}).count(),0);assert.equal(await editor.inputValue(),draft);assert.equal(await editor.getAttribute('data-reply-editor'),'retained');await select(parents[124].id);await cancel();assert.equal(await editor.inputValue(),draft);});
 let uiReplyId='';await t.test("Enter sends one reply and Shift+Enter and IME composition do not submit prematurely",async()=>{await select(parents[124].id);await editor.fill('Fictional UI reply');await editor.press('Shift+Enter');assert.equal(await editor.inputValue(),'Fictional UI reply\n');await editor.evaluate(n=>n.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true})));assert.equal(await editor.inputValue(),'Fictional UI reply\n');const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.endsWith('/messages'));await editor.press('Enter');const saved=await response;assert.equal(saved.status(),200);const payload=await saved.json();uiReplyId=payload.result.message.id;assert.equal(saved.request().postDataJSON().replyToMessageId,parents[124].id);await article(uiReplyId).waitFor();assert.equal(await article(uiReplyId).count(),1);assert.equal(await article(uiReplyId).locator('[data-message-quote]').count(),1);await untilTutor(async()=>await editor.inputValue()==='',"Accepted reply did not clear its matching composer.");});
 await t.test("own replies have Reply without Report and quoting a reply selects only its authored body",async()=>{await article(uiReplyId).getByRole('button',{name:'Message actions',exact:true}).click();assert.equal(await page.getByRole('menuitem',{name:'Report message',exact:true}).count(),0);await page.getByRole('menuitem',{name:'Reply',exact:true}).click();assert((await preview().innerText()).includes('Fictional UI reply'));assert(!(await preview().innerText()).includes('latestoriginalneedle'));await editor.fill(draft);await cancel();});
 await t.test("a second authenticated participant receives the reply once with its permitted quote",async()=>{await livePeer.page.bringToFront();const target=livePeer.page.locator(`article[data-message-id="${uiReplyId}"]`);await target.waitFor();assert.equal(await target.count(),1);assert((await target.locator('[data-message-quote]').innerText()).includes('latestoriginalneedle'));assert.equal(await livePeer.page.getByRole('region',{name:'Room message history',exact:true}).getAttribute('data-live-reply-peer'),'retained');await livePeer.page.close();await page.bringToFront();});
 await t.test("a quote navigates to unloaded authorised context without opening search or advancing read state",async()=>{await latest();await editor.fill(draft);const reads=(await f.pool.query('SELECT "lastReadSequence"::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[room.id,f.members.student.identityId])).rows,before=contextRequests;assert.equal(await article(parents[4].id).count(),0);await article(seeded.id).locator('[data-message-quote] button').click();await article(parents[4].id).waitFor();assert.equal(contextRequests,before+1);assert.equal(searchRequests,0);assert.equal(await page.getByLabel('Keywords',{exact:true}).count(),0);assert(await history.locator('article[data-message-id]').count()<=51);assert.equal(await editor.inputValue(),draft);assert.deepEqual((await f.pool.query('SELECT "lastReadSequence"::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[room.id,f.members.student.identityId])).rows,reads);await untilTutor(()=>article(parents[4].id).evaluate(n=>n===document.activeElement),"Quote navigation did not focus its original.");await latest();});
 await t.test("loaded original navigation preserves its existing DOM node and composer",async()=>{await article(parents[124].id).evaluate(n=>n.setAttribute('data-original-node','retained'));await article(uiReplyId).locator('[data-message-quote] button').click();await untilTutor(()=>article(parents[124].id).evaluate(n=>n===document.activeElement),"Loaded quote original was not focused.");assert.equal(await article(parents[124].id).getAttribute('data-original-node'),'retained');assert.equal(await editor.inputValue(),draft);await latest();});
 await t.test("a cancelled quote body cannot clear a newer selection after a replacement error",async()=>{
  await latest();const path=`${f.web.origin}/api/chat-rooms/${room.id}/messages/search-context`,failed=async(route:Route)=>{if(route.request().postDataJSON().messageId===parents[124].id)await route.fulfill({status:404,contentType:'application/json',body:JSON.stringify({ok:false,error:{code:'MESSAGE_UNAVAILABLE',message:'Original message unavailable.'}})});else await route.continue();};
  // A literal browser script keeps Node transpiler helpers out of the response-body gate.
  await page.evaluate(`(()=>{const originalId=${JSON.stringify(parents[4].id)},nativeFetch=window.fetch,state={captured:false,status:0,release:()=>{},restore:()=>{}};const gate=new Promise(resolve=>{state.release=resolve;});state.restore=()=>{window.fetch=nativeFetch;};Reflect.set(window,"__ts021QuoteBodyGate",state);window.fetch=async(input,init)=>{const response=await nativeFetch.call(window,input,init),url=new URL(input instanceof Request?input.url:String(input),location.href);if(url.pathname.endsWith("/messages/search-context")&&typeof init?.body==="string"&&JSON.parse(init.body).messageId===originalId){const value=await response.clone().json();state.status=response.status;Object.defineProperty(response,"json",{value:async()=>{state.captured=true;await gate;return value;}});}return response;};})()`);
  await page.route(path,failed);try{await article(seeded.id).locator('[data-message-quote] button').click();await untilTutor(()=>page.evaluate(()=>Reflect.get(window,'__ts021QuoteBodyGate').captured),'The original authorised response body was not held.');assert.equal(await page.evaluate(()=>Reflect.get(window,'__ts021QuoteBodyGate').status),200);await article(uiReplyId).locator('[data-message-quote] button').click();await page.getByText('Original message unavailable. Check current room access or try again.',{exact:true}).waitFor();await select(seeded.id);const newer='A newer reply draft after replacement navigation';await editor.fill(newer);await page.evaluate(()=>Reflect.get(window,'__ts021QuoteBodyGate').release());await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));assert((await preview().innerText()).includes(seeded.body));assert.equal(await editor.inputValue(),newer);assert.equal(await editor.getAttribute('data-reply-editor'),'retained');await cancel();}finally{await page.evaluate(()=>{const state=Reflect.get(window,'__ts021QuoteBodyGate');state.release();state.restore();Reflect.deleteProperty(window,'__ts021QuoteBodyGate');});await page.unroute(path,failed);if(await page.getByRole('button',{name:'Cancel reply',exact:true}).count())await cancel();await latest();}
 });
 await t.test("lost successful response retries the original target and UUID while preserving a newer target and draft",async()=>{await latest();await select(parents[124].id);await editor.fill('A safely retried fictional answer');const endpoint=`${f.web.origin}/api/chat-rooms/${room.id}/messages`;let firstBody:Record<string,string>|undefined;const lose=async(route:Route)=>{firstBody=route.request().postDataJSON();const response=await route.fetch();assert.equal(response.status(),200);await route.abort('failed');};await page.route(endpoint,lose);await page.getByRole('button',{name:'Send message',exact:true}).click();await page.getByRole('button',{name:'Retry message',exact:true}).waitFor();await page.unroute(endpoint,lose);assert(firstBody);await select(seeded.id);await editor.fill('Newer independent draft');const ack=page.waitForResponse(r=>r.request().method()==='POST'&&r.url()===endpoint);await page.getByRole('button',{name:'Retry message',exact:true}).click();const response=await ack;assert.equal(response.status(),200);assert.deepEqual(response.request().postDataJSON(),firstBody);assert.equal(await editor.inputValue(),'Newer independent draft');assert((await preview().innerText()).includes(seeded.body));await cancel();});
 const moderation=createRoomModerationRepository(f.pool,{enabled:true,secret:'fictional-reply-browser-moderation-secret-32'});
 const decision=async(id:string,restore=false)=>{if(!restore)await f.reportMessage(page,room.id,id,'harassment','Fictional original quotation confidentiality evidence');const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[id])).rows[0].id;let current=await moderation.getCase(f.members.admin.actor,{caseId});if(!restore&&!current.capabilities.actions.includes('remove')){assert(current.capabilities.actions.includes('reopen'));await moderation.act(f.members.admin.actor,{caseId,input:{action:'reopen',revision:current.case.revision,clientActionId:randomUUID(),reason:'Fictional repeated visibility qualification.'}});current=await moderation.getCase(f.members.admin.actor,{caseId});}await moderation.act(f.members.admin.actor,{caseId,input:{action:restore?'restore':'remove',revision:current.case.revision,clientActionId:randomUUID(),reason:'Fictional reply original removal and restoration.'}});};
 await t.test("removal of an original outside the live page immediately hides quotes and composer without losing the child or draft",async()=>{await latest();await article(seeded.id).locator('[data-message-quote] button').click();await select(parents[4].id);await latest();await editor.fill(draft);assert.equal(await article(parents[4].id).count(),0);await decision(parents[4].id);await untilTutor(async()=>await article(seeded.id).locator('[data-message-quote]').innerText()==='Original message unavailable',"Unloaded removed original remained in a reply quote.");assert.equal(await article(seeded.id).locator('[data-message-quote] button').count(),0);assert.equal(await editor.inputValue(),draft);assert(await page.getByRole('button',{name:'Send message',exact:true}).isDisabled());assert(!(await preview().innerText()).includes('hiddenoldneedle'));assert((await article(seeded.id).innerText()).includes(seeded.body));await decision(parents[4].id,true);await untilTutor(async()=>await article(seeded.id).locator('[data-message-quote] button').count()===1,"Authorised restored original did not receive a fresh projection.");assert(!(await preview().innerText()).includes('hiddenoldneedle'));await cancel();});
 await t.test("historical search context conceals and freshly restores an unloaded original without hiding its child",async()=>{await editor.fill(draft);await page.getByRole('button',{name:'Search messages',exact:true}).click();await page.getByLabel('Keywords',{exact:true}).fill('referring unloaded');const done=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/messages/search'));await page.getByRole('button',{name:'Search',exact:true}).click();assert.equal((await done).status(),200);await page.getByRole('list',{name:'Message search results',exact:true}).getByRole('button',{name:'View message in context',exact:true}).click();await article(seeded.id).waitFor();assert.equal(await article(parents[4].id).count(),0);assert.equal(await article(seeded.id).locator('[data-message-quote] button').count(),1);await decision(parents[4].id);await untilTutor(async()=>await article(seeded.id).locator('[data-message-quote]').innerText()==='Original message unavailable','Historical quote retained a removed original.');assert((await article(seeded.id).innerText()).includes(seeded.body));await decision(parents[4].id,true);await untilTutor(async()=>await article(seeded.id).locator('[data-message-quote] button').count()===1,'Historical restore did not use a fresh bounded projection.');assert.equal(await editor.inputValue(),draft);await latest();});
 await t.test("search matches only authored text while quoted context remains available",async()=>{await page.getByRole('button',{name:'Search messages',exact:true}).click();await page.getByLabel('Keywords',{exact:true}).fill('hiddenoldneedle');const done=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/messages/search'));await page.getByRole('button',{name:'Search',exact:true}).click();assert.equal((await done).status(),200);await untilTutor(async()=>await page.getByRole('list',{name:'Message search results',exact:true}).locator('li').count()===1,"Quoted original text was indexed as reply content.");await page.getByRole('button',{name:'Close search',exact:true}).click();});
 assert.equal(await f.privateFingerprint(),privateBefore);
 await t.test("tutor replies to a student's authored message with a compact one-level quote",async()=>{const own=await f.signInPersona('owner');await f.openChat(own.page,room.id);const target=own.page.locator(`article[data-message-id="${uiReplyId}"]`);await target.waitFor();await target.getByRole('button',{name:'Message actions',exact:true}).click();await own.page.getByRole('menuitem',{name:'Reply',exact:true}).click();const input=own.page.getByRole('textbox',{name:'Message',exact:true});await input.fill('A fictional tutor answer to a student');const saved=own.page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.endsWith('/messages'));await input.press('Enter');const response=await saved;assert.equal(response.status(),200);const payload=await response.json();assert.equal(payload.result.message.replyTo.id,uiReplyId);await own.page.close();await page.bringToFront();await latest();await article(payload.result.message.id).waitFor();});
 await t.test("a delayed successful reply preserves a newer draft and selected original",async()=>{await latest();await select(parents[124].id);await editor.fill('Delayed submitted reply');let captured=false,release!:()=>void;const gate=new Promise<void>(r=>{release=r;}),endpoint=`${f.web.origin}/api/chat-rooms/${room.id}/messages`;const hold=async(route:Route)=>{const response=await route.fetch();assert.equal(response.status(),200);captured=true;await gate;await route.fulfill({response});};await page.route(endpoint,hold);try{await page.getByRole('button',{name:'Send message',exact:true}).click();await untilTutor(()=>captured,'The accepted reply was not held.');await select(seeded.id);await editor.fill('Newer draft while an old reply is pending');release();await untilTutor(()=>page.getByRole('button',{name:'Send message',exact:true}).isVisible(),'The accepted reply did not complete.');assert.equal(await editor.inputValue(),'Newer draft while an old reply is pending');assert((await preview().innerText()).includes(seeded.body));await cancel();}finally{release();await page.unroute(endpoint,hold);}});
 await t.test("a blocked original becomes unavailable while another author's reply stays readable",async()=>{const original=(await f.sendModerationMessage(room.id,'A fictional guardian original','guardian')).message,answer=(await post('A reply independently readable after blocking',original.id)).message;await latest();await article(answer.id).waitFor();const privateMessages=createMessagingRepository(f.pool);await privateMessages.blockUser(f.members.student.actor,f.members.guardian.userId);try{await untilTutor(async()=>await article(answer.id).locator('[data-message-quote]').innerText()==='Original message unavailable','A blocked original leaked through an authorised reply.');assert((await article(answer.id).innerText()).includes(answer.body));assert.equal(await article(original.id).count(),0);}finally{await privateMessages.unblockUser(f.members.student.actor,f.members.guardian.userId);}await untilTutor(async()=>await article(answer.id).locator('[data-message-quote] button').count()===1,'Unblocking did not recover a freshly authorised quote.');});
 await t.test("a late member sees an authorised child without the pre-admission original",async()=>{const isolated=await f.repository.createTutorRoom(f.members.tutor.actor,{name:'Fictional reply admission boundary',status:'active',visibility:'public'}),original=(await f.repository.persistMessage(f.members.tutor.actor,{roomId:isolated.id,expectedGeneration:'0',body:'Pre-admission confidential fictional original'})).message;await f.repository.joinRoom(f.members.student.actor,{roomId:isolated.id});const answer=(await f.repository.persistMessage(f.members.tutor.actor,{roomId:isolated.id,expectedGeneration:'0',body:'A readable later fictional answer',replyToMessageId:original.id})).message;await f.openChat(page,isolated.id);await article(answer.id).waitFor();assert.equal(await article(answer.id).locator('[data-message-quote]').innerText(),'Original message unavailable');assert(!(await history.innerText()).includes(original.body));await f.openChat(page,room.id);await latest();});
 for(const width of[320,390])await t.test(`reply composer and quoted bubbles fit ${width}px with keyboard focus and touch targets`,async()=>{await latest();await page.setViewportSize({width,height:820});await select(parents[124].id,true);await editor.fill(draft);assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));assert(await history.evaluate(n=>n.clientHeight>=90),"The reply composer must leave visible, usable message history.");const size=await page.getByRole('button',{name:'Cancel reply',exact:true}).boundingBox();assert(size&&size.height>=44&&size.width>=44);await f.screenshot(page,`chat-replies-${width}-mobile`);await editor.press('Escape');assert.equal(await editor.inputValue(),draft);});
 await page.setViewportSize({width:1440,height:1000});await select(parents[124].id);await f.screenshot(page,'chat-replies-desktop');await cancel();
 await t.test("real logout and account replacement discard selected original, draft and protected composer cache",async()=>{await select(parents[124].id);const secretDraft='A fictional draft belonging only to the first account';await editor.fill(secretDraft);await page.getByRole('button',{name:'Sign Out',exact:true}).click();await page.waitForURL(u=>u.pathname==='/account');await f.authenticate(page,'guardian');await f.openChat(page,room.id);assert.equal(await preview().count(),0);assert.equal(await editor.inputValue(),'');assert(!(await page.locator('body').innerText()).includes(secretDraft));assert.equal(await page.evaluate(text=>[...Object.values(localStorage),...Object.values(sessionStorage)].some(v=>v.includes(text)),secretDraft),false);});
 assert.equal(f.diagnostics.pageErrors,0);assert.deepEqual(f.directoryPageErrors,[]);
});

test("R45 foreground socket loss hides quotes and fences an accepted response until fresh reconciliation", async t => {
  replyEnvironment(t);
  const f = await moderationBrowserFixture(t), room = f.moderationRooms.ordinary;
  const admin = await f.signInPersona("admin");
  await f.signInPersona("owner");
  const removed = (await f.sendModerationMessage(room.id, "Private fictional original for removal", "owner")).message;
  const retained = (await f.sendModerationMessage(room.id, "Eligible fictional original for recovery", "owner")).message;
  const peer = (await f.repository.persistMessage(f.members.guardian.actor, {
    roomId: room.id, expectedGeneration: "0", body: "An independently readable peer response", replyToMessageId: retained.id,
  })).message;
  const {page} = await f.signInPersona("student");
  await f.openChat(page, room.id);
  const endpoint = f.web.origin + "/api/chat-rooms/" + room.id + "/messages";
  const editor = page.getByRole("textbox", {name:"Message", exact:true});
  const preview = page.getByRole("region", {name:"Reply preview"});
  const article = (id:string) => page.locator('article[data-message-id="' + id + '"]');
  const quoted = (id:string) => article(id).locator("[data-message-quote]");
  const search = page.getByRole("button", {name:"Search messages", exact:true});
  const select = async () => {
    await article(removed.id).getByRole("button", {name:"Message actions"}).click();
    await page.getByRole("menuitem", {name:"Reply",exact:true}).click();
    await preview.getByText(removed.body, {exact:true}).waitFor();
  };
  await f.reportMessage(page,room.id,removed.id);
  const caseId = (await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[removed.id])).rows[0].id;
  await select();
  await editor.fill("First accepted fictional reply");
  const saved = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST");
  await editor.press("Enter");
  const own = (await (await saved).json()).result.message;
  await quoted(own.id).getByText(removed.body,{exact:true}).waitFor();
  await quoted(peer.id).getByText(retained.body,{exact:true}).waitFor();
  const protectedAuthor = own.replyTo.displayName;
  assert(protectedAuthor && (await quoted(own.id).innerText()).includes(protectedAuthor));
  await select();
  const held = Promise.withResolvers<void>(), reconnect = Promise.withResolvers<void>(), fresh = Promise.withResolvers<void>();
  let delayedId = "", freshChecks = 0;
  await page.route(endpoint, async route => {
    const response = await route.fetch(), message = (await response.json()).result.message;
    assert.equal(message.replyTo.preview, removed.body);
    delayedId = message.id;
    await held.promise;
    await route.fulfill({response});
  });
  await page.route("**/api/realtime/ticket", async route => { await reconnect.promise; await route.continue(); });
  try {
    await editor.fill("Delayed authorised response");
    await editor.press("Enter");
    await untilTutor(() => !!delayedId, "The valid pre-disconnection acknowledgement was not captured.");
    const draft = "Keep my independent work";
    await editor.fill(draft);
    const socket = [...f.service().io.sockets.sockets.values()].find(s => s.data.userId === f.members.student.userId);
    assert(socket);
    socket.conn.close();
    await untilTutor(() => search.isDisabled(), "The room subscription was not retired.");
    const exposure = async () => {
      const protectedText = (await page.locator('[data-message-quote], [aria-label="Reply preview"]').allTextContents()).join(" ");
      return {
        live: await page.locator("[data-message-quote] button").count(),
        selected: await preview.locator("blockquote").count(),
        containsOriginal: [protectedAuthor,removed.body,retained.body].some(value=>protectedText.includes(value)),
      };
    };
    const disconnected = await exposure();
    assert(await page.evaluate(() => document.hasFocus() && document.visibilityState === "visible"));
    await f.action(admin.context,caseId,{action:"remove",reason:"Fictional offline removal check."});
    const moderated = await exposure();
    held.resolve();
    await article(delayedId).waitFor();
    await page.getByRole("button",{name:"Send message",exact:true}).waitFor();
    const late = await exposure();
    console.log("Foreground quote and selection counts", {disconnected,moderated,late});
    const concealed = {live:0,selected:0,containsOriginal:false};
    for (const sample of [disconnected,moderated,late]) assert.deepEqual(sample,concealed);
    for (const id of [own.id,peer.id,delayedId]) assert.equal(await quoted(id).innerText(),"Original message unavailable");
    assert.match(await preview.innerText(),/Original message unavailable/);
    assert.equal(await editor.inputValue(),draft);
    await page.route(endpoint+"/reconcile", async route => {
      const response = await route.fetch();
      freshChecks++;
      await fresh.promise;
      await route.fulfill({response});
    });
    reconnect.resolve();
    await untilTutor(() => search.isEnabled(), "The replacement subscription did not establish.");
    await untilTutor(() => freshChecks > 0, "No fresh reconciliation after resubscription.");
    assert.deepEqual(await exposure(),concealed);
    fresh.resolve();
    await quoted(peer.id).getByText(retained.body,{exact:true}).waitFor();
    for (const id of [own.id,delayedId]) assert.equal(await quoted(id).innerText(),"Original message unavailable");
    assert.match(await preview.innerText(),/Original message unavailable/);
    assert.equal(await editor.inputValue(),draft);
    assert(await page.getByRole("button",{name:"Send message",exact:true}).isDisabled());
    assert(freshChecks <= 2);
    assert.equal(f.diagnostics.pageErrors,0);
  } finally {
    held.resolve(); reconnect.resolve(); fresh.resolve();
    await page.unrouteAll({behavior:"wait"});
  }
});

test("R43 and R44 lost acknowledgements preserve independent mobile composer choices", async t => {
  // The shared fixture seeds 62 messages in one burst. Use the content-control
  // suite's fixture allowance and exercise the real default duplicate policy.
  replyEnvironment(t,{CHAT_SPAM_CONTROLS_ENABLED:"true",CHAT_SPAM_FINGERPRINT_KEY:"a".repeat(64),CHAT_SPAM_BURST_LIMIT:"100"});
  const f = await moderationBrowserFixture(t), room = f.moderationRooms.ordinary;
  const admin = await f.signInPersona("admin");
  const removed = (await f.sendModerationMessage(room.id,"Fictional moderated question","owner")).message;
  const target = (await f.sendModerationMessage(room.id,"Fictional second question","owner")).message;
  const {page,context} = await f.signInPersona("student");
  await f.openChat(page,room.id);
  const path = "/api/chat-rooms/"+room.id+"/messages", endpoint = f.web.origin+path;
  const editor = page.getByRole("textbox",{name:"Message",exact:true});
  const button = (name:string) => page.getByRole("button",{name,exact:true});
  const preview = page.getByRole("region",{name:"Reply preview"});
  const requests: Array<{body:string;clientMessageId:string;replyToMessageId?:string}> = [];
  page.on("request",r => { if(r.url() === endpoint && r.method() === "POST") requests.push(r.postDataJSON()); });
  const rows = async (body:string) => (await f.pool.query(
    'SELECT "clientMessageId","replyToMessageId" FROM chat_room_message WHERE "roomId"=$1 AND body=$2',[room.id,body])).rows;
  const select = async (id:string) => {
    await page.locator('article[data-message-id="'+id+'"]').getByRole("button",{name:"Message actions"}).click();
    await page.getByRole("menuitem",{name:"Reply",exact:true}).press("Enter");
    await preview.locator("blockquote").waitFor();
    await untilTutor(() => editor.evaluate(n => document.activeElement === n),"No keyboard focus after Reply.");
  };
  const lose = async (body:string) => {
    const count = requests.length;
    await editor.fill(body);
    await page.route(endpoint,async route => {
      const response = await route.fetch();
      assert.equal(response.status(),200);
      assert.equal((await response.json()).result.idempotent,false);
      await route.abort("failed");
    },{times:1});
    await editor.press("Enter");
    await button("Retry message").waitFor();
    assert.equal(requests.length,count+1);
    assert.equal(requests[count].body,body);
    return requests[count];
  };
  const waitForSend = () => page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST");
  const retry = async (first:typeof requests[number]) => {
    const count = requests.length, ack = waitForSend();
    await button("Retry message").click();
    const response = await ack;
    assert.equal(response.status(),200);
    assert.equal((await response.json()).result.idempotent,true);
    await button("Retry message").waitFor({state:"detached"});
    assert.equal(requests.length,count+1);
    assert.deepEqual(requests[count],first);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  };
  await t.test("R43 ordinary retry leaves an invalidated draft protected until explicit keyboard cancellation at 320px",async()=>{
    await page.setViewportSize({width:320,height:844});
    const old = await lose("An earlier ordinary submission");
    assert.equal(old.replyToMessageId,undefined);
    await select(removed.id);
    await f.reportMessage(page,room.id,removed.id);
    const caseId = (await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[removed.id])).rows[0].id;
    await f.action(admin.context,caseId,{action:"remove",reason:"Fictional retry protection test."});
    await preview.getByText(/Original message unavailable/).waitFor();
    const body = "A deliberately protected draft";
    await editor.fill(body);
    await retry(old);
    assert.equal(await editor.inputValue(),body);
    assert.match(await preview.innerText(),/Original message unavailable/);
    assert(await button("Send message").isDisabled());
    await editor.press("Enter");
    assert.equal(requests.length,2);
    assert.deepEqual(await rows(body),[]);
    await f.screenshot(page,"reply-invalidated-retry-320");
    await button("Cancel reply").press("Enter");
    assert.equal(await editor.inputValue(),body);
    const saved=waitForSend(); await editor.press("Enter");
    assert.equal((await saved).status(),200);
    assert.equal(requests.length,3);
    assert.deepEqual(await rows(body),[{clientMessageId:requests[2].clientMessageId,replyToMessageId:null}]);
    assert.deepEqual(await rows(old.body),[{clientMessageId:old.clientMessageId,replyToMessageId:null}]);
  });
  for (const identical of [false,true]) await t.test(`R44 same original and ${identical?"identical":"different"} text survive retry`, async()=>{
    const width = identical ? 320 : 390;
    await page.setViewportSize({width,height:844});
    const oldBody = identical ? "An identical classroom response" : "A first reply";
    const newer = identical ? oldBody : "A different new response";
    await select(target.id);
    const old = await lose(oldBody);
    assert.equal(old.replyToMessageId,target.id);
    await editor.press("Escape"); await preview.waitFor({state:"detached"});
    await select(target.id); await editor.fill(newer);
    if (identical) {
      const count=requests.length;
      await editor.press("Enter");
      await page.getByText(/This matches an unconfirmed message/).waitFor();
      assert.equal(requests.length,count);
    }
    await retry(old);
    assert.equal(await editor.inputValue(),newer);
    assert.equal(await preview.locator("blockquote").innerText(),target.body);
    assert.deepEqual(await rows(oldBody),[{clientMessageId:old.clientMessageId,replyToMessageId:target.id}]);
    await f.screenshot(page,"reply-reselected-retry-"+width);
    const saved=waitForSend(); await editor.press("Enter");
    const response=await saved;
    assert.equal(response.status(),200);
    const current=response.request().postDataJSON();
    assert.notEqual(current.clientMessageId,old.clientMessageId);
    assert.equal(current.body,newer); assert.equal(current.replyToMessageId,target.id);
    assert.equal((await response.json()).result.message.replyTo.id,target.id);
    const persisted=await rows(newer);
    assert.deepEqual(persisted.map(row=>row.clientMessageId).sort(),(identical?[old.clientMessageId,current.clientMessageId]:[current.clientMessageId]).sort());
    if (identical) {
      const token=await f.chatContext(page,room.id);
      const repeat=()=>f.request(context,"POST",path,{body:newer,clientMessageId:randomUUID(),replyToMessageId:target.id},token);
      assert.equal((await repeat()).status(),200);
      // Use the native request directly so the fixture cannot retry a real 429.
      const limited=await page.evaluate(async ({path,token,body,replyToMessageId})=>{
        const result=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json","X-Chat-Context":token},
          body:JSON.stringify({body,replyToMessageId,clientMessageId:crypto.randomUUID()})});
        return [result.status,(await result.json()).error?.code];
      },{path,token,body:newer,replyToMessageId:target.id});
      assert.deepEqual(limited,[429,"SPAM_DUPLICATE"]);
      assert.equal((await rows(newer)).length,3);
    }
  });
  assert.equal(f.diagnostics.pageErrors,0);
});

test("R45 offline moderation, blocking, membership loss and session expiry use current authority", async t => {
  replyEnvironment(t);
  const f = await moderationBrowserFixture(t), room = f.moderationRooms.ordinary;
  const admin = await f.signInPersona("admin");
  const blocked = (await f.sendModerationMessage(room.id,"Hidden by a new block","guardian")).message;
  const restored = (await f.sendModerationMessage(room.id,"Restored by independent moderator","owner")).message;
  const reply = async (body:string,replyToMessageId:string) => (await f.repository.persistMessage(f.members.tutor.actor,{
    roomId:room.id,expectedGeneration:"0",clientMessageId:randomUUID(),body,replyToMessageId,
  })).message;
  const first = await reply("First independent answer",blocked.id), second = await reply("Second independent answer",restored.id);
  const {page} = await f.signInPersona("student");
  const quote = (id:string) => page.locator('article[data-message-id="'+id+'"] [data-message-quote]');
  const editor = page.getByRole("textbox",{name:"Message",exact:true});
  const drop = async (work:()=>Promise<void>) => {
    const ticket = "**/api/realtime/ticket";
    // Fail each reconnect immediately while offline. A pending ticket can
    // time out independently or be aborted when session ownership ends.
    const hold = (route:Route) => route.abort("failed");
    await page.route(ticket,hold);
    try {
      const socket = [...f.service().io.sockets.sockets.values()].find(s => s.data.userId === f.members.student.userId);
      assert(socket);
      socket.conn.close();
      await untilTutor(() => page.getByRole("button",{name:"Search messages",exact:true}).isDisabled(),"Subscription still active.");
      assert.equal(await page.locator("[data-message-quote] button").count(),0);
      await work();
    } finally { await page.unroute(ticket,hold); }
  };
  await f.openChat(page,room.id);
  await f.reportMessage(page,room.id,restored.id);
  const caseId = (await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[restored.id])).rows[0].id;
  await f.action(admin.context,caseId,{action:"remove",reason:"Fictional pre-disconnection decision."});
  await quote(second.id).getByText("Original message unavailable").waitFor();
  await editor.fill("Student work kept during historical navigation");
  await quote(first.id).getByRole("button").click();
  await page.getByText("Historical messages.",{exact:false}).waitFor();
  await quote(first.id).getByText(blocked.body).waitFor();
  const messaging = createMessagingRepository(f.pool);
  await drop(async()=>{
    assert.equal(await page.locator("article[data-message-id]").count(),0);
    await f.action(admin.context,caseId,{action:"restore",reason:"Fictional offline restoration."});
    await messaging.blockUser(f.members.guardian.actor,f.members.student.userId);
  });
  await page.getByText("Live updates connected",{exact:true}).waitFor();
  assert.equal(await page.locator("article[data-message-id]").count(),0);
  await page.getByRole("button",{name:"Return to latest messages",exact:true}).click();
  await quote(second.id).getByText(restored.body).waitFor();
  assert.equal(await quote(first.id).innerText(),"Original message unavailable");
  assert.equal(await page.getByText(blocked.body,{exact:true}).count(),0);
  assert.equal(await editor.inputValue(),"Student work kept during historical navigation");
  await drop(async()=>{
    const member = await f.moderationMember(room.id,"student");
    await f.repository.changeMembership(f.members.admin.actor,{roomId:room.id,userId:f.members.student.userId,
      expectedGeneration:member.membershipGeneration,expectedVersion:member.version,membershipStatus:"removed"});
  });
  await page.getByRole("heading",{name:"Room chat unavailable",exact:true}).waitFor();
  assert.equal(await editor.count(),0);
  assert(!(await page.content()).includes(restored.body));

  const otherRoom = f.moderationRooms.continuity;
  const original = (await f.sendModerationMessage(otherRoom.id,"Original before session expiry","owner")).message;
  const child = (await f.repository.persistMessage(f.members.tutor.actor,{roomId:otherRoom.id,expectedGeneration:"0",
    clientMessageId:randomUUID(),body:"Answer before expiry",replyToMessageId:original.id})).message;
  await f.openChat(page,otherRoom.id);
  await quote(child.id).getByText(original.body).waitFor();
  await editor.fill("A private expiring draft");
  await drop(async()=>{
    // Expire at the HTTP boundary. Otherwise a concurrent unread check can
    // correctly remove the whole workspace before the refresh click lands.
    const check = f.web.origin+"/api/chat-rooms/"+otherRoom.id+"/messages/reconcile";
    await page.route(check,async route=>{
      const expired=await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp() WHERE "userId"=$1',[f.members.student.userId]);
      assert(expired.rowCount);
      await route.continue();
    },{times:1});
    const denied=page.waitForResponse(r=>r.url()===check);
    await page.getByRole("button",{name:"Refresh messages",exact:true}).click();
    assert.equal((await denied).status(),401);
    await page.getByRole("heading",{name:"Room chat unavailable",exact:true}).waitFor();
    assert.equal(await editor.count(),0);
    const html=await page.content();
    for (const value of [original.body,child.body,"A private expiring draft"]) assert(!html.includes(value));
  });
  assert.equal(f.diagnostics.pageErrors,0);
});
