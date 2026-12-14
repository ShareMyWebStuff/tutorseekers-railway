import type { MessagingMessage } from "../../../../shared/messaging";

// A visible latest page is insufficient when earlier unread messages are not
// loaded. Unknown sequence gaps, including a newly appended own reply, stop the
// cursor rather than silently consuming unseen incoming history.
export function contiguousDisplayedSequence(messages: readonly MessagingMessage[], lastRead: string, seen: ReadonlySet<string>, ready: boolean): string {
  if (!ready) return lastRead;
  let sequence = BigInt(lastRead);
  for (const message of messages) {
    const next = BigInt(message.sequence);
    if (next <= sequence) continue;
    if (next !== sequence + BigInt(1) || !message.sender.isCurrentUser && !seen.has(message.sequence)) break;
    sequence = next;
  }
  return String(sequence);
}
