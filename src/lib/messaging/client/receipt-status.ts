import type { MessagingMessage } from "../../../../shared/messaging";
import type { MessagingConversationReceipts, MessagingReceiptRange, MessagingReceiptStatus } from "../../../../shared/messaging-receipts";

const contains = (ranges: readonly MessagingReceiptRange[], sequence: string) => ranges.some((range) => BigInt(sequence) >= BigInt(range.fromSequence) && BigInt(sequence) <= BigInt(range.toSequence));

export function outgoingReceiptStatus(message: Pick<MessagingMessage, "sequence" | "sender">, projection?: MessagingConversationReceipts | null): MessagingReceiptStatus | null {
  if (!message.sender.isCurrentUser) return null;
  if (!projection?.available) return "sent";
  if (contains(projection.read, message.sequence)) return "read";
  if (contains(projection.delivered, message.sequence)) return "delivered";
  return "sent";
}

export function latestOutgoingReceiptStatus(projection: MessagingConversationReceipts | undefined, messageId?: string, sequence?: string): MessagingReceiptStatus {
  const latest = projection?.available ? projection.latestOutgoing : null;
  return latest && latest.messageId === messageId && latest.sequence === sequence ? latest.status : "sent";
}

/** Only called for the current request generation; reset/denial has no merge. */
export function currentReceiptProjection(previous: MessagingConversationReceipts | undefined, incoming: MessagingConversationReceipts): MessagingConversationReceipts {
  if (!previous?.available || !incoming.available) return incoming;
  if (BigInt(incoming.policyGeneration) < BigInt(previous.policyGeneration) || BigInt(incoming.policyGeneration) === BigInt(previous.policyGeneration) && BigInt(incoming.disclosureGeneration) < BigInt(previous.disclosureGeneration)) return previous;
  if (incoming.policyGeneration === previous.policyGeneration && incoming.disclosureGeneration === previous.disclosureGeneration && BigInt(incoming.revision) < BigInt(previous.revision)) return previous;
  return incoming;
}
