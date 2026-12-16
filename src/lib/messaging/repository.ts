import type { Pool, PoolClient } from "pg";
import type { TrustedMessagingActor } from "./actor";
import { authorizeConversation, authorizeStartConversation } from "./eligibility";
import { withMessagingTransaction } from "./transactions";
import { MessagingError, type ConversationCursor, type ConversationDetail, type MessagingPolicyContext, type MessagingPolicyMember, type Page, type StartConversationInput } from "./types";
import { validateConversationCursor, validateMessageBody, validatePageLimit, validateSequence, validateSubject, validateUserId, validateUuid } from "./validation";
import { insertConversation, selectConversation, selectConversations, selectParticipants, type StoredConversation } from "./conversations";
import { findIdempotentMessage, insertMessage, selectMessages, type StoredMessage } from "./messages";
import { selectConversationUnreadCount, selectUnreadCounts } from "./unread";
import { advanceParticipantRead, restoreArchivedConversationParticipants, setParticipantArchive } from "./participants";
import { insertBlock, lockBlockingIdentities, removeBlock } from "./blocking";
import { publishRealtimeEvent } from "../../../shared/server/realtime-event-publisher";
import type { MessagingReceiptWitness } from "../../../shared/messaging-receipts";
import type { ReceiptProofCodec } from "./receipt-proof";
import { applyShareableRead, lockReceiptScope, validateReceiptWitnesses } from "./receipts";
import { enqueuePushNotificationIntents } from "../../../shared/server/push-outbox";
import { DEFAULT_PUSH_POLICY, pushPolicy, type PushPolicy } from "../../../shared/server/push-config";
import { DEFAULT_EMAIL_POLICY, emailNotificationPolicy, type EmailNotificationPolicy } from "../../../shared/server/email-config";
import { enqueueEmailNotificationIntents } from "../../../shared/server/email-outbox";

function exactFields(value: unknown, allowed: readonly string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some((key) => typeof key !== "string" || !allowed.includes(key))) throw new MessagingError("INVALID_INPUT");
}

function currentParticipant(context: MessagingPolicyContext): MessagingPolicyMember {
  const participant = context.participants.find((member) => member.userId === context.actorUserId && member.status === "active" && member.leftAt === null);
  if (!participant) throw new MessagingError("NOT_AUTHORIZED", "NOT_A_PARTICIPANT");
  return participant;
}

function conversationDetail(context: MessagingPolicyContext & { conversation: NonNullable<MessagingPolicyContext["conversation"]> }): ConversationDetail {
  const own = currentParticipant(context);
  return Object.freeze({ ...context.conversation, lastReadSequence: own.lastReadSequence, lastReadAt: own.lastReadAt, archivedAt: own.archivedAt,
    participants: Object.freeze(context.participants.map(({ identityId, userId, participantType, status, joinedAt, leftAt }) => Object.freeze({ identityId, userId, participantType, status, joinedAt, leftAt }))) });
}

async function persistedConversation(client: PoolClient, conversationId: string, viewerIdentityId: string): Promise<ConversationDetail> {
  const conversation = await selectConversation(client, conversationId, viewerIdentityId);
  if (!conversation) throw new MessagingError("UNAVAILABLE");
  const participants = await selectParticipants(client, conversationId);
  return Object.freeze({ ...conversation, participants: Object.freeze(participants) });
}

// Server-only entry points require an opaque actor created from Better Auth.
// No method accepts a browser-supplied current-user ID, role or eligibility flag.
export function createMessagingRepository(pool: Pick<Pool, "connect">, options: { receiptProofCodec?: ReceiptProofCodec; pushNotifications?: Readonly<{ enabled: boolean; policy?: PushPolicy }>; emailNotifications?: Readonly<{ enabled: boolean; policy?: EmailNotificationPolicy; now?: () => number }> } = {}) {
  let push = options.pushNotifications;
  if (!push && process.env.WEB_PUSH_ENABLED === "true") {
    try { push = { enabled: true, policy: pushPolicy() }; } catch { /* Optional misconfiguration cannot disable ordinary messaging. */ }
  }
  const enqueuePush = async (client: PoolClient, message: StoredMessage) => {
    if (push?.enabled && message.senderUserId) await enqueuePushNotificationIntents(client, { ...message, senderUserId: message.senderUserId }, push.policy ?? DEFAULT_PUSH_POLICY);
  };
  let email = options.emailNotifications;
  if (!email && process.env.EMAIL_NOTIFICATIONS_ENABLED === "true") {
    try { email = { enabled: true, policy: emailNotificationPolicy() }; } catch { /* Optional configuration cannot disable ordinary messaging. */ }
  }
  const enqueueEmail = async (client: PoolClient, message: StoredMessage) => {
    if (email?.enabled && message.senderUserId) await enqueueEmailNotificationIntents(client, { ...message, senderUserId: message.senderUserId }, email.policy ?? DEFAULT_EMAIL_POLICY, email.now?.());
  };
  return Object.freeze({
    async createConversation(actor: TrustedMessagingActor, input: StartConversationInput) {
      exactFields(input, ["subject", "tutorUserId", "studentUserId", "guardianUserId", "initialMessage", "clientMessageId"]);
      const normalized: StartConversationInput = {
        subject: validateSubject(input.subject), tutorUserId: validateUserId(input.tutorUserId),
        ...(input.studentUserId === undefined ? {} : { studentUserId: validateUserId(input.studentUserId) }),
        ...(input.guardianUserId === undefined ? {} : { guardianUserId: validateUserId(input.guardianUserId) }),
        initialMessage: validateMessageBody(input.initialMessage),
        ...(input.clientMessageId === undefined ? {} : { clientMessageId: validateUuid(input.clientMessageId) }),
      };
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const context = await authorizeStartConversation(client, identity, normalized);
        const own = currentParticipant(context);
        if (normalized.clientMessageId) {
          const previous = await findIdempotentMessage(client, own.identityId, normalized.clientMessageId);
          if (previous) {
            const existing = await selectConversation(client, previous.conversationId, own.identityId);
            const participants = await selectParticipants(client, previous.conversationId);
            const matches = existing && previous.sequence === "1" && previous.body === normalized.initialMessage && existing.subject === normalized.subject &&
              existing.createdByIdentityId === own.identityId && existing.conversationType === context.conversationType && participants.length === context.participants.length &&
              participants.every((participant) => context.participants.some((member) => member.identityId === participant.identityId && member.participantType === participant.participantType));
            if (!matches) throw new MessagingError("IDEMPOTENCY_CONFLICT");
            const authorized = await authorizeConversation(client, identity, previous.conversationId, "read");
            return Object.freeze({ conversation: conversationDetail(authorized), message: previous, idempotent: true });
          }
        }
        const conversationId = await insertConversation(client, normalized.subject, context.conversationType, own.identityId, context.participants);
        const message = await insertMessage(client, conversationId, own.identityId, normalized.initialMessage, normalized.clientMessageId);
        await enqueuePush(client, message);
        await enqueueEmail(client, message);
        await publishRealtimeEvent(client, { type: "message.created", conversationId, messageId: message.id });
        return Object.freeze({ conversation: await persistedConversation(client, conversationId, own.identityId), message, idempotent: false });
      });
    },

    async sendMessage(actor: TrustedMessagingActor, input: Readonly<{ conversationId: string; body: string; clientMessageId?: string }>) {
      exactFields(input, ["conversationId", "body", "clientMessageId"]);
      const conversationId = validateUuid(input.conversationId);
      const body = validateMessageBody(input.body);
      const clientMessageId = input.clientMessageId === undefined ? undefined : validateUuid(input.clientMessageId);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const context = await authorizeConversation(client, identity, conversationId, "send");
        const own = currentParticipant(context);
        if (clientMessageId) {
          const previous = await findIdempotentMessage(client, own.identityId, clientMessageId);
          if (previous) {
            if (previous.conversationId !== conversationId || previous.body !== body) throw new MessagingError("IDEMPOTENCY_CONFLICT");
            return Object.freeze({ message: previous, idempotent: true });
          }
        }
        const message = await insertMessage(client, conversationId, own.identityId, body, clientMessageId);
        await enqueuePush(client, message);
        await enqueueEmail(client, message);
        await restoreArchivedConversationParticipants(client, conversationId, context.participants.map((participant) => participant.identityId));
        await publishRealtimeEvent(client, { type: "message.created", conversationId, messageId: message.id });
        return Object.freeze({ message, idempotent: false });
      });
    },

    async getConversation(actor: TrustedMessagingActor, id: string): Promise<ConversationDetail> {
      const conversationId = validateUuid(id);
      return withMessagingTransaction(pool, actor, async (client, identity) => conversationDetail(await authorizeConversation(client, identity, conversationId)));
    },

    async listConversations(actor: TrustedMessagingActor, options: Readonly<{ limit?: number; cursor?: ConversationCursor; includeArchived?: boolean }> = {}): Promise<Page<StoredConversation, ConversationCursor>> {
      exactFields(options, ["limit", "cursor", "includeArchived"]);
      const limit = validatePageLimit(options.limit);
      const cursor = validateConversationCursor(options.cursor);
      if (options.includeArchived !== undefined && typeof options.includeArchived !== "boolean") throw new MessagingError("INVALID_INPUT");
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const rows = await selectConversations(client, identity.userId, limit + 1, cursor, options.includeArchived);
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        const nextCursor = rows.length > limit && last?.lastMessageAt ? Object.freeze({ lastMessageAt: last.lastMessageAt, id: last.id }) : null;
        return Object.freeze({ items: Object.freeze(items), nextCursor });
      });
    },

    async listMessages(actor: TrustedMessagingActor, input: Readonly<{ conversationId: string; limit?: number; beforeSequence?: string }>): Promise<Page<StoredMessage, string>> {
      exactFields(input, ["conversationId", "limit", "beforeSequence"]);
      const conversationId = validateUuid(input.conversationId);
      const limit = validatePageLimit(input.limit);
      const beforeSequence = input.beforeSequence === undefined ? undefined : validateSequence(input.beforeSequence, false);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        await authorizeConversation(client, identity, conversationId, "read");
        const rows = await selectMessages(client, conversationId, limit + 1, beforeSequence);
        const items = rows.slice(0, limit);
        return Object.freeze({ items: Object.freeze(items), nextCursor: rows.length > limit ? items.at(-1)!.sequence : null });
      });
    },

    async getUnreadCounts(actor: TrustedMessagingActor) {
      return withMessagingTransaction(pool, actor, (client, identity) => selectUnreadCounts(client, identity.userId));
    },

    async getConversationUnreadCount(actor: TrustedMessagingActor, id: string): Promise<string> {
      const conversationId = validateUuid(id);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const context = await authorizeConversation(client, identity, conversationId, "read");
        return selectConversationUnreadCount(client, conversationId, currentParticipant(context).identityId);
      });
    },

    async advanceReadPosition(actor: TrustedMessagingActor, input: Readonly<{ conversationId: string; sequence: string; proofs?: readonly MessagingReceiptWitness[] }>): Promise<string> {
      exactFields(input, ["conversationId", "sequence", "proofs"]);
      const conversationId = validateUuid(input.conversationId);
      const sequence = validateSequence(input.sequence);
      const proofs = input.proofs === undefined ? undefined : validateReceiptWitnesses(input.proofs);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const context = await authorizeConversation(client, identity, conversationId, "updateRead");
        const own = currentParticipant(context);
        const scope = proofs && options.receiptProofCodec ? await lockReceiptScope(client, identity, context) : undefined;
        const position = await advanceParticipantRead(client, conversationId, own.identityId, sequence);
        if (position === null) throw new MessagingError("INVALID_INPUT");
        if (scope && proofs && options.receiptProofCodec) await applyShareableRead(client, identity, context, scope, own.lastReadSequence, position, proofs, options.receiptProofCodec);
        if (BigInt(position) > BigInt(own.lastReadSequence)) await publishRealtimeEvent(client, { type: "message.read", conversationId, userId: identity.userId, sequence: position });
        return position;
      });
    },

    async archiveConversation(actor: TrustedMessagingActor, input: Readonly<{ conversationId: string; archived?: boolean }>): Promise<void> {
      exactFields(input, ["conversationId", "archived"]);
      const conversationId = validateUuid(input.conversationId);
      if (input.archived !== undefined && typeof input.archived !== "boolean") throw new MessagingError("INVALID_INPUT");
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const context = await authorizeConversation(client, identity, conversationId, "archive");
        const changed = await setParticipantArchive(client, conversationId, currentParticipant(context).identityId, input.archived ?? true);
        if (changed) await publishRealtimeEvent(client, { type: "conversation.archive_changed", conversationId, userId: identity.userId });
      });
    },

    async blockUser(actor: TrustedMessagingActor, target: string): Promise<void> {
      const targetUserId = validateUserId(target);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const [actorId, targetId] = await lockBlockingIdentities(client, identity.userId, targetUserId);
        await insertBlock(client, actorId, targetId);
      });
    },

    async unblockUser(actor: TrustedMessagingActor, target: string): Promise<void> {
      const targetUserId = validateUserId(target);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const [actorId, targetId] = await lockBlockingIdentities(client, identity.userId, targetUserId);
        await removeBlock(client, actorId, targetId);
      });
    },
  });
}
