import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client, type Pool, type PoolClient } from "pg";
import { betterAuth } from "better-auth";
import { createAuthOptions } from "../../src/lib/auth-options";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../../src/lib/messaging/actor";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import type { ChatRoom, CreateRoomInput, RoomAudience, RoomStatus, RoomVisibility } from "../../src/lib/chat-rooms/types";
import type { AccountRole } from "../../shared/account-roles";
import type { AgeCategory, MessagingStatus, TutorVerificationStatus } from "../../src/lib/messaging/types";

const namespace = "ts-chat-001-v1";
const developmentDatabase = "tutorseekers_chat_development";
const refuse = (): never => { throw new Error("Chat fixtures require the explicitly approved local development database, owned synthetic records and the private seed password."); };
export const localChatAccounts = [
  { key: "admin", name: "Avery Platform Admin", email: "ts-chat-001.admin@example.test", role: "admin", verification: "unverified" },
  { key: "tutor", name: "Rowan Chat Tutor", email: "ts-chat-001.tutor@example.test", role: "tutor", verification: "verified" },
  { key: "student", name: "Alex Chat Student", email: "ts-chat-001.student@example.test", role: "student", verification: "unverified" },
  { key: "guardian", name: "Jamie Chat Guardian", email: "ts-chat-001.guardian@example.test", role: "parent_guardian", verification: "unverified" },
  { key: "revokedTutor", name: "Quinn Former Tutor", email: "ts-chat-001.revoked-tutor@example.test", role: "tutor", verification: "verified" },
  { key: "tutorB", name: "Morgan Second Tutor", email: "ts-chat-001.tutor-b@example.test", role: "tutor", verification: "verified" },
  { key: "emptyTutor", name: "Cameron New Verified Tutor", email: "ts-chat-001.empty-tutor@example.test", role: "tutor", verification: "verified" },
  { key: "unverifiedTutor", name: "Taylor Unverified Tutor", email: "ts-chat-001.unverified-tutor@example.test", role: "tutor", verification: "unverified" },
  { key: "restrictedTutor", name: "Drew Restricted Tutor", email: "ts-chat-001.restricted-tutor@example.test", role: "tutor", verification: "verified", messagingStatus: "restricted" },
  { key: "under18Tutor", name: "Robin Under-18 Tutor", email: "ts-chat-001.under-18-tutor@example.test", role: "tutor", verification: "verified", ageCategory: "under_18" },
  { key: "unknownAgeTutor", name: "Reese Unknown-Age Tutor", email: "ts-chat-001.unknown-age-tutor@example.test", role: "tutor", verification: "verified", ageCategory: "unknown" },
] as const;
export type LocalChatAccountKey = typeof localChatAccounts[number]["key"];
type LocalChatMember = Readonly<{ userId: string; identityId: string; name: string; email: string; role: AccountRole }>;
type RoomDefinition = Readonly<{ key: string; name: string; ownership: "platform" | "tutor"; owner?: "tutor" | "tutorB" | "revokedTutor"; visibility?: RoomVisibility; audience?: RoomAudience; status?: RoomStatus; maxMembers?: number }>;
export function localChatFixtureProfile(account: Readonly<{ verification: TutorVerificationStatus; ageCategory?: AgeCategory; messagingStatus?: MessagingStatus }>) {
  return { ageCategory: account.ageCategory ?? "adult", tutorVerificationStatus: account.verification, messagingStatus: account.messagingStatus ?? "enabled" };
}
export const localChatRooms: readonly RoomDefinition[] = Object.freeze([
  { key: "general", name: "General Chat", ownership: "platform" },
  { key: "mathematics", name: "Mathematics", ownership: "platform" },
  { key: "science", name: "Science", ownership: "platform" },
  { key: "english", name: "English", ownership: "platform" },
  { key: "exam", name: "Exam Preparation", ownership: "platform" },
  { key: "lounge", name: "Tutors' Lounge", ownership: "platform", audience: "verified_tutors" },
  { key: "tutorPublic", name: "Rowan's Public Study Room", ownership: "tutor", owner: "tutor" },
  { key: "tutorApproval", name: "Rowan's Approval Study Room", ownership: "tutor", owner: "tutor", visibility: "approval_required" },
  { key: "tutorPrivate", name: "Rowan's Private Study Room", ownership: "tutor", owner: "tutor", visibility: "private" },
  { key: "locked", name: "Locked Revision Room", ownership: "tutor", owner: "tutor", status: "locked" },
  { key: "archived", name: "Archived Revision Room", ownership: "tutor", owner: "tutor", status: "archived" },
  { key: "suspended", name: "Suspended Revision Room", ownership: "tutor", owner: "tutor", status: "suspended" },
  { key: "revokedOwner", name: "Former Tutor's Study Room", ownership: "tutor", owner: "revokedTutor" },
  { key: "capacity", name: "Full Study Room", ownership: "tutor", owner: "tutor", maxMembers: 2 },
  { key: "tutorDraft", name: "Rowan's Draft Teaching Room", ownership: "tutor", owner: "tutor", visibility: "private", status: "draft" },
  { key: "tutorBPrivate", name: "Morgan's Private Teaching Room", ownership: "tutor", owner: "tutorB", visibility: "private" },
]);

function checkEnvironment(environment: Readonly<Record<string, string | undefined>>) {
  if (environment.NODE_ENV === "production" || Object.entries(environment).some(([key, value]) => key.startsWith("RAILWAY_") && value)) refuse();
}
function checkConnection(connectionString: string) {
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !url.port || url.search || url.hash || decodeURIComponent(url.pathname.slice(1)) !== developmentDatabase) refuse();
  const effective = new Client({ connectionString });
  if (!["localhost", "127.0.0.1", "::1"].includes(effective.host) || effective.database !== developmentDatabase || effective.port !== Number(url.port)) refuse();
}
export function validateLocalChatSeedEnvironment(environment: Readonly<Record<string, string | undefined>> = process.env): Readonly<{ connectionString: string; password: string }> {
  try {
    checkEnvironment(environment);
    const connectionString = environment.CHAT_SEED_DATABASE_URL, password = environment.CHAT_SEED_PASSWORD;
    if (!connectionString || !password || password.length < 12 || password.length > 128) return refuse();
    checkConnection(connectionString);
    return { connectionString, password };
  } catch { return refuse(); }
}
export function localChatFixtureUuid(key: string): string {
  const hex = createHash("sha256").update(`${namespace}:${key}`).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

// Compose one canonical repository operation and its development-only ownership
// marker in the same physical transaction. No policy/session check is replaced:
// the repository's own transaction is a savepoint on this borrowed client.
async function markedRoomCreation(pool: Pool, owner: PoolClient, operation: (repository: ReturnType<typeof createChatRoomRepository>) => Promise<ChatRoom>, record: (room: ChatRoom) => Promise<void>) {
  const borrowed = Object.create(owner) as PoolClient;
  borrowed.release = () => undefined;
  borrowed.query = (async (query: string, values?: unknown[]) => {
    assert.equal(typeof query, "string", "The private fixture adapter accepts the repository's promise/string queries only.");
    if (/^BEGIN(?:\s|$)/.test(query)) return owner.query("SAVEPOINT chat_fixture_room_operation");
    if (query === "COMMIT") return owner.query("RELEASE SAVEPOINT chat_fixture_room_operation");
    if (query === "ROLLBACK") return owner.query("ROLLBACK TO SAVEPOINT chat_fixture_room_operation; RELEASE SAVEPOINT chat_fixture_room_operation");
    return owner.query(query, values);
  }) as PoolClient["query"];
  const adapter = Object.create(pool) as Pool;
  adapter.connect = (async () => borrowed) as Pool["connect"];
  await owner.query("BEGIN");
  try { const room = await operation(createChatRoomRepository(adapter)); await record(room); await owner.query("COMMIT"); return room; }
  catch (error) { await owner.query("ROLLBACK"); throw error; }
}

/** Explicit development fixture only. It never uses ordinary DATABASE_URL,
 * adopts existing accounts, updates real members or enables external providers. */
export async function seedLocalChatRoomFixture(options: Readonly<{ pool: Pool; password: string; baseURL?: string; secret?: string }>) {
  try {
    checkEnvironment(process.env);
    if (typeof options.pool.options.connectionString !== "string") return refuse();
    checkConnection(options.pool.options.connectionString);
    const effective = new Client(options.pool.options);
    if (!["localhost", "127.0.0.1", "::1"].includes(effective.host) || effective.database !== developmentDatabase) return refuse();
    if (options.password.length < 12 || options.password.length > 128) return refuse();
  } catch { return refuse(); }
  const origin = new URL(options.baseURL ?? "http://localhost:3000");
  if (origin.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return refuse();
  const members = {} as Record<LocalChatAccountKey, LocalChatMember>;
  const headers = new Headers({ origin: origin.origin }), sessions: Headers[] = [], actors = new Map<LocalChatAccountKey, TrustedMessagingActor>();
  let creatingUserId: string | undefined, lease = false;
  const auth = betterAuth({ ...createAuthOptions({ database: options.pool, baseURL: origin.origin, secret: options.secret ?? randomBytes(32).toString("hex") }), advanced: { database: { generateId: ({ model }) => model === "user" && creatingUserId ? creatingUserId : randomUUID() } } });
  const cookies = (response: Response) => new Headers({ cookie: response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ") });
  const resolver = createMessagingActorResolver(request => auth.api.getSession({ headers: request, query: { disableCookieCache: true } }));
  const actor = async (key: LocalChatAccountKey) => {
    const known = actors.get(key); if (known) return known;
    const response = await auth.api.signInEmail({ headers, body: { email: members[key].email, password: options.password }, asResponse: true });
    if (response.status !== 200) throw new Error("The private fixture password does not match its owned account.");
    const cookie = cookies(response); sessions.push(cookie); const result = await resolver(cookie); actors.set(key, result); return result;
  };
  const owner = await options.pool.connect();
  try {
    const locked = await owner.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(816205425,hashtext(current_schema())) AS locked");
    if (!locked.rows[0].locked) throw new Error("Another chat fixture owner is active."); lease = true;
    const migrated = await owner.query<{ room: string | null; member: string | null; message: string | null; audit: string | null }>("SELECT to_regclass('chat_room')::text AS room,to_regclass('chat_room_member')::text AS member,to_regclass('chat_room_message')::text AS message,to_regclass('chat_room_audit_event')::text AS audit");
    if (Object.values(migrated.rows[0]).some(value => !value)) throw new Error("Apply the additive chat migration before seeding.");
    await owner.query("BEGIN");
    try {
      await owner.query(`CREATE TABLE IF NOT EXISTS local_chat_fixture_state (namespace text PRIMARY KEY,nonce uuid NOT NULL,completed boolean NOT NULL DEFAULT false,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp());
        CREATE TABLE IF NOT EXISTS local_chat_fixture_account ("fixtureKey" text PRIMARY KEY,namespace text NOT NULL REFERENCES local_chat_fixture_state(namespace),nonce uuid NOT NULL,"userId" text NOT NULL UNIQUE,email text NOT NULL UNIQUE,registered boolean NOT NULL DEFAULT false,configured boolean NOT NULL DEFAULT false);
        CREATE TABLE IF NOT EXISTS local_chat_fixture_room ("fixtureKey" text PRIMARY KEY,namespace text NOT NULL REFERENCES local_chat_fixture_state(namespace),nonce uuid NOT NULL,"roomId" uuid NOT NULL UNIQUE REFERENCES chat_room(id),initialised boolean NOT NULL DEFAULT false)`);
      await owner.query('INSERT INTO local_chat_fixture_state (namespace,nonce) VALUES ($1,$2) ON CONFLICT (namespace) DO NOTHING', [namespace, randomUUID()]);
      await owner.query("COMMIT");
    } catch (error) { await owner.query("ROLLBACK"); throw error; }
    const state = (await owner.query<{ nonce: string; completed: boolean }>('SELECT nonce,completed FROM local_chat_fixture_state WHERE namespace=$1', [namespace])).rows[0];
    assert(state); assert.match(state.nonce, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    const foreign = await owner.query<{ amount: number }>('SELECT (SELECT count(*) FROM local_chat_fixture_account WHERE namespace<>$1 OR nonce<>$2 OR "fixtureKey"<>ALL($3::text[]))+(SELECT count(*) FROM local_chat_fixture_room WHERE namespace<>$1 OR nonce<>$2 OR "fixtureKey"<>ALL($4::text[])) AS amount', [namespace, state.nonce, localChatAccounts.map(account => account.key), localChatRooms.map(room => room.key)]);
    if (Number(foreign.rows[0].amount)) throw new Error("The fixture manifest contains another owner.");
    // Inspect every collision before reserving or registering any synthetic user.
    for (const account of localChatAccounts) {
      const marker = (await owner.query<{ namespace: string; nonce: string; userId: string; email: string; registered: boolean }>('SELECT namespace,nonce,"userId",email,registered FROM local_chat_fixture_account WHERE "fixtureKey"=$1', [account.key])).rows[0];
      const id = localChatFixtureUuid(`account:${account.key}`);
      if (marker && (marker.namespace !== namespace || marker.nonce !== state.nonce || marker.userId !== id || marker.email !== account.email)) throw new Error("Fixture account ownership is inconsistent.");
      const existing = await owner.query<{ id: string; email: string }>('SELECT id,email FROM "user" WHERE lower(email)=lower($1) OR id=$2', [account.email, id]);
      if (existing.rows.some(row => !marker || row.id !== id || row.email !== account.email) || marker?.registered && !existing.rowCount) throw new Error("A fixture address collides with an unrelated or deleted account; no account is adopted.");
    }
    for (const account of localChatAccounts) {
      const id = localChatFixtureUuid(`account:${account.key}`);
      await owner.query('INSERT INTO local_chat_fixture_account ("fixtureKey",namespace,nonce,"userId",email) VALUES ($1,$2,$3,$4,$5) ON CONFLICT ("fixtureKey") DO NOTHING', [account.key, namespace, state.nonce, id, account.email]);
      const marker = (await owner.query<{ registered: boolean; configured: boolean }>('SELECT registered,configured FROM local_chat_fixture_account WHERE "fixtureKey"=$1 AND namespace=$2 AND nonce=$3', [account.key, namespace, state.nonce])).rows[0];
      if (!(await owner.query('SELECT id FROM "user" WHERE id=$1 AND email=$2', [id, account.email])).rowCount) {
        creatingUserId = id;
        const response = await auth.api.signUpEmail({ headers, body: { name: account.name, email: account.email, password: options.password }, asResponse: true }); creatingUserId = undefined;
        const value: unknown = await response.json(), cookie = cookies(response); sessions.push(cookie);
        if (response.status !== 200 || !value || typeof value !== "object" || !("user" in value) || !value.user || typeof value.user !== "object" || !("id" in value.user) || value.user.id !== id) throw new Error("The supported registration did not create its reserved fixture identity.");
        await auth.api.signOut({ headers: cookie }); sessions.splice(sessions.indexOf(cookie), 1);
      }
      const verified = await auth.api.signInEmail({ headers, body: { email: account.email, password: options.password }, asResponse: true });
      if (verified.status !== 200) throw new Error("The supplied private password does not match an owned fixture account.");
      const cookie = cookies(verified); sessions.push(cookie); await auth.api.signOut({ headers: cookie }); sessions.splice(sessions.indexOf(cookie), 1);
      await owner.query('UPDATE local_chat_fixture_account SET registered=true WHERE "fixtureKey"=$1 AND registered=false', [account.key]);
      if (!marker.configured) {
        await owner.query("BEGIN");
        try {
          const changed = await owner.query('UPDATE "user" SET name=$1,role=$2 WHERE id=$3 AND email=$4', [account.name, account.role, id, account.email]); assert.equal(changed.rowCount, 1);
          const profile = localChatFixtureProfile(account);
          if (account.key !== "admin") await owner.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,$2,$3,$4)
            ON CONFLICT ("userId") DO UPDATE SET "ageCategory"=EXCLUDED."ageCategory","tutorVerificationStatus"=EXCLUDED."tutorVerificationStatus","messagingStatus"=EXCLUDED."messagingStatus","updatedAt"=clock_timestamp()`, [id, profile.ageCategory, profile.tutorVerificationStatus, profile.messagingStatus]);
          await owner.query('INSERT INTO messaging_identity ("userId") VALUES ($1) ON CONFLICT ("userId") DO NOTHING', [id]);
          await owner.query('UPDATE local_chat_fixture_account SET configured=true WHERE "fixtureKey"=$1', [account.key]); await owner.query("COMMIT");
        } catch (error) { await owner.query("ROLLBACK"); throw error; }
      }
      const identity = (await owner.query<{ id: string }>('SELECT id FROM messaging_identity WHERE "userId"=$1', [id])).rows[0]; assert(identity);
      const current = (await owner.query<{ role: string; age: string | null; verification: string | null; status: string | null }>('SELECT u.role,p."ageCategory" AS age,p."tutorVerificationStatus" AS verification,p."messagingStatus" AS status FROM "user" u LEFT JOIN messaging_profile p ON p."userId"=u.id WHERE u.id=$1', [id])).rows[0];
      const expectedProfile = localChatFixtureProfile(account);
      if (current.role !== account.role || account.key !== "admin" && (current.age !== expectedProfile.ageCategory || current.status !== expectedProfile.messagingStatus || current.verification !== account.verification && !(account.key === "revokedTutor" && current.verification === "unverified"))) throw new Error("An owned fixture profile was changed; it will not be silently reset.");
      members[account.key] = { userId: id, identityId: identity.id, name: account.name, email: account.email, role: account.role };
    }
    const repository = createChatRoomRepository(options.pool), roomIds: Record<string, string> = {};
    for (const definition of localChatRooms) {
      let marker = (await owner.query<{ roomId: string; initialised: boolean }>('SELECT "roomId",initialised FROM local_chat_fixture_room WHERE "fixtureKey"=$1 AND namespace=$2 AND nonce=$3', [definition.key, namespace, state.nonce])).rows[0];
      const creator = definition.ownership === "platform" ? "admin" : definition.owner!;
      if (!marker) {
        const creatorActor = await actor(creator);
        const configuration: CreateRoomInput = { name: definition.name, description: "Fictional chat-room development fixture; ineligible accounts remain excluded.", rules: "Be respectful. Do not post personal information.", visibility: definition.visibility ?? "public", audience: definition.audience ?? "adults", status: definition.status === "draft" ? "draft" : "active", ...(definition.maxMembers === undefined ? {} : { maxMembers: definition.maxMembers }) };
        const created = await markedRoomCreation(options.pool, owner,
          operation => definition.ownership === "platform" ? operation.createPlatformRoom(creatorActor, configuration) : operation.createTutorRoom(creatorActor, configuration),
          item => owner.query('INSERT INTO local_chat_fixture_room ("fixtureKey",namespace,nonce,"roomId") VALUES ($1,$2,$3,$4)', [definition.key, namespace, state.nonce, item.id]).then(() => undefined));
        marker = { roomId: created.id, initialised: false };
      }
      const current = (await owner.query<{ id: string; name: string; ownershipType: string; ownerIdentityId: string | null; createdByIdentityId: string; status: RoomStatus }>('SELECT id,name,"ownershipType","ownerIdentityId","createdByIdentityId",status FROM chat_room WHERE id=$1', [marker.roomId])).rows[0];
      if (!current || current.name !== definition.name || current.ownershipType !== definition.ownership || current.createdByIdentityId !== members[creator].identityId || current.ownerIdentityId !== (definition.ownership === "platform" ? null : members[creator].identityId)) throw new Error("A fixture room's ownership changed; no room is adopted or rewritten.");
      roomIds[definition.key] = current.id;
      if (marker.initialised) continue;
      const finalStatus = definition.status ?? "active";
      if (current.status !== "active" && current.status !== finalStatus) throw new Error("A partially seeded room has an unexpected lifecycle state.");
      if (current.status === "active") {
        const writer = definition.ownership === "platform" ? "tutor" : creator;
        const writerActor = await actor(writer);
        const ensureJoined = async (key: LocalChatAccountKey) => {
          const existing = await owner.query('SELECT "membershipStatus" FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [current.id, members[key].identityId]);
          if (existing.rowCount) { if (existing.rows[0].membershipStatus !== "active") throw new Error("A fixture membership changed; it will not be restored automatically."); return; }
          if (definition.visibility === "private" || definition.visibility === "approval_required") await repository.addMember(await actor(creator), { roomId: current.id, userId: members[key].userId });
          else await repository.joinRoom(await actor(key), { roomId: current.id });
        };
        if (definition.ownership === "platform") await ensureJoined("tutor");
        if (definition.audience !== "verified_tutors") await ensureJoined("student");
        if (definition.key === "general" || definition.key === "tutorPublic") await ensureJoined("guardian");
        const membership = (await owner.query<{ membershipGeneration: string }>('SELECT "membershipGeneration"::text AS "membershipGeneration" FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [current.id, members[writer].identityId])).rows[0];
        await repository.persistMessage(writerActor, { roomId: current.id, expectedGeneration: membership.membershipGeneration, body: `Fictional welcome to ${definition.name}. This is database-only sample chat history.`, clientMessageId: localChatFixtureUuid(`message:${definition.key}`) });
        if (finalStatus !== "active") {
          const manager = finalStatus === "suspended" ? await actor("admin") : await actor(creator);
          const latest = await repository.getRoomForManagement(manager, { roomId: current.id });
          await repository.changeRoomStatus(manager, { roomId: current.id, expectedVersion: latest.version, status: finalStatus });
        }
      }
      // Couple deliberate fixture-only owner revocation with its completion
      // marker; a crashed seed must not later reverify that owner to continue.
      await owner.query("BEGIN");
      try {
        if (definition.key === "revokedOwner") await owner.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\',"updatedAt"=clock_timestamp() WHERE "userId"=$1 AND "tutorVerificationStatus"=\'verified\'', [members.revokedTutor.userId]);
        await owner.query('UPDATE local_chat_fixture_room SET initialised=true WHERE "fixtureKey"=$1 AND namespace=$2 AND nonce=$3 AND initialised=false', [definition.key, namespace, state.nonce]);
        await owner.query("COMMIT");
      } catch (error) { await owner.query("ROLLBACK"); throw error; }
    }
    await owner.query('UPDATE local_chat_fixture_state SET completed=true WHERE namespace=$1 AND nonce=$2 AND completed=false', [namespace, state.nonce]);
    return { members: Object.freeze(members), rooms: Object.freeze(roomIds), platformRooms: 6, totalRooms: localChatRooms.length, externalProviderCalls: 0, publicChatInterfacesCreated: false };
  } finally {
    creatingUserId = undefined;
    const cleanup = await Promise.allSettled(sessions.map(session => auth.api.signOut({ headers: session })));
    let unlockFailed = false;
    if (lease) try { const released = await owner.query<{ released: boolean }>("SELECT pg_advisory_unlock(816205425,hashtext(current_schema())) AS released"); unlockFailed = released.rows[0]?.released !== true; } catch { unlockFailed = true; }
    // A failed unlock must discard the physical owner connection, not return a
    // possibly held session-level lease to somebody else's pool operation.
    owner.release(unlockFailed);
    if (unlockFailed) throw new Error("The fixture owner lease did not close normally.");
    if (cleanup.some(result => result.status === "rejected")) throw new Error("The fixture did not close every temporary authenticated session.");
  }
}
