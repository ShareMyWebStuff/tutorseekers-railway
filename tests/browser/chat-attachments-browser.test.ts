import {test} from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {readFile} from "node:fs/promises";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {replyEnvironment} from "../chat-reply-test-helpers";
import {isolatedServices} from "../attachment-services";
import {isolate} from "../../src/lib/chat-rooms/attachments/isolate";
import {workOnce} from "../../src/lib/chat-rooms/attachments/worker";

test("private group files, drafts, keyboard, mobile preview, authorised download and withdrawal",{timeout:210000},async t=>{
  const {store,scanner}=isolatedServices();
  const signal=AbortSignal.timeout(200000);
  await scanner.ready(signal);await store.ready(signal);
  replyEnvironment(t,{CHAT_ATTACHMENTS_ENABLED:"true",CHAT_ATTACHMENT_DELIVERY_ENABLED:"true"});
  // Register object cleanup before the fixture's FIFO database teardown.
  const cleanup:{objects?:()=>Promise<void>}={};
  t.after(async()=>cleanup.objects?.());
  const f=await moderationBrowserFixture(t),roomId=f.moderationRooms.ordinary.id;
  cleanup.objects=async()=>{
    const files=await f.pool.query("SELECT id FROM chat_room_attachment WHERE \"roomId\"=$1",[roomId]);
    for(const {id} of files.rows)for(const part of ["source","download","thumb","preview"] as const)
      await store.remove(id,part,AbortSignal.timeout(10000));
  };
  const parent=(await f.sendModerationMessage(roomId,"Explain this figure","student")).message.id;
  const author=await f.signInPersona("guardian"),peer=await f.signInPersona("student"),page=author.page;
  await f.openChat(peer.page,roomId);await f.openChat(page,roomId);
  const composer=page.getByRole("textbox",{name:"Message",exact:true}),input=page.getByLabel("Choose attachments");
  const send=page.getByRole("button",{name:"Send message",exact:true});
  const text={name:"Practice.txt",mimeType:"text/plain",buffer:Buffer.from("Find the perimeter.")};
  const image=await sharp({create:{width:360,height:180,channels:3,background:"#f7c843"}}).png().toBuffer();
  await composer.fill("A yellow rectangle");
  await page.locator('article[data-message-id="'+parent+'"]').getByRole("button",{name:"Message actions"}).press("Enter");
  await page.getByRole("menuitem",{name:"Reply",exact:true}).press("Enter");
  await input.setInputFiles({...text,name:"Blocked.html"});
  await page.getByText(/Check the file type/).waitFor();
  await composer.evaluate(el=>{
    const data=new DataTransfer();data.setData("text/plain","Ordinary paste");
    if(!el.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true})))throw Error();
    data.items.add(new File(["Drop"],"Drop.txt",{type:"text/plain"}));
    el.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:data}));
  });
  const check=page.getByText("Checking file",{exact:true});
  await check.waitFor();
  const [cancelled]=await Promise.all([page.waitForResponse(r=>r.url().endsWith("/cancel")),
    page.getByRole("button",{name:"Remove Drop.txt"}).press("Enter")]);
  assert.equal(cancelled.status(),200);
  await composer.evaluate((el,bytes)=>{
    const data=new DataTransfer();data.items.add(new File([new Uint8Array(bytes)],"Shape.png",{type:"image/png"}));
    el.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
  },Array.from(image));
  await check.waitFor();
  assert(await send.isDisabled());assert.equal(await composer.inputValue(),"A yellow rectangle");
  assert(await page.getByRole("region",{name:"Reply preview"}).isVisible());
  const approve=async()=>assert.equal(await workOnce(f.pool,isolate),"approved");
  await approve();await page.getByText("Ready",{exact:true}).waitFor();
  await page.getByRole("img",{name:"Selected image preview"}).waitFor();
  await send.press("Enter");
  const preview=peer.page.getByRole("button",{name:"Preview Shape.png"});
  await preview.waitFor();
  await peer.page.setViewportSize({width:320,height:640});
  await preview.press("Enter");
  const dialog=peer.page.getByRole("dialog",{name:"Shape.png"});
  await dialog.getByRole("img",{name:"A yellow rectangle"}).waitFor();
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await dialog.press("Escape");await dialog.waitFor({state:"hidden"});
  await page.bringToFront();
  await input.setInputFiles([text,{...text,name:"Other.txt"}]);
  await check.nth(1).waitFor();
  await approve();await approve();await page.getByText("Ready",{exact:true}).nth(1).waitFor();
  assert.equal(await composer.inputValue(),"");await send.press("Enter");
  const article=peer.page.locator("article").filter({hasText:"Practice.txt"});
  await peer.page.bringToFront();
  const [download]=await Promise.all([peer.page.waitForEvent("download"),article.getByRole("button",{name:"Download"}).first().press("Enter")]);
  assert.deepEqual(await readFile(await download.path()),text.buffer);
  await preview.press("Enter");
  await dialog.getByRole("img").waitFor();
  const {id}= (await f.pool.query('SELECT "messageId" AS id FROM chat_room_attachment WHERE name=$1',["Shape.png"])).rows[0];
  await f.reportMessage(peer.page,roomId,id,"child_safeguarding");
  await dialog.waitFor({state:"hidden"});await preview.waitFor({state:"hidden"});
});
