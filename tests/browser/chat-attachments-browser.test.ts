import {qualifyBrowser} from "../../benchmarks/performance/group-browser";
import { test, type TestContext } from "node:test";
import { cleanupBrowserFixture, type BrowserCleanupStep } from "./browser-test-cleanup";
import assert from "node:assert/strict";
import sharp from "sharp";
import {readFile} from "node:fs/promises";
import {moderationBrowserFixture} from "./chat-moderation-browser-fixture";
import {replyEnvironment} from "../chat-reply-test-helpers";
import {eicarSample,isolatedServices} from "../attachment-services";
import {isolate} from "../../src/lib/chat-rooms/attachments/isolate";
import {cleanup as cleanExpired,workOnce} from "../../src/lib/chat-rooms/attachments/worker";

test("private group files, drafts, keyboard, mobile preview, authorised download and withdrawal",{timeout:210000},async t=>{
  const {store,scanner}=isolatedServices();
  const signal=AbortSignal.timeout(200000);
  await scanner.ready(signal);await store.ready(signal);
  replyEnvironment(t,{CHAT_ATTACHMENTS_ENABLED:"true",CHAT_ATTACHMENT_DELIVERY_ENABLED:"true"});
  // Release dependent clients before draining the web server on POSIX.
  // Keep the schema alive for object discovery, including on a failed assertion.
  const steps: BrowserCleanupStep[] = [];
  t.after(async () => {
    try { await cleanupBrowserFixture(steps); }
    catch (error) {
      // The shared cleanup helper reduces errors to static phase names and kinds.
      if (error instanceof AggregateError) for (const failure of error.errors)
        console.error("Attachment cleanup", failure.message);
      throw error;
    }
  });
  const f = await moderationBrowserFixture({
    after(callback: (context: TestContext) => unknown) {
      steps.unshift({ name: "attachment fixture", run: () => callback(t) });
    },
  } as TestContext);
  const roomId = f.moderationRooms.ordinary.id;
  steps.splice(steps.length - 1, 0, { name: "attachment objects", run: async () => {
    const files=await f.pool.query("SELECT id FROM chat_room_attachment WHERE \"roomId\"=$1",[roomId]);
    for(const {id} of files.rows)for(const part of ["source","download","thumb","preview"] as const)
      await store.remove(id,part,AbortSignal.timeout(10000));
  } });
  const parent=(await f.sendModerationMessage(roomId,"Explain this figure","student")).message.id;
  const author=await f.signInPersona("guardian"),peer=await f.signInPersona("student"),page=author.page;
  const record=(name:string,value:number)=>t.diagnostic("group-perf "+name+"="+value.toFixed(2));
  if(process.env.CHAT_GROUP_QUALIFICATION==="1"){
    await qualifyBrowser(f,peer.page,record);
    peer.page.on("requestfinished",request=>{
      if(new URL(request.url()).pathname.endsWith("/thumb")&&request.timing().responseEnd>=0)
        record("thumbnail",request.timing().responseEnd);
    });
  }else await f.openChat(peer.page,roomId);
  await f.openChat(page,roomId);
  const composer=page.getByRole("textbox",{name:"Message",exact:true}),input=page.getByLabel("Choose attachments");
  const send=page.getByRole("button",{name:"Send message",exact:true});
  const text={name:"Practice.txt",mimeType:"text/plain",buffer:Buffer.from("Find the perimeter.")};
  const image=await sharp({create:{width:360,height:180,channels:3,background:"#f7c843"}}).png().toBuffer();
  const check=page.getByText("Checking file",{exact:true});
  const approve=async()=>assert.equal(await workOnce(f.pool,isolate),"approved");

  // R67: the PUT and scan after retry must use the original selection.
  const attempts: string[] = [];
  const initiate = "**/attachments/initiate";
  await page.route(initiate, async route => {
    attempts.push(route.request().postDataJSON().requestId);
    if (attempts.length > 1) return route.continue();
    await route.fulfill({ status: 429, headers: { "Retry-After": "2" }, json: { ok: false } });
  });
  await composer.fill("Draft retained through rollback");
  await input.setInputFiles({ ...text, name: "Retry.txt" });
  const retry = page.getByRole("button", { name: "Retry upload" });
  await page.getByText(/Upload limit reached. Try again at/).waitFor();
  assert(await retry.isDisabled());
  await composer.press("Enter");
  assert(await send.isDisabled());
  assert.equal(attempts.length, 1);
  await page.locator('button:enabled').filter({ hasText: "Retry upload" }).waitFor();
  const transfer = Promise.withResolvers<void>();
  await page.route("**/attachments/*/content", async route => {
    await transfer.promise;
    await route.continue();
  }, { times: 1 });
  await retry.press("Enter");
  try {
    await page.getByRole("progressbar", { name: "Upload progress" }).waitFor();
    assert(await send.isDisabled());
  } finally { transfer.resolve(); }
  await check.waitFor();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  await page.unroute(initiate);
  await approve();
  await page.getByText("Ready", { exact: true }).waitFor();

  // R68: simulate the next authoritative capability response in a rolling
  // disablement. Keep the real file, storage, cancellation and text endpoints.
  const reconcile = "**/messages/reconcile";
  await page.route(reconcile, async route => {
    const response = await route.fetch();
    const json = await response.json();
    delete json.result.page.room.attachmentLimits;
    await route.fulfill({ response, json });
  });
  const refresh = page.getByRole("button", { name: "Refresh messages" });
  await refresh.click();
  await page.getByText(/Attachments are currently unavailable/).waitFor();
  assert.equal(await composer.inputValue(), "Draft retained through rollback");
  assert(await send.isDisabled());
  await composer.press("Enter");
  assert.equal(await composer.inputValue(), "Draft retained through rollback");
  await page.getByRole("button", { name: "Remove Retry.txt" }).press("Enter");
  await composer.press("Enter");
  await peer.page.locator("article").filter({ hasText: "Draft retained through rollback" }).waitFor();
  await composer.fill("Second text without a file");
  await send.click();
  await peer.page.locator("article").filter({ hasText: "Second text without a file" }).waitFor();
  await page.unroute(reconcile);
  await refresh.click();
  await page.getByRole("button", { name: "Attach files" }).waitFor();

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
  await approve();await page.getByText("Ready",{exact:true}).waitFor();
  await page.getByRole("img",{name:"Selected image preview"}).waitFor();
  const replyStarted=performance.now();
  await send.press("Enter");
  const preview=peer.page.getByRole("button",{name:"Preview Shape.png"});
  await preview.waitFor();
  record("imageReceipt",performance.now()-replyStarted);
  await peer.page.setViewportSize({width:320,height:640});
  const previewStarted=performance.now();
  await preview.press("Enter");
  const dialog=peer.page.getByRole("dialog",{name:"Shape.png"});
  await dialog.getByRole("img",{name:"A yellow rectangle"}).waitFor();
  record("mobilePreview",performance.now()-previewStarted);
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await dialog.press("Escape");await dialog.waitFor({state:"hidden"});
  await page.bringToFront();
  await input.setInputFiles([text,{...text,name:"Other.txt"},{name:"Second.png",mimeType:"image/png",buffer:image}]);
  await check.nth(1).waitFor();
  await check.nth(2).waitFor();
  await approve();
  await approve();await approve();await page.getByText("Ready",{exact:true}).nth(1).waitFor();
  await page.getByText("Ready",{exact:true}).nth(2).waitFor();
  assert.equal(await composer.inputValue(),"");await send.press("Enter");
  const article=peer.page.locator("article").filter({hasText:"Practice.txt"});
  await peer.page.bringToFront();
  const downloadStarted=performance.now();
  const [download]=await Promise.all([peer.page.waitForEvent("download"),article.getByRole("button",{name:"Download"}).first().press("Enter")]);
  assert.deepEqual(await readFile(await download.path()),text.buffer);
  record("download",performance.now()-downloadStarted);

  // R66: withdraw just one attached image with a mounted portal. No
  // successful HTTP read may race the immediate realtime concealment.
  const viewer = peer.page;
  const second = viewer.getByRole("button", { name: "Preview Second.png" });
  await second.click();
  const open = viewer.getByRole("dialog", { name: "Second.png" });
  await open.getByRole("img").waitFor();
  const firstRead = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let reads = 0;
  await viewer.route(reconcile, async route => {
    const status = ++reads === 1 ? 429 : 503;
    firstRead.resolve();
    await releaseRead.promise;
    await route.fulfill({ status, headers: { "Retry-After": "1" },
      json: { ok: false, error: { code: status === 429 ? "RATE_LIMITED" : "UNAVAILABLE", message: "Try again" } } });
  });
  const withdraw = async (name: string) => {
    const result = await f.pool.query(
      `UPDATE chat_room_attachment SET status='withdrawn' WHERE "roomId"=$1 AND name=$2 AND status='attached'`,
      [roomId, name]);
    assert.equal(result.rowCount, 1);
  };
  const concealed = async () => {
    assert.equal(await viewer.getByText("Second.png", { exact: true }).count(), 0);
    assert.equal(await second.count(), 0);
    assert.equal(await open.count(), 0);
    assert.equal(await article.count(), 0);
  };
  try {
    await withdraw("Second.png");
    await open.waitFor({ state: "detached" });
    await firstRead.promise;
    await concealed();
  } finally { releaseRead.resolve(); }
  await viewer.getByText(/Message updates are paused briefly/).waitFor();
  await concealed();
  const recover = viewer.getByRole("button", { name: "Check access again" });
  await recover.waitFor();
  assert(reads >= 2);
  await concealed();
  await viewer.unroute(reconcile);
  await recover.click();
  await article.waitFor();
  assert.equal(await second.count(), 0);
  assert.equal(await article.getByRole("button", { name: "Download" }).count(), 2);

  // Release bytes prepared while authorised only after the preview is gone.
  await page.bringToFront();
  await input.setInputFiles({ name: "Delayed.png", mimeType: "image/png", buffer: image });
  await check.waitFor();
  await approve();
  await page.getByText("Ready", { exact: true }).waitFor();
  await send.click();
  await viewer.bringToFront();
  const delayed = viewer.getByRole("button", { name: "Preview Delayed.png" });
  const prepared = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  await viewer.route("**/attachments/*/preview", async route => {
    const response = await route.fetch();
    assert(response.ok());
    prepared.resolve();
    await release.promise;
    try { await route.fulfill({ response }); } finally { finished.resolve(); }
  }, { times: 1 });
  await delayed.click();
  await prepared.promise;
  try {
    await withdraw("Delayed.png");
    await viewer.getByRole("dialog", { name: "Delayed.png" }).waitFor({ state: "detached" });
  } finally { release.resolve(); }
  await finished.promise;
  await article.waitFor();
  assert.equal(await delayed.count(), 0);
  assert.equal(await viewer.getByText("Delayed.png", { exact: true }).count(), 0);

  // Exercise the real rejection path through quarantine, clamd, the isolated
  // processing child and both authenticated API boundaries.
  await page.bringToFront();
  const sample = eicarSample();
  await composer.fill("Draft after rejection");
  const initiated = page.waitForResponse(r => r.url().endsWith("/attachments/initiate"));
  await input.setInputFiles({ ...text, name: "Scan.txt", buffer: sample });
  const reservation = await (await initiated).json();
  assert.deepEqual(Object.keys(reservation).sort(), ["id", "name", "ok", "status"]);
  assert.equal(reservation.status, "reserved");
  await check.waitFor();
  assert.equal(await store.size(reservation.id, "source", signal), sample.length);
  assert.equal(await workOnce(f.pool, isolate), "rejected");
  await page.getByText("File rejected", { exact: true }).waitFor();
  assert(await send.isDisabled());
  assert.equal(await composer.inputValue(), "Draft after rejection");
  for (const part of ["download", "thumb", "preview"] as const)
    assert.equal(await store.size(reservation.id, part, signal), null);
  const prefix = "/api/chat-rooms/" + roomId;
  const blocked = await f.request(author.context, "POST", prefix + "/messages", {
    clientMessageId: crypto.randomUUID(), body: "", attachmentIds: [reservation.id],
  }, await f.chatContext(page, roomId));
  assert.equal(blocked.status(), 400);
  const refused = await f.request(peer.context, "GET", prefix + "/attachments/" + reservation.id + "/download",
    undefined, await f.chatContext(viewer, roomId));
  assert.equal(refused.status(), 404);
  assert.deepEqual(await refused.json(), { ok: false });
  const evidence = await f.pool.query(
    'SELECT status, reason, approved, artifacts, "messageId" FROM chat_room_attachment WHERE id=$1', [reservation.id]);
  assert.deepEqual(evidence.rows, [{ status: "rejected", reason: "invalid", approved: null, artifacts: null, messageId: null }]);
  await page.getByRole("button", { name: "Remove Scan.txt" }).click();

  // Exercise real object deletion beyond the grace period, alongside the
  // independently withdrawn image whose evidence must survive the sweep.
  const abandoned = await f.pool.query(`INSERT INTO chat_room_attachment
    ("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,created,expires,due)
    SELECT "roomId","ownerId",admission,"sessionHash",gen_random_uuid(),name,kind,$2,
      now()-interval '1 hour', now()-interval '30 minutes', now()-interval '1 hour'
    FROM chat_room_attachment WHERE id=$1 RETURNING id`, [reservation.id, text.buffer.length]);
  const stale = abandoned.rows[0].id;
  await store.put(stale, "source", text.buffer, text.buffer.length, signal);
  assert.deepEqual(await cleanExpired(f.pool, store), { removed: 1 });
  assert.equal(await store.size(stale, "source", signal), null);
  const retained = await f.pool.query(
    `SELECT id FROM chat_room_attachment WHERE "roomId"=$1 AND status='withdrawn' AND name='Second.png'`, [roomId]);
  assert.equal(await store.size(retained.rows[0].id, "source", signal), image.length);
  assert(await store.size(retained.rows[0].id, "download", signal));

  // The safeguarding report emits its own protected-content reset. Exercise
  // it last so a late reset cannot close the next test's independent preview.
  await viewer.bringToFront();
  await preview.waitFor();
  await preview.press("Enter");
  await dialog.getByRole("img").waitFor();
  const {id,fileId}= (await f.pool.query('SELECT "messageId" AS id,id AS "fileId" FROM chat_room_attachment WHERE name=$1',["Shape.png"])).rows[0];
  await f.reportMessage(peer.page,roomId,id,"child_safeguarding");
  await dialog.waitFor({state:"hidden"});await preview.waitFor({state:"hidden"});

  assert.equal(await store.size(fileId,"source",signal),image.length);
  assert(await store.size(fileId,"download",signal));
  const target=viewer.locator(`article[data-message-id="${id}"]`);
  await target.getByText("A yellow rectangle",{exact:true}).waitFor();
  assert(!((await target.innerText()).includes("Shape.png")));

  // A live student loses just this room, including its remaining cards.
  const membership=await f.moderationMember(roomId,"student");
  await f.repository.changeMembership(f.members.admin.actor,{roomId,userId:f.members.student.userId,
    expectedGeneration:membership.membershipGeneration,expectedVersion:membership.version,membershipStatus:"removed"});
  await viewer.getByRole("heading",{name:"Room chat unavailable",exact:true}).waitFor();
  assert.equal(await viewer.locator("article[data-message-id]").count(),0);
  assert.equal(await article.count(),0);

  // Inspect the same report, then change authority with evidence on screen.
  const admin=await f.signInPersona("admin");
  const {caseId}=(await f.pool.query('SELECT id AS "caseId" FROM chat_room_moderation_case WHERE "messageId"=$1',[id])).rows[0];
  const path=`/admin/chat-rooms/reports/${caseId}`;
  await f.navigate(admin.page,path);
  await admin.page.getByRole("textbox",{name:"Inspection reason",exact:true}).fill("Fictional attachment review");
  await admin.page.getByRole("button",{name:"Inspect reported message",exact:true}).click();
  const panel=admin.page.getByRole("region",{name:"Protected message evidence",exact:true});
  await panel.waitFor();
  assert((await panel.innerText()).includes("A yellow rectangle"));
  await f.pool.query(`UPDATE "user" SET role='student' WHERE id=$1`,[f.members.admin.userId]);
  await panel.waitFor({state:"hidden"});
  assert(!(await admin.page.locator("body").innerText()).includes("A yellow rectangle"));
  await admin.page.getByRole("button",{name:"Sign Out",exact:true}).click();
  await admin.page.getByRole("button",{name:"Sign Out",exact:true}).waitFor({state:"hidden"});
  await f.authenticate(admin.page,"student");
  await f.refreshModerationIdentity(admin.context);
  await f.navigate(admin.page,path);
  assert.equal(await panel.count(),0);
  assert(!(await admin.page.content()).includes("A yellow rectangle"));
  const inspections=await f.pool.query(`SELECT kind FROM chat_room_moderation_action
    WHERE "caseId"=$1 AND kind IN ('evidence_inspected','reporter_details_accessed')`,[caseId]);
  assert.deepEqual(inspections.rows,[{kind:"evidence_inspected"}]);
  t.diagnostic("Attachment browser security checks complete");
});
