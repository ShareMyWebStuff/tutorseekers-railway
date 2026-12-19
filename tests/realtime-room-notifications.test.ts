import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createRoomNotificationPublisher } from "../realtime/src/notifications/room-notifications";
import type { RoomNotificationTarget } from "../realtime/src/notifications/room-group-store";
import type { DatabaseRealtimeEvent } from "../shared/realtime/database-event-types";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events";
import { isRoomNotificationEvent, isRoomNotificationsReset } from "../shared/realtime/room-notification-events";

const room = randomUUID();
const envelope = () => ({ version: 1 as const, eventId: randomUUID(), occurredAt: new Date().toISOString() });
const message = (messageId = randomUUID()): Extract<DatabaseRealtimeEvent, { type: "chat.room.message_created" }> => ({ ...envelope(), type: "chat.room.message_created", roomId: room, messageId });
function target(userId: string, messageId: string, roomId = room): RoomNotificationTarget {
  const now = Date.now();
  return { userId, sessionIds: [`${userId}-session`], committedAt: now, payload: {
    version: 1, roomId, messageId, sequence: "1", roomName: null, sound: false, issuedAt: now, expiresAt: now + 6000, authorityExpiresAt: now + 30000,
  } };
}
const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };

test("group notification wire accepts only the minimal bounded versioned contract", () => {
  const event = target("viewer",randomUUID()).payload;
  assert(isRoomNotificationEvent(event)); assert(isRoomNotificationsReset({ version: 1,roomId: null }));
  for (const patch of [{body:"private"},{senderId:randomUUID()},{roomName:"x".repeat(201)},{version:2},{sequence:"0"},{sequence:"9223372036854775808"},{sound:1},{issuedAt:NaN},{expiresAt:event.issuedAt+6001},{authorityExpiresAt:event.issuedAt+30001}]) assert.equal(isRoomNotificationEvent({...event,...patch}),false);
  assert.equal(isRoomNotificationsReset({ version: 1,roomId: room, count: 1 }),false);
});
test("large private preference invalidations retain UTF8 bounds without broadening legacy events", () => {
  const event: DatabaseRealtimeEvent = { ...envelope(),type:"chat.notifications.preference_changed",userId:"𐀀".repeat(256),roomId:null };
  assert(parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify(event)).ok);
  const oversized = { ...event,userId:"𐀀".repeat(512) };
  // 512 astral code points exceed the authenticated identifier's 512 UTF16 units.
  assert.equal(parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify(oversized)).ok,false);
  const bmp = {...event,userId:"漢".repeat(512)};
  assert(parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify(bmp)).ok);
  assert.equal(parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify({...bmp,privateSetting:true})).ok,false);
});
test("ordinary events coalesce once, and incoming work cannot replace a running publication", async () => {
  const started=deferred(),release=deferred(),done=deferred(); const batches: string[][]=[],emitted:string[]=[]; let concurrency=0,max=0;
  const publisher=createRoomNotificationPublisher({delayMs:0,connectedUsers:()=>["viewer"],recipients:async ids=>{
    max=Math.max(max,++concurrency); batches.push([...ids]); if(batches.length===1){started.resolve();await release.promise;}
    concurrency--;return ids.map(id=>target("viewer",id));
  },emit:(_user,payload)=>{emitted.push(payload.messageId);if(emitted.length===101)done.resolve();},reset(){},onError(){assert.fail("unexpected lookup failure");}});
  try {
    const first=message();publisher.receive(first);publisher.receive(first);await started.promise;
    for(let i=0;i<100;i++)publisher.receive(message());release.resolve();await done.promise;
    assert.equal(max,1);assert.equal(new Set(emitted).size,101);assert.equal(publisher.diagnostics().duplicates,1);assert(batches.every(ids=>ids.length<=32));
  } finally { release.resolve();await publisher.stop(); }
  assert.equal(publisher.diagnostics().pending,0);assert.equal(publisher.diagnostics().retained,0);assert.equal(publisher.diagnostics().active,false);assert.equal(publisher.diagnostics().timer,false);
});
test("continuous exact membership churn fences its subject without starving unchanged recipients", async () => {
  const began=deferred(),release=deferred(),done=deferred(); const received=new Set<string>(),reset:unknown[]=[];
  const users=Array.from({length:1000},(_,i)=>`user-${i}`);
  const publisher=createRoomNotificationPublisher({delayMs:0,connectedUsers:()=>users,recipients:async ids=>{began.resolve();await release.promise;return users.map(user=>target(user,ids[0]));},
    emit(user){received.add(user);if(received.size===999)done.resolve();},reset:(...v)=>reset.push(v),onError(){assert.fail();}});
  try {
    publisher.receive(message());await began.promise;
    for(let i=0;i<3000;i++)publisher.receive({...envelope(),type:"chat.room.membership_changed",roomId:room,userId:"user-17"});
    release.resolve();await done.promise;assert.equal(received.has("user-17"),false);
    assert(received.has("user-0")&&received.has("user-500")&&received.has("user-999"));assert.equal(reset.length,3000);
  } finally {release.resolve();await publisher.stop();}
});
for (const kind of ["mute","global","membership","room","account","session","recovery","shutdown"] as const) {
  test(`confirmed ${kind} invalidation prevents an in-flight result restoring stale presentation`,async()=>{
    const began=deferred(),release=deferred();let emitted=0;const resets:unknown[]=[];
    const publisher=createRoomNotificationPublisher({delayMs:0,connectedUsers:()=>["viewer"],sessionUser:id=>id==="viewer-session"?"viewer":undefined,recipients:async ids=>{began.resolve();await release.promise;return[target("viewer",ids[0])];},emit(){emitted++;},reset:(...values)=>resets.push(values),onError(){assert.fail();}});
    publisher.receive(message());await began.promise;
    if(kind==="mute"||kind==="global")publisher.receive({...envelope(),type:"chat.notifications.preference_changed",userId:"viewer",roomId:kind==="global"?null:room});
    else if(kind==="membership")publisher.receive({...envelope(),type:"chat.room.membership_changed",roomId:room,userId:"viewer"});
    else if(kind==="room")publisher.receive({...envelope(),type:"chat.room.access_changed",roomId:room});
    else if(kind==="account")publisher.receive({...envelope(),type:"chat.room.account_changed",userId:"viewer"});
    else if(kind==="session")publisher.receive({...envelope(),type:"session.revoked",sessionId:"viewer-session"});
    else if(kind==="recovery")publisher.recover();
    const stopped=kind==="shutdown"?publisher.stop():undefined;release.resolve();await stopped;if(kind!=="shutdown")await new Promise<void>(resolve=>setImmediate(resolve));await publisher.stop();
    assert.equal(emitted,0);if(kind!=="shutdown"&&kind!=="room")assert(resets.length>0);
    if(kind==="room")assert.deepEqual(resets,[],"An unestablished audience must receive no room activity signal.");
    assert.equal(publisher.diagnostics().pending,0);assert.equal(publisher.diagnostics().retained,0);
  });
}
test("read, typing, occupancy, private messages and historical events never create group alerts",async()=>{
  let queried=0;const publisher=createRoomNotificationPublisher({connectedUsers:()=>["viewer"],recipients:async()=>{queried++;return[];},emit(){assert.fail();},reset(){},onError(){}});
  publisher.receive({...envelope(),type:"chat.room.read_changed",userId:"viewer"});
  publisher.receive({...envelope(),type:"message.created",messageId:randomUUID(),conversationId:randomUUID()});
  publisher.receive({...message(),occurredAt:new Date(Date.now()-11000).toISOString()});
  assert.equal(queried,0);assert.equal(publisher.diagnostics().pending,0);assert.equal(publisher.diagnostics().stale,1);await publisher.stop();
});
test("queue and dedupe memory remain bounded during overload and stop releases all work",async()=>{
  const publisher=createRoomNotificationPublisher({capacity:8,connectedUsers:()=>[],recipients:async()=>[],emit(){},reset(){},onError(){}});
  for(let i=0;i<10000;i++)publisher.receive(message());
  assert.equal(publisher.diagnostics().pending,8);assert(publisher.diagnostics().retained<=4096);assert.equal(publisher.diagnostics().overflows,9992);
  await publisher.stop();assert.equal(publisher.diagnostics().pending,0);assert.equal(publisher.diagnostics().retained,0);
});

test("broad security changes retire queued hidden activity before a later restoration can replay it", async () => {
  const completed = deferred(), fresh = message(), old = message(), hidden = message(), queries: string[][] = [], emitted: string[] = [];
  const publisher = createRoomNotificationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], recipients: async ids => {
    queries.push([...ids]); return ids.map(id => target("viewer", id));
  }, emit: (_user, payload) => { emitted.push(payload.messageId); completed.resolve(); }, reset() {}, onError() { assert.fail(); } });
  try {
    publisher.receive(old);
    publisher.receive({ ...envelope(), type: "chat.room.account_changed", userId: "viewer" });
    publisher.receive(hidden);
    publisher.receive({ ...envelope(), type: "chat.room.account_changed", userId: "viewer" });
    publisher.receive(fresh);
    await completed.promise;
    assert.deepEqual(queries, [[old.messageId, hidden.messageId, fresh.messageId]]); assert.deepEqual(emitted, [fresh.messageId]);
  } finally { await publisher.stop(); }
});

test("an authority deadline reached during publication prevents an otherwise unexpired alert", async () => {
  const began = deferred(), release = deferred(); let emitted = 0, clock = Date.now();
  const event = message(), original = target("viewer", event.messageId);
  const expiry = clock + 100, result = { ...original, payload: { ...original.payload, authorityExpiresAt: expiry } };
  const publisher = createRoomNotificationPublisher({ delayMs: 0, now: () => clock, connectedUsers: () => ["viewer"], recipients: async () => { began.resolve(); await release.promise; return [result]; },
    emit() { emitted++; }, reset() {}, onError() { assert.fail(); } });
  try { publisher.receive(event); await began.promise; clock = expiry; release.resolve(); await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(publisher.diagnostics().completed, 1); assert.equal(emitted, 0); }
  finally { release.resolve(); await publisher.stop(); }
});

test("unrelated account, session and room activity reveals no private timing and never abandons safe publication", async () => {
  const began = deferred(), release = deferred(), done = deferred(), users = Array.from({ length: 1_000 }, (_, index) => `unrelated-viewer-${index}`);
  const resets: unknown[] = [], received = new Set<string>();
  const publisher = createRoomNotificationPublisher({ delayMs: 0, connectedUsers: () => users, recipients: async ids => {
    began.resolve(); await release.promise; return users.map(user => ({ ...target(user, ids[0]), ownerUserId: "actual-room-owner" }));
  }, emit(user) { received.add(user); if (received.size === 1_000) done.resolve(); }, reset: (...values) => resets.push(values), onError() { assert.fail(); } });
  try {
    publisher.receive(message()); await began.promise;
    const unrelatedRoom = randomUUID();
    for (let index = 0; index < 1_000; index++) {
      publisher.receive({ ...envelope(), type: "chat.room.account_changed", userId: "unrelated-account" });
      publisher.receive({ ...envelope(), type: "session.revoked", sessionId: "unrelated-session" });
      publisher.receive({ ...envelope(), type: "chat.room.access_changed", roomId: unrelatedRoom });
    }
    release.resolve(); await done.promise; await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(resets, []); assert.equal(received.size, 1_000); assert.equal(publisher.diagnostics().abandoned, 0); assert.equal(publisher.diagnostics().completed, 1);
    assert(received.has(users[0]) && received.has(users[500]) && received.has(users[999]));
  } finally { release.resolve(); await publisher.stop(); }
  for (const value of [publisher.diagnostics().authorities, publisher.diagnostics().ownerIndex, publisher.diagnostics().viewerIndex, publisher.diagnostics().roomIndex, publisher.diagnostics().securityAccounts, publisher.diagnostics().securitySessions, publisher.diagnostics().securityRooms, publisher.diagnostics().securityMemberships]) assert.equal(value, 0);
  assert(!publisher.diagnostics().authorityTimer);
});

test("confirmed room-owner withdrawal clears only its established audience and retires queued dependent work", async () => {
  const first = deferred(), second = deferred(), release = deferred(), resets: unknown[] = [], emitted: string[] = [];
  let queries = 0;
  const publisher = createRoomNotificationPublisher({ delayMs: 0, connectedUsers: () => ["viewer", "other"], recipients: async ids => {
    if (++queries === 2) { second.resolve(); await release.promise; }
    return [{ ...target("viewer", ids[0]), ownerUserId: "owner" }];
  }, emit(_user, payload) { emitted.push(payload.messageId); first.resolve(); }, reset: (...values) => resets.push(values), onError() { assert.fail(); } });
  try {
    const initial = message(); publisher.receive(initial); await first.promise; await new Promise<void>(resolve => setImmediate(resolve));
    publisher.receive(message()); await second.promise;
    publisher.receive({ ...envelope(), type: "user.access_changed", userId: "owner" });
    assert.deepEqual(resets, [["viewer", room]]);
    release.resolve(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(emitted, [initial.messageId]); assert.equal(publisher.diagnostics().authorities, 0);
  } finally { release.resolve(); await publisher.stop(); }
});

test("session withdrawal removes only the exact revoked session while independent valid sessions continue", async () => {
  const began = deferred(), release = deferred(), done = deferred(); let sessions: readonly string[] = [];
  const resets: unknown[] = [];
  const publisher = createRoomNotificationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], sessionUser: id => id === "revoked" ? "viewer" : undefined,
    recipients: async ids => { began.resolve(); await release.promise; return [{ ...target("viewer", ids[0]), sessionIds: ["revoked", "valid-device"] }]; },
    emit(_user, _payload, result) { sessions = result.sessionIds; done.resolve(); }, reset: (...values) => resets.push(values), onError() { assert.fail(); } });
  try {
    publisher.receive(message()); await began.promise;
    publisher.receive({ ...envelope(), type: "session.revoked", sessionId: "revoked" }); release.resolve(); await done.promise;
    assert.deepEqual(sessions, ["valid-device"]); assert.deepEqual(resets, [["viewer", null]]);
  } finally { release.resolve(); await publisher.stop(); }
});

test("authority tracking has a hard bound and clears private presentation before evicting its revocation dependency", async () => {
  const users = Array.from({ length: 4_100 }, (_, index) => `capacity-viewer-${index}`), done = deferred(); let emitted = 0;
  const resets: unknown[] = [];
  const publisher = createRoomNotificationPublisher({ delayMs: 0, connectedUsers: () => users, recipients: async (ids, batch) => batch.map(user => ({ ...target(user, ids[0]), ownerUserId: "owner" })),
    emit() { if (++emitted === users.length) done.resolve(); }, reset: (...values) => resets.push(values), onError() { assert.fail(); } });
  try { publisher.receive(message()); await done.promise; assert.equal(publisher.diagnostics().authorities, 4_096); assert.equal(publisher.diagnostics().authorityEvictions, 4); assert.equal(resets.length, 4); }
  finally { await publisher.stop(); }
  assert.equal(publisher.diagnostics().authorities, 0); assert.equal(publisher.diagnostics().ownerIndex, 0); assert.equal(publisher.diagnostics().viewerIndex, 0); assert.equal(publisher.diagnostics().roomIndex, 0); assert(!publisher.diagnostics().authorityTimer);
});

for (const kind of ["room", "membership"] as const) test(`queued work cannot survive a ${kind} withdrawal and restoration before its publication begins`, async () => {
  const began = deferred(), release = deferred(), done = deferred(), initial = message(), queued = message(), fresh = message();
  const received = new Map<string, string[]>(); let queries = 0;
  const publisher = createRoomNotificationPublisher({ delayMs: 0, connectedUsers: () => ["viewer", "unchanged"], recipients: async ids => {
    if (++queries === 1) { began.resolve(); await release.promise; }
    return ids.flatMap(id => [target("viewer", id), target("unchanged", id)]);
  }, emit(user, payload) { const ids = received.get(user) ?? []; ids.push(payload.messageId); received.set(user, ids); if (user === "viewer" && payload.messageId === fresh.messageId) done.resolve(); }, reset() {}, onError() { assert.fail(); } });
  try {
    publisher.receive(initial); await began.promise; publisher.receive(queued);
    for (let index = 0; index < 2; index++) publisher.receive(kind === "room"
      ? { ...envelope(), type: "chat.room.access_changed", roomId: room }
      : { ...envelope(), type: "chat.room.membership_changed", roomId: room, userId: "viewer" });
    publisher.receive(fresh); release.resolve(); await done.promise; await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(received.get("viewer"), [fresh.messageId]);
    assert.deepEqual(received.get("unchanged"), kind === "room" ? [fresh.messageId] : [initial.messageId, queued.messageId, fresh.messageId]);
  } finally { release.resolve(); await publisher.stop(); }
  assert.equal(publisher.diagnostics().securityRooms, 0); assert.equal(publisher.diagnostics().securityMemberships, 0);
});
