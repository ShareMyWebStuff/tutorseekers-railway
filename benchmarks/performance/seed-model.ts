import { createHash } from "node:crypto";

export const performanceProfiles = Object.freeze({
  small: Object.freeze({ users: 100, conversations: 200, messages: 2_000 }),
  medium: Object.freeze({ users: 10_000, conversations: 10_000, messages: 100_000 }),
  large: Object.freeze({ users: 100_000, conversations: 100_000, messages: 1_000_000 }),
});
export type PerformanceProfile = keyof typeof performanceProfiles;
export type PerformanceActor = Readonly<{
  index: number; userId: string; identityId: string; email: string;
  role: "student" | "tutor" | "parent_guardian"; age: "adult" | "under_18";
  messagingStatus: "enabled" | "restricted";
}>;
export type PerformancePair = Readonly<{
  conversationId: string; senderUserId: string; recipientUserId: string;
  senderIdentityId: string; recipientIdentityId: string;
}>;
export type PerformanceSeedOptions = Readonly<{
  profile: PerformanceProfile; seed: string; runId: string; passwordHash: string;
  sampleUsers: number; batchSize?: number; signal?: AbortSignal;
  onProgress?(progress: Readonly<{ phase: "users" | "relationships" | "conversations" | "hot-history" | "verify"; completed: number; total: number }>): void;
}>;
export type PerformanceDistribution = Readonly<{
  tutors: number; adultStudents: number; minorStudents: number; guardians: number;
  usersWithoutConversations: number; activeConversations: number; closedConversations: number;
  restrictedConversations: number; supervisedConversations: number; privatelyUnreadMessages: number;
  presenceEnabled: number; readSharingEnabled: number; pushEnabled: number; emailEnabled: number;
}>;
export type PerformanceDatasetManifest = Readonly<{
  schema: string; runId: string; profile: PerformanceProfile; seed: string;
  counts: Readonly<{ users: number; conversations: number; messages: number }>;
  actors: readonly PerformanceActor[]; pairs: readonly PerformancePair[];
  hotConversation: Readonly<{ id: string; messageCount: number; senderUserId: string; recipientUserId: string }>;
  hotRecipient: Readonly<{ userId: string; identityId: string; conversationIds: readonly string[] }>;
  controls: Readonly<{ outsider: PerformanceActor; restricted: PerformanceActor; minor: PerformanceActor;
    guardian: PerformanceActor; blockedPair: PerformancePair; supervisedConversationId: string }>;
  distribution: PerformanceDistribution;
}>;
export type SeedConversation = Readonly<{
  index: number; id: string; sender: PerformanceActor; recipient: PerformanceActor;
  guardian?: PerformanceActor; messages: number; status: "active" | "closed" | "restricted"; archived: boolean;
}>;

export function performanceRunHex(runId: string): string {
  if (!/^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(runId)) throw new Error("A performance run UUID is required.");
  return runId.replaceAll("-", "").toLowerCase();
}
export function performanceFixtureId(runId: string, seed: string, kind: string, index: number): string {
  const digest = createHash("sha256").update(JSON.stringify([performanceRunHex(runId), seed, kind, index])).digest("hex").slice(0, 32);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20)}`;
}
export function createPerformanceSeedModel(options: Pick<PerformanceSeedOptions, "profile" | "seed" | "runId" | "sampleUsers" | "batchSize">) {
  if (!Object.hasOwn(performanceProfiles, options.profile)) throw new Error("Unknown performance dataset profile.");
  const counts = performanceProfiles[options.profile], runHex = performanceRunHex(options.runId);
  if (typeof options.seed !== "string" || options.seed.length < 1 || options.seed.length > 128 || /[\p{C}]/u.test(options.seed)) throw new Error("Use a bounded nonempty performance seed.");
  if (!Number.isInteger(options.sampleUsers) || options.sampleUsers < 10 || options.sampleUsers > Math.min(5_000, counts.users)) throw new Error("Sample users must be between 10 and the smaller of 5000 and the dataset size.");
  const batchSize = options.batchSize ?? 250;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1_000) throw new Error("Performance seed batches must contain 1 to 1000 rows.");
  const id = (kind: string, index: number) => performanceFixtureId(options.runId, options.seed, kind, index);
  const actor = (index: number): PerformanceActor => {
    if (!Number.isInteger(index) || index < 0 || index >= counts.users) throw new Error("Invalid synthetic account index.");
    const guardian = index === 7 || index >= 10 && index % 20 === 0;
    const minor = index === 6 || index >= 10 && index % 20 === 1;
    const tutor = [1, 3, 8].includes(index) || index >= 10 && !guardian && !minor && index % 2 === 0;
    return { index, userId: id("user", index), identityId: id("identity", index), email: `rt014.${runHex}.${index}@example.test`,
      role: guardian ? "parent_guardian" : tutor ? "tutor" : "student", age: minor ? "under_18" : "adult", messagingStatus: index === 5 ? "restricted" : "enabled" };
  };
  const activeUserLimit = Math.floor(counts.users * 0.9);
  const actors = Array.from({ length: options.sampleUsers }, (_, index) => actor(index));
  const available = actors.filter((entry) => entry.index < activeUserLimit && ![0, 1, 2, 3, 4, 5, 6, 7].includes(entry.index));
  const tutors = available.filter((entry) => entry.role === "tutor");
  const senders = available.filter((entry) => entry.age === "adult" && entry.role !== "tutor");
  // The minimum sample has only tutor 8 and student 9; larger samples keep a
  // bounded authored pairing for every eligible sampled actor.
  const paired = Array.from({ length: Math.max(tutors.length, senders.length) }, (_, index) => ({ sender: senders[index % senders.length], recipient: tutors[index % tutors.length] }));
  const firstOrdinary = 3 + paired.length;
  const longHistory = options.profile === "small" ? 10 : 10_000;
  const ordinaryMessages = Math.floor((counts.messages - longHistory) / (counts.conversations - 1));
  const extraMessages = (counts.messages - longHistory) % (counts.conversations - 1);
  const choose = (start: number, eligible: (member: PerformanceActor) => boolean) => {
    for (let step = 0; step < activeUserLimit; step++) {
      const member = actor(10 + ((start + step) % (activeUserLimit - 10)));
      if (eligible(member)) return member;
    }
    throw new Error("The synthetic distribution has no eligible participant.");
  };
  const conversation = (index: number): SeedConversation => {
    if (!Number.isInteger(index) || index < 0 || index >= counts.conversations) throw new Error("Invalid synthetic conversation index.");
    let sender: PerformanceActor, recipient: PerformanceActor, guardian: PerformanceActor | undefined;
    if (index === 0) { sender = actor(0); recipient = actor(1); }
    else if (index === 1) { sender = actor(6); recipient = actor(8); guardian = actor(7); }
    else if (index === 2) { sender = actor(2); recipient = actor(3); }
    else if (index < firstOrdinary) ({ sender, recipient } = paired[index - 3]);
    else if (index % 10 === 1) {
      guardian = choose(index * 7, (member) => member.role === "parent_guardian" && member.index + 1 < activeUserLimit);
      sender = actor(guardian.index + 1); recipient = choose(index * 53, (member) => member.role === "tutor");
    } else {
      sender = index % 10 === 0 && index <= Math.min(5_000, counts.conversations) ? actor(0) : choose(index * 37, (member) => member.role !== "tutor" && member.age === "adult");
      recipient = choose(index * 53, (member) => member.role === "tutor");
    }
    return { index, id: id("conversation", index), sender, recipient, ...(guardian ? { guardian } : {}),
      messages: index === 0 ? longHistory : ordinaryMessages + (index - 1 < extraMessages ? 1 : 0),
      status: index < firstOrdinary ? "active" : index % 20 === 12 ? "restricted" : index % 10 === 7 ? "closed" : "active",
      archived: index >= firstOrdinary && index % 10 === 4 };
  };
  const pair = (entry: SeedConversation): PerformancePair => ({ conversationId: entry.id,
    senderUserId: entry.sender.userId, recipientUserId: entry.recipient.userId,
    senderIdentityId: entry.sender.identityId, recipientIdentityId: entry.recipient.identityId });
  const pairs = [pair(conversation(0)), ...paired.map((_entry, index) => pair(conversation(index + 3)))];
  return Object.freeze({ counts, schema: `perf_${runHex}`, batchSize, conversationBatchSize: Math.min(batchSize, 50), actor, conversation, id, pair,
    actors: Object.freeze(actors), pairs: Object.freeze(pairs), firstOrdinary,
    relationship(member: PerformanceActor) { return member.age === "under_18" ? { child: member, guardian: actor(member.index === 6 ? 7 : member.index - 1) } : null; },
  });
}
