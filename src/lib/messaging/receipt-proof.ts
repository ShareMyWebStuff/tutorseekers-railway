import { createHmac, timingSafeEqual } from "node:crypto";
import { isMessagingReceiptRange, isMessagingReceiptSequence, isMessagingReceiptWitness, type MessagingReceiptRange, type MessagingReceiptWitness } from "../../../shared/messaging-receipts";
import { mergeReceiptRanges } from "./receipt-ranges";

export type ReceiptProofContext = Readonly<{
  userId: string; sessionId: string; conversationId: string; readAccessGeneration: string;
  policyGeneration: string; readReceiptGeneration: string; readSharingEnabled: boolean;
}>;
export type VerifiedReceiptProof = Readonly<{
  conversationId: string; readAccessGeneration: string; policyGeneration: string;
  readReceiptGeneration: string; readSharingEnabled: boolean; coverage: readonly MessagingReceiptRange[];
}>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fields = ["v", "owner", "conversationId", "readAccessGeneration", "policyGeneration", "readReceiptGeneration", "readSharingEnabled", "coverage"];
export function createReceiptProofCodec(secret: string) {
  if (secret.length < 32) throw new Error("A configured authentication secret is required.");
  const key = createHmac("sha256", secret).update("tutorseekers/message-body-receipt/key/v1").digest();
  const owner = (userId: string, sessionId: string) => createHmac("sha256", key).update(JSON.stringify(["owner", userId, sessionId])).digest("base64url");
  const signature = (payload: string) => createHmac("sha256", key).update(`receipt-page-v1.${payload}`).digest();
  return {
    issue(context: ReceiptProofContext, coverage: readonly MessagingReceiptRange[]): MessagingReceiptWitness | undefined {
      const normalized = mergeReceiptRanges(coverage);
      if (!normalized.length) return undefined;
      if (normalized.length > 100 || !uuid.test(context.conversationId) || ![context.readAccessGeneration, context.policyGeneration, context.readReceiptGeneration].every((value) => isMessagingReceiptSequence(value, true))) throw new Error("Invalid receipt proof scope.");
      const payload = Buffer.from(JSON.stringify({ v: 1, owner: owner(context.userId, context.sessionId), conversationId: context.conversationId,
        readAccessGeneration: context.readAccessGeneration, policyGeneration: context.policyGeneration,
        readReceiptGeneration: context.readReceiptGeneration, readSharingEnabled: context.readSharingEnabled,
        coverage: normalized })).toString("base64url");
      const witness = { proof: `r1.${payload}.${signature(payload).toString("base64url")}`, fromSequence: normalized[0].fromSequence, toSequence: normalized.at(-1)!.toSequence };
      if (!isMessagingReceiptWitness(witness)) throw new Error("Receipt proof exceeds its bound.");
      return witness;
    },
    verify(witness: MessagingReceiptWitness, expected: Pick<ReceiptProofContext, "userId" | "sessionId" | "conversationId">): VerifiedReceiptProof | null {
      try {
        if (!isMessagingReceiptWitness(witness)) return null;
        const [, encoded, signed] = witness.proof.split(".");
        const supplied = Buffer.from(signed, "base64url");
        if (supplied.toString("base64url") !== signed || supplied.length !== 32 || !timingSafeEqual(supplied, signature(encoded))) return null;
        const bytes = Buffer.from(encoded, "base64url"); if (bytes.toString("base64url") !== encoded) return null;
        const payload: unknown = JSON.parse(bytes.toString("utf8"));
        if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length !== fields.length || Object.keys(payload).some((field) => !fields.includes(field))) return null;
        const value = payload as Record<string, unknown>;
        if (value.v !== 1 || value.owner !== owner(expected.userId, expected.sessionId) || value.conversationId !== expected.conversationId || typeof value.conversationId !== "string" || !uuid.test(value.conversationId) ||
            !isMessagingReceiptSequence(value.readAccessGeneration, true) || !isMessagingReceiptSequence(value.policyGeneration, true) || !isMessagingReceiptSequence(value.readReceiptGeneration, true) || typeof value.readSharingEnabled !== "boolean" ||
            !Array.isArray(value.coverage) || value.coverage.length < 1 || value.coverage.length > 100) return null;
        if (!value.coverage.every(isMessagingReceiptRange)) return null;
        const normalized = mergeReceiptRanges(value.coverage);
        if (JSON.stringify(normalized) !== JSON.stringify(value.coverage)) return null;
        if (!normalized.some((range) => BigInt(range.fromSequence) <= BigInt(witness.fromSequence) && BigInt(range.toSequence) >= BigInt(witness.toSequence))) return null;
        return Object.freeze({ conversationId: value.conversationId, readAccessGeneration: value.readAccessGeneration, policyGeneration: value.policyGeneration,
          readReceiptGeneration: value.readReceiptGeneration, readSharingEnabled: value.readSharingEnabled,
          coverage: Object.freeze([{ fromSequence: witness.fromSequence, toSequence: witness.toSequence }]) });
      } catch { return null; }
    },
  };
}
export type ReceiptProofCodec = ReturnType<typeof createReceiptProofCodec>;
