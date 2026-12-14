import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client, type Pool } from "pg";
import { betterAuth } from "better-auth";
import { createAuthOptions } from "../../src/lib/auth-options";
import { createMessagingActorResolver } from "../../src/lib/messaging/actor";
import { createMessagingRepository } from "../../src/lib/messaging/repository";
import type { AccountRole } from "../../shared/account-roles";

const approvedDatabases = new Set(["tutorseekers_messaging_development", "tutorseekers_messaging_test"]);
const fixtureNamespace = "ts-msg-003-v1";
export const localMessagingAccounts = [
  { key: "tutor", name: "Rowan Ellis", email: "ts-msg-003.tutor@example.test", role: "tutor", age: "adult", verification: "verified", status: "enabled" },
  { key: "tutor2", name: "Priya Shah", email: "ts-msg-003.tutor2@example.test", role: "tutor", age: "adult", verification: "verified", status: "enabled" },
  { key: "student", name: "Alex Morgan", email: "ts-msg-003.student@example.test", role: "student", age: "adult", verification: "unverified", status: "enabled" },
  { key: "guardian", name: "Jamie Morgan", email: "ts-msg-003.guardian@example.test", role: "parent_guardian", age: "adult", verification: "unverified", status: "enabled" },
  { key: "minor", name: "Taylor Morgan", email: "ts-msg-003.minor@example.test", role: "student", age: "under_18", verification: "unverified", status: "enabled" },
  { key: "unrelated", name: "Casey Bell", email: "ts-msg-003.unrelated@example.test", role: "parent_guardian", age: "adult", verification: "unverified", status: "enabled" },
  { key: "unverified", name: "Quinn Reed", email: "ts-msg-003.unverified@example.test", role: "tutor", age: "adult", verification: "unverified", status: "enabled" },
  { key: "restricted", name: "Morgan Lane", email: "ts-msg-003.restricted@example.test", role: "student", age: "adult", verification: "unverified", status: "restricted" },
] as const;
export type LocalMessagingAccountKey = typeof localMessagingAccounts[number]["key"];
export type LocalMessagingMember = Readonly<{ userId: string; name: string; email: string; role: AccountRole }>;

const fail = (): never => { throw new Error("Local messaging fixtures require an explicitly approved local development database and private development password."); };
export function validateLocalMessagingSeedEnvironment(environment: Readonly<Record<string, string | undefined>> = process.env): { connectionString: string; password: string } {
  if (environment.NODE_ENV === "production" || Object.entries(environment).some(([key, value]) => key.startsWith("RAILWAY_") && value)) return fail();
  const connectionString = environment.MESSAGING_SEED_DATABASE_URL;
  const password = environment.MESSAGING_SEED_PASSWORD;
  if (!connectionString || !password || password.length < 12 || password.length > 128) return fail();
  try {
    const url = new URL(connectionString);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.search || url.hash || !approvedDatabases.has(decodeURIComponent(url.pathname.slice(1)))) return fail();
    const effective = new Client({ connectionString });
    if (!["localhost", "127.0.0.1", "::1"].includes(effective.host) || !approvedDatabases.has(effective.database ?? "")) return fail();
    return { connectionString, password };
  } catch { return fail(); }
}

function fixtureUuid(key: string): string {
  const value = createHash("sha256").update(`${fixtureNamespace}:${key}`).digest("hex").slice(0, 32);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-4${value.slice(13, 16)}-8${value.slice(17, 20)}-${value.slice(20)}`;
}

// This helper is used only by the explicitly invoked CLI and guarded isolated
// tests. Its ownership manifest is created here, never by a production migration.
export async function seedLocalMessagingFixture(options: { pool: Pool; password: string; baseURL?: string; secret?: string }) {
  const effective = new Client(options.pool.options);
  if (!["localhost", "127.0.0.1", "::1"].includes(effective.host) || !approvedDatabases.has(effective.database ?? "") || options.password.length < 12 || options.password.length > 128 || process.env.NODE_ENV === "production" || Object.entries(process.env).some(([key, value]) => key.startsWith("RAILWAY_") && value)) return fail();
  const baseURL = options.baseURL ?? "http://localhost:3000";
  const origin = new URL(baseURL);
  if (origin.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return fail();
  const owner = await options.pool.connect();
  const members = {} as Record<LocalMessagingAccountKey, LocalMessagingMember>;
  let creatingUserId: string | undefined;
  const auth = betterAuth({ ...createAuthOptions({ database: options.pool, baseURL: origin.origin, secret: options.secret ?? randomBytes(32).toString("hex") }), advanced: {
    database: { generateId: ({ model }) => model === "user" && creatingUserId ? creatingUserId : randomUUID() },
  } });
  const headers = new Headers({ origin: origin.origin });
  const activeSessions: Headers[] = [];
  const sessionHeaders = (response: Response) => new Headers({ cookie: response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ") });
  try {
    await owner.query("SELECT pg_advisory_lock(816205423,hashtext(current_schema()))");
    await owner.query(`CREATE TABLE IF NOT EXISTS local_messaging_fixture_account (
      "fixtureKey" text PRIMARY KEY, "namespace" text NOT NULL, "userId" text UNIQUE NOT NULL,
      email text UNIQUE NOT NULL, registered boolean NOT NULL DEFAULT false, "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    // Check every collision before changing any account. A reserved fixture
    // email with no matching ownership record always causes a refusal.
    for (const account of localMessagingAccounts) {
      const marker = (await owner.query<{ namespace: string; userId: string; email: string; registered: boolean }>('SELECT namespace,"userId",email,registered FROM local_messaging_fixture_account WHERE "fixtureKey"=$1', [account.key])).rows[0];
      const existing = (await owner.query<{ id: string; email: string }>('SELECT id,email FROM "user" WHERE email=$1 OR id=$2', [account.email, marker?.userId ?? fixtureUuid(`account:${account.key}`)])).rows;
      if (marker && (marker.namespace !== fixtureNamespace || marker.email !== account.email)) throw new Error("The local fixture ownership record does not match this fixture.");
      if (existing.some((member) => !marker || member.id !== marker.userId || member.email !== account.email)) throw new Error("A local fixture address collides with an unrelated existing account; no account is adopted or modified.");
      if (marker?.registered && existing.length === 0) throw new Error("A previously registered fixture account was removed; automatic account recreation would not preserve its messaging identity.");
    }
    for (const account of localMessagingAccounts) {
      await owner.query('INSERT INTO local_messaging_fixture_account ("fixtureKey",namespace,"userId",email) VALUES ($1,$2,$3,$4) ON CONFLICT ("fixtureKey") DO NOTHING', [account.key, fixtureNamespace, fixtureUuid(`account:${account.key}`), account.email]);
      const marker = (await owner.query<{ userId: string }>('SELECT "userId" FROM local_messaging_fixture_account WHERE "fixtureKey"=$1', [account.key])).rows[0];
      const existing = await owner.query('SELECT id FROM "user" WHERE id=$1 AND email=$2', [marker.userId, account.email]);
      if (!existing.rowCount) {
        creatingUserId = marker.userId;
        const response = await auth.api.signUpEmail({ headers, body: { name: account.name, email: account.email, password: options.password }, asResponse: true });
        creatingUserId = undefined;
        const created: unknown = await response.json();
        const cookie = sessionHeaders(response);
        activeSessions.push(cookie);
        if (response.status !== 200 || !created || typeof created !== "object" || !("user" in created) || !created.user || typeof created.user !== "object" || !("id" in created.user) || created.user.id !== marker.userId) throw new Error("The supported local registration did not create its reserved fixture identity.");
        await auth.api.signOut({ headers: cookie });
        activeSessions.splice(activeSessions.indexOf(cookie), 1);
      }
      // A different password on a rerun must not reset an existing credential.
      const signedIn = await auth.api.signInEmail({ headers, body: { email: account.email, password: options.password }, asResponse: true });
      if (signedIn.status !== 200) throw new Error("The supplied development password does not match an owned fixture credential.");
      const cookie = sessionHeaders(signedIn);
      activeSessions.push(cookie);
      await auth.api.signOut({ headers: cookie });
      activeSessions.splice(activeSessions.indexOf(cookie), 1);
      await owner.query('UPDATE local_messaging_fixture_account SET registered=true WHERE "fixtureKey"=$1', [account.key]);
      members[account.key] = { userId: marker.userId, name: account.name, email: account.email, role: account.role };
    }
    await owner.query("BEGIN");
    try {
      for (const account of localMessagingAccounts) {
        const member = members[account.key];
        await owner.query('UPDATE "user" SET name=$1,role=$2 WHERE id=$3 AND email=$4', [account.name, account.role, member.userId, account.email]);
        await owner.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,$2,$3,$4)
          ON CONFLICT ("userId") DO UPDATE SET "ageCategory"=EXCLUDED."ageCategory","tutorVerificationStatus"=EXCLUDED."tutorVerificationStatus","messagingStatus"=EXCLUDED."messagingStatus","updatedAt"=clock_timestamp()`, [member.userId, account.age, account.verification, account.status]);
        await owner.query('INSERT INTO messaging_identity ("userId") VALUES ($1) ON CONFLICT ("userId") DO NOTHING', [member.userId]);
      }
      await owner.query(`INSERT INTO guardian_student (id,"guardianIdentityId","studentIdentityId",status)
        SELECT $1,guardian.id,student.id,'verified' FROM messaging_identity guardian,messaging_identity student WHERE guardian."userId"=$2 AND student."userId"=$3
        ON CONFLICT (id) DO NOTHING`, [fixtureUuid("relationship"), members.guardian.userId, members.minor.userId]);
      await owner.query("COMMIT");
    } catch (error) { await owner.query("ROLLBACK"); throw error; }

    const resolveActor = createMessagingActorResolver((requestHeaders) => auth.api.getSession({ headers: requestHeaders, query: { disableCookieCache: true } }));
    const actorFor = async (key: LocalMessagingAccountKey) => {
      const result = await auth.api.signInEmail({ headers, body: { email: members[key].email, password: options.password }, asResponse: true });
      if (result.status !== 200) throw new Error("The local fixture could not sign in using its supplied private password.");
      const cookie = sessionHeaders(result);
      activeSessions.push(cookie);
      return resolveActor(cookie);
    };
    const repository = createMessagingRepository(options.pool);
    const student = await actorFor("student");
    const tutor = await actorFor("tutor");
    const tutor2 = await actorFor("tutor2");
    const guardian = await actorFor("guardian");
    const minor = await actorFor("minor");
    const create = (actor: typeof student, key: string, subject: string, initialMessage: string, tutorUserId: string, extra: { studentUserId?: string; guardianUserId?: string } = {}) => repository.createConversation(actor, { subject, initialMessage, tutorUserId, ...extra, clientMessageId: fixtureUuid(`${key}:initial`) });
    const maths = await create(student, "maths", "GCSE Mathematics tuition", "Hello Rowan, could we discuss support with algebra and exam technique?", members.tutor.userId);
    await repository.sendMessage(tutor, { conversationId: maths.conversation.id, body: "Of course. We can start with a short review of algebra and plan weekly practice.", clientMessageId: fixtureUuid("maths:reply1") });
    await repository.sendMessage(student, { conversationId: maths.conversation.id, body: "Thank you. Saturday morning would work well for a first discussion.", clientMessageId: fixtureUuid("maths:reply2") });
    await repository.sendMessage(tutor, { conversationId: maths.conversation.id, body: "Saturday is suitable. Please bring any recent practice questions you would like to review.", clientMessageId: fixtureUuid("maths:reply3") });
    const enquiry = await create(guardian, "guardian", "Science tuition availability", "Hello, could we discuss your availability for a tutoring enquiry?", members.tutor2.userId);
    await repository.sendMessage(tutor2, { conversationId: enquiry.conversation.id, body: "I have a few weekday sessions available. We can discuss the appropriate support before making arrangements.", clientMessageId: fixtureUuid("guardian:reply") });
    const supervised = await create(minor, "supervised", "Supervised GCSE mathematics", "Could we work through quadratic equations together? My guardian is included in this conversation.", members.tutor.userId, { studentUserId: members.minor.userId, guardianUserId: members.guardian.userId });
    await repository.sendMessage(tutor, { conversationId: supervised.conversation.id, body: "Yes. We can use x² + 4x + 4 = 0 as a starting example and review each step.", clientMessageId: fixtureUuid("supervised:tutor") });
    await repository.sendMessage(guardian, { conversationId: supervised.conversation.id, body: "Thank you. I am included and can help coordinate the proposed sessions.", clientMessageId: fixtureUuid("supervised:guardian") });
    const archived = await create(student, "archived", "A-level Physics planning", "Could we discuss a revision plan covering mechanics?", members.tutor2.userId);
    await repository.sendMessage(tutor2, { conversationId: archived.conversation.id, body: "We can structure the revision around worked examples and regular practice.", clientMessageId: fixtureUuid("archived:reply") });
    await repository.archiveConversation(student, { conversationId: archived.conversation.id, archived: true });
    const history = await create(student, "history", "Exam practice and revision notes", "I would like to keep our practice questions and revision notes together.", members.tutor.userId);
    for (let index = 1; index <= 65; index++) await repository.sendMessage(index % 2 ? tutor : student, { conversationId: history.conversation.id,
      body: index % 2 ? `Revision checkpoint ${index}: choose a practice question, explain your working clearly and check the final answer.` : `Thank you for revision checkpoint ${index}. I will practise the method and note any questions for the next discussion.`, clientMessageId: fixtureUuid(`history:${index}`) });
    return { members: Object.freeze(members), conversations: { maths: maths.conversation.id, enquiry: enquiry.conversation.id, supervised: supervised.conversation.id, archived: archived.conversation.id, history: history.conversation.id } };
  } finally {
    creatingUserId = undefined;
    await Promise.allSettled(activeSessions.map((headers) => auth.api.signOut({ headers })));
    await owner.query("SELECT pg_advisory_unlock(816205423,hashtext(current_schema()))").catch(() => undefined);
    owner.release();
  }
}
