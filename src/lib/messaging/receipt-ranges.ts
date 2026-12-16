import type { MessagingReceiptRange } from "../../../shared/messaging-receipts";
import { isMessagingReceiptRange } from "../../../shared/messaging-receipts";

export const receiptMaximumSequence = BigInt("9223372036854775807");
export function mergeReceiptRanges(input: readonly MessagingReceiptRange[]): MessagingReceiptRange[] {
  if (input.some((range) => !isMessagingReceiptRange(range))) throw new Error("Invalid receipt coverage.");
  const sorted = input.map((range) => ({ from: BigInt(range.fromSequence), to: BigInt(range.toSequence) })).sort((a, b) => a.from < b.from ? -1 : a.from > b.from ? 1 : 0);
  const merged: { from: bigint; to: bigint }[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range.from <= previous.to + BigInt(1)) previous.to = previous.to > range.to ? previous.to : range.to;
    else merged.push({ ...range });
  }
  return merged.map((range) => ({ fromSequence: String(range.from), toSequence: String(range.to) }));
}
export function intersectReceiptRanges(ranges: readonly MessagingReceiptRange[], from: string, to: string): MessagingReceiptRange[] {
  const low = BigInt(from), high = BigInt(to);
  return mergeReceiptRanges(ranges.flatMap((range) => {
    const start = BigInt(range.fromSequence) > low ? BigInt(range.fromSequence) : low;
    const end = BigInt(range.toSequence) < high ? BigInt(range.toSequence) : high;
    return start <= end ? [{ fromSequence: String(start), toSequence: String(end) }] : [];
  }));
}
export function receiptRangeContains(ranges: readonly MessagingReceiptRange[], sequence: string): boolean {
  const value = BigInt(sequence); return ranges.some((range) => BigInt(range.fromSequence) <= value && value <= BigInt(range.toSequence));
}
export function encodeReceiptRanges(ranges: readonly MessagingReceiptRange[]): string {
  return `{${mergeReceiptRanges(ranges).map((range) => `[${range.fromSequence},${BigInt(range.toSequence) === receiptMaximumSequence ? "" : String(BigInt(range.toSequence) + BigInt(1))})`).join(",")}}`;
}
export function decodeReceiptRanges(value: string): MessagingReceiptRange[] {
  if (value === "{}") return [];
  if (typeof value !== "string" || !value.startsWith("{") || !value.endsWith("}")) throw new Error("Invalid stored receipt coverage.");
  const items = [...value.slice(1, -1).matchAll(/\[([0-9]+),([0-9]*)\)/g)];
  if (items.map((item) => item[0]).join(",") !== value.slice(1, -1)) throw new Error("Invalid stored receipt coverage.");
  return mergeReceiptRanges(items.map((item) => ({ fromSequence: item[1], toSequence: item[2] === "" ? String(receiptMaximumSequence) : String(BigInt(item[2]) - BigInt(1)) })));
}
