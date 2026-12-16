import type { MessagingMessage } from "../../../../shared/messaging";
import type { DeliveryProof } from "./delivery-receipts";

export type ReceiptEvidence = Readonly<{ byMessage: ReadonlyMap<string, DeliveryProof>; applied: readonly DeliveryProof[] }>;
export const emptyReceiptEvidence = (): ReceiptEvidence => ({ byMessage: new Map(), applied: [] });

/** Called only in an owned successful history state update, never on fetch headers. */
export function retainReceiptEvidence(previous: ReceiptEvidence, messages: readonly MessagingMessage[], page?: { items: readonly MessagingMessage[]; receiptProof?: DeliveryProof | null }): ReceiptEvidence {
  const ids = new Set(messages.map((message) => message.id));
  const byMessage = new Map([...previous.byMessage].filter(([id]) => ids.has(id)));
  const applied = [...previous.applied];
  const proof = page?.receiptProof;
  if (proof && page) {
    const retained = page.items.filter((message) => ids.has(message.id) && BigInt(message.sequence) >= BigInt(proof.fromSequence) && BigInt(message.sequence) <= BigInt(proof.toSequence));
    for (const message of retained) byMessage.set(message.id, { proof: proof.proof, fromSequence: message.sequence, toSequence: message.sequence });
    let group: MessagingMessage[] = [];
    const commit = () => { if (group.some((message) => !message.sender.isCurrentUser)) applied.push({ proof: proof.proof, fromSequence: group[0].sequence, toSequence: group.at(-1)!.sequence }); group = []; };
    for (const message of retained) { if (group.length && BigInt(message.sequence) !== BigInt(group.at(-1)!.sequence) + BigInt(1)) commit(); group.push(message); }
    if (group.length) commit();
  }
  const unique = new Map(applied.map((proof) => [JSON.stringify(proof), proof]));
  return { byMessage, applied: [...unique.values()].slice(-32) };
}

/** Evidence belongs to the first genuine observation; absence is immutable too. */
export function observeReadWitness(observed: Map<string, DeliveryProof | null>, sequence: string, proof: DeliveryProof | undefined) {
  if (!observed.has(sequence)) observed.set(sequence, proof ? { ...proof, fromSequence: sequence, toSequence: sequence } : null);
}

export function observedReadWitnesses(observed: ReadonlyMap<string, DeliveryProof | null>, after: string, through: string): readonly DeliveryProof[] {
  const entries = [...observed].filter(([sequence, proof]) => proof && BigInt(sequence) > BigInt(after) && BigInt(sequence) <= BigInt(through)).sort(([first], [second]) => BigInt(first) < BigInt(second) ? -1 : 1);
  const result: DeliveryProof[] = [];
  for (const [sequence, proof] of entries) {
    const previous = result.at(-1);
    if (previous && previous.proof === proof!.proof && BigInt(sequence) === BigInt(previous.toSequence) + BigInt(1)) result[result.length - 1] = { ...previous, toSequence: sequence };
    else result.push({ proof: proof!.proof, fromSequence: sequence, toSequence: sequence });
  }
  return result;
}

export function boundedObservedRead(messages: readonly MessagingMessage[], observed: ReadonlyMap<string, DeliveryProof | null>, after: string, through: string, maximum = 8): { sequence: string; proofs: readonly DeliveryProof[] } {
  let sequence = after;
  const proofs: DeliveryProof[] = [];
  for (const message of messages) {
    if (BigInt(message.sequence) <= BigInt(after)) continue;
    if (BigInt(message.sequence) > BigInt(through)) break;
    const proof = observed.get(message.sequence);
    if (proof) {
      const previous = proofs.at(-1);
      if (previous && previous.proof === proof.proof && BigInt(message.sequence) === BigInt(previous.toSequence) + BigInt(1)) proofs[proofs.length - 1] = { ...previous, toSequence: message.sequence };
      else { if (proofs.length >= maximum) break; proofs.push({ proof: proof.proof, fromSequence: message.sequence, toSequence: message.sequence }); }
    }
    sequence = message.sequence;
  }
  return { sequence, proofs };
}
