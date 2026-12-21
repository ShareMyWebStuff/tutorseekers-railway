import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Pool } from "pg";
import { replyEnvironment, replyFixture } from "../chat-reply-test-helpers";
import { chatFixture, chatActorFor, seedChatMember } from "../chat-test-helpers";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomNotificationStore } from "../../realtime/src/notifications/room-store";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../../shared/realtime/database-events";

async function setup(t: TestContext) {
  replyEnvironment(t, { CHAT_ROOM_PINS_ENABLED: "true" });
  const f = await replyFixture(t), roomId = (await f.make()).id;
  const messageId = (await f.send(f.p, roomId, "Fictional workshop")).message.id;
  const scope = async (actor: typeof f.o) => ({ roomId, context: (await f.web.openShell(actor, { roomId })).context });
  const owner = await scope(f.o), viewer = await scope(f.v);
  const list = () => f.web.pins(f.o, owner);
  const change = (pinned: boolean, revision: string) => f.web.setPin(f.o, { ...owner, messageId, pinned, revision });
  const report = (category: "harassment" | "child_safeguarding" = "child_safeguarding", second = false) =>
    f.moderation.report(second ? f.o : f.v, { ...second ? owner : viewer, messageId,
      report: { category, clientReportId: randomUUID(), information: "Private fictional report" } });
  const readCase = async () => (await f.pool.query('SELECT * FROM chat_room_moderation_case WHERE "messageId"=$1', [messageId])).rows[0];
  const act = async (action: "escalate" | "resolve_no_action" | "reopen" | "remove" | "restore") => {
    const row = await readCase();
    return f.moderation.act(f.a, { caseId: row.id, input: { action, revision: row.revision,
      clientActionId: randomUUID(), reason: "Fictional review decision" } });
  };
  const transitions = async () => (await f.pool.query(`SELECT "eventType","actorIdentityId",metadata FROM chat_room_audit_event
    WHERE "pinMessageId"=$1 AND "eventType"<>'message_pinned'`, [messageId])).rows;
  const inactive = async () => {
    assert.equal((await readCase()).protected, true);
    assert.equal((await f.pool.query('SELECT 1 FROM chat_room_message_pin WHERE "messageId"=$1 AND active', [messageId])).rowCount, 0);
    assert.deepEqual((await list()).items, []);
  };
  return { ...f, roomId, messageId, report, act, readCase, change, transitions, inactive, list };
}

const automatic = { eventType: "pin_retired", actorIdentityId: null, metadata: { source: "case_protection" } };

// Queue two real transactions behind one room lock. Observe both distinct
// PostgreSQL backends waiting before releasing the gate, without timing sleeps.
async function race(pool: Pool, roomId: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const gate = await pool.connect();
  const jobs: Promise<PromiseSettledResult<unknown>>[] = [];
  try {
    await gate.query("BEGIN");
    await gate.query("SELECT 1 FROM chat_room WHERE id=$1 FOR UPDATE", [roomId]);
    for (const operation of [first, second]) {
      jobs.push(Promise.allSettled([operation()]).then(([result]) => result));
      const start = performance.now();
      for (;;) {
        const { rows } = await gate.query(`WITH RECURSIVE waiting(pid) AS (
          SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w
          ON w.pid=ANY(pg_blocking_pids(a.pid))
        ) SELECT pid FROM waiting WHERE pid<>pg_backend_pid()`);
        if (rows.length >= jobs.length) break;
        assert(performance.now() - start < 1500, "both operations must reach the database lock");
        await gate.query("SELECT pg_stat_clear_snapshot()");
      }
    }
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    await Promise.all(jobs);
  }
  return Promise.all(jobs);
}

test("ordinary reports retain prominence until manual escalation, including evidence pins", async t => {
  const f = await setup(t);
  await f.change(true, (await f.list()).revision!);
  await f.report("harassment");
  assert.equal((await f.readCase()).protected, false);
  assert.equal((await f.list()).items.length, 1);
  assert.deepEqual(await f.transitions(), []);
  const inspect = async () => {
    const row = await f.readCase();
    return f.moderation.inspect(f.a, { caseId: row.id, revision: row.revision, reason: "Inspect fictional workshop" });
  };
  const evidence = await inspect();
  assert(evidence.pin?.pinned);
  const apply = (revision: string, pinned: boolean) => f.moderation.setEvidencePin(f.a, { caseId: evidence.caseId, revision, pinned });
  await apply(evidence.pin.revision, false);
  const selection = (await inspect()).pin!;
  await apply(selection.revision, true);
  const old = (await f.list()).revision!;
  await f.act("escalate");
  await f.inactive();
  assert.equal((await inspect()).pin, undefined);
  await assert.rejects(apply(selection.revision, true));
  assert.deepEqual((await f.transitions()).filter(row => row.eventType === "pin_retired"), [automatic]);
  await f.act("resolve_no_action"); await f.inactive();
  await f.act("reopen"); await f.inactive();
  await f.act("remove"); await f.act("restore"); await f.inactive();
  for (const revision of [old, (await f.list()).revision!])
    await assert.rejects(f.change(true, revision), { code: "UNAVAILABLE", reason: "ROOM_UNAVAILABLE" });
  assert.equal((await f.transitions()).length, 2);
});

test("report upgrades a closed ordinary case with creation disabled and no automatic repin", async t => {
  const f = await setup(t);
  await f.change(true, (await f.list()).revision!);
  await f.report("harassment"); await f.act("resolve_no_action");
  const before = await f.readCase();
  process.env.CHAT_ROOM_PINS_ENABLED = "false";
  await f.report("child_safeguarding", true);
  process.env.CHAT_ROOM_PINS_ENABLED = "true";
  const after = await f.readCase();
  assert.equal(after.id, before.id); assert.equal(after.status, "escalated");
  assert.equal(after.reportCount, "2"); assert.equal(after.priority, "high");
  await f.inactive();
  assert.deepEqual(await f.transitions(), [automatic]);
  assert.equal((await f.pool.query('SELECT revision FROM chat_room_message_pin')).rows[0].revision, "2");
  await assert.rejects(f.pool.query("UPDATE chat_room_message_pin SET active=true"), { code: "23514" });
});

for (const protectFirst of [false, true]) {
  test("real concurrent pin and report, protection first = " + protectFirst, async t => {
    const f = await setup(t), revision = (await f.list()).revision!;
    const pin = () => f.change(true, revision);
    const results = await race(f.pool, f.roomId, protectFirst ? f.report : pin, protectFirst ? pin : f.report);
    assert.equal(results[Number(!protectFirst)].status, "fulfilled");
    assert.equal(results[Number(protectFirst)].status, protectFirst ? "rejected" : "fulfilled");
    await f.inactive();
    assert.deepEqual(await f.transitions(), protectFirst ? [] : [automatic]);
    await assert.rejects(f.change(true, revision), { code: "UNAVAILABLE" });
  });
}

test("concurrent manual unpin and report release the slot once with the correct actor", async t => {
  const f = await setup(t);
  await f.change(true, (await f.list()).revision!);
  const revision = (await f.list()).revision!;
  const results = await race(f.pool, f.roomId, () => f.change(false, revision), f.report);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "fulfilled"]);
  await f.inactive();
  assert.deepEqual(await f.transitions(), [{ eventType: "message_unpinned", actorIdentityId: f.owner.identityId, metadata: {} }]);
});

test("concurrent removal and escalation retain removal evidence and one retirement", async t => {
  const f = await setup(t);
  await f.change(true, (await f.list()).revision!);
  await f.report("harassment");
  const results = await race(f.pool, f.roomId, () => f.report("child_safeguarding", true), () => f.act("remove"));
  assert.equal(results[0].status, "fulfilled");
  assert(results[1].status === "rejected" && results[1].reason.code === "CONFLICT");
  // The investigator must review the new protected revision before removing.
  await f.act("remove");
  await f.inactive();
  assert.equal((await f.pool.query("SELECT removed FROM chat_room_message_moderation")).rows[0].removed, true);
  assert.equal((await f.pool.query("SELECT 1 FROM chat_room_moderation_action WHERE kind='message_removed'")).rowCount, 1);
  assert.deepEqual(await f.transitions(), [automatic]);
});

test("removal winning the race forbids reporting a removed original and retains the removal actor", async t => {
  const f = await setup(t);
  await f.change(true, (await f.list()).revision!);
  await f.report("harassment");
  const results = await race(f.pool, f.roomId, () => f.act("remove"), () => f.report("child_safeguarding", true));
  assert.equal(results[0].status, "fulfilled");
  assert(results[1].status === "rejected" && results[1].reason.code === "UNAVAILABLE");
  assert.deepEqual((await f.list()).items, []);
  assert.equal((await f.pool.query("SELECT removed FROM chat_room_message_moderation")).rows[0].removed, true);
  assert.deepEqual(await f.transitions(), [{ eventType: "pin_retired", actorIdentityId: f.admin.identityId, metadata: {} }]);
});

test("rollback publishes nothing, two reports commit just one ordinary withdrawal", async t => {
  const f = await setup(t);
  await f.change(true, (await f.list()).revision!);
  const observer = await f.pool.connect(), events: unknown[] = [];
  try {
    await observer.query("LISTEN tutorseekers_realtime");
    const barrier = async () => {
      const marker = randomUUID();
      const delivered = new Promise<void>(resolve => {
        const onMessage = ({ payload }: { payload?: string }) => {
          if (payload === marker) { observer.off("notification", onMessage); resolve(); }
        };
        observer.on("notification", onMessage);
      });
      await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)", [marker]);
      await delivered;
    };
    observer.on("notification", ({ payload }) => {
      const result = parseDatabaseRealtimeNotification(realtimeNotificationChannel, payload ?? "");
      if (result.ok && result.event.type === "chat.room.pins_changed") events.push(result.event);
    });
    await f.pool.query(`ALTER TABLE chat_room_audit_event ADD CONSTRAINT fail_retirement CHECK ("eventType"<>'pin_retired')`);
    await assert.rejects(f.report());
    assert.equal(await f.readCase(), undefined);
    assert.equal((await f.list()).items.length, 1);
    await f.pool.query("ALTER TABLE chat_room_audit_event DROP CONSTRAINT fail_retirement");
    // Fail after the trigger has queued its notification, before commit.
    await f.pool.query("ALTER TABLE chat_room_message_report ADD CONSTRAINT fail_report CHECK (false)");
    await assert.rejects(f.report()); await barrier();
    assert.deepEqual(events, []); assert.deepEqual(await f.transitions(), []);
    await f.pool.query("ALTER TABLE chat_room_message_report DROP CONSTRAINT fail_report");
    const cursors = async () => (await f.pool.query('SELECT "lastReadSequence" FROM chat_room_member ORDER BY "identityId"')).rows;
    const before = await cursors();
    const results = await race(f.pool, f.roomId, f.report, () => f.report("child_safeguarding", true));
    assert.deepEqual(results.map(r => r.status), ["fulfilled", "fulfilled"]);
    await barrier(); await f.inactive();
    assert.deepEqual(await f.transitions(), [automatic]);
    assert.deepEqual(await cursors(), before);
    assert.equal((await f.readCase()).reportCount, "2");
    const audit = (await f.core.listAudit(f.o, { roomId: f.roomId })).items.filter(e => e.eventType === "pin_retired");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actorIdentityId, null);
    assert.deepEqual(audit[0].metadata, {});
    assert.equal(events.length, 1);
    assert.deepEqual(Object.keys(events[0] as object).sort(), ["eventId", "messageId", "occurredAt", "roomId", "type", "version"]);
    const targets = await createRoomNotificationStore(f.pool).pinViewers(f.roomId, f.messageId,
      [f.viewer, f.outside, f.admin].map(person => person.sessionId));
    assert.deepEqual(targets.map(r => r.userId), [f.viewer.userId]);
  } finally { await observer.query("UNLISTEN *"); observer.release(true); }
});

test("041 repairs protected pins in revision order without rewriting cases or ordinary pins", async t => {
  const f = await chatFixture(t, { throughMigration: "040_chat_room_platform_pin_review.sql" });
  const tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const owner = await chatActorFor(tutor), core = createChatRoomRepository(f.pool);
  const { id } = await core.createTutorRoom(owner, { name: "Legacy room", status: "active", visibility: "public" });
  for (let index = 1; index <= 3; index++) {
    const { message } = await core.persistMessage(owner, { roomId: id, expectedGeneration: "0", body: "Legacy " + index, clientMessageId: randomUUID() });
    await f.pool.query('INSERT INTO chat_room_message_pin ("roomId","messageId","pinnedByIdentityId",revision) VALUES ($1,$2,$3,$4)', [id, message.id, tutor.identityId, index]);
    await f.pool.query(`INSERT INTO chat_room_moderation_case ("roomId","messageId",category) VALUES ($1,$2,$3)`, [id, message.id, index === 3 ? "spam" : "grooming"]);
  }
  const cases = async () => (await f.pool.query("SELECT * FROM chat_room_moderation_case ORDER BY id")).rows;
  const before = await cases();
  await f.applyMigration("041_chat_room_protected_pin_retirement.sql");
  assert.deepEqual(await cases(), before);
  const pins = async () => (await f.pool.query("SELECT active,revision FROM chat_room_message_pin ORDER BY revision")).rows;
  assert.deepEqual(await pins(), [{ active: true, revision: "3" }, { active: false, revision: "4" }, { active: false, revision: "5" }]);
  await f.pool.query("UPDATE chat_room_moderation_case SET status='escalated' WHERE NOT protected");
  assert.equal((await pins()).at(-1).revision, "6");
  assert.equal((await pins()).filter(row => row.active).length, 0);
  assert.equal((await f.pool.query(`SELECT 1 FROM chat_room_audit_event WHERE "eventType"='pin_retired' AND "actorIdentityId" IS NULL`)).rowCount, 3);
});

test("direct writers cannot use a stale snapshot to reactivate a protected message", async t => {
  const f = await setup(t);
  await f.change(true, (await f.list()).revision!);
  const client = await f.pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await client.query("SELECT id FROM chat_room WHERE id=$1", [f.roomId]);
    await f.report();
    await assert.rejects(client.query('INSERT INTO chat_room_message_pin ("roomId","messageId","pinnedByIdentityId",revision) VALUES ($1,$2,$3,10)',
      [f.roomId, f.messageId, f.owner.identityId]), { code: "25000" });
  } finally { await client.query("ROLLBACK"); client.release(); }
  await f.inactive();
});
