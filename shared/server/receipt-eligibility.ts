import { conversationAccessSql } from "./messaging-access-sql";
import { presencePublisherEligibilitySql } from "./presence-eligibility";

// Activity disclosure requires the complete current SEND arrangement, even if
// historical messages remain readable after a block or closure. Presence's
// trusted adult eligibility rule is reused, without its opt-in preference.
export function receiptConversationEligibilitySql(actor: string | Readonly<{ userAlias: string }>, conversation = "c"): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(conversation)) throw new Error("Invalid internal receipt query configuration.");
  return `(${conversation}."conversationType"='direct' AND ${conversationAccessSql(actor, conversation, "send")}
    AND NOT EXISTS (
      SELECT 1 FROM conversation_participant receipt_member
      JOIN messaging_identity receipt_identity ON receipt_identity.id=receipt_member."identityId"
      LEFT JOIN "user" receipt_account ON receipt_account.id=receipt_identity."userId"
      LEFT JOIN messaging_profile receipt_profile ON receipt_profile."userId"=receipt_account.id
      WHERE receipt_member."conversationId"=${conversation}.id AND receipt_member.status='active' AND receipt_member."leftAt" IS NULL
        AND (${presencePublisherEligibilitySql("receipt_account", "receipt_profile")}) IS NOT TRUE
    ))`;
}
