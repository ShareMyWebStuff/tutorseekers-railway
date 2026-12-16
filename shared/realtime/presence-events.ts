export const presenceTiming = Object.freeze({
  inactivityMs: 300_000,
  backgroundGraceMs: 30_000,
  disconnectGraceMs: 15_000,
  activityMs: 60_000,
  freshnessMs: 120_000,
  renewMs: 60_000,
  renewJitterMs: 15_000,
  permissionLeaseMs: 90_000,
});

export const presenceLimits = Object.freeze({ conversations: 50, participants: 100 });
export type PresenceStatus = "online" | "away" | "offline";
export type PresenceSubscribe = Readonly<{ version: 1; subscriptionId: string; conversationIds: readonly string[] }>;
export type PresenceActivity = Readonly<{ version: 1 }>;
export type PresenceVisibility = Readonly<{ version: 1; visible: boolean }>;
export type PresenceParticipant = Readonly<{ participantId: string; status: PresenceStatus }>;
export type PresenceConversation = Readonly<{ conversationId: string; participantIds: readonly string[] }>;
type SubscriptionEnvelope = Readonly<{ version: 1; subscriptionId: string; sequence: string }>;
export type PresenceSnapshot = SubscriptionEnvelope & Readonly<{ conversations: readonly PresenceConversation[]; participants: readonly PresenceParticipant[] }>;
export type PresenceChanged = SubscriptionEnvelope & PresenceParticipant;
export type PresenceRemoved = SubscriptionEnvelope & Readonly<{ participantIds: readonly string[] }>;
export type PresencePreference = Readonly<{ version: 1; eligible: boolean; shareOnlinePresence: boolean; preferenceVersion: string }>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => record(value) && Reflect.ownKeys(value).length === keys.length && Reflect.ownKeys(value).every((key) => typeof key === "string" && keys.includes(key));
const sequence = (value: unknown, zero = false): value is string => typeof value === "string" && (zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value) && BigInt(value) <= BigInt("9223372036854775807");
const status = (value: unknown): value is PresenceStatus => value === "online" || value === "away" || value === "offline";
const identifiers = (value: unknown, maximum: number, validate: (value: unknown) => boolean = identifier): value is string[] => Array.isArray(value) && value.length <= maximum && Array.from(value).every(validate) && new Set(value).size === value.length;
const envelope = (value: Record<string, unknown>) => value.version === 1 && typeof value.subscriptionId === "string" && uuid.test(value.subscriptionId) && sequence(value.sequence);

export function isPresenceSubscribe(value: unknown): value is PresenceSubscribe {
  return exact(value, ["version", "subscriptionId", "conversationIds"]) && value.version === 1 && typeof value.subscriptionId === "string" && uuid.test(value.subscriptionId)
    && identifiers(value.conversationIds, presenceLimits.conversations, (id) => typeof id === "string" && uuid.test(id));
}
export function isPresenceActivity(value: unknown): value is PresenceActivity { return exact(value, ["version"]) && value.version === 1; }
export function isPresenceVisibility(value: unknown): value is PresenceVisibility { return exact(value, ["version", "visible"]) && value.version === 1 && typeof value.visible === "boolean"; }
export function isPresenceChanged(value: unknown): value is PresenceChanged {
  return exact(value, ["version", "subscriptionId", "sequence", "participantId", "status"]) && envelope(value) && identifier(value.participantId) && status(value.status);
}
export function isPresenceRemoved(value: unknown): value is PresenceRemoved {
  return exact(value, ["version", "subscriptionId", "sequence", "participantIds"]) && envelope(value) && identifiers(value.participantIds, presenceLimits.participants);
}
export function isPresencePreference(value: unknown): value is PresencePreference {
  return exact(value, ["version", "eligible", "shareOnlinePresence", "preferenceVersion"]) && value.version === 1 && typeof value.eligible === "boolean"
    && typeof value.shareOnlinePresence === "boolean" && (!value.shareOnlinePresence || value.eligible) && sequence(value.preferenceVersion, true);
}
export function isPresenceSnapshot(value: unknown): value is PresenceSnapshot {
  if (!exact(value, ["version", "subscriptionId", "sequence", "conversations", "participants"]) || !envelope(value)
    || !Array.isArray(value.conversations) || value.conversations.length > presenceLimits.conversations
    || !Array.isArray(value.participants) || value.participants.length > presenceLimits.participants) return false;
  const participants = new Set<string>(), conversations = new Set<string>(), referenced = new Set<string>();
  for (const participant of value.participants) {
    if (!exact(participant, ["participantId", "status"]) || !identifier(participant.participantId) || !status(participant.status) || participants.has(participant.participantId)) return false;
    participants.add(participant.participantId);
  }
  for (const conversation of value.conversations) {
    if (!exact(conversation, ["conversationId", "participantIds"]) || typeof conversation.conversationId !== "string" || !uuid.test(conversation.conversationId)
      || conversations.has(conversation.conversationId) || !identifiers(conversation.participantIds, 2)) return false;
    conversations.add(conversation.conversationId);
    for (const id of conversation.participantIds) { if (!participants.has(id)) return false; referenced.add(id); }
  }
  return participants.size === referenced.size;
}
