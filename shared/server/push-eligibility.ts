import { presencePublisherEligibilitySql } from "./presence-eligibility";
import { conversationAccessSql } from "./messaging-access-sql";

// Push eligibility uses private trusted adult eligibility and the complete
// current SEND arrangement, including supervised guardian authorisation.
// Historical READ permission after a direct block cannot authorise new push.
export function pushConversationEligibilitySql(account = "push_account", profile = "push_profile", conversation = "c"): string {
  return `(${presencePublisherEligibilitySql(account, profile)} AND ${conversationAccessSql({ userAlias: account }, conversation, "send")})`;
}
